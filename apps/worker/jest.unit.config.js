module.exports = {
  moduleFileExtensions: ['js', 'json', 'ts'],
  rootDir: '.',
  testMatch: ['<rootDir>/test/docker-k6-executor.spec.ts'],
  transform: { '^.+\\.(t|j)s$': 'ts-jest' },
  transformIgnorePatterns: ['node_modules/(?!(.*\\.mjs$|@nestjs/jwt|@nestjs/passport|passport))'],
  maxWorkers: 1,
};