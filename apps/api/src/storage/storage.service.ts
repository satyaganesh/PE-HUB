import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

@Injectable()
export class StorageService {
  private baseDir = path.join(process.cwd(), 'uploads');
  constructor(private prisma: PrismaService) {
    if (!fs.existsSync(this.baseDir)) fs.mkdirSync(this.baseDir, { recursive: true });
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
}
