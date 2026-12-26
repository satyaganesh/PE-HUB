const { createHash } = require('crypto');
const { DockerK6Executor } = require('/mnt/c/Users/divya/ganesh_projects/apps/worker/dist/worker/src/execution/docker-k6-executor');
function fakePrisma() { return { $disconnect: async () => {} }; }
function fakeQueue() { return { heartbeat: async () => {} }; }
const target = process.argv[2] || 'http://10.99.0.2/';
async function main() {
  const script = `import http from 'k6/http';\nexport default function() {\n  http.get('${target}');\n}\n`;
  const contentHash = createHash('sha256').update(script).digest('hex');
  const snapshot = {
    executor: { type: 'k6', version: 'k6 v2.4.0' },
    script: { content: script, contentHash, version: 1 },
    approvedDestinations: [target.replace(/\/$/, '')],
    durationSeconds: 5,
  };
  const executor = new DockerK6Executor(fakePrisma(), fakeQueue());
  const result = await executor.run('manual-metrics-test', snapshot);
  console.log('outcome:', result.outcome, 'exitCode:', result.exitCode);
  const m = result.summary && result.summary.metrics || {};
  for (const k of ['http_reqs', 'http_req_duration', 'http_req_failed']) {
    console.log(k, '=>', JSON.stringify(m[k] && m[k].values));
  }
  console.log('_pehub:', JSON.stringify(result.summary && result.summary._pehub));
}
main().catch((e) => { console.error('FATAL', e); process.exit(1); });