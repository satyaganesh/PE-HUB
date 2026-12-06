import request from 'supertest';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import * as argon2 from 'argon2';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

describe('RBAC role-update (e2e)', () => {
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

  it('owner can update member role to admin', async () => {
    const { member, org, ownerToken } = await setupOrg();
    const res = await request(app.getHttpServer()).patch(`/organizations/${org.id}/members/${member.id}`).set('Authorization', `Bearer ${ownerToken}`).send({ role: 'ADMIN' });
    expect([200, 201]).toContain(res.status);
    const m = await prisma.membership.findUnique({ where: { userId_organizationId: { userId: member.id, organizationId: org.id } } });
    expect(m?.role).toBe('ADMIN');
  });

  it('admin cannot update member role', async () => {
    const { member, org, adminToken } = await setupOrg();
    const res = await request(app.getHttpServer()).patch(`/organizations/${org.id}/members/${member.id}`).set('Authorization', `Bearer ${adminToken}`).send({ role: 'ADMIN' });
    expect(res.status).toBe(403);
    const m = await prisma.membership.findUnique({ where: { userId_organizationId: { userId: member.id, organizationId: org.id } } });
    expect(m?.role).toBe('MEMBER');
  });

  it('member cannot update member role', async () => {
    const { member, org, memberToken } = await setupOrg();
    const res = await request(app.getHttpServer()).patch(`/organizations/${org.id}/members/${member.id}`).set('Authorization', `Bearer ${memberToken}`).send({ role: 'OWNER' });
    expect(res.status).toBe(403);
  });

  it('invalid role rejected', async () => {
    const { member, org, ownerToken } = await setupOrg();
    const res = await request(app.getHttpServer()).patch(`/organizations/${org.id}/members/${member.id}`).set('Authorization', `Bearer ${ownerToken}`).send({ role: 'SUPERADMIN' });
    expect(res.status).toBe(400);
  });

  it('unauthenticated role update rejected', async () => {
    const res = await request(app.getHttpServer()).patch('/organizations/x/members/y').send({ role: 'ADMIN' });
    expect(res.status).toBe(401);
  });

  it('member cannot promote self to owner', async () => {
    const { member, org, memberToken } = await setupOrg();
    const res = await request(app.getHttpServer()).patch(`/organizations/${org.id}/members/${member.id}`).set('Authorization', `Bearer ${memberToken}`).send({ role: 'OWNER' });
    expect(res.status).toBe(403);
    const m = await prisma.membership.findUnique({ where: { userId_organizationId: { userId: member.id, organizationId: org.id } } });
    expect(m?.role).toBe('MEMBER');
  });

  it('member cannot promote another to owner', async () => {
    const { member, admin, org, memberToken } = await setupOrg();
    const res = await request(app.getHttpServer()).patch(`/organizations/${org.id}/members/${admin.id}`).set('Authorization', `Bearer ${memberToken}`).send({ role: 'OWNER' });
    expect(res.status).toBe(403);
    const m = await prisma.membership.findUnique({ where: { userId_organizationId: { userId: admin.id, organizationId: org.id } } });
    expect(m?.role).toBe('ADMIN');
  });

  it('admin cannot promote self to owner', async () => {
    const { admin, org, adminToken } = await setupOrg();
    const res = await request(app.getHttpServer()).patch(`/organizations/${org.id}/members/${admin.id}`).set('Authorization', `Bearer ${adminToken}`).send({ role: 'OWNER' });
    expect(res.status).toBe(403);
  });

  it('admin cannot promote another to owner', async () => {
    const { member, org, adminToken } = await setupOrg();
    const res = await request(app.getHttpServer()).patch(`/organizations/${org.id}/members/${member.id}`).set('Authorization', `Bearer ${adminToken}`).send({ role: 'OWNER' });
    expect(res.status).toBe(403);
    const m = await prisma.membership.findUnique({ where: { userId_organizationId: { userId: member.id, organizationId: org.id } } });
    expect(m?.role).toBe('MEMBER');
  });

  it('client-supplied role cannot bypass backend', async () => {
    const { member, org } = await setupOrg();
    const res = await request(app.getHttpServer()).patch(`/organizations/${org.id}/members/${member.id}`).send({ role: 'OWNER' });
    expect(res.status).toBe(401);
  });
});
