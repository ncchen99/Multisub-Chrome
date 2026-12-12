#!/usr/bin/env bash
# Builds a clean Chrome Web Store upload: dist/multisub-chrome-v<version>.zip
# from extension/. Runs scripts/check-extension.js first (manifest.json is
# valid MV3, every referenced file exists, no inline scripts, every .js file
# parses) and refuses to package on any problem.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXT="$ROOT/extension"
DIST="$ROOT/dist"

command -v node >/dev/null 2>&1 || { echo "node is required" >&2; exit 1; }
command -v zip >/dev/null 2>&1 || { echo "zip is required" >&2; exit 1; }

echo "== Verifying extension/ =="
VERSION="$(node "$ROOT/scripts/check-extension.js" "$EXT")"

mkdir -p "$DIST"
OUT="$DIST/multisub-chrome-v$VERSION.zip"
rm -f "$OUT"

echo "== Building $(basename "$OUT") =="
(
  cd "$EXT"
  zip -r -X -q "$OUT" . \
    -x '*.DS_Store' -x '__MACOSX/*' -x '.*' -x '*/.*' -x '*.map' -x '*~' -x '*.swp'
)

# Sanity-check the archive: manifest at the root, no junk.
LISTING="$(unzip -Z1 "$OUT")"
if ! printf '%s\n' "$LISTING" | grep -qx 'manifest.json'; then
  echo "manifest.json is not at the zip root" >&2; exit 1
fi
if printf '%s\n' "$LISTING" | grep -E '(^|/)\.DS_Store$|__MACOSX' >/dev/null; then
  echo "junk files found in the zip" >&2; exit 1
fi

COUNT="$(printf '%s\n' "$LISTING" | grep -vc '/$')"
SIZE="$(du -h "$OUT" | cut -f1)"
echo "Built $OUT ($COUNT files, $SIZE)"
