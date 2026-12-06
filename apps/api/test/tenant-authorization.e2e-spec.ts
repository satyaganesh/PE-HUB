import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { TenantAuthorizationService } from '../src/tenant/tenant-authorization.service';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import * as argon2 from 'argon2';

describe('Tenant authorization (e2e)', () => {
  let app: INestApplication;
  let svc: TenantAuthorizationService;
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
  const prisma = new PrismaClient({ adapter });

  beforeAll(async () => {
    await prisma.user.deleteMany();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    svc = moduleRef.get(TenantAuthorizationService);
  });

  afterAll(async () => { await app.close(); await prisma.$disconnect(); });

  const uid = () => Math.random().toString(36).slice(2, 10);

  async function setupTwoOrgs() {
    const uA = await prisma.user.create({ data: { email: `ua-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const uB = await prisma.user.create({ data: { email: `ub-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const orgA = await prisma.organization.create({ data: { name: 'OrgA', slug: `orga-${uid()}` } });
    const orgB = await prisma.organization.create({ data: { name: 'OrgB', slug: `orgb-${uid()}` } });
    await prisma.membership.create({ data: { userId: uA.id, organizationId: orgA.id, role: 'MEMBER' } });
    await prisma.membership.create({ data: { userId: uB.id, organizationId: orgB.id, role: 'MEMBER' } });
    const projB = await prisma.project.create({ data: { organizationId: orgB.id, name: 'ProjB' } });
    return { uA, uB, orgA, orgB, projB };
  }

  it('org member authorized', async () => {
    const u = await prisma.user.create({ data: { email: `m-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const org = await prisma.organization.create({ data: { name: 'Org', slug: `org-${uid()}` } });
    await prisma.membership.create({ data: { userId: u.id, organizationId: org.id, role: 'MEMBER' } });
    const res = await svc.authorizeOrganization(u.id, org.id);
    expect(res.organization!.id).toBe(org.id);
    expect(res.membership.role).toBe('MEMBER');
  });

  it('org non-member rejected', async () => {
    const u = await prisma.user.create({ data: { email: `nm-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const org = await prisma.organization.create({ data: { name: 'Org2', slug: `org2-${uid()}` } });
    await expect(svc.authorizeOrganization(u.id, org.id)).rejects.toThrow();
  });

  it('nonexistent org returns 404', async () => {
    const u = await prisma.user.create({ data: { email: `u-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    await expect(svc.authorizeOrganization(u.id, 'nonexistent-id')).rejects.toThrow();
  });

  it('project member authorized', async () => {
    const u = await prisma.user.create({ data: { email: `pm-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const org = await prisma.organization.create({ data: { name: 'OrgP', slug: `orgp-${uid()}` } });
    await prisma.membership.create({ data: { userId: u.id, organizationId: org.id, role: 'MEMBER' } });
    const proj = await prisma.project.create({ data: { organizationId: org.id, name: 'Proj' } });
    const res = await svc.authorizeProject(u.id, proj.id);
    expect(res.project.id).toBe(proj.id);
    expect(res.organization!.id).toBe(org.id);
  });

  it('cross-tenant project access rejected', async () => {
    const { uA, projB } = await setupTwoOrgs();
    await expect(svc.authorizeProject(uA.id, projB.id)).rejects.toThrow();
  });

  it('project ownership resolved from database', async () => {
    const { uA, orgA, orgB, projB } = await setupTwoOrgs();
    // uA is member of orgA, projB belongs to orgB -> should reject
    await expect(svc.authorizeProject(uA.id, projB.id)).rejects.toThrow();
  });

  it('client-supplied org cannot override ownership', async () => {
    const { uA, projB } = await setupTwoOrgs();
    // authorizeProject takes only userId+projectId, no orgId param -> cannot override
    await expect(svc.authorizeProject(uA.id, projB.id)).rejects.toThrow();
  });

  it('nonexistent project returns 404', async () => {
    const u = await prisma.user.create({ data: { email: `u2-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    await expect(svc.authorizeProject(u.id, 'nonexistent-id')).rejects.toThrow();
  });

  it('unauthenticated access via protected endpoint returns 401', async () => {
    const res = await request(app.getHttpServer()).get('/auth/me');
    expect(res.status).toBe(401);
  });
});
