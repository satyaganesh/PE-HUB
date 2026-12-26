import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Request } from 'express';
import * as crypto from 'crypto';

const CSRF_COOKIE = 'csrf_token';
const CSRF_HEADER = 'x-csrf-token';
const CSRF_SECRET = process.env.CSRF_SECRET ?? process.env.JWT_SECRET ?? 'dev-csrf-secret-change-me';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Token format: base64(nonce:timestamp:hmac)
function signToken(nonce: string, timestamp: number): string {
  const payload = `${nonce}:${timestamp}`;
  const hmac = crypto.createHmac('sha256', CSRF_SECRET).update(payload).digest('hex');
  return Buffer.from(`${payload}:${hmac}`).toString('base64url');
}

function verifyToken(token: string): boolean {
  try {
    const decoded = Buffer.from(token, 'base64url').toString();
    const parts = decoded.split(':');
    if (parts.length !== 3) return false;
    const [nonce, timestampStr, hmac] = parts;
    const timestamp = parseInt(timestampStr, 10);
    if (isNaN(timestamp)) return false;

    // Check expiry (15 minutes) with 60s clock skew allowance
    const age = Date.now() - timestamp;
    if (age > 15 * 60 * 1000) return false;
    if (age < -60 * 1000) return false; // future-dated beyond 60s skew

    // Verify HMAC
    const expectedHmac = crypto.createHmac('sha256', CSRF_SECRET).update(`${nonce}:${timestamp}`).digest('hex');
    if (hmac.length !== expectedHmac.length) return false;
    return crypto.timingSafeEqual(Buffer.from(hmac, 'hex'), Buffer.from(expectedHmac, 'hex'));
  } catch {
    return false;
  }
}

export function generateCsrfToken(): string {
  const nonce = crypto.randomBytes(16).toString('hex');
  return signToken(nonce, Date.now());
}

@Injectable()
export class CsrfGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    const method = req.method.toUpperCase();

    // Safe methods don't need CSRF validation
    if (SAFE_METHODS.has(method)) return true;

    // Bearer-only API clients: check if Authorization header present AND no cookies
    const hasCookieAuth = !!req.cookies?.access_token || !!req.cookies?.refresh_token;
    const hasBearer = !!req.headers.authorization?.startsWith('Bearer ');
    if (hasBearer && !hasCookieAuth) return true; // Bearer-only, no cookies

    // For cookie-authenticated requests (or requests with auth cookies), enforce CSRF
    if (!hasCookieAuth) {
      // No auth cookies at all — could be first-time login/register
      // Still validate Origin if present
      const origin = req.headers.origin;
    // Origin: null is explicitly rejected (not treated as absent)
    if (origin === 'null') {
      throw new ForbiddenException('CSRF: null origin rejected');
    }

    if (origin) {
        const allowedOrigins = (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',');
        if (!allowedOrigins.includes(origin)) {
          throw new ForbiddenException('CSRF: invalid origin');
        }
      }
      // For login/register without cookies, we still need CSRF protection
      // but we can't require a token that doesn't exist yet.
      // Instead, validate Origin strictly.
      return true;
    }

    // Cookie-authenticated: full CSRF validation
    const origin = req.headers.origin;
    const allowedOrigins = (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',');

    // Origin: null is explicitly rejected (not treated as absent)
    if (origin === 'null') {
      throw new ForbiddenException('CSRF: null origin rejected');
    }

    if (origin) {
      if (!allowedOrigins.includes(origin)) {
        throw new ForbiddenException('CSRF: invalid origin');
      }
    } else {
      // Missing Origin on state-changing cookie-authenticated request
      // Check Referer as fallback
      const referer = req.headers.referer;
      if (referer) {
        try {
          const refOrigin = new globalThis.URL(referer).origin;
          if (!allowedOrigins.includes(refOrigin)) {
            throw new ForbiddenException('CSRF: invalid referer');
          }
        } catch {
          throw new ForbiddenException('CSRF: malformed referer');
        }
      } else {
        // No Origin and no Referer — reject for cookie-authenticated mutations
        throw new ForbiddenException('CSRF: missing origin');
      }
    }

    // Signed double-submit: cookie must match header AND be validly signed
    const cookieToken = req.cookies?.[CSRF_COOKIE];
    const headerToken = req.headers[CSRF_HEADER] as string | undefined;

    if (!cookieToken || !headerToken) {
      throw new ForbiddenException('CSRF: missing token');
    }

    // Constant-time comparison (handle unequal lengths safely)
    if (cookieToken.length !== headerToken.length) {
      throw new ForbiddenException('CSRF: token mismatch');
    }
    if (!crypto.timingSafeEqual(Buffer.from(cookieToken), Buffer.from(headerToken))) {
      throw new ForbiddenException('CSRF: token mismatch');
    }

    // Verify signature and expiry
    if (!verifyToken(cookieToken)) {
      throw new ForbiddenException('CSRF: invalid or expired token');
    }

    return true;
  }
}
