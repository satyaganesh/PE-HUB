import { EgressProxy } from './egress-proxy';

const port = parseInt(process.env.PROXY_PORT || '3128', 10);
const rawDestinations = JSON.parse(process.env.APPROVED_DESTINATIONS || '[]');
// Accept both string form ("http://host:port") and object form ({hostname, port}).
const approvedDestinations = rawDestinations.map((d: any) => {
  if (typeof d === 'string') {
    const url = new globalThis.URL(d);
    return { hostname: url.hostname, port: url.port ? parseInt(url.port, 10) : (url.protocol === 'https:' ? 443 : 80) };
  }
  return { hostname: d.hostname, port: d.port ?? 0 };
});

const proxy = new EgressProxy({
  port,
  approvedDestinations,
  connectionTimeoutMs: 30000,
  maxConnections: 10,
});

proxy.start().then(() => {
  console.log(`Egress proxy listening on port ${port}`);
  console.log(`Approved destinations: ${approvedDestinations.length}`);
}).catch((err) => {
  console.error('Failed to start egress proxy:', err);
  process.exit(1);
});

// Graceful shutdown
process.on('SIGTERM', async () => {
  await proxy.stop();
  process.exit(0);
});
process.on('SIGINT', async () => {
  await proxy.stop();
  process.exit(0);
});
