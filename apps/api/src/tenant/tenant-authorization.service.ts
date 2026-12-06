import { Injectable, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class TenantAuthorizationService {
  constructor(private prisma: PrismaService) {}

  async authorizeOrganization(userId: string, orgId: string) {
    const org = await this.prisma.organization.findUnique({ where: { id: orgId } });
    if (!org) throw new NotFoundException('Organization not found');
    const membership = await this.prisma.membership.findUnique({ where: { userId_organizationId: { userId, organizationId: orgId } } });
    if (!membership) throw new ForbiddenException('Not a member');
    return { organization: org, membership };
  }

  async authorizeProject(userId: string, projectId: string) {
    const project = await this.prisma.project.findUnique({ where: { id: projectId } });
    if (!project) throw new NotFoundException('Project not found');
    const membership = await this.prisma.membership.findUnique({ where: { userId_organizationId: { userId, organizationId: project.organizationId } } });
    if (!membership) throw new ForbiddenException('Not a member');
    const organization = await this.prisma.organization.findUnique({ where: { id: project.organizationId } });
    return { project, organization, membership };
  }
}
