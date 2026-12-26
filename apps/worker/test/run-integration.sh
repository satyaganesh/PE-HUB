#!/bin/bash
OUT=/mnt/c/Users/divya/AppData/Local/Temp/kilo/int-run.txt
docker rm -f pehub-local-test-app >/dev/null 2>&1
docker network rm pehub-execution-net >/dev/null 2>&1
export PATH=/tmp/node-v22.14.0-linux-x64/bin:$PATH
export DATABASE_URL="postgresql://postgres:pehub@127.0.0.1:5432/pehub_test?schema=public"
export NODE_ENV="test"
cd "/mnt/c/Users/divya/ganesh_projects/apps/worker" || exit 1
timeout 120 node test/integration-dockerode.js > "$OUT" 2>&1
echo "EXIT: $?" >> "$OUT"
echo done