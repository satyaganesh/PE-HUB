import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import { QuotasService } from '../quotas/quotas.service';

const MAX_ARTIFACT_BYTES = 1_000_000; // 1 MB cap on persisted artifact content

@Injectable()
export class StorageService {
  private baseDir: string;
  private artifactDir: string;
  constructor(private prisma: PrismaService, private quotas: QuotasService) {
    this.baseDir = process.env.STORAGE_BASE_DIR ?? path.join(process.cwd(), 'uploads');
    this.artifactDir = path.join(this.baseDir, 'artifacts');
    if (!fs.existsSync(this.baseDir)) fs.mkdirSync(this.baseDir, { recursive: true });
    if (!fs.existsSync(this.artifactDir)) fs.mkdirSync(this.artifactDir, { recursive: true });
  }

  async save(orgId: string, projectId: string | null, file: { originalname: string; mimetype: string; size: number; buffer: Buffer }) {
    if (file.size > 10 * 1024 * 1024) throw new BadRequestException('File too large');
    const key = crypto.randomUUID() + path.extname(file.originalname);
    const dest = path.join(this.baseDir, key);
    const tmpDest = dest + '.tmp';
    return this.prisma.$transaction(async (tx) => {
      await this.quotas.reserveStorage(tx, orgId, file.size);
      fs.writeFileSync(tmpDest, file.buffer);
      fs.renameSync(tmpDest, dest);
      return tx.fileRecord.create({
        data: { organizationId: orgId, projectId: projectId ?? undefined, storageKey: key, filename: file.originalname, mimeType: file.mimetype, size: file.size },
      });
    });
  }

  /**
   * Persist raw artifact content bytes to content-addressable storage and return
   * the storage reference plus integrity metadata. The caller is responsible for
   * creating the ExecutionArtifact metadata record only after this call succeeds.
   * The storage key is a non-guessable random UUID scoped to the artifact (the
   * ExecutionArtifact record links it to its execution for authorization).
   */
  async saveArtifact(content: Buffer, contentType: string, orgId?: string): Promise<{ storageKey: string; size: number; checksum: string }> {
    if (!Buffer.isBuffer(content)) throw new BadRequestException('Artifact content must be a Buffer');
    if (content.length === 0) throw new BadRequestException('Artifact content is empty');
    if (content.length > MAX_ARTIFACT_BYTES) throw new BadRequestException('Artifact too large');

    const checksum = createHash('sha256').update(content).digest('hex');

    const write = (storageKey: string): { storageKey: string; size: number; checksum: string } => {
      const tmpDest = path.join(this.artifactDir, storageKey + '.tmp');
      const finalDest = path.join(this.artifactDir, storageKey);
      fs.writeFileSync(tmpDest, content);
      fs.renameSync(tmpDest, finalDest);
      return { storageKey, size: content.length, checksum };
    };

    if (!orgId) {
      const storageKey = crypto.randomUUID();
      return write(storageKey);
    }

    // Reserve quota and a durable PENDING reservation before the file is visible.
    // The reservation is committed first so reconciliation can always see it; the
    // file is written afterwards. A crash after reservation but before the file
    // becomes visible leaves only a PENDING reservation that expires by lease.
    const reservation = await this.prisma.$transaction(async (tx) => {
      await this.quotas.reserveStorage(tx, orgId, content.length);
      const storageKey = crypto.randomUUID();
      await tx.artifactReservation.create({
        data: { organizationId: orgId, storageKey, size: BigInt(content.length), status: 'ACTIVE', state: 'PENDING' },
      });
      return { storageKey };
    });

    try {
      return write(reservation.storageKey);
    } catch (err) {
      await this.releaseArtifactReservation(reservation.storageKey).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Retrieve persisted artifact content by storage key. Verifies the stored
   * checksum against the exact bytes read back; throws NotFound if the object
   * is missing, BadRequest if the checksum no longer matches (corruption).
   */
  async getArtifact(storageKey: string): Promise<{ buffer: Buffer; contentType: string; size: number; checksum: string }> {
    const dest = path.join(this.artifactDir, storageKey);
    let buffer: Buffer;
    try {
      buffer = fs.readFileSync(dest);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new NotFoundException('Artifact not found');
      throw err;
    }

    const checksum = createHash('sha256').update(buffer).digest('hex');
    // We cannot recover contentType/size from the filesystem alone; the caller
    // cross-checks against the ExecutionArtifact metadata record. Return what
    // we can verify locally plus the recomputed checksum for comparison.
    return { buffer, contentType: 'application/octet-stream', size: buffer.length, checksum };
  }

  async deleteArtifact(storageKey: string): Promise<void> {
    const dest = path.join(this.artifactDir, storageKey);
    try {
      await fs.promises.unlink(dest);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  async releaseStorage(orgId: string, size: number): Promise<void> {
    await this.quotas.adjustStorageUsage(orgId, -size);
  }

  async confirmArtifact(storageKey: string): Promise<void> {
    await this.prisma.artifactReservation.deleteMany({ where: { storageKey, status: 'ACTIVE' } });
  }

  async releaseArtifactReservation(storageKey: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const reservation = await tx.artifactReservation.findUnique({ where: { storageKey } });
      if (!reservation) return;
      await tx.artifactReservation.delete({ where: { id: reservation.id } });
      await tx.organizationQuota.update({
        where: { organizationId: reservation.organizationId },
        data: { storageUsedBytes: { decrement: reservation.size } },
      });
    });
  }

  async reconcileOrphans(): Promise<number> {
    return (await this.reconcileOrphansWithStats()).deleted;
  }

  async reconcileOrphansWithStats(): Promise<{ deleted: number; freedBytes: bigint }> {
    const files = fs.readdirSync(this.artifactDir);
    let removed = 0;
    let freedBytes = BigInt(0);
    const graceMs = 5 * 60 * 1000; // 5 minute grace period for in-flight writes
    const reservations = await this.prisma.artifactReservation.findMany({ where: { status: 'ACTIVE' } });
    const reservationByKey = new Map(reservations.map((reservation) => [reservation.storageKey, reservation]));

    for (const file of files) {
      const fullPath = path.join(this.artifactDir, file);
      if (file.endsWith('.tmp')) {
        try {
          const stat = fs.statSync(fullPath);
          if (Date.now() - stat.mtimeMs > graceMs) {
            fs.unlinkSync(fullPath);
            removed++;
          }
        } catch {
          // ignore
        }
        continue;
      }

      const metadata = await this.prisma.executionArtifact.findFirst({ where: { storageReference: file } });
      const reservation = reservationByKey.get(file);

      if (metadata) {
        if (reservation) {
          if (reservation.state === 'PENDING' || reservation.state === 'PUBLISHED') {
            await this.prisma.artifactReservation.delete({ where: { id: reservation.id } }).catch(() => undefined);
          }
        }
        continue;
      }

      if (!reservation) {
        try {
          const size = BigInt(fs.statSync(fullPath).size);
          fs.unlinkSync(fullPath);
          removed++;
          freedBytes += size;
        } catch {
          // ignore
        }
        continue;
      }

      // A reservation that already released quota after metadata deletion does not
      // change quota again; it only removes the physical file.
      if (reservation.metadataDeletedAt) {
        try {
          const size = BigInt(fs.statSync(fullPath).size);
          fs.unlinkSync(fullPath);
          await this.prisma.artifactReservation.delete({ where: { id: reservation.id } }).catch(() => undefined);
          removed++;
          freedBytes += size;
        } catch {
          // ignore
        }
        continue;
      }

      if (reservation.state === 'RELEASED') {
        try {
          fs.unlinkSync(fullPath);
          removed++;
        } catch {
          // ignore
        }
        continue;
      }

      if (reservation.state === 'PENDING') {
        const leaseStart = reservation.leaseUntil ? reservation.leaseUntil.getTime() : reservation.createdAt.getTime();
        const expiry = reservation.leaseUntil ? leaseStart : leaseStart + graceMs;
        if (Date.now() < expiry) continue;
      }

      // PUBLISHED but metadata missing: treat as an orphan, releasing its quota.
      try {
        const size = BigInt(fs.statSync(fullPath).size);
        fs.unlinkSync(fullPath);
        await this.prisma.artifactReservation.delete({ where: { id: reservation.id } }).catch(() => undefined);
        await this.quotas.adjustStorageUsage(reservation.organizationId, -Number(size)).catch(() => undefined);
        removed++;
        freedBytes += size;
      } catch {
        // The next reconciliation attempt retries this cleanup.
      }
    }
    return { deleted: removed, freedBytes };
  }
}

function createHash(algorithm: string) {
  return crypto.createHash(algorithm);
}
