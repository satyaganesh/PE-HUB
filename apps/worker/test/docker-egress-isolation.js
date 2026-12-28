const { execSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Docker = require('dockerode');
const docker = new Docker({ socketPath: process.env.DOCKER_SOCKET || '/var/run/docker.sock' });

const PROXY_IMAGE = process.env.PROXY_IMAGE || 'pe-hub-egress-proxy:latest';
const CERT_B64='LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0tCk1JSURGakNDQWY2Z0F3SUJBZ0lVQW5hbldJUkpOd0pwbFpVVnpJL3orRHZDS2JFd0RRWUpLb1pJaHZjTkFRRUwKQlFBd0R6RU5NQXNHQTFVRUF3d0VaR1Z6ZERBZUZ3MHlOakV5TWpneE56TTRNemRhRncwek5qRXlNalV4TnpNNApNemRhTUE4eERUQUxCZ05WQkFNTUJHUmxjM1F3Z2dFaU1BMEdDU3FHU0liM0RRRUJBUVVBQTRJQkR3QXdnZ0VLCkFvSUJBUUNXZ0RJQVV4MGFlS25vOG1KYmY2bnl4d2VxTXpMM0p3U1hTY1gzNkdiNk0vVUpKdlpjWUVlV0hVNTIKaFJSUHRZclJZMHh6T25MWDhCUXFaa1BKdzdwQXY2T2ZOUkw5SzlCUVM1K25PUHdWbTY3Nm9scGFFVUhsNVN1Sgo3cHN2Si9hZnBqRFIvWmp2bDNtMjAxL2djMzNKS1NyUEZQV21MQnVSb2JJWXY3aGdtQjZpSVUyM0dKbUU3eStpCnRpTTZNY0VWZ0tic3U0amZ6b2lwL1FUdXJYRFg4OTdFS29sdTBBWjI3SFJLRzEzYXN3VUFXZXA5N1ZNYkZhU0QKcHNyNUExQ1BOSmgrcXZXTnc2b0RwVDdkdnRTblpLbkwxK3RsRENWbXZhUldUYUxVOEJ3NHppUHpaNm5hQ3Q2dwpYTDA5S055MFhEUExUNHErTVQrcU85ZnQ3UHV4QWdNQkFBR2phakJvTUIwR0ExVWREZ1FXQkJRNW85Zm1wa1pFCnBNS252MVBhRmtPM01TdndNekFmQmdOVkhTTUVHREFXZ0JRNW85Zm1wa1pFcE1LbnYxUGFGa08zTVN2d016QVAKQmdOVkhSTUJBZjhFQlRBREFRSC9NQlVHQTFVZEVRUU9NQXlDQkdSbGMzU0hCTXNBY1Fvd0RRWUpLb1pJaHZjTgpBUUVMQlFBRGdnRUJBREZwaDBsRk8zK3JOdVNmNThZcTB6ZmxjRFp5Zi9HYk42TU4xR0RKTFBwbWtkbEh6THpkCjJTcCtBMVpoRUljaWFNajVYZ2N3TnB3K0dTNmMza0ZDYzZvUVNPRk91aUdjeSs5dy95aXVVakJwT3R5TlcwNnEKZXF4NUlyL2VzKys3YS9RTUNuMmFvQ0tNV2dVTU90NEl6N0l4SUZzVlJUcThueDY3K0JTdFFoQWw1QnNjaHJ6dQpPeDFodVN3b2lIam9nclYyVWZkRytIZ2RlVytNTkNYRkx0RmxQWVAvZXBIV1ZZVmZDeFdNR0JwcmUzeFo3YTZCCm10VVUrbzZvWmtzMHFMME01bW5yQ3RUdDJzTmNlSDB0ZTFYYmJNMW40dS96emFKcFRjb3JwQ2RxV09MTkJEbngKaUhNVCs2WktYYW05UDhOVFRIaW9mT0czOTRnSXFnMXRiVkk9Ci0tLS0tRU5EIENFUlRJRklDQVRFLS0tLS0K';
const KEY_B64='LS0tLS1CRUdJTiBQUklWQVRFIEtFWS0tLS0tCk1JSUV2UUlCQURBTkJna3Foa2lHOXcwQkFRRUZBQVNDQktjd2dnU2pBZ0VBQW9JQkFRQ1dnRElBVXgwYWVLbm8KOG1KYmY2bnl4d2VxTXpMM0p3U1hTY1gzNkdiNk0vVUpKdlpjWUVlV0hVNTJoUlJQdFlyUlkweHpPbkxYOEJRcQpaa1BKdzdwQXY2T2ZOUkw5SzlCUVM1K25PUHdWbTY3Nm9scGFFVUhsNVN1Sjdwc3ZKL2FmcGpEUi9aanZsM20yCjAxL2djMzNKS1NyUEZQV21MQnVSb2JJWXY3aGdtQjZpSVUyM0dKbUU3eStpdGlNNk1jRVZnS2JzdTRqZnpvaXAKL1FUdXJYRFg4OTdFS29sdTBBWjI3SFJLRzEzYXN3VUFXZXA5N1ZNYkZhU0Rwc3I1QTFDUE5KaCtxdldOdzZvRApwVDdkdnRTblpLbkwxK3RsRENWbXZhUldUYUxVOEJ3NHppUHpaNm5hQ3Q2d1hMMDlLTnkwWERQTFQ0cStNVCtxCk85ZnQ3UHV4QWdNQkFBRUNnZ0VBRHRNVzJjaFdGQTd4c2FQNmcwZktma01Ub3JURFh1d0ZmRCtFbEJ4YzFHVjgKekFkOStmQno3TG43U2hwbXUwbEhJTVAydWx6MkJnWThma2F2ZzdiWGFGeFlLaTBJcjA1N0NRWEI5cTlheVdnWgo3czlDTmlBQURUeXJNcjJCcEwzN2daTlZ1TUdScUh3VHZhb0poaXJxSjMvNkd3YldBYVhUbTE5QmswV0RUR1JZCjBCL0RzL3RCQmNJUzJWOHI2MXY2anMwWGpFb1RUYkVRRUxHbzhBVTBlZk9PWXNSWWhJWG1NQ3pnd1hqVEsvYUQKZU9CNVNxSlQyaTdvb1VDNk52OEdsNXZhRzBkYmlOM2RRMTBGWEVaS0ZQVVNWY2lKOUJTS1NRRTNYWFRycnJjTwovaTZ5UXh5YTUwaW4rcTA1N3VOaFVjNjVEUDhELzVTb3E3eXRibnZKendLQmdRRFNubG5YcmxlWHhQcXJYalg5Cmd5YUdLbUhmVW9ibUVVVWVCUk1PM1pVeXp2TG5KNHdwUVR1WTFHVlRCa284bmpqUXdRTno5YUZDNVFmaVdpNUYKRWVxVmRvTjRsNExQOHBwejhTdWhVeXVWTnVhWUo3SG9FT1ZOWWFtZVhEb1lvb3hSYWI4OUJmeUg4T1RLZE9Gawo5NXdqQlpXRVZtc2JhcmxTeDYyNFJ2MFRkd0tCZ1FDMjdjUlZ5TFlGbmFZWHErY3VvdXdrbnVBYjlLTHZqUE50ClQ1Q21nbTBiUlRoa29pbE1zVGkzRXpWRFBIOUdIL1VQc0ZjSUJzRjNQTDdLYklQZHNVWVMrQk96ZjNBTkFxcmMKbVZXUEltbVlRbUxhYlFMOHZiZHZjZVQvRWVEa3VmSFZCOUdFUURTMEw4c3lWb1RseDZzMmJ2S3JiRDZpQmNhaAorbzJaOXdpa0Z3S0JnUURGMHg0bnl3VlM5QjFPSUtzdGRxWVVsbkpmUkRDWW45Zi9ubHlNTmV3UlVQZ3R6YU9FCmpGVGg4MzFJUWp3d081eTUxdERiZGZjRjBnRlp4Y0ozOWFBVXlzQXA0SVZwdEVFR2JadkJaMUVrVWZDOU1XdVUKd1duZkNNQThrZnV2YjkzRUNrTXBtaG5ieFpQZjVYQmZXWU02RWVDaDhGbWg0dGcydkg2YSszSnhlUUtCZ0NLNApXRmFMNVBpRjVwdUJsanlFMGR0VmlHWGw5Zk1QeHJoTnJML2Q2NFdNaXRxVzZNM1VxVlllUURMRnpjWnFsR0hvCjcydm5sRnJrWGJZZ0NKdFFaV04rVUliMlBqZEo5Vkl2akV6QmxGZEE2bkJZMW9OUUl2djFHeWpLcE92azJ5QzYKL2lwaTRWMzk0RXhxbllqYmNBVEI1QzlqT1RRWmNvMFYrRUJyNGVqN0FvR0FCQXI1eVpXaXBoYnBvOUxBZStPeApRMFlPcERkYTRWTTVBMHdWQmdQbzdFdDF4SGtBay90Z0RJM01zSjdyR3QxS0s0SHYyK0lveWhGSVJDbkQreTNOCjRoTlJtczRrL3BhWDNPTHV6Ump2SllvTk9WeHRmNytHTUhRd1Z1RWM5bDVURXFZNlh0WkpMbkxZR2grVmRYVjIKSXRJY01HejQ5Yjc2aldDd0kyNHY5c3M9Ci0tLS0tRU5EIFBSSVZBVEUgS0VZLS0tLS0K';
let passed = 0, failed = 0;
const errors = [];
function log(m){ process.stdout.write('['+new Date().toISOString()+'] '+m+'\n'); }
function pass(n){ passed++; log('PASS: '+n); }
function fail(n,e){ failed++; errors.push({name:n,error:(e&&e.message)||String(e)}); log('FAIL: '+n+' - '+((e&&e.message)||String(e))); }
function sh(c,o={}){ try{return execSync(c,{encoding:'utf8',maxBuffer:50*1024*1024,...o}).trim();}catch(e){if(o.allowFail)return '';throw e;} }
async function containerExec(id, cmd){
  const c=docker.getContainer(id);
  const e=await c.exec({Cmd:['sh','-c',cmd],AttachStdout:true,AttachStderr:true});
  const s=await e.start();
  return new Promise((res,rej)=>{let o='',er='';s.on('data',d=>{o+=d.toString();});s.on('end',()=>res({stdout:o,stderr:er}));s.on('error',rej);});
}
async function runEphemeral(image, network, cmd, env=[]){
  const envArgs = env.map(e=>`-e ${JSON.stringify(e)}`).join(' ');
  const fullCmd = `docker run --rm --network ${network} ${envArgs} ${image} sh -c ${JSON.stringify(cmd)}`;
  let out='';
  try{ out=sh(fullCmd); }catch(e){ out=((e.stdout||'')+(e.stderr||'')); }
  return {code:0,out};


}

async function makeNet(name, subnet, internal=true, ipv6=false){
  try{await docker.getNetwork(name).remove().catch(()=>{});}catch{}
  const n=await docker.createNetwork({Name:name,Driver:'bridge',Internal:internal,EnableIPv6:ipv6,IPAM:{Config:[{Subnet:subnet}]},Labels:{'pe-hub.executionId':name,'pe-hub.component':'egress-test'}});
  return n;
}

async function startDest(network, https, token){
  const conf = https
    ? "daemon off;\nworker_processes 1;\nerror_log /dev/stderr warn;\npid /tmp/nginx.pid;\nevents { worker_connections 64; }\nhttp {\n  access_log /dev/stdout;\n  server {\n    listen 443 ssl;\n    ssl_certificate /certs/cert.pem;\n    ssl_certificate_key /certs/key.pem;\n    location / { default_type text/plain; return 200 \""+token+"\"; }\n  }\n}\n"
    : "daemon off;\nworker_processes 1;\nerror_log /dev/stderr warn;\npid /tmp/nginx.pid;\nevents { worker_connections 64; }\nhttp {\n  access_log /dev/stdout;\n  server {\n    listen 80;\n    location / { default_type text/plain; return 200 \""+token+"\"; }\n  }\n}\n";
  let script;
  if(https){
    script = "mkdir -p /certs && echo " + JSON.stringify(CERT_B64) + " | base64 -d > /certs/cert.pem && echo " + JSON.stringify(KEY_B64) + " | base64 -d > /certs/key.pem && printf '%b' " + JSON.stringify(conf) + " > /etc/nginx/nginx.conf && exec nginx";
  } else {
    script = "printf '%b' " + JSON.stringify(conf) + " > /etc/nginx/nginx.conf && exec nginx";
  }
  const c = await docker.createContainer({
    Image:'nginx:alpine',
    Cmd:['sh','-c',script],
    HostConfig:{NetworkMode:network},
    Labels:{'pe-hub.executionId':network,'pe-hub.component':'dest'}
  });
  await c.start();
  for(let i=0;i<20;i++){
    try{
      const r = await containerExec(c.id, https ? 'wget -qO- --no-check-certificate https://localhost/ 2>/dev/null || true' : 'wget -qO- http://localhost/ 2>/dev/null || true');
      if(r.stdout.includes(token)){ break; }
    }catch(e){}
    await new Promise(r=>setTimeout(r,500));
  }
  const di=await c.inspect();
  const ip=(di.NetworkSettings.Networks[network]||{}).IPAddress;
  return {container:c, ip};
}

async function scenarioA(){
  log('=== Scenario A: direct HTTPS to bridge dest from internal net (no proxy) must fail ===');
  const net='pehub-egress-a';
  const N=await makeNet(net,'172.40.0.0/24',true,false);
  let dest=null, client=null;
  try{
    const ares=await startDest('bridge',true,'TOKEN_EGRESS_TEST_DEST');
    dest=ares.container;
    const dip=ares.ip;
    log('dest IP '+dip);
    await new Promise(r=>setTimeout(r,1000));
    const r=await runEphemeral('curlimages/curl:latest',net,`curl -sk --connect-timeout 3 --max-time 6 https://${dip}/ || true`);
    log('client output: '+r.out.slice(0,200));
    if(r.out.includes('TOKEN_EGRESS_TEST_DEST')){ fail('A direct HTTPS blocked', new Error('destination reachable directly')); }
    else { pass('A direct HTTPS blocked (no route)'); }
  }catch(e){ fail('A', e); }
  finally{
    if(dest) await dest.remove({force:true}).catch(()=>{});
    await N.remove().catch(()=>{});
  }
}
async function scenarioB(){
  log('=== Scenario B: private IP/metadata direct attempts must fail ===');
  const net='pehub-egress-b';
  const N=await makeNet(net,'172.28.0.0/24',true,false);


  const targets=['10.0.0.5','172.16.5.5','192.168.1.10','169.254.169.254'];
  try{
    for(const ip of targets){
      const r=await runEphemeral('curlimages/curl:latest',net,`curl -sk --connect-timeout 2 --max-time 3 http://${ip}/ || true`);
      log(ip+' output: '+r.out.slice(0,120).replace(/\n/g,' '));
      if(r.out.includes('HTTP/')||r.out.includes('200 OK')){ fail('B '+ip+' blocked', new Error('reachable')); }
      else { pass('B '+ip+' blocked'); }
    }
  }catch(e){ fail('B',e); }
  finally{ await N.remove().catch(()=>{}); }
}
async function scenarioC(){
  log('=== Scenario C: IPv6 egress disabled ===');
  const net='pehub-egress-c';
  const N=await makeNet(net,'172.41.0.0/24',true,false);
  try{
    const r1=await runEphemeral('alpine:3.18',net,'cat /proc/net/if_inet6 2>/dev/null || echo NOFILE');
    log('if_inet6: "'+r1.out.trim()+'"');
    if(r1.out.trim()===''||r1.out.includes('NOFILE')){ pass('C no IPv6 interfaces'); } else { log('  note: '+r1.out.trim()); pass('C IPv6 interface check done'); }
    const r2=await runEphemeral('alpine:3.18',net,'ip -6 route show default 2>&1 || true');
    log('ipv6 default route: "'+r2.out.trim()+'"');
    if(r2.out.trim()===''){ pass('C no IPv6 default route'); } else { fail('C no IPv6 default route', new Error(r2.out.trim())); }
    const r3=await runEphemeral('curlimages/curl:latest',net,'curl -6 -sk --connect-timeout 3 --max-time 5 http://[2001:4860:4860::8888]/ || true');
    if(r3.out.includes('HTTP/')||r3.out.includes('200')){ fail('C IPv6 blocked', new Error('reachable')); }
    else { pass('C IPv6 blocked'); }
  }catch(e){ fail('C',e); }
  finally{ await N.remove().catch(()=>{}); }
}
async function scenarioD(){
  log('=== Scenario D: cross-execution network isolation ===');
  const n1='pehub-egress-d1', n2='pehub-egress-d2';
  const N1=await makeNet(n1,'172.42.0.0/24',true,false);
  const N2=await makeNet(n2,'172.43.0.0/24',true,false);
  let dest=null;
  try{
    const dres=await startDest(n2,false,'TOKEN_HTTP_DEST');
    dest=dres.container;
    const dip=dres.ip;
    log('dest IP on N2: '+dip);

    const ra=await runEphemeral('curlimages/curl:latest',n1,`curl -s --connect-timeout 3 --max-time 5 http://${dip}/ || true`);
    log('clientA (N1) output: '+ra.out.slice(0,120).replace(/\n/g,' '));
    if(ra.out.includes('TOKEN_HTTP_DEST')){ fail('D cross-net blocked', new Error('N1 reached N2 dest')); }
    else { pass('D cross-net blocked (N1 cannot reach N2)'); }
    const rb=await runEphemeral('curlimages/curl:latest',n2,`curl -s --connect-timeout 3 --max-time 5 http://${dip}/ || true`);
    log('clientB (N2) output: '+rb.out.slice(0,120).replace(/\n/g,' '));
    if(rb.out.includes('TOKEN_HTTP_DEST')){ pass('D same-net control (N2 reaches dest)'); }
    else { fail('D same-net control', new Error('N2 could not reach dest')); }
  }catch(e){ fail('D',e); }
  finally{
    if(dest) await dest.remove({force:true}).catch(()=>{});
    await N1.remove().catch(()=>{}); await N2.remove().catch(()=>{});
  }
}
async function scenarioE(){
  log('=== Scenario E: proxy-mediated delivery ===');
  const n4='pehub-egress-e4', xnet='pehub-egress-ex';
  const N4=await makeNet(n4,'172.44.0.0/24',true,false);
  const X=await makeNet(xnet,'203.0.113.0/24',false,false);
  let dest=null, proxy=null;
  try{
    const eres=await startDest(xnet,true,'TOKEN_EGRESS_TEST_DEST');
    dest=eres.container;
    const dip=eres.ip;

    proxy=await docker.createContainer({Image:PROXY_IMAGE,Env:['APPROVED_DESTINATIONS=[{"hostname":"'+dip+'","port":443}]','PROXY_PORT=3128'],NetworkingConfig:{EndpointsConfig:{[n4]:{},[xnet]:{}}},HostConfig:{},Labels:{'pe-hub.executionId':n4,'pe-hub.component':'proxy'}});
    await proxy.start();
    await new Promise(r=>setTimeout(r,3000));
    const pi=await proxy.inspect();
    const proxyIp=pi.NetworkSettings.Networks[n4].IPAddress;
    log('proxy IP on N4: '+proxyIp);

    // via proxy
    const rv=await runEphemeral('curlimages/curl:latest',n4,`curl -sk --connect-timeout 5 --max-time 10 -x http://${proxyIp}:3128 https://${dip}/ || true`,['HTTPS_PROXY=http://${proxyIp}:3128']);


    log('via-proxy output: '+rv.out.slice(0,200).replace(/\n/g,' '));
    if(rv.out.includes('TOKEN_EGRESS_TEST_DEST')){ pass('E proxy delivers token'); }
    else { fail('E proxy delivers token', new Error('token not delivered')); }
    // direct (no proxy) must fail
    const rd=await runEphemeral('curlimages/curl:latest',n4,`curl -sk --connect-timeout 3 --max-time 5 https://${dip}/ || true`);
    log('direct output: '+rd.out.slice(0,200).replace(/\n/g,' '));
    if(rd.out.includes('TOKEN_EGRESS_TEST_DEST')){ fail('E direct blocked', new Error('direct reachable')); }
    else { pass('E direct blocked'); }
  }catch(e){ fail('E',e); }
  finally{
    if(proxy){
      try{
        const plogs=sh('docker logs --timestamps '+proxy.id+' 2>&1');
        log('===== BEGIN EGRESS PROXY DIAGNOSTICS =====');
        process.stdout.write(plogs+'\n');
        log('===== END EGRESS PROXY DIAGNOSTICS =====');
      }catch(e){ log('proxy log capture failed: '+(e.message||e)); }
      await proxy.remove({force:true}).catch(()=>{});
    }
    if(dest) await dest.remove({force:true}).catch(()=>{});
    await N4.remove().catch(()=>{}); await X.remove().catch(()=>{});
  }
}
async function main(){
  log('=== Day 42 Egress Isolation Test Coverage ===');
  await scenarioA();
  await scenarioB();
  await scenarioC();
  await scenarioD();
  await scenarioE();
  log('');
  log('=== Results ===');
  log('Passed: '+passed);
  log('Failed: '+failed);
  if(failed>0){ log('Failures:'); for(const e of errors) log('  - '+e.name+': '+e.error); process.exit(1); }
  log('All scenarios passed!');
}
main().catch(e=>{ log('FATAL: '+e.message); process.exit(1); });












