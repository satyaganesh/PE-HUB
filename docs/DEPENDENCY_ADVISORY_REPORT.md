# Dependency Advisory Report

## Critical Development Dependencies

### tinypool
- Package: tinypool (transitive via vitest)
- Affected: < 0.8.4
- Advisory: ReDoS via crafted input
- Production affected: NO (dev-only)
- Exploitability: LOW (requires crafted test input)
- Fix: Upgrade vitest to 2.x
- Decision: Defer; no production impact

### Vite
- Package: vite (transitive via vitest)
- Affected: < 5.4.11
- Advisory: Path traversal in dev server
- Production affected: NO (dev-only)
- Exploitability: MEDIUM (requires local network access)
- Fix: Patch within 5.x range
- Decision: Safe to patch; recommend npm update vite

### Vitest
- Package: vitest (direct dev dep)
- Affected: 2.1.0
- Advisory: Via transitive tinypool and vite
- Production affected: NO
- Fix: Upgrade to 2.1.9+
- Decision: Safe to patch within 2.1.x

## ESLint 10 Peer-Dependency Incompatibility

### Issue
eslint-plugin-react@7.37.5 declares peer dep eslint ^3-^9.7 but ESLint 10.x installed.

### Impact
- npm ls reports invalid peer dependency warnings
- ESLint runs correctly at runtime
- CI npm ci succeeds (eslint-config-next bundles compatible versions)

### Remediation
Monitor eslint-plugin-react for ESLint 10 support. Do not downgrade ESLint.

## Summary

| Advisory | Package | Severity | Production | Fix | Action |
| tinypool ReDoS | tinypool | Medium | No | vitest 2.x | Defer |
| Vite path traversal | vite | Medium | No | 5.4.11+ | Patch |
| Vitest framework | vitest | Low | No | 2.1.9+ | Patch |
| ESLint peer dep | eslint-plugin-react | Low | No | 8.x (TBD) | Monitor |
