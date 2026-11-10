#!/usr/bin/env bash
# Ephemeral LOCAL pgvector Postgres for the project-bundle restore drill.
# NEVER touches prod/Edge: binds 127.0.0.1 only, data dir inside the worktree's
# gitignored tmp/, disposable by construction (rm -rf tmp/pgdata to reset).
# Idempotent: re-running is safe after a container wipe.
set -euo pipefail

WT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROOT="$WT/tmp/pglocal"
PKG="$WT/tmp/pgpkg"
PGDATA="$WT/tmp/pgdata"
SOCK="$WT/tmp/pgsock"
PORT="${PGPORT_LOCAL:-55432}"
PGV_TAG="v0.8.0"
export LD_LIBRARY_PATH="$ROOT/usr/lib/x86_64-linux-gnu:${LD_LIBRARY_PATH:-}"
BIN="$ROOT/usr/lib/postgresql/15/bin"

log() { printf '[pg-setup] %s\n' "$*"; }

# ── 1. server + client binaries (deb extract into a prefix, no system install) ─
if [ ! -x "$BIN/postgres" ]; then
  mkdir -p "$ROOT" "$PKG"
  cd "$PKG"
  if ! ls postgresql-15_*.deb >/dev/null 2>&1; then
    log "refreshing apt lists into the worktree (the image ships none / a wipe clears them)"
    mkdir -p "$WT/tmp/apt/lists/partial" "$WT/tmp/apt/cache/archives/partial"
    apt-get -o Dir::State::lists="$WT/tmp/apt/lists" \
            -o Dir::Cache::archives="$WT/tmp/apt/cache/archives" \
            -o Debug::NoLocking=1 update >/dev/null 2>&1 || true
    log "downloading postgresql 15 debs"
    apt-get -o Dir::State::lists="$WT/tmp/apt/lists" \
            -o Dir::Cache::archives="$WT/tmp/apt/cache/archives" \
            -o Debug::NoLocking=1 download \
            postgresql-15 postgresql-client-15 postgresql-server-dev-15 libpq-dev >/dev/null
  fi
  for f in *.deb; do dpkg-deb -x "$f" "$ROOT"; done
  log "extracted postgres to $ROOT"
else
  log "postgres binaries already present"
fi

# ── 2. pgvector extension build ───────────────────────────────────────────────
if [ ! -f "$ROOT/usr/lib/postgresql/15/lib/vector.so" ]; then
  SRC="$WT/tmp/pgvector"
  [ -d "$SRC" ] || git clone --depth 1 --branch "$PGV_TAG" https://github.com/pgvector/pgvector.git "$SRC"
  cd "$SRC"
  # LLVM bitcode target needs clang-14 which the image lacks; the shared object
  # is what `CREATE EXTENSION vector` loads, so build that and skip the rest.
  make PG_CONFIG="$BIN/pg_config" >/tmp/pgv-build.log 2>&1 || true
  test -f vector.so || { log "FATAL: vector.so not built"; tail -20 /tmp/pgv-build.log; exit 1; }
  cp vector.so "$ROOT/usr/lib/postgresql/15/lib/"
  cp vector.control "$ROOT/usr/share/postgresql/15/extension/"
  cp sql/vector--*.sql "$ROOT/usr/share/postgresql/15/extension/"
  log "pgvector installed"
else
  log "pgvector already installed"
fi

# ── 3. cluster ────────────────────────────────────────────────────────────────
if [ ! -f "$PGDATA/PG_VERSION" ]; then
  rm -rf "$PGDATA"
  "$BIN/initdb" -D "$PGDATA" -U postgres --auth=trust >/tmp/initdb.log 2>&1
  log "initdb done"
fi
mkdir -p "$SOCK"

if ! "$BIN/pg_isready" -h 127.0.0.1 -p "$PORT" >/dev/null 2>&1; then
  "$BIN/pg_ctl" -D "$PGDATA" -l "$WT/tmp/pg.log" -w start \
    -o "-p $PORT -k $SOCK -c listen_addresses=127.0.0.1 -c fsync=off -c full_page_writes=off" >/dev/null
  log "server started on 127.0.0.1:$PORT"
fi

for db in bundle_src bundle_dst; do
  if ! "$BIN/psql" -h 127.0.0.1 -p "$PORT" -U postgres -tAc \
      "select 1 from pg_database where datname='$db'" | grep -q 1; then
    "$BIN/psql" -h 127.0.0.1 -p "$PORT" -U postgres -c "CREATE DATABASE $db" >/dev/null
    log "created $db"
  fi
done

log "ready: postgresql://postgres@127.0.0.1:$PORT/<db>"