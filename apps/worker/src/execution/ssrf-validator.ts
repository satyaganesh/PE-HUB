import { isIP } from 'net';
import { lookup } from 'dns/promises';

export interface SsrfValidationResult {
  allowed: boolean;
  reason?: string;
  resolvedAddresses?: string[];
}

const BLOCKED_IPV4_RANGES = [
  { prefix: '0.0.0.0', bits: 8 },       // unspecified
  { prefix: '10.0.0.0', bits: 8 },       // private (RFC 1918)
  { prefix: '100.64.0.0', bits: 10 },    // CGNAT (RFC 6598)
  { prefix: '127.0.0.0', bits: 8 },      // loopback
  { prefix: '169.254.0.0', bits: 16 },   // link-local + metadata
  { prefix: '172.16.0.0', bits: 12 },    // private (RFC 1918)
  { prefix: '192.168.0.0', bits: 16 },   // private (RFC 1918)
  { prefix: '224.0.0.0', bits: 4 },      // multicast
  { prefix: '240.0.0.0', bits: 4 },      // reserved
];

const METADATA_IPS = new Set(['169.254.169.254', '169.254.170.2']);

function ipToInt(ip: string): number {
  const parts = ip.split('.').map(Number);
  return ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
}

function isIpv4InCidr(ip: string, prefix: string, bits: number): boolean {
  const ipInt = ipToInt(ip);
  const prefixInt = ipToInt(prefix);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipInt & mask) === (prefixInt & mask);
}

function isBlockedIpv4(ip: string): boolean {
  if (METADATA_IPS.has(ip)) return true;
  return BLOCKED_IPV4_RANGES.some(({ prefix, bits }) => isIpv4InCidr(ip, prefix, bits));
}

function isBlockedIpv6(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // unique-local fc00::/7
  if (lower.startsWith('fe80')) return true; // link-local
  if (lower.startsWith('ff')) return true; // multicast
  // IPv4-mapped IPv6
  const v4Match = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (v4Match) return isBlockedIpv4(v4Match[1]);
  return false;
}

function isBlockedIp(ip: string): boolean {
  if (isIP(ip) === 4) return isBlockedIpv4(ip);
  if (isIP(ip) === 6) return isBlockedIpv6(ip);
  return true; // unknown format = block
}

export async function validateDestination(hostname: string): Promise<SsrfValidationResult> {
  // Reject alternate IP representations (octal, hex, dword)
  if (/^0[0-7]/.test(hostname) || /^0x/i.test(hostname) || /^\d+$/.test(hostname)) {
    return { allowed: false, reason: 'alternate_ip_representation' };
  }

  // If hostname is already an IP, check directly
  if (isIP(hostname) !== 0) {
    if (isBlockedIp(hostname)) {
      return { allowed: false, reason: 'blocked_ip_address' };
    }
    return { allowed: true, resolvedAddresses: [hostname] };
  }

  // Resolve DNS
  try {
    const addresses = await lookup(hostname, { all: true, family: 0 });
    const resolved = addresses.map((a) => a.address);

    if (resolved.length === 0) {
      return { allowed: false, reason: 'no_dns_resolution' };
    }

    // Fail-closed: if ANY resolved address is blocked, reject
    for (const addr of resolved) {
      if (isBlockedIp(addr)) {
        return { allowed: false, reason: `blocked_resolved_address: ${addr}`, resolvedAddresses: resolved };
      }
    }

    return { allowed: true, resolvedAddresses: resolved };
  } catch {
    return { allowed: false, reason: 'dns_resolution_failed' };
  }
}

export function isBlockedDestination(ip: string): boolean {
  return isBlockedIp(ip);
}
