import request from 'supertest';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import * as argon2 from 'argon2';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

describe('Performance tenant isolation (e2e)', () => {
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

  async function setup() {
    const uA = await prisma.user.create({ data: { email: `pa-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const uB = await prisma.user.create({ data: { email: `pb-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const orgA = await prisma.organization.create({ data: { name: 'OrgA', slug: `orga-${uid()}` } });
    const orgB = await prisma.organization.create({ data: { name: 'OrgB', slug: `orgb-${uid()}` } });
    await prisma.membership.create({ data: { userId: uA.id, organizationId: orgA.id, role: 'MEMBER' } });
    await prisma.membership.create({ data: { userId: uB.id, organizationId: orgB.id, role: 'MEMBER' } });
    const projA = await prisma.project.create({ data: { organizationId: orgA.id, name: 'ProjA' } });
    const projB = await prisma.project.create({ data: { organizationId: orgB.id, name: 'ProjB' } });
    const lA = await request(app.getHttpServer()).post('/auth/login').send({ email: uA.email, password: 'password123' });
    const lB = await request(app.getHttpServer()).post('/auth/login').send({ email: uB.email, password: 'password123' });
    return { projA, projB, tA: lA.body.accessToken, tB: lB.body.accessToken };
  }

  it('User A can list own requirements', async () => {
    const { projA, tA } = await setup();
    await prisma.performanceRequirement.create({ data: { projectId: projA.id, name: 'R', metric: 'rt', targetValue: 100, unit: 'ms' } });
    const res = await request(app.getHttpServer()).get(`/projects/${projA.id}/performance/requirements`).set('Authorization', `Bearer ${tA}`);
    expect([200, 201]).toContain(res.status);
  });

  it('User A cannot list other tenant requirements', async () => {
    const { projB, tA } = await setup();
    const res = await request(app.getHttpServer()).get(`/projects/${projB.id}/performance/requirements`).set('Authorization', `Bearer ${tA}`);
    expect(res.status).toBe(403);
  });

  it('User A cannot create requirement in other tenant', async () => {
    const { projB, tA } = await setup();
    const res = await request(app.getHttpServer()).post(`/projects/${projB.id}/performance/requirements`).set('Authorization', `Bearer ${tA}`).send({ name: 'X', metric: 'rt', targetValue: 1, unit: 'ms' });
    expect(res.status).toBe(403);
  });

  it('Unauthenticated performance request returns 401', async () => {
    const res = await request(app.getHttpServer()).get('/projects/x/performance/requirements');
    expect(res.status).toBe(401);
  });
});
