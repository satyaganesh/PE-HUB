import { describe, it, expect } from 'vitest';
import { getToken, setToken, removeToken } from '@/lib/auth';

describe('auth', () => {
  it('getToken always returns null (HttpOnly cookies, no JS access)', () => {
    expect(getToken()).toBeNull();
  });

  it('setToken is a no-op (backend issues HttpOnly cookies)', () => {
    setToken('test-token-123', 900);
    expect(getToken()).toBeNull();
  });

  it('removeToken is a no-op (backend handles logout)', () => {
    removeToken();
    expect(getToken()).toBeNull();
  });
});
