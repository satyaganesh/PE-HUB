import { createServer, Server } from 'http';
import { connect } from 'net';
import { lookup } from 'dns/promises';
import { isIP } from 'net';

interface ApprovedDestination {
  hostname: string;
  port: number;
}

interface EgressProxyOptions {
  port: number;
  approvedDestinations: ApprovedDestination[];
  connectionTimeoutMs: number;
  maxConnections: number;
}

export class EgressProxy {
  private server: Server;
  private connections = 0;

  private healthServer: any;

  // Add health endpoint to the HTTP server
  constructor(private options: EgressProxyOptions) {
    this.server = createServer((req, res) => {
      if (req.url === '/health' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', policyLoaded: true, connections: this.connections }));
        return;
      }
      // HTTP proxy requests (non-CONNECT) are not allowed
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Direct HTTP proxy requests not allowed; use CONNECT for HTTPS');
    });

    this.server.on('connect', (req, clientSocket, head) => {
      this.handleConnect(req, clientSocket, head);
    });
  }

  private async handleConnect(req: any, clientSocket: any, head: Buffer): Promise<void> {
    const [hostname, portStr] = (req.url || '').split(':');
    const port = parseInt(portStr, 10) || 443;

    // Validate destination
    const validation = await this.validateDestination(hostname, port);
    if (!validation.allowed) {
      clientSocket.write(`HTTP/1.1 403 Forbidden\r\n\r\n${validation.reason}\r\n`);
      clientSocket.destroy();
      return;
    }

    if (this.connections >= this.options.maxConnections) {
      clientSocket.write('HTTP/1.1 503 Service Unavailable\r\n\r\nToo many connections\r\n');
      clientSocket.destroy();
      return;
    }

    this.connections++;

    const targetSocket = connect(port, validation.resolvedIp!, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      targetSocket.write(head);
      targetSocket.pipe(clientSocket);
      clientSocket.pipe(targetSocket);
    });

    targetSocket.on('error', () => {
      clientSocket.destroy();
    });

    clientSocket.on('close', () => {
      this.connections--;
      targetSocket.destroy();
    });

    targetSocket.on('close', () => {
      clientSocket.destroy();
    });

    // Timeout
    setTimeout(() => {
      if (!clientSocket.destroyed) {
        clientSocket.destroy();
      }
    }, this.options.connectionTimeoutMs);
  }

  private async validateDestination(hostname: string, port: number): Promise<{ allowed: boolean; reason?: string; resolvedIp?: string }> {
    // Check approved destinations
    const approved = this.options.approvedDestinations.find(
      (d) => d.hostname === hostname && (d.port === 0 || d.port === port),
    );
    if (!approved) {
      return { allowed: false, reason: 'destination_not_approved' };
    }

    // Validate IP/hostname
    if (isIP(hostname) !== 0) {
      if (this.isBlockedIp(hostname)) {
        return { allowed: false, reason: 'blocked_ip_address' };
      }
      return { allowed: true, resolvedIp: hostname };
    }

    // DNS resolution
    try {
      const addresses = await lookup(hostname, { all: true, family: 0 });
      if (addresses.length === 0) {
        return { allowed: false, reason: 'no_dns_resolution' };
      }

      for (const addr of addresses) {
        if (this.isBlockedIp(addr.address)) {
          return { allowed: false, reason: `blocked_resolved_address: ${addr.address}` };
        }
      }

      // Connect to first validated address
      return { allowed: true, resolvedIp: addresses[0].address };
    } catch {
      return { allowed: false, reason: 'dns_resolution_failed' };
    }
  }

  private isBlockedIp(ip: string): boolean {
    if (isIP(ip) === 4) {
      const parts = ip.split('.').map(Number);
      const int = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
      // Block private, loopback, link-local, metadata
      if (ip === '169.254.169.254' || ip === '169.254.170.2') return true;
      if (parts[0] === 127) return true; // loopback
      if (parts[0] === 10) return true; // private
      if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true; // private
      if (parts[0] === 192 && parts[1] === 168) return true; // private
      if (parts[0] === 169 && parts[1] === 254) return true; // link-local
      if (parts[0] >= 224) return true; // multicast/reserved
      return false;
    }
    if (isIP(ip) === 6) {
      const lower = ip.toLowerCase();
      if (lower === '::1' || lower === '::') return true;
      if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
      if (lower.startsWith('fe80')) return true;
      if (lower.startsWith('ff')) return true;
      const v4Match = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
      if (v4Match) return this.isBlockedIp(v4Match[1]);
      return false;
    }
    return true;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.listen(this.options.port, () => resolve());
      this.server.on('error', reject);
    });
  }

  stop(): Promise<void> {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
    });
  }
}
