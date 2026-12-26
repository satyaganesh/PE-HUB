const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { createHash } = require('crypto');

const DATABASE_URL = 'postgresql://postgres:pehub@127.0.0.1:5432/pehub_test?schema=public';

async function main() {
  const adapter = new PrismaPg({ connectionString: DATABASE_URL });
  const prisma = new PrismaClient({ adapter });
  await prisma.$connect();

  // Query the most recent k6_summary artifact across executions.
  const latest = await prisma.executionArtifact.findFirst({
    where: { artifactType: 'k6_summary' },
    orderBy: { createdAt: 'desc' },
  });
  if (!latest) { console.log('No k6_summary artifact found'); await prisma.$disconnect(); return; }
  console.log('execId:', latest.executionId);
  console.log('artifactType:', latest.artifactType);
  console.log('size (stored):', latest.size);
  console.log('checksum (stored):', latest.checksum);
  console.log('storageReference:', latest.storageReference);
  console.log('contentType:', latest.contentType);
  console.log('has content column/content value:', Object.prototype.hasOwnProperty.call(latest, 'content'), latest.content !== undefined && latest.content !== null);
  console.log('all record keys:', Object.keys(latest));
  await prisma.$disconnect();
}

main().catch(e => { console.error('ERR', e); process.exit(1); });