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

interface DiagEvent {
  cid: string;
  event: string;
  [key: string]: unknown;
}

export class EgressProxy {
  private server: Server;
  private connections = 0;
  private healthServer: any;
  private cidCounter = 0;

  private log(cid: string, event: string, fields: Record<string, unknown> = {}): void {
    const entry: DiagEvent = { cid, event, ts: new Date().toISOString(), ...fields };
    console.log(JSON.stringify(entry));
  }

  constructor(private options: EgressProxyOptions) {
    this.server = createServer((req, res) => {
      if (req.url === '/health' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok', policyLoaded: true, connections: this.connections }));
        return;
      }
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Direct HTTP proxy requests not allowed; use CONNECT for HTTPS');
    });

    this.server.on('connect', (req, clientSocket, head) => {
      this.handleConnect(req, clientSocket, head);
    });
  }

  private async handleConnect(req: any, clientSocket: any, head: Buffer): Promise<void> {
    const cid = `c${++this.cidCounter}`;
    const start = Date.now();
    const [hostname, portStr] = (req.url || '').split(':');
    const port = parseInt(portStr, 10) || 443;

    this.log(cid, 'connect_received', {
      hostname,
      port,
      clientDestroyed: clientSocket.destroyed,
    });

    const validationStart = Date.now();
    const validation = await this.validateDestination(hostname, port);
    this.log(cid, 'validation_completed', {
      allowed: validation.allowed,
      reason: validation.reason,
      resolvedIpPresent: validation.resolvedIp != null,
      resolvedIpValid: validation.resolvedIp ? isIP(validation.resolvedIp) !== 0 : false,
      durationMs: Date.now() - validationStart,
    });

    if (!validation.allowed) {
      clientSocket.write(`HTTP/1.1 403 Forbidden\r\n\r\n${validation.reason}\r\n`);
      clientSocket.destroy();
      this.log(cid, 'rejected', { reason: validation.reason, durationMs: Date.now() - start });
      return;
    }

    if (this.connections >= this.options.maxConnections) {
      clientSocket.write('HTTP/1.1 503 Service Unavailable\r\n\r\nToo many connections\r\n');
      clientSocket.destroy();
      this.log(cid, 'rejected', { reason: 'max_connections', durationMs: Date.now() - start });
      return;
    }

    this.connections++;

    let clientClosedFirst = false;
    let targetClosedFirst = false;
    let clientToTargetBytes = 0;
    let targetToClientBytes = 0;
    let connectCompleted = false;
    let connectError: string | null = null;
    let timedOut = false;
    let tunnelClosedLogged = false;
    let targetSocket: any;

    const logTunnelClosed = () => {
      if (tunnelClosedLogged) return;
      tunnelClosedLogged = true;
      this.log(cid, 'tunnel_closed', {
        clientClosedFirst,
        targetClosedFirst,
        timedOut,
        connectCompleted,
        connectError,
        clientToTargetBytes,
        targetToClientBytes,
        elapsedMs: Date.now() - start,
      });
    };

    this.log(cid, 'outbound_attempt', {
      host: validation.resolvedIp,
      port,
      resolvedIpPresent: validation.resolvedIp != null,
    });

    const attemptStart = Date.now();
    targetSocket = connect(port, validation.resolvedIp!, () => {
      connectCompleted = true;
      // Register byte counters before any data flows
      targetSocket.on('data', (chunk: Buffer) => { targetToClientBytes += chunk.length; });
      clientSocket.on('data', (chunk: Buffer) => { clientToTargetBytes += chunk.length; });
      this.log(cid, 'outbound_connected', {
        remoteAddress: targetSocket.remoteAddress,
        remotePort: targetSocket.remotePort,
        localAddress: targetSocket.localAddress,
        localPort: targetSocket.localPort,
        durationMs: Date.now() - attemptStart,
      });
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      this.log(cid, 'connect_response_written', { elapsedMs: Date.now() - start });
      if (head && head.length) {
        clientToTargetBytes += head.length;
        targetSocket.write(head);
      }
      targetSocket.pipe(clientSocket);
      clientSocket.pipe(targetSocket);
    });

    targetSocket.on('error', (err: Error) => {
      connectError = (err as any)?.code || err.message;
      this.log(cid, 'outbound_error', {
        code: (err as any)?.code,
        message: err.message,
        connectCompleted,
        elapsedMs: Date.now() - start,
      });
      clientSocket.destroy();
    });

    const timeoutHandle = setTimeout(() => {
      if (!clientSocket.destroyed) {
        timedOut = true;
        this.log(cid, 'timeout_fired', {
          connectCompleted,
          elapsedMs: Date.now() - start,
          clientDestroyed: clientSocket.destroyed,
          targetDestroyed: targetSocket.destroyed,
        });
        clientSocket.destroy();
      }
    }, this.options.connectionTimeoutMs);

    // Single coordinated close handler
    const handleClose = (source: 'client' | 'target', hadError?: boolean) => {
      if (source === 'client') {
        if (!targetClosedFirst && !clientClosedFirst) clientClosedFirst = true;
        this.log(cid, 'client_close', {
          targetClosedFirst,
          targetDestroyed: targetSocket.destroyed,
          connectCompleted,
          elapsedMs: Date.now() - start,
        });
        this.connections--;
        targetSocket.destroy();
      } else {
        if (!clientClosedFirst && !targetClosedFirst) targetClosedFirst = true;
        this.log(cid, 'target_close', {
          hadError: !!hadError,
          clientClosedFirst,
          clientDestroyed: clientSocket.destroyed,
          connectCompleted,
          clientToTargetBytes,
          targetToClientBytes,
          elapsedMs: Date.now() - start,
        });
        clientSocket.destroy();
      }
      clearTimeout(timeoutHandle);
      logTunnelClosed();
    };

    clientSocket.on('close', () => handleClose('client'));
    targetSocket.on('close', (hadError?: boolean) => handleClose('target', hadError));
  }

  private async validateDestination(hostname: string, port: number): Promise<{ allowed: boolean; reason?: string; resolvedIp?: string }> {
    const approved = this.options.approvedDestinations.find(
      (d) => d.hostname === hostname && (d.port === 0 || d.port === port),
    );
    if (!approved) {
      return { allowed: false, reason: 'destination_not_approved' };
    }
    if (isIP(hostname) !== 0) {
      if (this.isBlockedIp(hostname)) {
        return { allowed: false, reason: 'blocked_ip_address' };
      }
      return { allowed: true, resolvedIp: hostname };
    }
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
      return { allowed: true, resolvedIp: addresses[0].address };
    } catch {
      return { allowed: false, reason: 'dns_resolution_failed' };
    }
  }

  private isBlockedIp(ip: string): boolean {
    if (isIP(ip) === 4) {
      const parts = ip.split('.').map(Number);
      if (ip === '169.254.169.254' || ip === '169.254.170.2') return true;
      if (parts[0] === 127) return true;
      if (parts[0] === 10) return true;
      if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
      if (parts[0] === 192 && parts[1] === 168) return true;
      if (parts[0] === 169 && parts[1] === 254) return true;
      if (parts[0] >= 224) return true;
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
