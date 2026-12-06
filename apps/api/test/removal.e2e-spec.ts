import request from 'supertest';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import * as argon2 from 'argon2';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

describe('RBAC member-removal (e2e)', () => {
  let app: INestApplication;
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
  const prisma = new PrismaClient({ adapter });

  beforeAll(async () => {
    await prisma.user.deleteMany();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => { await app.close(); await prisma.$disconnect(); });

  const uid = () => Math.random().toString(36).slice(2, 10);

  async function setupOrg() {
    const owner = await prisma.user.create({ data: { email: `owner-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const admin = await prisma.user.create({ data: { email: `admin-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const member = await prisma.user.create({ data: { email: `member-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const org = await prisma.organization.create({ data: { name: 'Org', slug: `org-${uid()}` } });
    await prisma.membership.create({ data: { userId: owner.id, organizationId: org.id, role: 'OWNER' } });
    await prisma.membership.create({ data: { userId: admin.id, organizationId: org.id, role: 'ADMIN' } });
    await prisma.membership.create({ data: { userId: member.id, organizationId: org.id, role: 'MEMBER' } });
    const ownerLogin = await request(app.getHttpServer()).post('/auth/login').send({ email: owner.email, password: 'password123' });
    const adminLogin = await request(app.getHttpServer()).post('/auth/login').send({ email: admin.email, password: 'password123' });
    const memberLogin = await request(app.getHttpServer()).post('/auth/login').send({ email: member.email, password: 'password123' });
    return { owner, admin, member, org, ownerToken: ownerLogin.body.accessToken, adminToken: adminLogin.body.accessToken, memberToken: memberLogin.body.accessToken };
  }

  it('owner can remove regular member', async () => {
    const { member, org, ownerToken } = await setupOrg();
    const res = await request(app.getHttpServer()).delete(`/organizations/${org.id}/members/${member.id}`).set('Authorization', `Bearer ${ownerToken}`);
    expect([200, 201, 204]).toContain(res.status);
    const m = await prisma.membership.findUnique({ where: { userId_organizationId: { userId: member.id, organizationId: org.id } } });
    expect(m).toBeNull();
  });

  it('admin can remove regular member', async () => {
    const { member, org, adminToken } = await setupOrg();
    const res = await request(app.getHttpServer()).delete(`/organizations/${org.id}/members/${member.id}`).set('Authorization', `Bearer ${adminToken}`);
    expect([200, 201, 204]).toContain(res.status);
    const m = await prisma.membership.findUnique({ where: { userId_organizationId: { userId: member.id, organizationId: org.id } } });
    expect(m).toBeNull();
  });

  it('member cannot remove member', async () => {
    const { admin, org, memberToken } = await setupOrg();
    const res = await request(app.getHttpServer()).delete(`/organizations/${org.id}/members/${admin.id}`).set('Authorization', `Bearer ${memberToken}`);
    expect(res.status).toBe(403);
    const m = await prisma.membership.findUnique({ where: { userId_organizationId: { userId: admin.id, organizationId: org.id } } });
    expect(m).not.toBeNull();
  });

  it('non-member cannot remove member', async () => {
    const { member, org } = await setupOrg();
    const reg = await request(app.getHttpServer()).post('/auth/register').send({ email: `nm-${uid()}@test.com`, password: 'password123' });
    const token = reg.body.accessToken;
    const res = await request(app.getHttpServer()).delete(`/organizations/${org.id}/members/${member.id}`).set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it('unauthenticated removal rejected', async () => {
    const res = await request(app.getHttpServer()).delete('/organizations/x/members/y');
    expect(res.status).toBe(401);
  });

  it('cannot remove owner', async () => {
    const { owner, org, adminToken } = await setupOrg();
    const res = await request(app.getHttpServer()).delete(`/organizations/${org.id}/members/${owner.id}`).set('Authorization', `Bearer ${adminToken}`);
    expect(res.status).toBe(403);
    const m = await prisma.membership.findUnique({ where: { userId_organizationId: { userId: owner.id, organizationId: org.id } } });
    expect(m).not.toBeNull();
  });
});
