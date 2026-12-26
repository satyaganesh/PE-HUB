const fs = require('fs');
const { DockerK6Executor } = require('/mnt/c/Users/divya/ganesh_projects/apps/worker/dist/worker/src/execution/docker-k6-executor');
function fakePrisma() { return { $disconnect: async () => {} }; }
function fakeQueue() { return { heartbeat: async () => {} }; }
const raw = fs.readFileSync('/mnt/c/Users/divya/AppData/Local/Temp/kilo/manual-exec7.txt', 'utf8');
const line = raw.split('\n').find((l) => l.includes('PEHUB_K6_SUMMARY_'));
const nonce = (line.match(/PEHUB_K6_SUMMARY_([0-9a-f]+):/) || [])[1];
const marker = 'PEHUB_K6_SUMMARY_' + nonce + ':';
const ex = new DockerK6Executor(fakePrisma(), fakeQueue());
const s = ex.extractJsonAfterMarker(line, marker);
console.log('extracted length:', s ? s.length : null);
const p = JSON.parse(s);
console.log('top-level keys:', Object.keys(p));
const m = p.metrics || {};
console.log('http_reqs:', JSON.stringify(m.http_reqs && m.http_reqs.values));
console.log('http_req_duration:', JSON.stringify(m.http_req_duration && m.http_req_duration.values));
console.log('http_req_failed:', JSON.stringify(m.http_req_failed && m.http_req_failed.values));
console.log('_pehub:', JSON.stringify(p._pehub));
console.log('state.testRunDurationMs:', p.state && p.state.testRunDurationMs);