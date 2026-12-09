#!/usr/bin/env bash
# One-command gate for the leap-second timer coherence validator.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "== node version =="
node --version

echo "== unit + scenario tests =="
node --test

echo "== deterministic SLO validation (all seeds + probes) =="
node bin/validate.js "$@"

echo "== real-clock P99 benchmark =="
node bin/benchmark.js

echo "ALL CHECKS PASSED"
