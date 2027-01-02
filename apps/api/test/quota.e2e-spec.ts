import request from 'supertest';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import * as argon2 from 'argon2';
import * as fs from 'fs';
import * as path from 'path';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { StorageService } from '../src/storage/storage.service';

describe('Day 40 quotas (e2e)', () => {
  let app: INestApplication;
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
  const prisma = new PrismaClient({ adapter });
  let storage: StorageService;
  let storageBase: string;

  const uid = () => Math.random().toString(36).slice(2, 10);

  async function createUser(email: string, organizationId: string, role: 'OWNER' | 'ADMIN' | 'MEMBER' | 'VIEWER') {
    const user = await prisma.user.create({ data: { email, passwordHash: await argon2.hash('password123') } });
    await prisma.membership.create({ data: { userId: user.id, organizationId, role } });
    return user;
  }

  async function login(user: { email: string }) {
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: user.email, password: 'password123' });
    expect(res.status).toBe(200);
    return res.body.accessToken as string;
  }

  async function makeTenant() {
    const owner = await prisma.user.create({ data: { email: `owner-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const org = await prisma.organization.create({ data: { name: `Quota Org ${uid()}`, slug: `quota-org-${uid()}` } });
    await prisma.membership.create({ data: { userId: owner.id, organizationId: org.id, role: 'OWNER' } });
    const member = await createUser(`member-${uid()}@test.com`, org.id, 'MEMBER');
    const admin = await createUser(`admin-${uid()}@test.com`, org.id, 'ADMIN');
    const outsider = await createUser(`outsider-${uid()}@test.com`, org.id, 'VIEWER');
    const tokens = {
      owner: await login(owner),
      member: await login(member),
      admin: await login(admin),
      outsider: await login(outsider),
    };
    return { org, owner, member, admin, outsider, tokens };
  }

  async function makeProject(orgId: string) {
    const project = await prisma.project.create({ data: { organizationId: orgId, name: `Quota Project ${uid()}` } });
    const script = await prisma.testScript.create({
      data: { projectId: project.id, name: `Quota Script ${uid()}`, content: 'export default function(){}' },
    });
    return { project, script };
  }

  async function setQuota(token: string, organizationId: string, body: Record<string, unknown>) {
    const res = await request(app.getHttpServer())
      .patch(`/organizations/${organizationId}/quota`)
      .set(auth(token))
      .send(body);
    expect(res.status).toBe(200);
    return res.body;
  }

  async function createExecution(token: string, projectId: string, scriptId: string) {
    return request(app.getHttpServer())
      .post('/executions')
      .set(auth(token))
      .send({ projectId, scriptId, durationSeconds: 60 });
  }

  async function getUsage(token: string, organizationId: string) {
    const res = await request(app.getHttpServer())
      .get(`/organizations/${organizationId}/usage`)
      .set(auth(token));
    expect(res.status).toBe(200);
    return res.body;
  }

  function auth(token: string) {
    return { Authorization: `Bearer ${token}` };
  }

  beforeAll(async () => {
    storageBase = path.join(process.cwd(), 'test-artifacts-day40-quota-' + Date.now());
    process.env.STORAGE_BASE_DIR = storageBase;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    storage = app.get(StorageService);
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
    if (fs.existsSync(storageBase)) fs.rmSync(storageBase, { recursive: true, force: true });
  });

  describe('execution quota', () => {
    it('allows within quota, rejects at the boundary and beyond, and reports accurate remaining usage', async () => {
      const { org, member, tokens } = await makeTenant();
      await setQuota(tokens.owner, org.id, { monthlyExecutionLimit: 2, storageLimitBytes: 1_000_000 });
      const { project, script } = await makeProject(org.id);

      const first = await createExecution(tokens.member, project.id, script.id);
      expect(first.status).toBe(201);
      const second = await createExecution(tokens.member, project.id, script.id);
      expect(second.status).toBe(201);

      const third = await createExecution(tokens.member, project.id, script.id);
      expect(third.status).toBe(403);
      expect(third.body.message).toBe('Monthly execution quota exceeded');

      const usage = await getUsage(tokens.member, org.id);
      expect(usage.executions.used).toBe(2);
      expect(usage.executions.limit).toBe(2);
      expect(usage.executions.remaining).toBe(0);
      expect(usage.executions.percentage).toBe(100);
    });

    it('does not count a pending approval until approval creates the execution', async () => {
      const { org, member, admin, tokens } = await makeTenant();
      await setQuota(tokens.owner, org.id, { monthlyExecutionLimit: 1, storageLimitBytes: 1_000_000 });
      const project = await prisma.project.create({ data: { organizationId: org.id, name: `Approval Quota ${uid()}`, approvalRequired: true } });
      const script = await prisma.testScript.create({ data: { projectId: project.id, name: 'Approval Quota Script', content: 'export default function(){}' } });

      const pending = await createExecution(tokens.member, project.id, script.id);
      expect(pending.status).toBe(201);
      expect(pending.body.pendingApproval).toBe(true);
      expect(await prisma.execution.count({ where: { organizationId: org.id } })).toBe(0);

      const pendingUsage = await getUsage(tokens.member, org.id);
      expect(pendingUsage.executions.used).toBe(0);
      expect(pendingUsage.executions.remaining).toBe(1);

      const approvalId = pending.body.approvalRequest.id as string;
      const approved = await request(app.getHttpServer())
        .post(`/projects/${project.id}/approvals/${approvalId}/approve`)
        .set(auth(tokens.admin))
        .send({});
      expect(approved.status).toBe(201);
      expect(approved.body.execution).toBeDefined();

      const usage = await getUsage(tokens.member, org.id);
      expect(usage.executions.used).toBe(1);
      expect(usage.executions.remaining).toBe(0);
    });

    it('handles the UTC monthly period boundary by counting only the current period', async () => {
      const { org, member, tokens } = await makeTenant();
      await setQuota(tokens.owner, org.id, { monthlyExecutionLimit: 1, storageLimitBytes: 1_000_000 });
      const { project, script } = await makeProject(org.id);

      const first = await createExecution(tokens.member, project.id, script.id);
      expect(first.status).toBe(201);
      const current = await prisma.execution.findUnique({ where: { id: first.body.id } });
      expect(current).not.toBeNull();
      await prisma.execution.update({
        where: { id: first.body.id },
        data: { submittedAt: new Date(Date.now() - 32 * 24 * 60 * 60 * 1000) },
      });

      const second = await createExecution(tokens.member, project.id, script.id);
      expect(second.status).toBe(201);

      const usage = await getUsage(tokens.member, org.id);
      expect(usage.executions.used).toBe(1);
      expect(usage.executions.limit).toBe(1);
    });

    it('does not let concurrent requests exceed the execution quota', async () => {
      const { org, member, tokens } = await makeTenant();
      await setQuota(tokens.owner, org.id, { monthlyExecutionLimit: 3, storageLimitBytes: 1_000_000 });
      const { project, script } = await makeProject(org.id);

      const results = await Promise.all(
        Array.from({ length: 10 }, () => createExecution(tokens.member, project.id, script.id)),
      );
      const statuses = results.map((result) => result.status);
      expect(statuses.filter((status) => status === 201)).toHaveLength(3);
      expect(statuses.filter((status) => status === 403)).toHaveLength(7);
      expect(statuses.filter((status) => status === 500)).toHaveLength(0);

      const usage = await getUsage(tokens.member, org.id);
      expect(usage.executions.used).toBe(3);
    });

    it('does not consume quota when a request is rejected for exceeding it', async () => {
      const { org, member, tokens } = await makeTenant();
      await setQuota(tokens.owner, org.id, { monthlyExecutionLimit: 1, storageLimitBytes: 1_000_000 });
      const { project, script } = await makeProject(org.id);

      expect((await createExecution(tokens.member, project.id, script.id)).status).toBe(201);
      expect((await createExecution(tokens.member, project.id, script.id)).status).toBe(403);
      const usage = await getUsage(tokens.member, org.id);
      expect(usage.executions.used).toBe(1);
    });
  });

  describe('storage quota', () => {
    function file(size: number) {
      return { originalname: 'artifact.bin', mimetype: 'application/octet-stream', size, buffer: Buffer.alloc(size, 1) };
    }

    it('allows within quota, rejects beyond it, and leaves usage unchanged on rejection', async () => {
      const { org, member, tokens } = await makeTenant();
      await setQuota(tokens.owner, org.id, { monthlyExecutionLimit: 1_000_000, storageLimitBytes: 100 });
      const { project } = await makeProject(org.id);

      await expect(storage.save(org.id, project.id, file(60))).resolves.toBeDefined();
      await expect(storage.save(org.id, project.id, file(60))).rejects.toThrow(/Storage quota exceeded/);

      const usage = await getUsage(tokens.member, org.id);
      expect(usage.storage.usedBytes).toBe(60);
      expect(usage.storage.limitBytes).toBe(100);
      expect(usage.storage.remainingBytes).toBe(40);
      expect(usage.storage.percentage).toBe(60);
    });

    it('does not let concurrent uploads exceed the storage quota', async () => {
      const { org, member, tokens } = await makeTenant();
      await setQuota(tokens.owner, org.id, { monthlyExecutionLimit: 1_000_000, storageLimitBytes: 100 });
      const { project } = await makeProject(org.id);

      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () => storage.save(org.id, project.id, file(20))),
      );
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(5);
      const usage = await getUsage(tokens.member, org.id);
      expect(usage.storage.usedBytes).toBe(100);
      expect(usage.storage.remainingBytes).toBe(0);
    });

    it('does not let concurrent artifact persistence exceed the storage quota', async () => {
      const { org, member, tokens } = await makeTenant();
      await setQuota(tokens.owner, org.id, { monthlyExecutionLimit: 1_000_000, storageLimitBytes: 100 });

      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () => storage.saveArtifact(Buffer.alloc(20, 3), 'application/json', org.id)),
      );
      const fulfilled = results.filter((result) => result.status === 'fulfilled');
      expect(fulfilled).toHaveLength(5);
      const { project } = await makeProject(org.id);
      const script = await prisma.testScript.findFirstOrThrow({ where: { projectId: project.id } });
      const execution = await prisma.execution.create({
        data: {
          organizationId: org.id,
          projectId: project.id,
          createdByUserId: member.id,
          scriptId: script.id,
          scriptVersion: 1,
          scriptContentHash: 'hash',
          executorType: 'k6',
          executorVersion: 'test',
          status: 'QUEUED',
          durationSeconds: 60,
          requestHash: 'hash',
          snapshot: {},
          snapshotHash: 'hash',
          attemptNumber: 0,
          version: 1,
        },
      });
      for (const result of fulfilled) {
        if (result.status !== 'fulfilled') continue;
        await prisma.executionArtifact.create({
          data: {
            executionId: execution.id,
            artifactType: 'test_summary',
            storageReference: result.value.storageKey,
            contentType: 'application/json',
            size: result.value.size,
            checksum: result.value.checksum,
          },
        });
      }
      const usage = await getUsage(tokens.member, org.id);
      expect(usage.storage.usedBytes).toBe(100);
      expect(usage.storage.remainingBytes).toBe(0);
    });

    it('updates remaining storage usage after artifact deletion', async () => {
      const { org, member, tokens } = await makeTenant();
      await setQuota(tokens.owner, org.id, { monthlyExecutionLimit: 1_000_000, storageLimitBytes: 1000 });
      const { project } = await makeProject(org.id);
      await expect(storage.save(org.id, project.id, file(300))).resolves.toBeDefined();
      const usageBefore = await getUsage(tokens.member, org.id);
      expect(usageBefore.storage.usedBytes).toBe(300);

      // Deleting the FileRecord is the only storage-removal path exercised here.
      // Retention cleanup covers artifact removal and quota adjustment.
      const files = await prisma.fileRecord.findMany({ where: { organizationId: org.id } });
      expect(files).toHaveLength(1);
      await prisma.fileRecord.delete({ where: { id: files[0].id } });
      const usageAfter = await getUsage(tokens.member, org.id);
      expect(usageAfter.storage.usedBytes).toBe(0);
    });
  });

  describe('concurrent lazy quota initialization', () => {
    it('creates one quota row under 50 concurrent first reads', async () => {
      const { org, tokens } = await makeTenant();
      const results = await Promise.all(
        Array.from({ length: 50 }, () => request(app.getHttpServer()).get(`/organizations/${org.id}/quota`).set(auth(tokens.member))),
      );
      expect(results.filter((result) => result.status === 200)).toHaveLength(50);
      const rows = await prisma.organizationQuota.findMany({ where: { organizationId: org.id } });
      expect(rows).toHaveLength(1);
    });

    it('handles 50 concurrent usage reads on a fresh organization', async () => {
      const { org, tokens } = await makeTenant();
      const results = await Promise.all(
        Array.from({ length: 50 }, () => request(app.getHttpServer()).get(`/organizations/${org.id}/usage`).set(auth(tokens.member))),
      );
      expect(results.filter((result) => result.status === 200)).toHaveLength(50);
      const rows = await prisma.organizationQuota.findMany({ where: { organizationId: org.id } });
      expect(rows).toHaveLength(1);
    });

    it('handles 50 concurrent mixed first GET/PATCH requests on a fresh organization', async () => {
      const { org, member, tokens } = await makeTenant();
      const results = await Promise.all([
        ...Array.from({ length: 25 }, () =>
          request(app.getHttpServer())
            .patch(`/organizations/${org.id}/quota`)
            .set(auth(tokens.owner))
            .send({ monthlyExecutionLimit: 7, storageLimitBytes: 100_000 }),
        ),
        ...Array.from({ length: 25 }, () =>
          request(app.getHttpServer()).get(`/organizations/${org.id}/quota`).set(auth(tokens.member)),
        ),
        ...Array.from({ length: 25 }, () =>
          request(app.getHttpServer()).get(`/organizations/${org.id}/usage`).set(auth(tokens.member)),
        ),
      ]);
      expect(results.filter((result) => result.status === 500)).toHaveLength(0);
      expect(results.filter((result) => result.status === 200)).toHaveLength(75);

      const rows = await prisma.organizationQuota.findMany({ where: { organizationId: org.id } });
      expect(rows).toHaveLength(1);
      expect(rows[0].monthlyExecutionLimit).toBe(7);
      expect(rows[0].storageLimitBytes).toBe(BigInt(100_000));

      const usage = await getUsage(tokens.member, org.id);
      expect(usage.executions.limit).toBe(7);
      expect(usage.storage.limitBytes).toBe(100_000);
      expect(usage.storage.usedBytes).toBe(0);
    });

    it('does not fail under concurrent patch and read initialization', async () => {
      const { org, tokens } = await makeTenant();
      const results = await Promise.all([
        request(app.getHttpServer()).patch(`/organizations/${org.id}/quota`).set(auth(tokens.owner)).send({ monthlyExecutionLimit: 7 }),
        ...Array.from({ length: 20 }, () => request(app.getHttpServer()).get(`/organizations/${org.id}/quota`).set(auth(tokens.member))),
      ]);
      expect(results.filter((result) => result.status === 500)).toHaveLength(0);
      const rows = await prisma.organizationQuota.findMany({ where: { organizationId: org.id } });
      expect(rows).toHaveLength(1);
    });
  });

  describe('dashboard authorization', () => {
    it('enforces tenant isolation for usage and quota endpoints', async () => {
      const { org, tokens } = await makeTenant();
      const other = await makeTenant();
      await setQuota(tokens.owner, org.id, { monthlyExecutionLimit: 10, storageLimitBytes: 1000 });

      const usage = await request(app.getHttpServer())
        .get(`/organizations/${org.id}/usage`)
        .set(auth(other.tokens.member));
      expect(usage.status).toBe(403);

      const quota = await request(app.getHttpServer())
        .get(`/organizations/${org.id}/quota`)
        .set(auth(other.tokens.member));
      expect(quota.status).toBe(403);

      const patch = await request(app.getHttpServer())
        .patch(`/organizations/${org.id}/quota`)
        .set(auth(other.tokens.member))
        .send({ monthlyExecutionLimit: 2 });
      expect(patch.status).toBe(403);

      const memberPatch = await request(app.getHttpServer())
        .patch(`/organizations/${org.id}/quota`)
        .set(auth(tokens.member))
        .send({ monthlyExecutionLimit: 2 });
      expect(memberPatch.status).toBe(403);

      const otherUsage = await request(app.getHttpServer())
        .get(`/organizations/${other.org.id}/usage`)
        .set(auth(other.tokens.member));
      expect(otherUsage.status).toBe(200);
    });
  });
});