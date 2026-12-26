import { Injectable, CanActivate, ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Request } from 'express';
import * as crypto from 'crypto';

const CSRF_COOKIE = 'csrf_token';
const CSRF_HEADER = 'x-csrf-token';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

@Injectable()
export class CsrfGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    const method = req.method.toUpperCase();

    // Safe methods don't need CSRF validation
    if (SAFE_METHODS.has(method)) return true;

    // Bearer-only API clients (no cookies) are exempt
    const hasCookieAuth = !!req.cookies?.access_token;
    if (!hasCookieAuth) return true;

    // Validate Origin header
    const origin = req.headers.origin;
    const allowedOrigins = (process.env.CORS_ORIGINS ?? 'http://localhost:3000').split(',');
    if (origin && !allowedOrigins.includes(origin)) {
      throw new ForbiddenException('CSRF: invalid origin');
    }

    // Double-submit: cookie must match header
    const cookieToken = req.cookies?.[CSRF_COOKIE];
    const headerToken = req.headers[CSRF_HEADER] as string | undefined;

    if (!cookieToken || !headerToken) {
      throw new ForbiddenException('CSRF: missing token');
    }

    // Constant-time comparison
    if (cookieToken.length !== headerToken.length) {
      throw new ForbiddenException('CSRF: token mismatch');
    }
    if (!crypto.timingSafeEqual(Buffer.from(cookieToken), Buffer.from(headerToken))) {
      throw new ForbiddenException('CSRF: token mismatch');
    }

    return true;
  }
}
