#!/usr/bin/env bash
# Root-level convenience entry point; the real gate lives in scripts/run_checks.sh.
set -euo pipefail
cd "$(dirname "$0")"
exec bash scripts/run_checks.sh "$@"
