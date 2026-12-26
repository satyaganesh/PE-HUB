import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getToken, setToken, removeToken } from '@/lib/auth';

describe('auth token storage', () => {
  beforeEach(() => {
    document.cookie = 'access_token=; Max-Age=0; Path=/; SameSite=Lax';
  });

  afterEach(() => {
    document.cookie = 'access_token=; Max-Age=0; Path=/; SameSite=Lax';
  });

  it('getToken returns null when no cookie is set', () => {
    expect(getToken()).toBeNull();
  });

  it('getToken returns the token from the cookie', () => {
    setToken('test-token-123', 900);
    expect(getToken()).toBe('test-token-123');
  });

  it('setToken writes cookie with token name', () => {
    setToken('abc', 3600);
    expect(document.cookie).toContain('access_token=abc');
  });

  it('removeToken clears the cookie', () => {
    setToken('abc', 3600);
    expect(getToken()).toBe('abc');
    removeToken();
    expect(getToken()).toBeNull();
  });
});
