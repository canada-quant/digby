#!/usr/bin/env bash
# ENG-16: the benchmark pilot, as one command. Guide: docs/BENCHMARKS.md.
#
# Run it from your self-host directory (the one with the compose file and .env),
# on the host, never inside an agent session:
#
#   scripts/bench/pilot.sh                       # Terminal-Bench 2.0, 5 tasks, $10 cap
#   scripts/bench/pilot.sh --suite both --swe-harness
#   scripts/bench/pilot.sh --dry-run             # print every step, change nothing
#
# What it does:
#   1. Preflight: Docker Compose, the compose file, free disk, and at least one model.
#   2. Downloads Terminal-Bench 2.0 (git) and/or SWE-bench Verified (JSONL via
#      `datasets` in a private venv), only when they are missing.
#   3. Brings up postgres, redis and the Docker socket proxy, and runs migrate.
#   4. Validates each download offline inside the worker image.
#   5. Runs `npm run bench` inside the worker: --limit tasks per model, with a
#      spend cap (--max-usd) on every invocation. A pilot never runs uncapped.
#   6. SWE-bench (--swe-harness only): scores the predictions with the official
#      harness on this host and ingests the verdicts.
#   7. Prints where report.md and summary.json are.
#
# Models default to the open-weight ones whose key is set in .env:
# DEEPSEEK_API_KEY → deepseek-flash, ZAI_API_KEY → glm-5.3, and
# MOONSHOT_API_KEY → kimi-k3. Key values are never printed. --model overrides,
# for example --model open-gw:deepseek-v4.1-flash-1214 or --model seat:coding_default.
#
# Re-running the same command resumes. The bench skips (task, model) pairs that
# are already in results.jsonl.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scripts/bench/pilot.sh [options]

  --suite terminal-bench|swe-bench-verified|both   (default terminal-bench)
  --limit <k>            tasks per model (default 5)
  --max-usd <x>          spend cap per suite run, all models together (default 10)
  --concurrency <n>      tasks in parallel (default 2)
  --model <m>            repeatable; default: the models whose key is set in .env
  --bench-dir <dir>      downloads and output (default ./bench)
  --compose-file <file>  default: docker-compose.selfhost.published.yml, else docker-compose.selfhost.yml
  --env-file <file>      where to look for model keys (default .env)
  --tb2-ref <commit>     check out this Terminal-Bench 2 commit (default: the clone's HEAD)
  --swe-harness          score SWE-bench predictions with the official harness here (python + Docker)
  --dry-run              print each step instead of running it
  -h, --help
EOF
}

die() { printf 'pilot: %s\n' "$*" >&2; exit 2; }
say() { printf '\n== %s\n' "$*"; }

SUITE=terminal-bench
LIMIT=5
MAX_USD=10
CONCURRENCY=2
MODELS=()
BENCH_DIR=./bench
COMPOSE_FILE=
ENV_FILE=.env
TB2_REF=
SWE_HARNESS=0
DRY=0
TB2_URL=https://github.com/harbor-framework/terminal-bench-2
SWE_DATASET=princeton-nlp/SWE-bench_Verified

need() { if [ $# -lt 2 ] || [ -z "$2" ]; then die "$1 needs a value"; fi; }
while [ $# -gt 0 ]; do
  case "$1" in
    --suite) need "$@"; SUITE=$2; shift 2 ;;
    --limit) need "$@"; LIMIT=$2; shift 2 ;;
    --max-usd) need "$@"; MAX_USD=$2; shift 2 ;;
    --concurrency) need "$@"; CONCURRENCY=$2; shift 2 ;;
    --model) need "$@"; MODELS+=("$2"); shift 2 ;;
    --bench-dir) need "$@"; BENCH_DIR=$2; shift 2 ;;
    --compose-file) need "$@"; COMPOSE_FILE=$2; shift 2 ;;
    --env-file) need "$@"; ENV_FILE=$2; shift 2 ;;
    --tb2-ref) need "$@"; TB2_REF=$2; shift 2 ;;
    --swe-harness) SWE_HARNESS=1; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; die "unknown option: $1" ;;
  esac
done

case "$SUITE" in terminal-bench|swe-bench-verified|both) ;; *) die "--suite must be terminal-bench, swe-bench-verified or both" ;; esac
[[ "$LIMIT" =~ ^[1-9][0-9]*$ ]] || die "--limit must be a positive whole number"
[[ "$CONCURRENCY" =~ ^[1-9][0-9]*$ ]] || die "--concurrency must be a positive whole number"
if ! [[ "$MAX_USD" =~ ^([0-9]+\.?[0-9]*|\.[0-9]+)$ ]] || ! awk -v x="$MAX_USD" 'BEGIN{exit !(x>0)}'; then
  die "--max-usd must be a positive number (a pilot always has a spend cap)"
fi
[ -n "$TB2_REF" ] && { [[ "$TB2_REF" =~ ^[0-9a-f]{7,40}$ ]] || die "--tb2-ref must be a commit sha"; }

wants() { [ "$SUITE" = both ] || [ "$SUITE" = "$1" ]; }

# The bench's artefact name for a model label (types.ts modelSlugOf): gw:kimi-k3 → gw_kimi-k3.
model_slug() {
  local s
  s=$(printf '%s' "$1" | sed -E 's#[:/]+#_#g' | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9._-]+/-/g; s/^-+//; s/-+$//' | cut -c1-60)
  printf '%s' "${s:-x}"
}

# A step: run it, or print it under --dry-run.
run() {
  if [ "$DRY" = 1 ]; then printf '+'; printf ' %q' "$@"; printf '\n'; else "$@"; fi
}
# A step run from another directory.
in_dir() {
  local d=$1; shift
  if [ "$DRY" = 1 ]; then printf '+ cd %q &&' "$d"; printf ' %q' "$@"; printf '\n'; else (cd "$d" && "$@"); fi
}

# ── 1. Preflight ─────────────────────────────────────────────────────────────
if [ -z "$COMPOSE_FILE" ]; then
  if [ -f docker-compose.selfhost.published.yml ]; then COMPOSE_FILE=docker-compose.selfhost.published.yml
  elif [ -f docker-compose.selfhost.yml ]; then COMPOSE_FILE=docker-compose.selfhost.yml
  else die "no compose file here; run from your self-host directory or pass --compose-file"; fi
fi
[ -f "$COMPOSE_FILE" ] || die "compose file not found: $COMPOSE_FILE"

# Is KEY set (non-empty) in the environment or the env file? Prints nothing about the value.
key_set() {
  local k=$1 v=
  [ -n "${!k:-}" ] && return 0
  [ -f "$ENV_FILE" ] || return 1
  v=$(sed -n "s/^[[:space:]]*${k}[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -n 1)
  v=${v%%#*}; v=${v//[[:space:]\"\']/}
  [ -n "$v" ]
}

if [ ${#MODELS[@]} -eq 0 ]; then
  key_set DEEPSEEK_API_KEY && MODELS+=(deepseek-flash)
  key_set ZAI_API_KEY && MODELS+=(glm-5.3)
  key_set MOONSHOT_API_KEY && MODELS+=(kimi-k3)
fi
[ ${#MODELS[@]} -gt 0 ] || die "no model to run: set DEEPSEEK_API_KEY, ZAI_API_KEY, and/or MOONSHOT_API_KEY in $ENV_FILE, or pass --model <label>:<model>"

DC=(docker compose -f "$COMPOSE_FILE")
if [ "$DRY" = 0 ]; then
  docker compose version >/dev/null 2>&1 || die "docker compose v2 is required"
fi

mkdir_p() { run mkdir -p "$@"; }
mkdir_p "$BENCH_DIR/out"
ABS_BENCH=$( (cd "$(dirname "$BENCH_DIR")" 2>/dev/null && pwd) || dirname "$BENCH_DIR")/$(basename "$BENCH_DIR")

need_gb=40; wants swe-bench-verified && [ "$SWE_HARNESS" = 1 ] && need_gb=120
if [ "$DRY" = 0 ]; then
  free_gb=$(df -Pk "$ABS_BENCH" | awk 'NR==2 {print int($4/1048576)}')
  if [ "${free_gb:-0}" -lt "$need_gb" ]; then
    printf 'pilot: warning: %s GB free under %s; this pilot wants about %s GB (task images)\n' "$free_gb" "$ABS_BENCH" "$need_gb" >&2
  fi
fi

say "pilot: suite=$SUITE limit=$LIMIT max-usd=$MAX_USD concurrency=$CONCURRENCY models=${MODELS[*]} compose=$COMPOSE_FILE"

# The worker runs as uid 1001 and writes the results.
if [ "$(id -u)" = 0 ]; then run chown -R 1001:1001 "$BENCH_DIR/out"
elif command -v sudo >/dev/null 2>&1; then run sudo chown -R 1001:1001 "$BENCH_DIR/out"
else printf 'pilot: warning: make %s/out writable by uid 1001\n' "$BENCH_DIR" >&2; fi

# ── 2. Downloads (only when missing) ─────────────────────────────────────────
if wants terminal-bench; then
  say "Terminal-Bench 2.0"
  if [ -d "$BENCH_DIR/terminal-bench-2/.git" ]; then echo "already downloaded: $BENCH_DIR/terminal-bench-2"
  else run git clone --quiet "$TB2_URL" "$BENCH_DIR/terminal-bench-2"; fi
  [ -n "$TB2_REF" ] && run git -C "$BENCH_DIR/terminal-bench-2" checkout --quiet "$TB2_REF"
  [ "$DRY" = 0 ] && echo "commit: $(git -C "$BENCH_DIR/terminal-bench-2" rev-parse HEAD)"
fi

VENV="$ABS_BENCH/.venv"
ensure_venv() {
  if [ ! -x "$VENV/bin/python" ] || [ "$DRY" = 1 ]; then
    command -v python3 >/dev/null 2>&1 || [ "$DRY" = 1 ] || die "python3 is required for SWE-bench"
    run python3 -m venv "$VENV"
  fi
  run "$VENV/bin/pip" install --quiet "$@"
}

if wants swe-bench-verified; then
  say "SWE-bench Verified"
  if [ -s "$BENCH_DIR/swe-bench-verified.jsonl" ]; then echo "already downloaded: $BENCH_DIR/swe-bench-verified.jsonl"
  else
    ensure_venv datasets
    run "$VENV/bin/python" -I -c "import sys; from datasets import load_dataset; load_dataset(sys.argv[1], split='test').to_json(sys.argv[2])" \
      "$SWE_DATASET" "$BENCH_DIR/swe-bench-verified.jsonl"
  fi
fi

# ── 3. Database, cache and Docker access for the worker ──────────────────────
say "Stack: postgres, redis, docker-socket-proxy, migrate"
run "${DC[@]}" up -d --wait postgres redis docker-socket-proxy
run "${DC[@]}" run --rm migrate

WORKER=("${DC[@]}" run --rm --no-deps -v "$ABS_BENCH:/bench")
model_args=(); for m in "${MODELS[@]}"; do model_args+=(--model "$m"); done
OUT_TB=/bench/out/tb2-pilot
OUT_SWE=/bench/out/swe-pilot

# ── 4 + 5. Validate offline, then run ────────────────────────────────────────
if wants terminal-bench; then
  say "Terminal-Bench: validate, then run"
  run "${WORKER[@]}" worker npm run bench -- validate --suite terminal-bench --tasks /bench/terminal-bench-2
  # The workspace volume is mounted outside /app so /app tasks can use link mode (docs/BENCHMARKS.md).
  run "${DC[@]}" run --rm --no-deps -v digby_coding_workspaces:/bench-ws -e CODING_WORKSPACE_ROOT=/bench-ws \
    -v "$ABS_BENCH:/bench" worker npm run bench -- --suite terminal-bench --tasks /bench/terminal-bench-2 \
    "${model_args[@]}" --limit "$LIMIT" --max-usd "$MAX_USD" --concurrency "$CONCURRENCY" --out "$OUT_TB"
fi

if wants swe-bench-verified; then
  say "SWE-bench Verified: validate, then run (predictions)"
  run "${WORKER[@]}" worker npm run bench -- validate --suite swe-bench-verified --tasks /bench/swe-bench-verified.jsonl
  run "${WORKER[@]}" worker npm run bench -- --suite swe-bench-verified --tasks /bench/swe-bench-verified.jsonl \
    "${model_args[@]}" --limit "$LIMIT" --max-usd "$MAX_USD" --concurrency "$CONCURRENCY" --out "$OUT_SWE"

  # ── 6. Canonical SWE-bench verdicts ─────────────────────────────────────────
  if [ "$SWE_HARNESS" = 1 ]; then
    say "SWE-bench: official harness, then ingest"
    ensure_venv swebench
    for m in "${MODELS[@]}"; do
      slug=$(model_slug "$m")
      # The harness writes digby-<slug>.digby-pilot.json and logs/ in its working directory.
      in_dir "$ABS_BENCH" "$VENV/bin/python" -I -m swebench.harness.run_evaluation --dataset_name "$SWE_DATASET" \
        --predictions_path "out/swe-pilot/predictions-$slug.jsonl" --max_workers "$CONCURRENCY" --run_id digby-pilot
      run "${WORKER[@]}" worker npm run bench -- ingest --out "$OUT_SWE" \
        --swe-report "/bench/digby-$slug.digby-pilot.json"
    done
  else
    echo "Predictions only. Add --swe-harness to score them here (python + Docker, ~120 GB disk), or see docs/BENCHMARKS.md."
  fi
fi

# ── 7. Where the results are ─────────────────────────────────────────────────
say "Results"
wants terminal-bench && echo "Terminal-Bench: $ABS_BENCH/out/tb2-pilot/report.md (summary.json beside it)"
wants swe-bench-verified && echo "SWE-bench:      $ABS_BENCH/out/swe-pilot/report.md (summary.json beside it)"
echo "Read the cost and wall time per task in summary.json, then scale --limit and --max-usd up."
