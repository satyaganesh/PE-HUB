const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');

module.exports = async () => {
  const url = process.env.DATABASE_URL || '';
  if (!url.includes('pehub_test')) return;
  const adapter = new PrismaPg({ connectionString: url });
  const prisma = new PrismaClient({ adapter });
  await prisma.executionEvent.deleteMany();
  await prisma.execution.deleteMany();
  await prisma.testScript.deleteMany();
  await prisma.workloadProfile.deleteMany();
  await prisma.testScenario.deleteMany();
  await prisma.user.deleteMany();
  await prisma.$disconnect();
};
