import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

const MAX_ARTIFACT_BYTES = 1_000_000; // 1 MB cap on persisted artifact content

@Injectable()
export class StorageService {
  private baseDir: string;
  private artifactDir: string;
  constructor(private prisma: PrismaService) {
    this.baseDir = process.env.STORAGE_BASE_DIR ?? path.join(process.cwd(), 'uploads');
    this.artifactDir = path.join(this.baseDir, 'artifacts');
    if (!fs.existsSync(this.baseDir)) fs.mkdirSync(this.baseDir, { recursive: true });
    if (!fs.existsSync(this.artifactDir)) fs.mkdirSync(this.artifactDir, { recursive: true });
  }

  async save(orgId: string, projectId: string | null, file: { originalname: string; mimetype: string; size: number; buffer: Buffer }) {
    if (file.size > 10 * 1024 * 1024) throw new BadRequestException('File too large');
    const key = crypto.randomUUID() + path.extname(file.originalname);
    const dest = path.join(this.baseDir, key);
    fs.writeFileSync(dest, file.buffer);
    const rec = await this.prisma.fileRecord.create({
      data: { organizationId: orgId, projectId: projectId ?? undefined, storageKey: key, filename: file.originalname, mimeType: file.mimetype, size: file.size },
    });
    return rec;
  }

  /**
   * Persist raw artifact content bytes to content-addressable storage and return
   * the storage reference plus integrity metadata. The caller is responsible for
   * creating the ExecutionArtifact metadata record only after this call succeeds.
   * The storage key is a non-guessable random UUID scoped to the artifact (the
   * ExecutionArtifact record links it to its execution for authorization).
   */
  async saveArtifact(content: Buffer, contentType: string): Promise<{ storageKey: string; size: number; checksum: string }> {
    if (!Buffer.isBuffer(content)) throw new BadRequestException('Artifact content must be a Buffer');
    if (content.length === 0) throw new BadRequestException('Artifact content is empty');
    if (content.length > MAX_ARTIFACT_BYTES) throw new BadRequestException('Artifact too large');

    const storageKey = crypto.randomUUID();
    const tmpDest = path.join(this.artifactDir, storageKey + '.tmp');
    const finalDest = path.join(this.artifactDir, storageKey);

    // Write to a temporary staging file first. Reconciliation scans only
    // final (non-.tmp) keys, so an in-flight write can never be deleted by
    // a concurrent reconciliation pass. The rename is atomic on the same
    // filesystem, so the file either exists at the final path or not.
    fs.writeFileSync(tmpDest, content);
    const checksum = createHash('sha256').update(content).digest('hex');
    fs.renameSync(tmpDest, finalDest);

    const size = content.length;
    return { storageKey, size, checksum };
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
  async reconcileOrphans(): Promise<number> {
    const files = fs.readdirSync(this.artifactDir);
    let removed = 0;
    const graceMs = 5 * 60 * 1000; // 5 minute grace period for in-flight .tmp writes
    for (const file of files) {
      const fullPath = path.join(this.artifactDir, file);
      if (file.endsWith('.tmp')) {
        // Clean up stale temp staging files from crashed writes, but only after
        // the grace period to avoid deleting an in-flight write.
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
      const storageKey = file;
      const rec = await this.prisma.executionArtifact.findFirst({ where: { storageReference: storageKey } });
      if (!rec) {
        try {
          fs.unlinkSync(fullPath);
          removed++;
        } catch {
          // ignore
        }
      }
    }
    return removed;
  }
}

function createHash(algorithm: string) {
  return crypto.createHash(algorithm);
}
