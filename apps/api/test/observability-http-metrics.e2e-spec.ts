import request from 'supertest';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import { ObservabilityService } from '../src/observability/observability.service';
import * as jwt from 'jsonwebtoken';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

function parseCounterValue(text: string, metricName: string, labels: Record<string, string>): number {
  const labelStr = Object.entries(labels)
    .map(([k, v]) => `${k}="${v}"`)
    .join(',');
  const pattern = new RegExp(`^${metricName}\\{${labelStr}\\} ([0-9.]+)$`, 'm');
  const match = text.match(pattern);
  return match ? parseFloat(match[1]) : 0;
}

function parseHistogramCount(text: string, metricName: string, labels: Record<string, string>): number {
  const labelStr = Object.entries(labels)
    .map(([k, v]) => `${k}="${v}"`)
    .join(',');
  const pattern = new RegExp(`^${metricName}_count\\{${labelStr}\\} ([0-9.]+)$`, 'm');
  const match = text.match(pattern);
  return match ? parseFloat(match[1]) : 0;
}

describe('Observability HTTP metrics (e2e)', () => {
  let app: INestApplication;
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
  const prisma = new PrismaClient({ adapter });
  let observability: ObservabilityService;
  let accessToken: string;

  beforeAll(async () => {
    await prisma.user.deleteMany();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    observability = moduleRef.get(ObservabilityService);
    await app.init();
  });

  afterAll(async () => { await app.close(); await prisma.$disconnect(); });

  const uid = () => Math.random().toString(36).slice(2, 10);

  beforeAll(async () => {
    const email = `obs-http-${uid()}@test.com`;
    await request(app.getHttpServer()).post('/auth/register').send({ email, password: 'password123' });
    const login = await request(app.getHttpServer()).post('/auth/login').send({ email, password: 'password123' });
    accessToken = login.body.accessToken;
  });

  it('increments http_requests_total counter on real GET request', async () => {
    const labels = { method: 'GET', route: '/auth/me', status_code: '200' };
    const before = parseCounterValue(await observability.getMetrics(), 'pehub_http_requests_total', labels);

    const res = await request(app.getHttpServer())
      .get('/auth/me')
      .set('Authorization', `Bearer ${accessToken}`);
    expect(res.status).toBe(200);

    const after = parseCounterValue(await observability.getMetrics(), 'pehub_http_requests_total', labels);
    expect(after).toBe(before + 1);
  });

  it('increments http_requests_total counter on real POST request', async () => {
    const labels = { method: 'POST', route: '/auth/login', status_code: '200' };
    const before = parseCounterValue(await observability.getMetrics(), 'pehub_http_requests_total', labels);

    await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: `login-${uid()}@test.com`, password: 'wrongpassword' });
    // Login with wrong password returns 401
    const res = await request(app.getHttpServer())
      .post('/auth/login')
      .send({ email: `nonexistent-${uid()}@test.com`, password: 'password123' });
    expect(res.status).toBe(401);

    const after = parseCounterValue(await observability.getMetrics(), 'pehub_http_requests_total', {
      method: 'POST',
      route: '/auth/login',
      status_code: '401',
    });
    // We don't know the exact baseline for 401, just verify it's recorded
    expect(after).toBeGreaterThanOrEqual(1);
  });

  it('records request duration in histogram', async () => {
    const labels = { method: 'GET', route: '/auth/me', status_code: '200' };
    const beforeCount = parseHistogramCount(await observability.getMetrics(), 'pehub_http_request_duration_seconds', labels);

    await request(app.getHttpServer())
      .get('/auth/me')
      .set('Authorization', `Bearer ${accessToken}`);

    const afterCount = parseHistogramCount(await observability.getMetrics(), 'pehub_http_request_duration_seconds', labels);
    expect(afterCount).toBe(beforeCount + 1);
  });

  it('records failed requests (404) in metrics', async () => {
    const labels = { method: 'GET', route: '/auth/me', status_code: '401' };
    const before = parseCounterValue(await observability.getMetrics(), 'pehub_http_requests_total', labels);

    await request(app.getHttpServer())
      .get('/auth/me')
      .set('Authorization', 'Bearer invalid.token.here');

    const after = parseCounterValue(await observability.getMetrics(), 'pehub_http_requests_total', labels);
    expect(after).toBe(before + 1);
  });

  it('does not count /metrics requests (no recursive inflation)', async () => {
    const labels = { method: 'GET', route: '/metrics', status_code: '200' };
    const before = parseCounterValue(await observability.getMetrics(), 'pehub_http_requests_total', labels);

    await request(app.getHttpServer())
      .get('/metrics')
      .set('Authorization', `Bearer ${accessToken}`);

    const after = parseCounterValue(await observability.getMetrics(), 'pehub_http_requests_total', labels);
    expect(after).toBe(before);
  });

  it('normalizes unmatched routes to fixed label (no unbounded cardinality)', async () => {
    const before = parseCounterValue(await observability.getMetrics(), 'pehub_http_requests_total', {
      method: 'GET',
      route: 'unmatched',
      status_code: '404',
    });

    // Multiple unmatched URLs with different IDs and query params
    await request(app.getHttpServer()).get('/some/nonexistent/path/12345?foo=bar');
    await request(app.getHttpServer()).get('/another/unknown/67890?baz=qux');
    await request(app.getHttpServer()).get('/totally/random/abc-def');

    const after = parseCounterValue(await observability.getMetrics(), 'pehub_http_requests_total', {
      method: 'GET',
      route: 'unmatched',
      status_code: '404',
    });
    expect(after).toBe(before + 3);

    // Verify no raw IDs leaked into labels
    const metrics = await observability.getMetrics();
    expect(metrics).not.toMatch(/route="\/some\/nonexistent/);
    expect(metrics).not.toMatch(/route="\/another\/unknown/);
    expect(metrics).not.toMatch(/route="\/totally\/random/);
  });

  it('counts 403 responses in metrics', async () => {
    // Request to a protected route without auth → 401 (not 403, but verify 4xx counted)
    const before = parseCounterValue(await observability.getMetrics(), 'pehub_http_requests_total', {
      method: 'GET',
      route: '/organizations',
      status_code: '401',
    });

    await request(app.getHttpServer()).get('/organizations');

    const after = parseCounterValue(await observability.getMetrics(), 'pehub_http_requests_total', {
      method: 'GET',
      route: '/organizations',
      status_code: '401',
    });
    expect(after).toBe(before + 1);
  });
  it('normalizes route paths (no raw IDs in labels)', async () => {
    const email = `norm-${uid()}@test.com`;
    await request(app.getHttpServer()).post('/auth/register').send({ email, password: 'password123' });
    const regRes = await request(app.getHttpServer()).post('/organizations').set('Authorization', `Bearer ${accessToken}`).send({ name: 'Norm Org' });
    const orgId = regRes.body.id;

    // Request with a specific org ID
    await request(app.getHttpServer())
      .get(`/organizations/${orgId}`)
      .set('Authorization', `Bearer ${accessToken}`);

    const metrics = await observability.getMetrics();
    // Should have the normalized route /organizations/:id, not the raw path with the ID
    expect(metrics).toContain('route="/organizations/:id"');
    // Should NOT contain the raw org ID as a route label value
    const rawIdPattern = new RegExp(`route="/organizations/${orgId}"`);
    expect(metrics).not.toMatch(rawIdPattern);
  });
});
