import { Test } from '@nestjs/testing';
import { HealthController } from './health.controller';

describe('HealthController', () => {
  it('returns ok', () => {
    const c = new HealthController();
    expect(c.check()).toEqual({ status: 'ok' });
  });
});
