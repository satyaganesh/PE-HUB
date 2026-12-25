const { execSync } = require('child_process');
const path = require('path');

module.exports = async () => {
  const url = process.env.DATABASE_URL || '';
  if (!url.includes('pehub_test')) {
    throw new Error('DATABASE_URL must point to pehub_test');
  }
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('NODE_ENV must be test');
  }
  const apiDir = path.resolve(__dirname, '..', '..', 'api');
  execSync('npx prisma migrate deploy', { stdio: 'inherit', env: process.env, cwd: apiDir });
};
