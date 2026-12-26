import { validateDestination, isBlockedDestination } from '../src/execution/ssrf-validator';

describe('SSRF Validator', () => {
  describe('Blocked IP addresses', () => {
    it('blocks loopback 127.0.0.1', async () => {
      const result = await validateDestination('127.0.0.1');
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('blocked_ip_address');
    });

    it('blocks private 10.0.0.1', async () => {
      const result = await validateDestination('10.0.0.1');
      expect(result.allowed).toBe(false);
    });

    it('blocks private 172.16.0.1', async () => {
      const result = await validateDestination('172.16.0.1');
      expect(result.allowed).toBe(false);
    });

    it('blocks private 192.168.1.1', async () => {
      const result = await validateDestination('192.168.1.1');
      expect(result.allowed).toBe(false);
    });

    it('blocks link-local 169.254.1.1', async () => {
      const result = await validateDestination('169.254.1.1');
      expect(result.allowed).toBe(false);
    });

    it('blocks metadata endpoint 169.254.169.254', async () => {
      const result = await validateDestination('169.254.169.254');
      expect(result.allowed).toBe(false);
    });

    it('blocks CGNAT 100.64.0.1', async () => {
      const result = await validateDestination('100.64.0.1');
      expect(result.allowed).toBe(false);
    });

    it('blocks multicast 224.0.0.1', async () => {
      const result = await validateDestination('224.0.0.1');
      expect(result.allowed).toBe(false);
    });

    it('blocks unspecified 0.0.0.0', async () => {
      const result = await validateDestination('0.0.0.0');
      expect(result.allowed).toBe(false);
    });

    it('blocks IPv6 loopback ::1', async () => {
      const result = await validateDestination('::1');
      expect(result.allowed).toBe(false);
    });

    it('blocks IPv6 unique-local fc00::1', async () => {
      const result = await validateDestination('fc00::1');
      expect(result.allowed).toBe(false);
    });

    it('blocks IPv6 link-local fe80::1', async () => {
      const result = await validateDestination('fe80::1');
      expect(result.allowed).toBe(false);
    });

    it('blocks IPv4-mapped IPv6 ::ffff:127.0.0.1', async () => {
      const result = await validateDestination('::ffff:127.0.0.1');
      expect(result.allowed).toBe(false);
    });

    it('blocks alternate IP representation (dword)', async () => {
      const result = await validateDestination('2130706433');
      expect(result.allowed).toBe(false);
      expect(result.reason).toBe('alternate_ip_representation');
    });
  });

  describe('Allowed destinations', () => {
    it('allows public IP 8.8.8.8', async () => {
      const result = await validateDestination('8.8.8.8');
      expect(result.allowed).toBe(true);
    });

    it('allows public IP 1.1.1.1', async () => {
      const result = await validateDestination('1.1.1.1');
      expect(result.allowed).toBe(true);
    });
  });

  describe('isBlockedDestination', () => {
    it('returns true for blocked IPs', () => {
      expect(isBlockedDestination('127.0.0.1')).toBe(true);
      expect(isBlockedDestination('169.254.169.254')).toBe(true);
    });

    it('returns false for public IPs', () => {
      expect(isBlockedDestination('8.8.8.8')).toBe(false);
    });
  });
});
