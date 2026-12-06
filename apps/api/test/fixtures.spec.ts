import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! });
const prisma = new PrismaClient({ adapter });

describe('Fixture infrastructure', () => {
  beforeAll(async () => { await prisma.user.deleteMany(); });
  afterAll(async () => { await prisma.$disconnect(); });

  it('creates org with owner membership', async () => {
    const user = await prisma.user.create({ data: { email: `owner-${Date.now()}@test.com`, passwordHash: 'x' } });
    const org = await prisma.organization.create({ data: { name: 'Org', slug: `org-${Date.now()}` } });
    const m = await prisma.membership.create({ data: { userId: user.id, organizationId: org.id, role: 'OWNER' } });
    expect(m.role).toBe('OWNER');
    const found = await prisma.membership.findUnique({ where: { userId_organizationId: { userId: user.id, organizationId: org.id } } });
    expect(found).not.toBeNull();
  });

  it('creates non-member (no membership)', async () => {
    const user = await prisma.user.create({ data: { email: `nm-${Date.now()}@test.com`, passwordHash: 'x' } });
    const ms = await prisma.membership.findMany({ where: { userId: user.id } });
    expect(ms.length).toBe(0);
  });
});
