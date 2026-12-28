import request from 'supertest';
import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { AppModule } from '../src/app.module';
import * as jwt from 'jsonwebtoken';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

describe('Observability /metrics endpoint (e2e)', () => {
  let app: INestApplication;
  const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
  const prisma = new PrismaClient({ adapter });
  let accessToken: string;

  beforeAll(async () => {
    await prisma.user.deleteMany();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => { await app.close(); await prisma.$disconnect(); });

  const uid = () => Math.random().toString(36).slice(2, 10);

  beforeAll(async () => {
    const email = `metrics-${uid()}@test.com`;
    await request(app.getHttpServer()).post('/auth/register').send({ email, password: 'password123' });
    const login = await request(app.getHttpServer()).post('/auth/login').send({ email, password: 'password123' });
    accessToken = login.body.accessToken;
  });

  it('rejects unauthenticated access to /metrics', async () => {
    const res = await request(app.getHttpServer()).get('/metrics');
    expect(res.status).toBe(401);
  });

  it('returns Prometheus metrics with valid JWT', async () => {
    const res = await request(app.getHttpServer())
      .get('/metrics')
      .set('Authorization', `Bearer ${accessToken}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    // Prometheus text format should contain metric names
    expect(res.text).toContain('pehub_http_requests_total');
    expect(res.text).toContain('pehub_execution_terminal_transitions_total');
    expect(res.text).toContain('pehub_executions_active_global');
    // Default process metrics
    expect(res.text).toContain('pehub_process_');
  });

  it('invalid JWT rejected for /metrics', async () => {
    const res = await request(app.getHttpServer())
      .get('/metrics')
      .set('Authorization', 'Bearer invalid.token.here');
    expect(res.status).toBe(401);
  });
});
