import { Injectable, NotFoundException, ConflictException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { TenantAuthorizationService } from '../tenant/tenant-authorization.service';
import { StorageService } from '../storage/storage.service';
import { createHash } from 'crypto';
import { ExecutionCreateDto } from './execution.dto';
import { computeSnapshotHash } from './snapshot-hash';

const K6_VERSION = process.env.K6_VERSION ?? 'k6-0.0.0-not-installed';

function sha256(input: string): string {
  return createHash('sha256').update(input).digest('hex');
}

function sanitizeFailureMessage(message: string): string {
  return message.replace(/[^\w\s.:-]/g, '').slice(0, 1000);
}

@Injectable()
export class ExecutionService {
  constructor(
    private prisma: PrismaService,
    private tenant: TenantAuthorizationService,
    private storage: StorageService,
  ) {}

  async createExecution(userId: string, dto: ExecutionCreateDto) {
    const { project, organization } = await this.tenant.authorizeProject(userId, dto.projectId);
    if (!organization) throw new NotFoundException('Organization not found');

    const script = await this.prisma.testScript.findUnique({ where: { id: dto.scriptId } });
    if (!script || script.projectId !== project.id) {
      throw new NotFoundException('Script not found or does not belong to project');
    }

    let workloadProfile = null;
    if (dto.workloadProfileId) {
      workloadProfile = await this.prisma.workloadProfile.findUnique({ where: { id: dto.workloadProfileId } });
      if (!workloadProfile || workloadProfile.projectId !== project.id) {
        throw new NotFoundException('Workload profile not found or does not belong to project');
      }
    }

    let scenario = null;
    if (dto.scenarioId) {
      scenario = await this.prisma.testScenario.findUnique({ where: { id: dto.scenarioId } });
      if (!scenario || scenario.projectId !== project.id) {
        throw new NotFoundException('Scenario not found or does not belong to project');
      }
    }

    let environment = null;
    if (dto.targetEnvironmentId) {
      environment = await this.prisma.environment.findUnique({
        where: { id: dto.targetEnvironmentId },
        include: { application: true },
      });
      if (!environment || environment.application.projectId !== project.id) {
        throw new NotFoundException('Target environment not found or does not belong to project');
      }
    }

    const scriptContentHash = sha256(script.content);
    const executorType = dto.executorType ?? 'k6';

    const snapshot = {
      organizationId: organization.id,
      projectId: project.id,
      script: {
        id: script.id,
        version: script.version,
        contentHash: scriptContentHash,
      },
      workloadProfile: workloadProfile
        ? {
            id: workloadProfile.id,
            modelType: workloadProfile.modelType,
            testType: workloadProfile.testType,
            virtualUsers: workloadProfile.virtualUsers,
            rampUpSec: workloadProfile.rampUpSec,
            steadyStateSec: workloadProfile.steadyStateSec,
            rampDownSec: workloadProfile.rampDownSec,
            thinkTimeMs: workloadProfile.thinkTimeMs,
            arrivalRate: workloadProfile.arrivalRate,
            arrivalUnit: workloadProfile.arrivalUnit,
            preAllocatedVUs: workloadProfile.preAllocatedVUs,
            maxVUs: workloadProfile.maxVUs,
          }
        : null,
      scenario: scenario
        ? {
            id: scenario.id,
            version: scenario.version,
            name: scenario.name,
            description: scenario.description,
          }
        : null,
      executor: {
        type: executorType,
        version: K6_VERSION,
      },
      durationSeconds: dto.durationSeconds,
      targetEnvironment: environment
        ? {
            id: environment.id,
            name: environment.name,
            baseUrl: environment.baseUrl,
          }
        : null,
      approvedDestinations: dto.approvedDestinations ?? [],
      thresholds: dto.thresholds ?? [],
      secretReferences: [],
      secretVersions: [],
    };

    const snapshotHash = computeSnapshotHash(snapshot);

    const canonicalRequest = {
      projectId: dto.projectId,
      scriptId: dto.scriptId,
      workloadProfileId: dto.workloadProfileId ?? null,
      scenarioId: dto.scenarioId ?? null,
      targetEnvironmentId: dto.targetEnvironmentId ?? null,
      durationSeconds: dto.durationSeconds,
      executorType,
      thresholds: dto.thresholds ?? [],
      approvedDestinations: dto.approvedDestinations ?? [],
    };
    const requestHash = sha256(JSON.stringify(canonicalRequest));

    // Idempotency: check-first as optimization (DB constraint is authoritative)
    if (dto.idempotencyKey) {
      const existing = await this.prisma.execution.findFirst({
        where: {
          organizationId: organization.id,
          projectId: project.id,
          idempotencyKey: dto.idempotencyKey,
        },
      });
      if (existing) {
        if (existing.requestHash === requestHash) {
          return { execution: existing, isDuplicate: true };
        }
        throw new ConflictException('idempotency_key_conflict');
      }
    }

    try {
      const execution = await this.prisma.$transaction(async (tx) => {
        const created = await tx.execution.create({
          data: {
            organizationId: organization.id,
            projectId: project.id,
            createdByUserId: userId,
            scriptId: dto.scriptId,
            scriptVersion: script.version,
            scriptContentHash,
            workloadProfileId: dto.workloadProfileId,
            scenarioId: dto.scenarioId,
            executorType,
            executorVersion: K6_VERSION,
            status: 'CREATED',
            durationSeconds: dto.durationSeconds,
            idempotencyKey: dto.idempotencyKey,
            requestHash,
            snapshot,
            snapshotHash,
            attemptNumber: 0,
            version: 1,
            submittedAt: new Date(),
          },
        });

        await tx.executionEvent.create({
          data: {
            executionId: created.id,
            eventType: 'status_change',
            previousStatus: null,
            newStatus: 'CREATED',
            actorType: 'USER',
            actorId: userId,
            details: 'Execution submitted',
          },
        });

        // Atomic production dispatch: transition CREATED -> QUEUED within the
        // same transaction so the execution becomes claimable by workers and
        // both lifecycle events are committed together (no stranded CREATED).
        const queued = await tx.execution.update({
          where: { id: created.id, version: 1 },
          data: {
            status: 'QUEUED',
            version: { increment: 1 },
            updatedAt: new Date(),
          },
        });

        await tx.executionEvent.create({
          data: {
            executionId: created.id,
            eventType: 'status_change',
            previousStatus: 'CREATED',
            newStatus: 'QUEUED',
            actorType: 'SYSTEM',
            actorId: null,
            details: 'Transition CREATED → QUEUED',
          },
        });

        return queued;
      });

      return { execution, isDuplicate: false };
    } catch (err) {
      const e = err as { code?: string };
      if (e.code === 'P2002' && dto.idempotencyKey) {
        // Race condition: another request created it first (already dispatched)
        const existing = await this.prisma.execution.findFirst({
          where: {
            organizationId: organization.id,
            projectId: project.id,
            idempotencyKey: dto.idempotencyKey,
          },
        });
        if (existing && existing.requestHash === requestHash) {
          return { execution: existing, isDuplicate: true };
        }
        throw new ConflictException('idempotency_key_conflict');
      }
      throw err;
    }
  }

  async getExecution(userId: string, executionId: string) {
    const execution = await this.prisma.execution.findUnique({ where: { id: executionId } });
    if (!execution) throw new NotFoundException('Execution not found');

    await this.tenant.authorizeProject(userId, execution.projectId);

    return execution;
  }

  async listExecutions(userId: string, query: { projectId?: string; status?: string[]; page?: number; limit?: number; sortBy?: string; sortOrder?: 'asc' | 'desc' }) {
    const { projectId, status, page = 1, limit = 20, sortBy = 'submittedAt', sortOrder = 'desc' } = query;

    // Build where clause with tenant-scoped project filter
    const where: any = {};
    if (projectId) {
      // Verify user is a member of the project's organization
      const project = await this.prisma.project.findUnique({ where: { id: projectId } });
      if (!project) throw new NotFoundException('Project not found');
      const membership = await this.prisma.membership.findUnique({ where: { userId_organizationId: { userId, organizationId: project.organizationId } } });
      if (!membership) throw new ForbiddenException('Not a member of project organization');
      where.projectId = projectId;
    } else {
      // No project filter: only return executions from organizations the user is a member of
      const memberships = await this.prisma.membership.findMany({ where: { userId }, select: { organizationId: true } });
      if (memberships.length === 0) {
        return { data: [], meta: { total: 0, page, limit, totalPages: 0 } };
      }
      where.organizationId = { in: memberships.map((m) => m.organizationId) };
    }

    if (status && status.length > 0) {
      where.status = { in: status };
    }

    const [executions, total] = await this.prisma.$transaction([
      this.prisma.execution.findMany({
        where,
        orderBy: { [sortBy]: sortOrder },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.execution.count({ where }),
    ]);

    const totalPages = Math.ceil(total / limit);

    return {
      data: executions,
      meta: { total, page, limit, totalPages },
    };
  }

  /**
   * Authorized retrieval of an execution artifact's persisted content. Verifies
   * tenant ownership, reads the stored bytes, and verifies the SHA-256 checksum
   * matches the recorded value before returning. Never returns content whose
   * checksum does not match.
   */
  async getArtifact(userId: string, executionId: string, artifactType: string) {
    const execution = await this.prisma.execution.findUnique({ where: { id: executionId } });
    if (!execution) throw new NotFoundException('Artifact not found');

    // Tenant ownership verification: the requesting user must be a member of
    // the organization that owns the execution's project. Fail with NotFound
    // (not Forbidden) so cross-tenant callers cannot distinguish a missing
    // artifact from an unauthorized one (no existence leak).
    try {
      await this.tenant.authorizeProject(userId, execution.projectId);
    } catch {
      throw new NotFoundException('Artifact not found');
    }

    const artifact = await this.prisma.executionArtifact.findFirst({
      where: { executionId, artifactType },
    });
    if (!artifact) throw new NotFoundException('Artifact not found');

    let stored: { buffer: Buffer; checksum: string; size: number };
    try {
      const result = await this.storage.getArtifact(artifact.storageReference);
      stored = { buffer: result.buffer, checksum: result.checksum, size: result.size };
    } catch {
      throw new NotFoundException('Artifact content not found');
    }

    // Verify retrieved bytes against the stored checksum.
    if (stored.checksum !== artifact.checksum) {
      throw new BadRequestException('Artifact checksum mismatch');
    }
    if (stored.size !== artifact.size) {
      throw new BadRequestException('Artifact size mismatch');
    }

    return {
      buffer: stored.buffer,
      contentType: artifact.contentType,
      size: artifact.size,
      checksum: artifact.checksum,
    };
  }
}
