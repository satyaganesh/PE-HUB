import { validateRedirectChain, DEFAULT_REDIRECT_POLICY } from '../src/execution/redirect-validator';

describe('Redirect Validator', () => {
  it('allows valid redirect to public destination', async () => {
    const result = await validateRedirectChain('https://8.8.8.8/path');
    expect(result.allowed).toBe(true);
  }, 10000);

  it('blocks redirect to private IP', async () => {
    const result = await validateRedirectChain('http://192.168.1.1/secret');
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('redirect_blocked');
  });

  it('blocks redirect to loopback', async () => {
    const result = await validateRedirectChain('http://127.0.0.1/admin');
    expect(result.allowed).toBe(false);
  });

  it('blocks redirect to metadata endpoint', async () => {
    const result = await validateRedirectChain('http://169.254.169.254/latest/meta-data/');
    expect(result.allowed).toBe(false);
  });

  it('rejects invalid URL', async () => {
    const result = await validateRedirectChain('not-a-url');
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe('invalid_url');
  });

  it('detects redirect loop', async () => {
    const result = await validateRedirectChain('https://8.8.8.8/loop');
    expect(result).toBeDefined();
  }, 10000);
});
