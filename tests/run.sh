#!/usr/bin/env bash
# MultiSub for Chrome test runner.
#   tests/run.sh          unit tests (node:test, zero dependencies)
#   tests/run.sh --render unit tests, then the real-Chrome subtitle render
#                         check (tests/e2e/subtitle-order.e2e.mjs: no AI, no key)
#   tests/run.sh --e2e    unit tests, the render check, then the real-Chrome E2E suite
#                         (needs Google Chrome + ANTHROPIC_API_KEY or
#                         /Users/ncchen/Documents/Multisub/.env)
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

RUN_E2E=0
RUN_RENDER=0
for arg in "$@"; do
  case "$arg" in
    --e2e) RUN_E2E=1; RUN_RENDER=1 ;;
    --render) RUN_RENDER=1 ;;
    -h|--help) sed -n '2,8p' "$0"; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

if ! command -v node >/dev/null 2>&1; then
  echo "node is not installed (Node 22+ required)" >&2
  exit 1
fi

echo "== Unit tests (node $(node --version)) =="
node --test tests/unit/*.test.js

if [ "$RUN_RENDER" -eq 1 ]; then
  echo
  echo "== Real Chrome subtitle render (order of four simultaneous lines) =="
  node tests/e2e/subtitle-order.e2e.mjs
fi

if [ "$RUN_E2E" -eq 1 ]; then
  echo
  echo "== Real Chrome E2E =="
  node tests/e2e/chrome-e2e.test.mjs
fi
