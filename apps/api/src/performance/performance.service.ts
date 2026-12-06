import { Injectable, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { TenantAuthorizationService } from '../tenant/tenant-authorization.service';

@Injectable()
export class PerformanceService {
  constructor(private prisma: PrismaService, private tenant: TenantAuthorizationService) {}

  async createRequirement(projectId: string, userId: string, data: any) {
    await this.tenant.authorizeProject(userId, projectId);
    return this.prisma.performanceRequirement.create({ data: { projectId, ...data } });
  }
  async listRequirements(projectId: string, userId: string) {
    await this.tenant.authorizeProject(userId, projectId);
    return this.prisma.performanceRequirement.findMany({ where: { projectId } });
  }
  async createWorkload(projectId: string, userId: string, data: any) {
    await this.tenant.authorizeProject(userId, projectId);
    return this.prisma.workloadProfile.create({ data: { projectId, ...data } });
  }
  async listWorkloads(projectId: string, userId: string) {
    await this.tenant.authorizeProject(userId, projectId);
    return this.prisma.workloadProfile.findMany({ where: { projectId } });
  }
  async createScenario(projectId: string, userId: string, data: any) {
    await this.tenant.authorizeProject(userId, projectId);
    return this.prisma.testScenario.create({ data: { projectId, ...data } });
  }
  async listScenarios(projectId: string, userId: string) {
    await this.tenant.authorizeProject(userId, projectId);
    return this.prisma.testScenario.findMany({ where: { projectId } });
  }
  async createStrategy(projectId: string, userId: string, data: any) {
    await this.tenant.authorizeProject(userId, projectId);
    return this.prisma.testStrategy.create({ data: { projectId, ...data } });
  }
  async listStrategies(projectId: string, userId: string) {
    await this.tenant.authorizeProject(userId, projectId);
    return this.prisma.testStrategy.findMany({ where: { projectId } });
  }
}
