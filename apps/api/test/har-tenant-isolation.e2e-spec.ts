import request from 'supertest';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import * as argon2 from 'argon2';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

describe('HAR tenant isolation (e2e)', () => {
  let app: INestApplication;
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
  const prisma = new PrismaClient({ adapter });

  beforeAll(async () => {
    await prisma.user.deleteMany();
    await prisma.harUpload.deleteMany();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => { await app.close(); await prisma.$disconnect(); });

  const uid = () => Math.random().toString(36).slice(2, 10);

  async function setup() {
    const uA = await prisma.user.create({ data: { email: `ha-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const uB = await prisma.user.create({ data: { email: `hb-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const orgA = await prisma.organization.create({ data: { name: 'OrgA', slug: `orga-${uid()}` } });
    const orgB = await prisma.organization.create({ data: { name: 'OrgB', slug: `orgb-${uid()}` } });
    await prisma.membership.create({ data: { userId: uA.id, organizationId: orgA.id, role: 'MEMBER' } });
    await prisma.membership.create({ data: { userId: uB.id, organizationId: orgB.id, role: 'MEMBER' } });
    const projA = await prisma.project.create({ data: { organizationId: orgA.id, name: 'ProjA' } });
    const projB = await prisma.project.create({ data: { organizationId: orgB.id, name: 'ProjB' } });
    const lA = await request(app.getHttpServer()).post('/auth/login').send({ email: uA.email, password: 'password123' });
    const lB = await request(app.getHttpServer()).post('/auth/login').send({ email: uB.email, password: 'password123' });
    return { uA, uB, orgA, orgB, projA, projB, tA: lA.body.accessToken, tB: lB.body.accessToken };
  }

  const sampleHar = {
    log: {
      entries: [
        { request: { method: 'GET', url: 'https://api.example.com/tx1' }, response: { status: 200 } },
        { request: { method: 'POST', url: 'https://api.example.com/tx2' }, response: { status: 201 } },
        { request: { method: 'GET', url: 'https://api.example.com/tx3' }, response: { status: 404 } },
      ],
    },
  };

  describe('POST /har/uploads (create HAR upload)', () => {
    it('User A can create HAR upload in own project', async () => {
      const { projA, orgA, tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/har/uploads')
        .set('Authorization', `Bearer ${tA}`)
        .send({ orgId: orgA.id, projectId: projA.id });
      expect([200, 201]).toContain(res.status);
      expect(res.body.organizationId).toBe(orgA.id);
      expect(res.body.projectId).toBe(projA.id);
    });

    it('User A cannot create HAR upload in other tenant project', async () => {
      const { projB, orgB, tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/har/uploads')
        .set('Authorization', `Bearer ${tA}`)
        .send({ orgId: orgB.id, projectId: projB.id });
      expect(res.status).toBe(403);
    });

    it('User A cannot create HAR upload with manipulated orgId (orgId confusion)', async () => {
      const { projA, orgB, tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/har/uploads')
        .set('Authorization', `Bearer ${tA}`)
        .send({ orgId: orgB.id, projectId: projA.id });
      expect(res.status).toBe(403);
    });

    it('User B cannot create HAR upload referencing User A project', async () => {
      const { projA, orgA, tB } = await setup();
      const res = await request(app.getHttpServer())
        .post('/har/uploads')
        .set('Authorization', `Bearer ${tB}`)
        .send({ orgId: orgA.id, projectId: projA.id });
      expect(res.status).toBe(403);
    });

    it('Unauthenticated HAR upload creation returns 401', async () => {
      const res = await request(app.getHttpServer()).post('/har/uploads').send({ orgId: 'x', projectId: 'y' });
      expect(res.status).toBe(401);
    });

    it('Nonexistent project rejected on upload creation', async () => {
      const { tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/har/uploads')
        .set('Authorization', `Bearer ${tA}`)
        .send({ orgId: 'nonexistent-org', projectId: 'nonexistent-id' });
      expect(res.status).toBe(404);
    });

    it('Denied cross-tenant upload creation leaves DB state unchanged', async () => {
      const { projB, orgA, tA } = await setup();
      const before = await prisma.harUpload.count();
      const res = await request(app.getHttpServer())
        .post('/har/uploads')
        .set('Authorization', `Bearer ${tA}`)
        .send({ orgId: orgA.id, projectId: projB.id });
      expect(res.status).toBe(403);
      const after = await prisma.harUpload.count();
      expect(after).toBe(before);
    });
  });

  describe('POST /har/parse (parse HAR contents)', () => {
    it('User A can parse HAR contents in own project', async () => {
      const { projA, orgA, tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/har/parse')
        .set('Authorization', `Bearer ${tA}`)
        .send({ orgId: orgA.id, projectId: projA.id, har: sampleHar });
      expect([200, 201]).toContain(res.status);
      expect(res.body.count).toBe(3);
      expect(res.body.transactions.length).toBe(3);
      expect(res.body.transactions[0].url).toBe('https://api.example.com/tx1');
    });

    it('User A cannot parse HAR contents in other tenant project', async () => {
      const { projB, orgB, tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/har/parse')
        .set('Authorization', `Bearer ${tA}`)
        .send({ orgId: orgB.id, projectId: projB.id, har: sampleHar });
      expect(res.status).toBe(403);
    });

    it('User A cannot parse HAR contents with manipulated orgId (orgId confusion)', async () => {
      const { projA, orgB, tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/har/parse')
        .set('Authorization', `Bearer ${tA}`)
        .send({ orgId: orgB.id, projectId: projA.id, har: sampleHar });
      expect(res.status).toBe(403);
    });

    it('User B cannot parse HAR contents referencing User A project', async () => {
      const { projA, orgA, tB } = await setup();
      const res = await request(app.getHttpServer())
        .post('/har/parse')
        .set('Authorization', `Bearer ${tB}`)
        .send({ orgId: orgA.id, projectId: projA.id, har: sampleHar });
      expect(res.status).toBe(403);
    });

    it('Unauthenticated HAR parse returns 401', async () => {
      const res = await request(app.getHttpServer())
        .post('/har/parse')
        .send({ orgId: 'x', projectId: 'y', har: sampleHar });
      expect(res.status).toBe(401);
    });

    it('Nonexistent project rejected on HAR parse', async () => {
      const { tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/har/parse')
        .set('Authorization', `Bearer ${tA}`)
        .send({ orgId: 'nonexistent-org', projectId: 'nonexistent-id', har: sampleHar });
      expect(res.status).toBe(404);
    });

    it('Cross-tenant project ID rejected on HAR parse (access to HAR contents)', async () => {
      const { projB, orgB, tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/har/parse')
        .set('Authorization', `Bearer ${tA}`)
        .send({ orgId: orgB.id, projectId: projB.id, har: sampleHar });
      expect(res.status).toBe(403);
    });
  });
});
