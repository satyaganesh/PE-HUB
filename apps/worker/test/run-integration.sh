#!/bin/bash
# Portable integration harness runner.
# Usage: ./run-integration.sh
set -euo pipefail

export DATABASE_URL="${DATABASE_URL:-postgresql://postgres:pehub@localhost:5432/pehub_test?schema=public}"
export NODE_ENV="${NODE_ENV:-test}"
export PEHUB_SECCOMP_REQUIRED="${PEHUB_SECCOMP_REQUIRED:-true}"

cd "$(dirname "$0")/.." || exit 1

timeout 120 node test/integration-dockerode.js
echo "EXIT: $?"
