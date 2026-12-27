#!/usr/bin/env bash
# Offline harness test for scripts/e2e/agy-live-verify.py (no external network, no creds).
set -euo pipefail
export PYTHONDONTWRITEBYTECODE=1
cd "$(dirname "$0")/../.."

python3 -B -c 'import ast, sys; ast.parse(open(sys.argv[1]).read())' scripts/e2e/agy-live-verify.py
python3 -B scripts/e2e/agy-live-verify.py --self-test

out=$(python3 -B scripts/e2e/agy-live-verify.py --dry-run --title-prefix agy-test-)
for g in G1 G2 G3 G4 G5 G6 G7; do
  echo "$out" | grep "$g" >/dev/null || { echo "dry-run missing gate $g: $out"; exit 1; }
done
echo "$out" | grep "prefix=agy-test-" >/dev/null || { echo "dry-run missing prefix=agy-test-: $out"; exit 1; }
echo "$out" | grep "cleanup=True" >/dev/null || { echo "dry-run must default to cleanup=True: $out"; exit 1; }

out_no_clean=$(python3 -B scripts/e2e/agy-live-verify.py --dry-run --title-prefix agy-test-r1- --no-cleanup)
echo "$out_no_clean" | grep "prefix=agy-test-r1-" >/dev/null || { echo "dry-run failed extended agy-test- prefix: $out_no_clean"; exit 1; }
echo "$out_no_clean" | grep "cleanup=False" >/dev/null || { echo "--no-cleanup opt-out must set cleanup=False: $out_no_clean"; exit 1; }

for bad in "bad prefix" "prod-" "test-" "agy-test" "foo"; do
  if python3 -B scripts/e2e/agy-live-verify.py --dry-run --title-prefix "$bad" >/dev/null 2>&1; then
    echo "invalid --title-prefix '$bad' must be refused"
    exit 1
  fi
done
if python3 -B scripts/e2e/agy-live-verify.py --dry-run --gates G99 >/dev/null 2>&1; then
  echo "unknown gate must be refused"
  exit 1
fi
if DIGBY_E2E_EMAIL= DIGBY_E2E_PASSWORD= DIGBY_E2E_TOKEN= python3 -B scripts/e2e/agy-live-verify.py --title-prefix agy-test- --cleanup >/dev/null 2>&1; then
  echo "live run without credentials must exit non-zero"
  exit 1
fi

echo "agy-live-verify.test.sh: PASS"
