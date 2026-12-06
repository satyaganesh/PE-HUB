import { Injectable, ForbiddenException, BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class OrganizationsService {
  constructor(private prisma: PrismaService) {}

  async listForUser(userId: string) {
    const memberships = await this.prisma.membership.findMany({
      where: { userId },
      include: { organization: true },
    });
    return memberships.map((m) => ({ ...m.organization, role: m.role }));
  }

  async create(userId: string, name: string) {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') + '-' + Date.now();
    const org = await this.prisma.organization.create({ data: { name, slug } });
    await this.prisma.membership.create({ data: { userId, organizationId: org.id, role: 'OWNER' } });
    return org;
  }

  async get(orgId: string, userId: string) {
    const m = await this.prisma.membership.findUnique({ where: { userId_organizationId: { userId, organizationId: orgId } } });
    if (!m) throw new ForbiddenException('Not a member');
    return this.prisma.organization.findUnique({ where: { id: orgId } });
  }

  async update(orgId: string, userId: string, data: { name?: string }) {
    const m = await this.prisma.membership.findUnique({ where: { userId_organizationId: { userId, organizationId: orgId } } });
    if (!m || (m.role !== 'OWNER' && m.role !== 'ADMIN')) throw new ForbiddenException('Insufficient permissions');
    return this.prisma.organization.update({ where: { id: orgId }, data });
  }

  async listMembers(orgId: string, userId: string) {
    const m = await this.prisma.membership.findUnique({ where: { userId_organizationId: { userId, organizationId: orgId } } });
    if (!m) throw new ForbiddenException('Not a member');
    return this.prisma.membership.findMany({ where: { organizationId: orgId }, include: { user: { select: { id: true, email: true, name: true } } } });
  }

  async updateMemberRole(orgId: string, actorId: string, targetUserId: string, role: any) {
    const allowed = ['OWNER', 'ADMIN', 'MEMBER', 'VIEWER'];
    if (!allowed.includes(role)) throw new BadRequestException('Invalid role');
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${orgId} FOR UPDATE`;
      const actor = await tx.membership.findUnique({ where: { userId_organizationId: { userId: actorId, organizationId: orgId } } });
      if (!actor || actor.role !== 'OWNER') throw new ForbiddenException('Only owner can change roles');
      if (targetUserId === actorId) throw new ForbiddenException('Cannot change own role');
      const target = await tx.membership.findUnique({ where: { userId_organizationId: { userId: targetUserId, organizationId: orgId } } });
      if (!target) throw new NotFoundException('Membership not found');
      if (target.role === 'OWNER' && role !== 'OWNER') {
        const ownerCount = await tx.membership.count({ where: { organizationId: orgId, role: 'OWNER' } });
        if (ownerCount <= 1) throw new ForbiddenException('Cannot remove last owner');
      }
      return tx.membership.update({ where: { userId_organizationId: { userId: targetUserId, organizationId: orgId } }, data: { role } });
    });
  }

  async removeMember(orgId: string, actorId: string, targetUserId: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${orgId} FOR UPDATE`;
      const actor = await tx.membership.findUnique({ where: { userId_organizationId: { userId: actorId, organizationId: orgId } } });
      if (!actor || (actor.role !== 'OWNER' && actor.role !== 'ADMIN')) throw new ForbiddenException('Insufficient permissions');
      const target = await tx.membership.findUnique({ where: { userId_organizationId: { userId: targetUserId, organizationId: orgId } } });
      if (!target) throw new NotFoundException('Membership not found');
      if (target.role === 'OWNER') throw new ForbiddenException('Cannot remove owner');
      await tx.membership.delete({ where: { userId_organizationId: { userId: targetUserId, organizationId: orgId } } });
      return { success: true };
    });
  }
}
