#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

echo "== repo =="
git rev-parse --abbrev-ref HEAD
git log --oneline -1

B0=$(git log --format=%H --grep='^feat: demo dataset switcher' -1)
if [ -z "$B0" ]; then
  echo "FAIL: B0 commit not found"; exit 1
fi
echo "== B0 commit =="
git log --oneline -1 "$B0"

echo "== no data files in B0 tree =="
if git ls-tree -r "$B0" --name-only | grep -Ei '\.(las|laz|ply|cloud)$' | grep -v 'demo-public-v1\.cloud'; then
  echo "FAIL: non-public data file tracked in B0"; exit 1
fi
echo "ok"

echo "== no private demo assets by name =="
if git ls-tree -r "$B0" --name-only | grep -E 'demo-indoor-10m|demo-slice-50k'; then
  echo "FAIL: private demo asset name tracked"; exit 1
fi
echo "ok"

echo "== no contracts/docs/adr in B0 commit =="
if git show --name-only --format="" "$B0" | grep -E '^(contracts|docs/adr)/'; then
  echo "FAIL: contracts or adr leaked into B0"; exit 1
fi
echo "ok"

echo "== no private paths in B0 diff =="
if git show "$B0" -- . | grep -E 'D:/9a/|CHC_|WhiteCloud'; then
  echo "FAIL: private path in B0 commit"; exit 1
fi
echo "ok"

echo "== lock consistency =="
(cd app && npm ci --dry-run > /tmp/b0-verify-npmci.log 2>&1)
grep -E "up to date|added" /tmp/b0-verify-npmci.log | head -1
test -z "$(git status --short app/package-lock.json)"
echo "ok"

echo "== dist rebuild determinism =="
(cd app && npm run build > /tmp/b0-verify-build.log 2>&1)
tail -2 /tmp/b0-verify-build.log
DRIFT=$(git diff --ignore-cr-at-eol --name-only app/dist)
if [ -n "$DRIFT" ]; then
  echo "FAIL: dist content drift after rebuild"
  echo "$DRIFT"
  exit 1
fi
echo "ok (CR-at-EOL only differences ignored)"
git checkout -- app/dist
echo "restored tracked dist files"

echo "B0 VERIFY PASS"
