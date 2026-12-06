import request from 'supertest';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import * as jwt from 'jsonwebtoken';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

describe('Auth & Org integration (e2e)', () => {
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

  it('registers a user', async () => {
    const res = await request(app.getHttpServer()).post('/auth/register').send({ email: `reg-${uid()}@test.com`, password: 'password123' });
    expect(res.status).toBe(201);
  });

  it('rejects duplicate email', async () => {
    const email = `dup-${uid()}@test.com`;
    await request(app.getHttpServer()).post('/auth/register').send({ email, password: 'password123' });
    const res = await request(app.getHttpServer()).post('/auth/register').send({ email, password: 'password123' });
    expect(res.status).toBe(409);
  });

  it('logs in with valid credentials', async () => {
    const email = `login-${uid()}@test.com`;
    await request(app.getHttpServer()).post('/auth/register').send({ email, password: 'password123' });
    const res = await request(app.getHttpServer()).post('/auth/login').send({ email, password: 'password123' });
    expect([200, 201]).toContain(res.status);
  });

  it('refresh token rotation and reuse detection', async () => {
    const email = `rt-${uid()}@test.com`;
    const reg = await request(app.getHttpServer()).post('/auth/register').send({ email, password: 'password123' });
    const r1 = reg.body.refreshToken;
    const refresh1 = await request(app.getHttpServer()).post('/auth/refresh').send({ refreshToken: r1 });
    expect([200, 201]).toContain(refresh1.status);
    const r2 = refresh1.body.refreshToken;
    const reuse = await request(app.getHttpServer()).post('/auth/refresh').send({ refreshToken: r1 });
    expect(reuse.status).toBe(401);
    const r2attempt = await request(app.getHttpServer()).post('/auth/refresh').send({ refreshToken: r2 });
    expect(r2attempt.status).toBe(401);
  }, 30000);

  it('logout revokes refresh token', async () => {
    const email = `lo-${uid()}@test.com`;
    const reg = await request(app.getHttpServer()).post('/auth/register').send({ email, password: 'password123' });
    const loginRes = await request(app.getHttpServer()).post('/auth/login').send({ email, password: 'password123' });
    const accessToken = loginRes.body.accessToken;
    const refreshToken = loginRes.body.refreshToken;
    const logout = await request(app.getHttpServer()).post('/auth/logout').set('Authorization', `Bearer ${accessToken}`).send();
    expect([200, 201]).toContain(logout.status);
    const refresh = await request(app.getHttpServer()).post('/auth/refresh').send({ refreshToken });
    expect(refresh.status).toBe(401);
  });

  it('missing JWT rejected', async () => {
    const res = await request(app.getHttpServer()).get('/auth/me');
    expect(res.status).toBe(401);
  });

  it('invalid JWT rejected', async () => {
    const res = await request(app.getHttpServer()).get('/auth/me').set('Authorization', 'Bearer invalid.token.here');
    expect(res.status).toBe(401);
  });

  it('expired JWT rejected', async () => {
    const expired = jwt.sign({ sub: 'x', email: 'x@test.com' }, process.env.JWT_SECRET || 'test-secret', { expiresIn: -10 });
    const res = await request(app.getHttpServer()).get('/auth/me').set('Authorization', `Bearer ${expired}`);
    expect(res.status).toBe(401);
  });

  it('unknown refresh token rejected', async () => {
    const res = await request(app.getHttpServer()).post('/auth/refresh').send({ refreshToken: 'not-a-real-token' });
    expect(res.status).toBe(401);
  });

  it('concurrent refresh same token', async () => {
    const email = `cc-${uid()}@test.com`;
    const reg = await request(app.getHttpServer()).post('/auth/register').send({ email, password: 'password123' });
    const r1 = reg.body.refreshToken;
    const [a, b] = await Promise.all([
      request(app.getHttpServer()).post('/auth/refresh').send({ refreshToken: r1 }),
      request(app.getHttpServer()).post('/auth/refresh').send({ refreshToken: r1 }),
    ]);
    const successes = [a.status, b.status].filter((s) => s === 200 || s === 201).length;
    expect(successes).toBeLessThanOrEqual(1);
  });

  it('org non-member access rejected', async () => {
    const reg1 = await request(app.getHttpServer()).post('/auth/register').send({ email: `o1-${uid()}@test.com`, password: 'password123' });
    const token1 = reg1.body.accessToken;
    const orgRes = await request(app.getHttpServer()).post('/organizations').set('Authorization', `Bearer ${token1}`).send({ name: 'Org A' });
    const orgId = orgRes.body.id;
    const reg2 = await request(app.getHttpServer()).post('/auth/register').send({ email: `o2-${uid()}@test.com`, password: 'password123' });
    const token2 = reg2.body.accessToken;
    const res = await request(app.getHttpServer()).get(`/organizations/${orgId}`).set('Authorization', `Bearer ${token2}`);
    expect(res.status).toBe(403);
  });

  it('org update by non-owner rejected', async () => {
    const reg1 = await request(app.getHttpServer()).post('/auth/register').send({ email: `ou1-${uid()}@test.com`, password: 'password123' });
    const token1 = reg1.body.accessToken;
    const orgRes = await request(app.getHttpServer()).post('/organizations').set('Authorization', `Bearer ${token1}`).send({ name: 'Org B' });
    const orgId = orgRes.body.id;
    const reg2 = await request(app.getHttpServer()).post('/auth/register').send({ email: `ou2-${uid()}@test.com`, password: 'password123' });
    const token2 = reg2.body.accessToken;
    const res = await request(app.getHttpServer()).patch(`/organizations/${orgId}`).set('Authorization', `Bearer ${token2}`).send({ name: 'Hacked' });
    expect(res.status).toBe(403);
  });
});
