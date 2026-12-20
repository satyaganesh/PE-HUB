import { Injectable, BadRequestException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { TenantAuthorizationService } from '../tenant/tenant-authorization.service';

@Injectable()
export class HarService {
  constructor(private prisma: PrismaService, private tenant: TenantAuthorizationService) {}

  async parseAndStore(userId: string, orgId: string, projectId: string, har: any) {
    const { project } = await this.tenant.authorizeProject(userId, projectId);
    if (project.organizationId !== orgId) throw new ForbiddenException('Organization does not own project');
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

  async createUpload(userId: string, orgId: string, projectId: string, status = 'uploaded') {
    const { project } = await this.tenant.authorizeProject(userId, projectId);
    if (project.organizationId !== orgId) throw new ForbiddenException('Organization does not own project');
    return this.prisma.harUpload.create({ data: { organizationId: orgId, projectId, status } });
  }
}
