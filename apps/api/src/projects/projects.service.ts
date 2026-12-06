import { Injectable, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class ProjectsService {
  constructor(private prisma: PrismaService) {}

  async list(orgId: string, userId: string) {
    const m = await this.prisma.membership.findUnique({ where: { userId_organizationId: { userId, organizationId: orgId } } });
    if (!m) throw new ForbiddenException();
    return this.prisma.project.findMany({ where: { organizationId: orgId } });
  }

  async create(orgId: string, userId: string, data: { name: string; description?: string }) {
    const m = await this.prisma.membership.findUnique({ where: { userId_organizationId: { userId, organizationId: orgId } } });
    if (!m) throw new ForbiddenException();
    return this.prisma.project.create({ data: { organizationId: orgId, name: data.name, description: data.description, ownerId: userId } });
  }

  async get(orgId: string, projectId: string, userId: string) {
    const m = await this.prisma.membership.findUnique({ where: { userId_organizationId: { userId, organizationId: orgId } } });
    if (!m) throw new ForbiddenException();
    const p = await this.prisma.project.findFirst({ where: { id: projectId, organizationId: orgId } });
    if (!p) throw new ForbiddenException();
    return p;
  }
}
