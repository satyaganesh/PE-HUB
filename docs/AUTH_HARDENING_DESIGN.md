# Authentication Hardening Design — Day 33

## Current Authentication Flow

1. User submits credentials to POST /auth/login
2. AuthService validates credentials, generates JWT access token (15min) and random refresh token
3. Refresh token hashed with argon2, stored in User.refreshTokenHash
4. Response returns { accessToken, refreshToken, user } in JSON body
5. Frontend stores access token in JS-readable cookie (access_token, SameSite=Lax)
6. Frontend sends Bearer token in Authorization header for API requests
7. Refresh: frontend sends refresh token in request body to POST /auth/refresh
8. Logout: frontend clears cookie, calls POST /auth/logout

## Gaps Identified
- Access token in JS-readable cookie (XSS theft risk)
- No HttpOnly flag
- No Secure flag (dev only)
- No CSRF protection (mitigated by Bearer header, but fragile)
- No server-side session invalidation on logout
- Refresh token returned in JSON (exposed to JS)

## Proposed Authentication Flow

1. User submits credentials to POST /auth/login
2. AuthService validates, generates JWT access token (15min) and random refresh token
3. Refresh token hashed with argon2, stored in User.refreshTokenHash
4. Backend sets HttpOnly cookies:
   - `access_token=<jwt>; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=900`
   - `refresh_token=<token>; HttpOnly; Secure; SameSite=Strict; Path=/auth/refresh; Max-Age=604800`
5. Response returns { user } only (no tokens in body)
6. Frontend sends requests with credentials: 'include' (cookies sent automatically)
7. Refresh: backend reads refresh_token from cookie, issues new tokens, sets new cookies
8. Logout: backend clears cookies, revokes refresh token family

## Cookie Configuration

| Cookie | HttpOnly | Secure | SameSite | Path | Max-Age |
|--------|----------|--------|----------|------|---------|
| access_token | Yes | Yes (prod) | Strict | / | 900s (15min) |
| refresh_token | Yes | Yes (prod) | Strict | /auth/refresh | 604800s (7 days) |
| csrf_token | No | Yes (prod) | Strict | / | 900s |

## Threat Model

- XSS: HttpOnly cookies prevent JS access to tokens
- CSRF: SameSite=Strict + CSRF token for state-changing requests
- Token theft: Refresh token rotation + reuse detection
- Session fixation: New tokens issued on login
- Brute force: Rate limiting (existing)

## Refresh-Token Lifecycle

1. Login: Generate refresh token, hash with argon2, store in refreshTokenHash, consumed=false
2. Refresh: Verify refresh token against hash, mark consumed=true, generate new token, store old hash in previousRefreshTokenHash, store new hash in refreshTokenHash
3. Reuse detection: If a consumed token is presented, revoke entire token family (clear all hashes)
4. Expiry: Refresh token expires after 7 days (enforced by cookie Max-Age and DB cleanup)
5. Logout: Clear all refresh token fields

## CSRF Strategy

- Double-submit cookie pattern: csrf_token cookie (readable by JS) + X-CSRF-Token header
- Backend validates that cookie value matches header value
- SameSite=Strict as defense-in-depth
- Origin/Referer validation for additional protection

## Session Revocation

- Logout: Clears cookies, nullifies refresh token hash, marks consumed
- Access token: Not immediately revoked (bounded by 15min expiry)
- Refresh token family: Revoked on reuse detection
- Cross-device: Not supported in current design (single session per user)

## Migration Strategy

1. Phase 1: Backend issues both Bearer (JSON) and HttpOnly cookies (backward compatible)
2. Phase 2: Frontend migrates to cookie-based auth
3. Phase 3: Remove Bearer token support (breaking change, documented)

## Compatibility

- Existing API clients using Bearer tokens continue to work (Authorization header still supported)
- Frontend migration is required for cookie-based auth
- No database schema changes needed (existing refreshTokenHash fields suffice)
