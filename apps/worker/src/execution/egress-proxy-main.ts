import { EgressProxy } from './egress-proxy';

const port = parseInt(process.env.PROXY_PORT || '3128', 10);
const approvedDestinations = JSON.parse(process.env.APPROVED_DESTINATIONS || '[]');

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
