import request from 'supertest';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import * as argon2 from 'argon2';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { createHash } from 'crypto';

describe('Execution tenant isolation (e2e)', () => {
  let app: INestApplication;
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
  const prisma = new PrismaClient({ adapter });

  beforeAll(async () => {
    await prisma.user.deleteMany();
    await prisma.execution.deleteMany();
    await prisma.executionEvent.deleteMany();
    await prisma.testScript.deleteMany();
    await prisma.workloadProfile.deleteMany();
    await prisma.testScenario.deleteMany();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => { await app.close(); await prisma.$disconnect(); });

  const uid = () => Math.random().toString(36).slice(2, 10);

  async function setup() {
    const uA = await prisma.user.create({ data: { email: `ea-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const uB = await prisma.user.create({ data: { email: `eb-${uid()}@test.com`, passwordHash: await argon2.hash('password123') } });
    const orgA = await prisma.organization.create({ data: { name: 'OrgA', slug: `orga-${uid()}` } });
    const orgB = await prisma.organization.create({ data: { name: 'OrgB', slug: `orgb-${uid()}` } });
    await prisma.membership.create({ data: { userId: uA.id, organizationId: orgA.id, role: 'MEMBER' } });
    await prisma.membership.create({ data: { userId: uB.id, organizationId: orgB.id, role: 'MEMBER' } });
    const projA = await prisma.project.create({ data: { organizationId: orgA.id, name: 'ProjA' } });
    const projB = await prisma.project.create({ data: { organizationId: orgB.id, name: 'ProjB' } });
    const scriptA = await prisma.testScript.create({ data: { projectId: projA.id, name: 'Script A', content: 'export default function(){}' } });
    const scriptB = await prisma.testScript.create({ data: { projectId: projB.id, name: 'Script B', content: 'export default function(){}' } });
    const wlA = await prisma.workloadProfile.create({ data: { projectId: projA.id, name: 'WL A', modelType: 'closed', testType: 'load', virtualUsers: 10 } });
    const scA = await prisma.testScenario.create({ data: { projectId: projA.id, name: 'Scenario A', version: 1 } });
    const lA = await request(app.getHttpServer()).post('/auth/login').send({ email: uA.email, password: 'password123' });
    const lB = await request(app.getHttpServer()).post('/auth/login').send({ email: uB.email, password: 'password123' });
    return { uA, uB, orgA, orgB, projA, projB, scriptA, scriptB, wlA, scA, tA: lA.body.accessToken, tB: lB.body.accessToken };
  }

  const basePayload = {
    scriptId: '',
    durationSeconds: 60,
    executorType: 'k6',
    thresholds: [{ metric: 'http_req_duration', targetValue: 500, unit: 'ms' }],
    approvedDestinations: ['https://api.example.com'],
  };

  function sha256(input: string): string {
    return createHash('sha256').update(input).digest('hex');
  }

  describe('POST /executions (create execution)', () => {
    it('User A can submit execution in own project', async () => {
      const { projA, scriptA, tA } = await setup();
      const before = await prisma.execution.count();
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id });
      expect([200, 201]).toContain(res.status);
      expect(res.body.projectId).toBe(projA.id);
      expect(res.body.status).toBe('CREATED');
      expect(res.body.scriptId).toBe(scriptA.id);
      expect(res.body.scriptVersion).toBe(1);
      expect(res.body.scriptContentHash).toBe(sha256('export default function(){}'));
      expect(res.body.snapshotHash).toBeDefined();
      expect(res.body.requestHash).toBeDefined();
      const execution = await prisma.execution.findUnique({ where: { id: res.body.id } });
      expect(execution).not.toBeNull();
      expect(execution!.organizationId).toBeDefined();
      expect(execution!.createdByUserId).toBeDefined();
      const after = await prisma.execution.count();
      expect(after).toBe(before + 1);
    });

    it('User A cannot submit execution in other tenant project', async () => {
      const { projB, scriptB, tA } = await setup();
      const before = await prisma.execution.count();
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projB.id, scriptId: scriptB.id });
      expect(res.status).toBe(403);
      const after = await prisma.execution.count();
      expect(after).toBe(before);
    });

    it('User B cannot submit execution referencing User A project', async () => {
      const { projA, scriptA, tB } = await setup();
      const before = await prisma.execution.count();
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tB}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id });
      expect(res.status).toBe(403);
      const after = await prisma.execution.count();
      expect(after).toBe(before);
    });

    it('Cross-tenant script reference is rejected', async () => {
      const { projA, scriptB, tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptB.id });
      expect(res.status).toBe(404);
    });

    it('Cross-tenant workload profile reference is rejected', async () => {
      const { projA, projB, scriptA, tA } = await setup();
      const wlB = await prisma.workloadProfile.create({ data: { projectId: projB.id, name: 'WL B', modelType: 'closed', testType: 'load', virtualUsers: 5 } });
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, workloadProfileId: wlB.id });
      expect(res.status).toBe(404);
    });

    it('Cross-tenant scenario reference is rejected', async () => {
      const { projA, projB, scriptA, tA } = await setup();
      const scB = await prisma.testScenario.create({ data: { projectId: projB.id, name: 'Scenario B', version: 1 } });
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, scenarioId: scB.id });
      expect(res.status).toBe(404);
    });

    it('Nonexistent project rejected on execution creation', async () => {
      const { tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: 'nonexistent-id', scriptId: 'nonexistent-id' });
      expect(res.status).toBe(404);
    });

    it('Unauthenticated execution submission returns 401', async () => {
      const { projA, scriptA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/executions')
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id });
      expect(res.status).toBe(401);
    });

    it('Client-supplied organization cannot override server ownership', async () => {
      const { projA, scriptA, orgB, tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, organizationId: orgB.id });
      expect([200, 201]).toContain(res.status);
      const execution = await prisma.execution.findUnique({ where: { id: res.body.id } });
      expect(execution!.organizationId).toBeDefined();
      expect(execution!.organizationId).not.toBe(orgB.id);
    });

    it('Client-supplied status cannot override server values', async () => {
      const { projA, scriptA, tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, status: 'COMPLETED' });
      expect([200, 201]).toContain(res.status);
      expect(res.body.status).toBe('CREATED');
    });
  });

  describe('Idempotency', () => {
    it('First submission creates one execution', async () => {
      const { projA, scriptA, tA } = await setup();
      const before = await prisma.execution.count();
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, idempotencyKey: 'key-1' });
      expect([200, 201]).toContain(res.status);
      expect(res.body.idempotencyKey).toBe('key-1');
      const after = await prisma.execution.count();
      expect(after).toBe(before + 1);
    });

    it('Repeated identical submission returns same execution', async () => {
      const { projA, scriptA, tA } = await setup();
      const res1 = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, idempotencyKey: 'key-2' });
      expect([200, 201]).toContain(res1.status);
      const res2 = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, idempotencyKey: 'key-2' });
      expect(res2.status).toBe(200);
      expect(res2.body.id).toBe(res1.body.id);
      expect(res2.headers['x-duplicate']).toBe('true');
    });

    it('Same key with different payload returns 409', async () => {
      const { projA, scriptA, tA } = await setup();
      await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, idempotencyKey: 'key-3', durationSeconds: 60 });
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, idempotencyKey: 'key-3', durationSeconds: 120 });
      expect(res.status).toBe(409);
    });

    it('Concurrent identical requests create exactly one execution', async () => {
      const { projA, scriptA, tA } = await setup();
      const before = await prisma.execution.count();
      const promises = Array.from({ length: 5 }, () =>
        request(app.getHttpServer())
          .post('/executions')
          .set('Authorization', `Bearer ${tA}`)
          .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, idempotencyKey: 'key-concurrent' }),
      );
      const results = await Promise.all(promises);
      const statuses = results.map(r => r.status);
      expect(statuses.some(s => [200, 201].includes(s))).toBe(true);
      const ids = new Set(results.map(r => r.body.id));
      expect(ids.size).toBe(1);
      const after = await prisma.execution.count();
      expect(after).toBe(before + 1);
    });

    it('Concurrent different payloads with same key create at most one execution', async () => {
      const { projA, scriptA, tA } = await setup();
      const before = await prisma.execution.count();
      const promises = [
        request(app.getHttpServer())
          .post('/executions')
          .set('Authorization', `Bearer ${tA}`)
          .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, idempotencyKey: 'key-conflict', durationSeconds: 60 }),
        request(app.getHttpServer())
          .post('/executions')
          .set('Authorization', `Bearer ${tA}`)
          .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, idempotencyKey: 'key-conflict', durationSeconds: 120 }),
      ];
      const results = await Promise.all(promises);
      const statuses = results.map(r => r.status);
      expect(statuses.some(s => [200, 201].includes(s))).toBe(true);
      expect(statuses).toContain(409);
      const after = await prisma.execution.count();
      expect(after).toBe(before + 1);
    });

    it('Different keys create independent executions', async () => {
      const { projA, scriptA, tA } = await setup();
      const before = await prisma.execution.count();
      const res1 = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, idempotencyKey: 'key-a' });
      const res2 = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, idempotencyKey: 'key-b' });
      expect([200, 201]).toContain(res1.status);
      expect([200, 201]).toContain(res2.status);
      expect(res1.body.id).not.toBe(res2.body.id);
      const after = await prisma.execution.count();
      expect(after).toBe(before + 2);
    });
  });

  describe('Snapshot integrity', () => {
    it('Script content is captured exactly in snapshot', async () => {
      const { projA, scriptA, tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id });
      expect(res.body.snapshot.script.contentHash).toBe(sha256(scriptA.content));
      expect(res.body.snapshot.script.id).toBe(scriptA.id);
      expect(res.body.snapshot.script.version).toBe(1);
    });

    it('Script hash matches captured content', async () => {
      const { projA, scriptA, tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id });
      expect(res.body.scriptContentHash).toBe(sha256(scriptA.content));
      expect(res.body.snapshot.script.contentHash).toBe(res.body.scriptContentHash);
    });

    it('Snapshot remains unchanged after source script is edited', async () => {
      const { projA, scriptA, tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id });
      const originalHash = res.body.snapshotHash;
      const originalScriptHash = res.body.scriptContentHash;
      await prisma.testScript.update({ where: { id: scriptA.id }, data: { content: 'export default function(){ http.get("http://modified.com"); }' } });
      const execution = await prisma.execution.findUnique({ where: { id: res.body.id } });
      expect(execution!.snapshotHash).toBe(originalHash);
      expect(execution!.scriptContentHash).toBe(originalScriptHash);
    });

    it('Workload configuration is preserved in snapshot', async () => {
      const { projA, scriptA, wlA, tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, workloadProfileId: wlA.id });
      expect(res.body.snapshot.workloadProfile).not.toBeNull();
      expect(res.body.snapshot.workloadProfile.id).toBe(wlA.id);
      expect(res.body.workloadProfileId).toBe(wlA.id);
    });

    it('Client-supplied ownership fields cannot override server values', async () => {
      const { projA, scriptA, orgB, tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, organizationId: orgB.id });
      expect([200, 201]).toContain(res.status);
      const execution = await prisma.execution.findUnique({ where: { id: res.body.id } });
      expect(execution!.organizationId).toBeDefined();
      expect(execution!.organizationId).not.toBe(orgB.id);
      const snap = execution!.snapshot as any;
      expect(snap.organizationId).not.toBe(orgB.id);
    });

    it('Secrets are not persisted in plaintext', async () => {
      const { projA, scriptA, tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id });
      expect([200, 201]).toContain(res.status);
      const snapshot = JSON.stringify(res.body.snapshot);
      expect(res.body.snapshot.secretReferences).toEqual([]);
      expect(res.body.snapshot.secretVersions).toEqual([]);
      expect(snapshot).not.toContain('password');
      expect(snapshot).not.toContain('apiKey');
    });

    it('Snapshot hash is stable for identical canonical inputs', async () => {
      const { projA, scriptA, tA } = await setup();
      const res1 = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, idempotencyKey: 'hash-1' });
      const res2 = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id, idempotencyKey: 'hash-2' });
      expect(res1.body.snapshotHash).toBe(res2.body.snapshotHash);
      expect(res1.body.requestHash).toBe(res2.body.requestHash);
    });
  });

  describe('GET /executions/:id (retrieve execution)', () => {
    it('Owner can retrieve own execution', async () => {
      const { projA, scriptA, tA } = await setup();
      const createRes = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id });
      const res = await request(app.getHttpServer())
        .get(`/executions/${createRes.body.id}`)
        .set('Authorization', `Bearer ${tA}`);
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(createRes.body.id);
      expect(res.body.status).toBe('CREATED');
    });

    it('Cross-tenant execution retrieval is rejected', async () => {
      const { projA, scriptA, tA } = await setup();
      const createRes = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id });
      const { tB } = await setup();
      const res = await request(app.getHttpServer())
        .get(`/executions/${createRes.body.id}`)
        .set('Authorization', `Bearer ${tB}`);
      expect(res.status).toBe(403);
    });

    it('Nonexistent execution returns 404', async () => {
      const { tA } = await setup();
      const res = await request(app.getHttpServer())
        .get('/executions/nonexistent-id')
        .set('Authorization', `Bearer ${tA}`);
      expect(res.status).toBe(404);
    });

    it('Unauthenticated execution retrieval returns 401', async () => {
      const { projA, scriptA, tA } = await setup();
      const createRes = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id });
      const res = await request(app.getHttpServer()).get(`/executions/${createRes.body.id}`);
      expect(res.status).toBe(401);
    });
  });

  describe('GET /executions (list executions)', () => {
    async function seedExecutions({ proj, script, t }: any, count: number = 5) {
      const executions: string[] = [];
      for (let i = 0; i < count; i++) {
        const res = await request(app.getHttpServer())
          .post('/executions')
          .set('Authorization', `Bearer ${t}`)
          .send({ ...basePayload, projectId: proj.id, scriptId: script.id, durationSeconds: 60 + i });
        expect([200, 201]).toContain(res.status);
        executions.push(res.body.id);
      }
      return executions;
    }

    it('User A can list their own executions with pagination', async () => {
      const { projA, scriptA, tA } = await setup();
      await seedExecutions({ proj: projA, script: scriptA, t: tA }, 5);

      const res = await request(app.getHttpServer())
        .get('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .query({ page: 1, limit: 3 });

      expect(res.status).toBe(200);
      expect(res.body.data.length).toBe(3);
      expect(res.body.meta.total).toBe(5);
      expect(res.body.meta.page).toBe(1);
      expect(res.body.meta.limit).toBe(3);
      expect(res.body.meta.totalPages).toBe(2);
      // Deterministic sort: newest first
      expect(new Date(res.body.data[0].submittedAt).getTime()).toBeGreaterThanOrEqual(new Date(res.body.data[1].submittedAt).getTime());
    });

    it('User A cannot see User B executions', async () => {
      const { projA, scriptA, projB, scriptB, tA, tB } = await setup();
      await seedExecutions({ proj: projA, script: scriptA, t: tA }, 3);
      await seedExecutions({ proj: projB, script: scriptB, t: tB }, 2);

      const res = await request(app.getHttpServer())
        .get('/executions')
        .set('Authorization', `Bearer ${tA}`);

      expect(res.status).toBe(200);
      expect(res.body.data.length).toBe(3);
      for (const e of res.body.data) {
        expect(e.projectId).toBe(projA.id);
      }
    });

    it('Status filter returns only matching executions', async () => {
      const { projA, scriptA, tA } = await setup();
      await seedExecutions({ proj: projA, script: scriptA, t: tA }, 3);

      const res = await request(app.getHttpServer())
        .get('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .query({ status: ['CREATED'] });

      expect(res.status).toBe(200);
      expect(res.body.data.length).toBe(3);
      for (const e of res.body.data) {
        expect(e.status).toBe('CREATED');
      }
    });

    it('Project filter returns only matching executions', async () => {
      const { projA, scriptA, orgA, tA } = await setup();
      const projB = await prisma.project.create({ data: { organizationId: orgA.id, name: 'ProjB' } });
      const scriptB = await prisma.testScript.create({ data: { projectId: projB.id, name: 'Script B', content: 'export default function(){}' } });
      await seedExecutions({ proj: projA, script: scriptA, t: tA }, 2);
      await seedExecutions({ proj: projB, script: scriptB, t: tA }, 2);

      const res = await request(app.getHttpServer())
        .get('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .query({ projectId: projA.id });

      expect(res.status).toBe(200);
      expect(res.body.data.length).toBe(2);
      for (const e of res.body.data) {
        expect(e.projectId).toBe(projA.id);
      }
    });

    it('Pagination boundary: page beyond total returns empty', async () => {
      const { projA, scriptA, tA } = await setup();
      await seedExecutions({ proj: projA, script: scriptA, t: tA }, 2);

      const res = await request(app.getHttpServer())
        .get('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .query({ page: 10, limit: 5 });

      expect(res.status).toBe(200);
      expect(res.body.data.length).toBe(0);
      expect(res.body.meta.total).toBe(2);
      expect(res.body.meta.totalPages).toBe(1);
    });

    it('Invalid status filter returns 400', async () => {
      const { projA, scriptA, tA } = await setup();
      const res = await request(app.getHttpServer())
        .get('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .query({ status: ['INVALID_STATUS'] });

      expect(res.status).toBe(400);
    });

    it('Unauthenticated execution listing returns 401', async () => {
      const res = await request(app.getHttpServer()).get('/executions');
      expect(res.status).toBe(401);
    });

    it('User with no organizations returns empty list', async () => {
      const uC = await prisma.user.create({ data: { email: `uc-${Math.random().toString(36).slice(2, 10)}@test.com`, passwordHash: await argon2.hash('password123') } });
      const lC = await request(app.getHttpServer()).post('/auth/login').send({ email: uC.email, password: 'password123' });

      const res = await request(app.getHttpServer())
        .get('/executions')
        .set('Authorization', `Bearer ${lC.body.accessToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.length).toBe(0);
      expect(res.body.meta.total).toBe(0);
    });
  });

  describe('Transaction integrity', () => {
    it('Initial event exists for every successfully created execution', async () => {
      const { projA, scriptA, tA } = await setup();
      const res = await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id });
      expect([200, 201]).toContain(res.status);
      const events = await prisma.executionEvent.findMany({ where: { executionId: res.body.id } });
      expect(events.length).toBeGreaterThanOrEqual(1);
      expect(events[0].newStatus).toBe('CREATED');
      expect(events[0].actorType).toBe('USER');
    });

    it('Execution count matches expected after submissions', async () => {
      const { projA, scriptA, tA } = await setup();
      const before = await prisma.execution.count();
      await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id });
      await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id });
      const after = await prisma.execution.count();
      expect(after).toBe(before + 2);
    });

    it('Event count matches execution count', async () => {
      const { projA, scriptA, tA } = await setup();
      await request(app.getHttpServer())
        .post('/executions')
        .set('Authorization', `Bearer ${tA}`)
        .send({ ...basePayload, projectId: projA.id, scriptId: scriptA.id });
      const executions = await prisma.execution.count();
      const events = await prisma.executionEvent.count();
      expect(events).toBeGreaterThanOrEqual(executions);
    });
  });
});
