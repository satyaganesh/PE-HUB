import { validateSecurityConfig } from '../src/config/security-config.validator';

describe('SecurityConfigValidator', () => {
  describe('Development/Test mode', () => {
    it('allows defaults in development', () => {
      const result = validateSecurityConfig({ NODE_ENV: 'development' } as any);
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('allows defaults in test', () => {
      const result = validateSecurityConfig({ NODE_ENV: 'test' } as any);
      expect(result.valid).toBe(true);
    });
  });

  describe('Production mode', () => {
    it('fails without CSRF_SECRET', () => {
      const result = validateSecurityConfig({ NODE_ENV: 'production', CORS_ORIGINS: 'https://example.com' } as any);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('CSRF_SECRET is required in production');
    });

    it('fails with empty CSRF_SECRET', () => {
      const result = validateSecurityConfig({ NODE_ENV: 'production', CSRF_SECRET: '', CORS_ORIGINS: 'https://example.com' } as any);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('CSRF_SECRET is required in production');
    });

    it('fails with short CSRF_SECRET', () => {
      const result = validateSecurityConfig({ NODE_ENV: 'production', CSRF_SECRET: 'short', CORS_ORIGINS: 'https://example.com' } as any);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('CSRF_SECRET must be at least 32 characters');
    });

    it('fails when CSRF_SECRET equals JWT_SECRET', () => {
      const result = validateSecurityConfig({ NODE_ENV: 'production', CSRF_SECRET: 'a'.repeat(32), JWT_SECRET: 'a'.repeat(32), CORS_ORIGINS: 'https://example.com' } as any);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('CSRF_SECRET must not equal JWT_SECRET');
    });

    it('fails without CORS_ORIGINS', () => {
      const result = validateSecurityConfig({ NODE_ENV: 'production', CSRF_SECRET: 'a'.repeat(32) } as any);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('CORS_ORIGINS is required in production');
    });

    it('fails with empty CORS_ORIGINS', () => {
      const result = validateSecurityConfig({ NODE_ENV: 'production', CSRF_SECRET: 'a'.repeat(32), CORS_ORIGINS: '' } as any);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('CORS_ORIGINS is required in production');
    });

    it('rejects wildcard origin', () => {
      const result = validateSecurityConfig({ NODE_ENV: 'production', CSRF_SECRET: 'a'.repeat(32), CORS_ORIGINS: '*' } as any);
      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Wildcard origin not allowed in CORS_ORIGINS');
    });

    it('rejects HTTP origin in production', () => {
      const result = validateSecurityConfig({ NODE_ENV: 'production', CSRF_SECRET: 'a'.repeat(32), CORS_ORIGINS: 'http://example.com' } as any);
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes('HTTPS'))).toBe(true);
    });

    it('rejects malformed origin', () => {
      const result = validateSecurityConfig({ NODE_ENV: 'production', CSRF_SECRET: 'a'.repeat(32), CORS_ORIGINS: 'not-a-url' } as any);
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes('Malformed'))).toBe(true);
    });

    it('rejects origin with path', () => {
      const result = validateSecurityConfig({ NODE_ENV: 'production', CSRF_SECRET: 'a'.repeat(32), CORS_ORIGINS: 'https://example.com/path' } as any);
      expect(result.valid).toBe(false);
      expect(result.errors.some((e) => e.includes('path'))).toBe(true);
    });

    it('passes with valid config', () => {
      const result = validateSecurityConfig({ NODE_ENV: 'production', CSRF_SECRET: 'a'.repeat(32), JWT_SECRET: 'b'.repeat(32), CORS_ORIGINS: 'https://example.com' } as any);
      expect(result.valid).toBe(true);
      expect(result.errors).toHaveLength(0);
    });

    it('passes with multiple valid origins', () => {
      const result = validateSecurityConfig({ NODE_ENV: 'production', CSRF_SECRET: 'a'.repeat(32), JWT_SECRET: 'b'.repeat(32), CORS_ORIGINS: 'https://example.com,https://app.example.com' } as any);
      expect(result.valid).toBe(true);
    });
  });
});
