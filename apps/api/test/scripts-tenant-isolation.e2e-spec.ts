import request from 'supertest';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import * as argon2 from 'argon2';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

describe('Scripts tenant isolation (e2e)', () => {
  let app: INestApplication;
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
  const prisma = new PrismaClient({ adapter });

  beforeAll(async () => {
    await prisma.user.deleteMany();
    await prisma.testScript.deleteMany();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => { await app.close(); await prisma.$disconnect(); });

  const uid = () => Math.random().toString(36).slice(2, 10);

  async function setup() {
    const uA = await prisma.user.create({ data: { email: `sa-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const uB = await prisma.user.create({ data: { email: `sb-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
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

  const sampleTx = [{ method: 'GET', url: 'https://api.example.com/tx1' }, { method: 'POST', url: 'https://api.example.com/tx2' }];

  describe('POST /scripts/save (create TestScript)', () => {
    it('User A can save script in own project', async () => {
      const { projA, orgA, tA } = await setup();
      const before = await prisma.testScript.count();
      const res = await request(app.getHttpServer())
        .post('/scripts/save')
        .set('Authorization', `Bearer ${tA}`)
        .send({ projectId: projA.id, name: 'Script A', content: 'export default function(){}' });
      expect([200, 201]).toContain(res.status);
      expect(res.body.projectId).toBe(projA.id);
      expect(res.body.name).toBe('Script A');
      expect(res.body.content).toBe('export default function(){}');
      const script = await prisma.testScript.findUnique({ where: { id: res.body.id } });
      expect(script).not.toBeNull();
      expect(script!.projectId).toBe(projA.id);
      const after = await prisma.testScript.count();
      expect(after).toBe(before + 1);
    });

    it('User A cannot save script in other tenant project', async () => {
      const { projB, orgB, tA } = await setup();
      const before = await prisma.testScript.count();
      const res = await request(app.getHttpServer())
        .post('/scripts/save')
        .set('Authorization', `Bearer ${tA}`)
        .send({ projectId: projB.id, name: 'Hacked', content: 'bad' });
      expect(res.status).toBe(403);
      const after = await prisma.testScript.count();
      expect(after).toBe(before);
    });

    it('User B cannot save script referencing User A project', async () => {
      const { projA, orgA, tB } = await setup();
      const before = await prisma.testScript.count();
      const res = await request(app.getHttpServer())
        .post('/scripts/save')
        .set('Authorization', `Bearer ${tB}`)
        .send({ projectId: projA.id, name: 'Cross', content: 'bad' });
      expect(res.status).toBe(403);
      const after = await prisma.testScript.count();
      expect(after).toBe(before);
    });

    it('Denied cross-tenant save leaves DB state unchanged', async () => {
      const { projB, orgA, tA } = await setup();
      const before = await prisma.testScript.count();
      const res = await request(app.getHttpServer())
        .post('/scripts/save')
        .set('Authorization', `Bearer ${tA}`)
        .send({ projectId: projB.id, name: 'X', content: 'Y' });
      expect(res.status).toBe(403);
      const after = await prisma.testScript.count();
      expect(after).toBe(before);
    });

    it('Nonexistent project rejected on script save', async () => {
      const { tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/scripts/save')
        .set('Authorization', `Bearer ${tA}`)
        .send({ projectId: 'nonexistent-id', name: 'X', content: 'Y' });
      expect(res.status).toBe(404);
    });

    it('Unauthenticated script save returns 401', async () => {
      const { projA } = await setup();
      const res = await request(app.getHttpServer()).post('/scripts/save').send({ projectId: projA.id, name: 'X', content: 'Y' });
      expect(res.status).toBe(401);
    });
  });

  describe('POST /scripts/generate (stateless k6 generation)', () => {
    it('Unauthenticated generate returns 401', async () => {
      const res = await request(app.getHttpServer()).post('/scripts/generate').send({ transactions: sampleTx });
      expect(res.status).toBe(401);
    });

    it('Authenticated generate returns script content', async () => {
      const { tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/scripts/generate')
        .set('Authorization', `Bearer ${tA}`)
        .send({ transactions: sampleTx, workload: { modelType: 'closed', virtualUsers: 10 } });
      expect([200, 201]).toContain(res.status);
      expect(res.body.script).toContain('http.get');
      expect(res.body.script).toContain('https://api.example.com/tx1');
    });

    it('Generate does not persist any script (no cross-tenant storage)', async () => {
      const { tA } = await setup();
      const before = await prisma.testScript.count();
      await request(app.getHttpServer())
        .post('/scripts/generate')
        .set('Authorization', `Bearer ${tA}`)
        .send({ transactions: sampleTx });
      const after = await prisma.testScript.count();
      expect(after).toBe(before);
    });
  });
});
