import { Injectable, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class HarService {
  constructor(private prisma: PrismaService) {}

  parseAndStore(orgId: string, projectId: string, har: any) {
    if (!har || !Array.isArray(har.log?.entries)) throw new BadRequestException('Invalid HAR');
    const entries = har.log.entries.slice(0, 5000);
    const txs = entries.map((e: any, i: number) => ({
      method: e.request?.method ?? 'GET',
      url: e.request?.url ?? '',
      statusCode: e.response?.status,
      name: `tx_${i + 1}`,
    }));
    return { count: txs.length, transactions: txs };
  }

  async createUpload(orgId: string, projectId: string, status = 'uploaded') {
    return this.prisma.harUpload.create({ data: { organizationId: orgId, projectId, status } });
  }
}
