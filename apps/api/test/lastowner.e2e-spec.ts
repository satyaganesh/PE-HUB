import request from 'supertest';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import * as argon2 from 'argon2';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

describe('Last-owner concurrency (e2e)', () => {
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

  async function setupTwoOwners() {
    const o1 = await prisma.user.create({ data: { email: `o1-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const o2 = await prisma.user.create({ data: { email: `o2-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const org = await prisma.organization.create({ data: { name: 'Org', slug: `org-${uid()}` } });
    await prisma.membership.create({ data: { userId: o1.id, organizationId: org.id, role: 'OWNER' } });
    await prisma.membership.create({ data: { userId: o2.id, organizationId: org.id, role: 'OWNER' } });
    const l1 = await request(app.getHttpServer()).post('/auth/login').send({ email: o1.email, password: 'password123' });
    const l2 = await request(app.getHttpServer()).post('/auth/login').send({ email: o2.email, password: 'password123' });
    return { o1, o2, org, t1: l1.body.accessToken, t2: l2.body.accessToken };
  }

  it('concurrent self-removal keeps at least one owner', async () => {
    const { o1, o2, org, t1, t2 } = await setupTwoOwners();
    await Promise.all([
      request(app.getHttpServer()).delete(`/organizations/${org.id}/members/${o1.id}`).set('Authorization', `Bearer ${t1}`),
      request(app.getHttpServer()).delete(`/organizations/${org.id}/members/${o2.id}`).set('Authorization', `Bearer ${t2}`),
    ]);
    const owners = await prisma.membership.count({ where: { organizationId: org.id, role: 'OWNER' } });
    expect(owners).toBeGreaterThanOrEqual(1);
  });

  it('concurrent self-demotion keeps at least one owner', async () => {
    const { o1, o2, org, t1, t2 } = await setupTwoOwners();
    await Promise.all([
      request(app.getHttpServer()).patch(`/organizations/${org.id}/members/${o1.id}`).set('Authorization', `Bearer ${t1}`).send({ role: 'MEMBER' }),
      request(app.getHttpServer()).patch(`/organizations/${org.id}/members/${o2.id}`).set('Authorization', `Bearer ${t2}`).send({ role: 'MEMBER' }),
    ]);
    const owners = await prisma.membership.count({ where: { organizationId: org.id, role: 'OWNER' } });
    expect(owners).toBeGreaterThanOrEqual(1);
  });

  it('concurrent removal and demotion keeps at least one owner', async () => {
    const { o1, o2, org, t1, t2 } = await setupTwoOwners();
    await Promise.all([
      request(app.getHttpServer()).delete(`/organizations/${org.id}/members/${o1.id}`).set('Authorization', `Bearer ${t1}`),
      request(app.getHttpServer()).patch(`/organizations/${org.id}/members/${o2.id}`).set('Authorization', `Bearer ${t2}`).send({ role: 'MEMBER' }),
    ]);
    const owners = await prisma.membership.count({ where: { organizationId: org.id, role: 'OWNER' } });
    expect(owners).toBeGreaterThanOrEqual(1);
  });

  it('two concurrent owner removals keeps at least one owner', async () => {
    const { o1, o2, org, t1, t2 } = await setupTwoOwners();
    await Promise.all([
      request(app.getHttpServer()).delete(`/organizations/${org.id}/members/${o1.id}`).set('Authorization', `Bearer ${t1}`),
      request(app.getHttpServer()).delete(`/organizations/${org.id}/members/${o2.id}`).set('Authorization', `Bearer ${t2}`),
    ]);
    const owners = await prisma.membership.count({ where: { organizationId: org.id, role: 'OWNER' } });
    expect(owners).toBeGreaterThanOrEqual(1);
  });
});
