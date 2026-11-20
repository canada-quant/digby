#!/usr/bin/env bash
# install-offline.sh — install Digby from an air-gap bundle on a host with NO
# egress (Enterprise Phase 3, todo e1578987).
#
# WHAT MAKES THIS DIFFERENT FROM install.sh
#   install.sh is egress-by-construction: it curls the compose file from
#   raw.githubusercontent.com and runs `docker compose pull` against ghcr.io.
#   That is correct for a stranger on the internet and impossible here. This
#   script touches NO network at all:
#
#     - the compose file comes from the bundle
#     - the images come from `docker load`
#     - every image ref carries `pull_policy: never`, so compose cannot reach a
#       registry even if someone later edits the file carelessly
#
#   WHY THE REFS ARE TAGS AND NOT DIGESTS (Option A, gate run 42405267592)
#     A `docker save` by digest ref writes an archive with NO RepoTags, so the
#     load restores a bare image ID and no `repo@sha256:…` reference can ever
#     resolve — measured: 18 of 18 images "missing" on a bundle whose bytes were
#     all present. The tag is the only reference a load satisfies. Integrity is
#     not weakened: the digest is recorded in images.json/manifest.json and
#     load-images.sh re-checks each loaded image's content id against it.
#
#   If any step here needs egress, that is a BUG in the bundle, not a setup step
#   the operator should work around.
#
# ORDER OF OPERATIONS — deliberate, each step earns its place
#   1. verify the bundle     (refuse a corrupt transfer before touching docker)
#   2. load the images       (before anything references them)
#   3. seed .env             (JWT secrets generated locally, never shipped)
#   4. start                (pull_policy: never turns a gap into a named error)
#   5. wait health through Caddy
#   6. first-run admin       (printed once, never written to a log)
#
# USAGE   sudo ./install-offline.sh [--dir <bundle>] [--yes]
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
DIR=$HERE
ASSUME_YES=0
say() { echo "  $*"; }
step() { echo; echo "== $* =="; }
die() { echo "install-offline.sh: $1" >&2; exit "${2:-1}"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR=${2:?--dir needs a value}; shift 2 ;;
    --yes|-y) ASSUME_YES=1; shift ;;
    -h|--help) sed -n '1,40p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
done

command -v docker >/dev/null 2>&1 || die "docker is required"
docker compose version >/dev/null 2>&1 || die "docker compose v2 is required"

step "1/6 verifying the bundle (no network)"
bash "$DIR/verify-bundle.sh" "$DIR" || die "the bundle failed verification — do not install it" 2

step "2/6 loading images from the bundle"
[ "$ASSUME_YES" = "1" ] || { printf 'Load images now? [y/N] '; read -r a; case "$a" in y|Y) ;; *) die "aborted";; esac; }
bash "$DIR/load-images.sh" "$DIR" || die "image load failed" 3

step "3/6 seeding .env"
if [ -f "$DIR/.env" ]; then
  say ".env already exists — leaving it alone (an upgrade must not rotate secrets)"
else
  [ -f "$DIR/selfhost.env.example" ] || die "selfhost.env.example missing from the bundle"
  cp "$DIR/selfhost.env.example" "$DIR/.env"
  # Secrets are generated ON THIS HOST. A bundle must never carry a JWT secret:
  # every install of that bundle would share it.
  node -e '
const fs=require("fs"),crypto=require("crypto");
const p=process.argv[1];
let s=fs.readFileSync(p,"utf8");
for(const k of ["JWT_SECRET","JWT_REFRESH_SECRET"]){
  const v=crypto.randomBytes(32).toString("hex");
  const re=new RegExp("^"+k+"=.*$","m");
  s=re.test(s)?s.replace(re,k+"="+v):s+`\n${k}=${v}\n`;
}
// AGT-7: this bundle runs with no internet — air-gap mode hides and refuses
// connector templates that need egress (docs/CONNECTORS.md).
if(!/^DIGBY_AIRGAP=/m.test(s)) s+="\nDIGBY_AIRGAP=1\n";
fs.writeFileSync(p,s);
' "$DIR/.env"
  chmod 600 "$DIR/.env"
  say "generated JWT_SECRET and JWT_REFRESH_SECRET locally; chmod 600"
  say "DIGBY_AIRGAP=1 — connector templates that need internet egress are off"

  # First admin. Leaving it empty is SAFE: NOBODY is auto-promoted (fail-closed
  # default, 2026-11-11) — the first registered user does NOT become admin, so a
  # freshly published instance cannot be taken over by whoever signs up first.
  # Naming an address here chooses that account instead; it becomes ADMIN when it
  # registers (or next signs in) while the instance has no usable admin. An
  # operator who WANTS the first-registrant convenience on a private box sets
  # SELFHOST_ADMIN_FIRST_SIGNUP=1 instead. It must be written BEFORE `up -d`: the
  # backend reads these from its container env at start, so setting them
  # afterwards needs a restart.
  ADMIN_EMAIL=$(grep -E '^SELFHOST_ADMIN_EMAIL=' "$DIR/.env" 2>/dev/null | cut -d= -f2- || true)
  if [ -z "$ADMIN_EMAIL" ] && [ "$ASSUME_YES" != "1" ]; then
    printf 'Admin email (the account that becomes ADMIN, blank to skip): '
    read -r ADMIN_EMAIL || ADMIN_EMAIL=""
  fi
  if [ -n "$ADMIN_EMAIL" ]; then
    node -e '
const fs=require("fs");
const p=process.argv[1], email=process.argv[2];
let s=fs.readFileSync(p,"utf8");
const line="SELFHOST_ADMIN_EMAIL="+email;
const re=/^SELFHOST_ADMIN_EMAIL=.*$/m;
s=re.test(s)?s.replace(re,line):s+"\n"+line+"\n";
fs.writeFileSync(p,s);
' "$DIR/.env" "$ADMIN_EMAIL"
    say "SELFHOST_ADMIN_EMAIL=$ADMIN_EMAIL — this account becomes ADMIN"
  else
    say "SELFHOST_ADMIN_EMAIL is empty — NOBODY is auto-promoted (fail-closed"
    say "default). Create your account, then promote it by psql, or set"
    say "SELFHOST_ADMIN_EMAIL in .env and re-run."
  fi
  say "REVIEW $DIR/.env now — the deployment starts with whatever is in it."
  [ "$ASSUME_YES" = "1" ] || { printf 'Continue? [y/N] '; read -r a; case "$a" in y|Y) ;; *) die "aborted — edit .env and re-run";; esac; }
fi

step "4/6 starting the stack (pull_policy: never — no registry contact)"
COMPOSE="$DIR/compose/docker-compose.airgap.yml"
[ -f "$COMPOSE" ] || die "compose/docker-compose.airgap.yml missing from the bundle"
( cd "$DIR" && docker compose --env-file "$DIR/.env" -f "$COMPOSE" up -d )
say "started"

step "5/6 waiting for health through Caddy"
PORT=$(grep -E '^SELFHOST_PORT=' "$DIR/.env" 2>/dev/null | cut -d= -f2)
PORT=${PORT:-8080}
BASE="http://127.0.0.1:${PORT}"
for i in $(seq 1 60); do
  if curl -fsS "$BASE/api/health" 2>/dev/null | grep -q '"healthy"'; then
    say "healthy at $BASE"
    break
  fi
  if [ "$i" = "60" ]; then
    echo "--- diagnostics ---" >&2
    ( cd "$DIR" && docker compose --env-file "$DIR/.env" -f "$COMPOSE" ps ) >&2 || true
    ( cd "$DIR" && docker compose --env-file "$DIR/.env" -f "$COMPOSE" logs --no-color --tail=80 migrate backend ) >&2 || true
    die "the stack did not become healthy in 15 minutes" 4
  fi
  sleep 15
done

step "6/6 first run"
cat <<EOF

Digby is UP at $BASE

  Open that address in a browser and register your account.

  FIRST ADMIN — read this before you register:
    Registering does NOT make you an administrator. Promotion is fail-closed by
    default, so an air-gapped box cannot be taken over by whoever signs up first.
    To nominate your admin, set ONE of these in $DIR/.env BEFORE the stack starts:
      SELFHOST_ADMIN_EMAIL=you@example.com   ← recommended; that exact address
                                              becomes ADMIN when it registers
                                              (or next signs in)
      SELFHOST_ADMIN_FIRST_SIGNUP=1          ← only with the email unset: the
                                              instance's FIRST registered account
                                              becomes ADMIN (private box only)
    Promotion is one-time: it happens only while the instance has no USABLE admin
    (a deactivated or deleted admin does not count, so you can always recover).
$( if [ -n "$ADMIN_EMAIL" ]; then
     echo "    This install set SELFHOST_ADMIN_EMAIL=$ADMIN_EMAIL —"
     echo "    register with that exact address and you are the admin."
   else
     echo "    It is EMPTY on this install, so NOBODY is auto-promoted. Either set"
     echo "    SELFHOST_ADMIN_EMAIL (or SELFHOST_ADMIN_FIRST_SIGNUP=1) in .env and"
     echo "    restart backend + worker, or promote your account by hand:"
     echo "      docker exec digby-postgres psql -U admin -d admin_db \\"
     echo "        -c \"UPDATE users SET role='ADMIN' WHERE email='you@example.com';\""
   fi )
  Operator notes:
    * This install NEVER contacts a registry. If something tries to, the image
      is missing from the bundle — re-run ./verify-bundle.sh.
    * CODING_RUNNER_IMAGE is NOT self-contained by default (see README §Known
      gaps). A coding session pulls that image at runtime; on an air-gapped host
      set it in .env to a ref already loaded from the bundle.
    * Upgrade:  ./upgrade.sh <new-bundle-dir>
      Rollback: ./rollback.sh <previous-bundle-dir>
EOF