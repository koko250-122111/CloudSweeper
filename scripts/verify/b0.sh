#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

echo "== repo =="
git rev-parse --abbrev-ref HEAD
git log --oneline -1

echo "== B0 commit in history =="
if ! git log --oneline -50 | grep -q 'demo dataset switcher'; then
  echo "FAIL: B0 commit not found in last 50 commits"; exit 1
fi
echo "ok"

echo "== no data files in HEAD tree =="
if git ls-tree -r HEAD --name-only | grep -Ei '\.(las|laz|ply|cloud)$' | grep -v 'demo-public-v1\.cloud'; then
  echo "FAIL: non-public data file tracked in HEAD"; exit 1
fi
echo "ok"

echo "== no private demo assets by name =="
if git ls-tree -r HEAD --name-only | grep -E 'demo-indoor-10m|demo-slice-50k'; then
  echo "FAIL: private demo asset name tracked"; exit 1
fi
echo "ok"

echo "== no contracts/docs/adr in B0 commit =="
if git show --name-only --format="" HEAD | grep -E '^(contracts|docs/adr)/'; then
  echo "FAIL: contracts or adr leaked into B0"; exit 1
fi
echo "ok"

echo "== no private paths in B0 diff =="
if git show HEAD -- . | grep -E 'D:/9a/|CHC_|WhiteCloud'; then
  echo "FAIL: private path in commit"; exit 1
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
if [ -n "$(git status --short app/dist)" ]; then
  echo "FAIL: dist drift after rebuild"; git status --short app/dist; exit 1
fi
echo "ok"

echo "B0 VERIFY PASS"
