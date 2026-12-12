#!/usr/bin/env bash
# MultiSub for Chrome test runner.
#   tests/run.sh          unit tests (node:test, zero dependencies)
#   tests/run.sh --e2e    unit tests, then the real-Chrome E2E suite
#                         (needs Google Chrome + ANTHROPIC_API_KEY or
#                         /Users/ncchen/Documents/Multisub/.env)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

RUN_E2E=0
for arg in "$@"; do
  case "$arg" in
    --e2e) RUN_E2E=1 ;;
    -h|--help) sed -n '2,6p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "node is not installed (Node 22+ required)" >&2
  exit 1
fi

echo "== Unit tests (node $(node --version)) =="
node --test tests/unit/*.test.js

if [ "$RUN_E2E" -eq 1 ]; then
  echo
  echo "== Real Chrome E2E =="
  node tests/e2e/chrome-e2e.test.mjs
fi
