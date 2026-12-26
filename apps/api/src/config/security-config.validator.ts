import { Injectable } from '@nestjs/common';

export interface SecurityConfigValidationResult {
  valid: boolean;
  errors: string[];
}

export function validateSecurityConfig(env: NodeJS.ProcessEnv): SecurityConfigValidationResult {
  const errors: string[] = [];
  const isProd = env.NODE_ENV === 'production';

  if (!isProd) {
    // Development/test: allow defaults
    return { valid: true, errors: [] };
  }

  // Production: CSRF_SECRET mandatory
  const csrfSecret = env.CSRF_SECRET;
  if (!csrfSecret || csrfSecret.trim() === '') {
    errors.push('CSRF_SECRET is required in production');
  } else if (csrfSecret.length < 32) {
    errors.push('CSRF_SECRET must be at least 32 characters');
  } else if (csrfSecret === env.JWT_SECRET) {
    errors.push('CSRF_SECRET must not equal JWT_SECRET');
  }

  // Production: CORS_ORIGINS mandatory
  const corsOrigins = env.CORS_ORIGINS;
  if (!corsOrigins || corsOrigins.trim() === '') {
    errors.push('CORS_ORIGINS is required in production');
  } else {
    const origins = corsOrigins.split(',').map((o) => o.trim()).filter(Boolean);
    if (origins.length === 0) {
      errors.push('CORS_ORIGINS must contain at least one origin');
    }
    for (const origin of origins) {
      if (origin === '*') {
        errors.push('Wildcard origin not allowed in CORS_ORIGINS');
        continue;
      }
      try {
        const url = new globalThis.URL(origin);
        if (url.protocol !== 'https:') {
          errors.push(`Origin must use HTTPS in production: ${origin}`);
        }
        if (url.pathname !== '/' || url.search || url.hash) {
          errors.push(`Origin must not contain path/query/hash: ${origin}`);
        }
        if (url.username || url.password) {
          errors.push(`Origin must not contain credentials: ${origin}`);
        }
      } catch {
        errors.push(`Malformed origin in CORS_ORIGINS: ${origin}`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

@Injectable()
export class SecurityConfigValidator {
  validate(env: NodeJS.ProcessEnv = process.env): void {
    const result = validateSecurityConfig(env);
    if (!result.valid) {
      for (const err of result.errors) {
        console.error(`[SecurityConfig] ${err}`);
      }
      throw new Error(`Security configuration invalid: ${result.errors.join('; ')}`);
    }
  }
}
