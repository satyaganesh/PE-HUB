# Authentication Security Audit

## Token Storage
- Location: Browser cookie named `access_token`
- Set by: Client-side JS via document.cookie in apps/web/src/lib/auth.ts
- JavaScript-readable: YES (NOT HttpOnly)
- Cookie flags: Max-Age, Path=/, SameSite=Lax
- Missing: HttpOnly, Secure, Domain scoping

## Backend Auth Support
- HttpOnly cookies: NOT supported (API does not issue Set-Cookie)
- Token delivery: JSON response body, stored in cookie via JS
- Authorization: Bearer token in Authorization header
- Refresh tokens: NOT implemented
- Session revocation: NOT implemented

## Security Assessment
1. XSS token theft: Access token is JS-readable
2. No Secure flag: Transmitted over HTTP in dev
3. No server-side session invalidation
4. No refresh-token rotation or reuse detection

## Migration Required
Backend-issued HttpOnly cookies with Secure, SameSite=Strict, short-lived access tokens, refresh-token rotation, and CSRF protection. This is a dedicated milestone requiring coordinated backend+frontend changes.

## Status
| Control | Status |
| HttpOnly cookie | NOT IMPLEMENTED |
| Secure flag | NOT SET (dev only) |
| SameSite | Lax |
| Refresh rotation | NOT IMPLEMENTED |
| Reuse detection | NOT IMPLEMENTED |
