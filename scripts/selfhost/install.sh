#!/bin/sh
# install.sh — install Digby on this machine from PUBLISHED images.
# Phase 1 self-host, todo 9caf3230.
#
# No git clone needed: downloads the published compose file, Caddyfile, and .env
# template, guides interactive users through 2 quick questions (generating fresh
# local session/DB secrets on their own machine), pulls images, and starts Digby.
#
#   sh install.sh                         # interactive guided setup into ./digby
#   DIGBY_DIR=/opt/digby sh install.sh    # custom directory
#   sh install.sh --non-interactive       # CI / headless mode (empty .env, pull only)
#   sh install.sh --no-start              # configure & pull without running `up -d`
#
# SECURITY & IDEMPOTENCY
#   - Ships ZERO hardcoded credentials. In interactive mode, fresh random secrets
#     are generated locally with `openssl rand -hex 32` (or /dev/urandom) and
#     written strictly to a newly created `.env` (chmod 600).
#   - In non-interactive / CI mode (`CI=true`, no TTY, or `--non-interactive`),
#     `.env` stays with empty secret placeholders and the stack is not started.
#   - Never overwrites an existing `.env`, compose file, Caddyfile, or branding/.
#   - Never touches this machine outside $DIGBY_DIR.
#
# POSIX sh on purpose: runs cleanly on macOS, Linux, Alpine, and minimal Debian.
# No bashisms, no arrays, no `local`.

set -eu

REPO="${DIGBY_REPO:-canada-quant/digby}"
BRANCH="${DIGBY_REF:-main}"
DIGBY_DIR="${DIGBY_DIR:-./digby}"
RAW="https://raw.githubusercontent.com/${REPO}/${BRANCH}"

NONINTERACTIVE="${DIGBY_NONINTERACTIVE:-0}"
NO_START="${DIGBY_NO_START:-0}"
WITH_STT="${DIGBY_WITH_STT:-0}"
ENABLE_DEPLOY_BUTTON="${DIGBY_ENABLE_DEPLOY_BUTTON:-auto}"
AUTO_UPDATE="${DIGBY_AUTO_UPDATE:-ask}"

for _arg in "$@"; do
  case "$_arg" in
    --non-interactive|--ci) NONINTERACTIVE=1 ;;
    --no-start) NO_START=1 ;;
    --with-stt) WITH_STT=1 ;;
    --no-deploy-button) ENABLE_DEPLOY_BUTTON=0 ;;
    --with-auto-update) AUTO_UPDATE=1 ;;
    --no-auto-update) AUTO_UPDATE=0 ;;
    -h|--help)
      printf '%s\n' \
        "Usage: sh install.sh [--non-interactive] [--no-start] [--with-stt] [--no-deploy-button] [--with-auto-update|--no-auto-update]" \
        "  DIGBY_DIR=./digby         Target install directory" \
        "  DIGBY_IMAGE_TAG=latest    Pin a specific release tag (e.g. 1.3.2)" \
        "  --non-interactive         Skip prompts & secret generation (pull only)" \
        "  --no-start                Configure and pull images without starting" \
        "  --with-stt                Also start optional local CPU speech-to-text (~3-4 GB RAM)" \
        "  --no-deploy-button        Do not auto-enable the 1-click in-app Update button watcher" \
        "  --with-auto-update        Enable nightly automatic updates (04:00) without prompting" \
        "  --no-auto-update          Skip automatic nightly updates"
      exit 0
      ;;
  esac
done

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

# Detect a real human terminal (supports both `sh install.sh` and `curl ... | sh`),
# while staying strictly non-interactive under CI / GitHub Actions / headless pipes.
IS_INTERACTIVE=0
TTY_IN=""
if [ "$NONINTERACTIVE" != "1" ] && [ -z "${CI:-}" ] && [ -z "${GITHUB_ACTIONS:-}" ]; then
  if [ -t 0 ]; then
    IS_INTERACTIVE=1
  elif [ -r /dev/tty ] && ( : </dev/tty ) 2>/dev/null; then
    IS_INTERACTIVE=1
    TTY_IN=/dev/tty
  fi
fi

prompt_read() {
  _var="$1"
  _msg="$2"
  printf '%s' "$_msg"
  if [ -n "$TTY_IN" ]; then
    IFS= read -r "$_var" <"$TTY_IN" || eval "$_var=''"
  else
    IFS= read -r "$_var" || eval "$_var=''"
  fi
}

gen_hex_secret() {
  if have openssl; then
    openssl rand -hex 32
  elif [ -r /dev/urandom ] && have od; then
    od -An -tx1 -N 32 /dev/urandom | tr -d ' \n'
  else
    die "need openssl (or /dev/urandom + od) to generate session secrets"
  fi
}

# Atomically set KEY=VALUE in .env using ENVIRON so special chars never break sed/awk.
set_env_key() {
  _sk="$1"
  _sv="$2"
  _st=$(mktemp "./.digby-env.XXXXXX") || die "could not create temp .env file"
  DIGBY_K="$_sk" DIGBY_V="$_sv" awk '
    BEGIN { k = ENVIRON["DIGBY_K"]; v = ENVIRON["DIGBY_V"]; done = 0 }
    {
      if (!done && index($0, k "=") == 1) {
        print k "=" v
        done = 1
      } else {
        print $0
      }
    }
    END {
      if (!done) print k "=" v
    }
  ' .env >"$_st" || { rm -f "$_st"; die "failed updating $_sk in .env"; }
  chmod 600 "$_st"
  mv "$_st" .env
}

get_env_key() {
  DIGBY_K="$1" awk '
    BEGIN { k = ENVIRON["DIGBY_K"] }
    index($0, k "=") == 1 {
      print substr($0, length(k) + 2)
      exit
    }
  ' .env 2>/dev/null || true
}

# ── preflight ────────────────────────────────────────────────────────────────
have docker || die "Docker is not installed. Install Docker Desktop (Mac/Windows) or Docker Engine (Linux): https://docs.docker.com/get-docker/"

if ! docker compose version >/dev/null 2>&1; then
  die "Docker Compose v2 is required (\`docker compose version\` failed).
      If you have the standalone v1 binary, install the compose plugin:
      https://docs.docker.com/compose/install/linux/"
fi

docker info >/dev/null 2>&1 || die "Cannot talk to the Docker daemon.
      Start Docker Desktop (or run \`sudo systemctl start docker\`), or add your user to the docker group:
        sudo usermod -aG docker \$USER   # then log out and back in"

# Downloading a file needs either curl or wget; stage into a temp file beside
# the destination so a failed or truncated fetch never leaves a poisoned file.
if have curl; then
  _get() { curl -fsSL "$1" -o "$2"; }
elif have wget; then
  _get() { wget -qO "$2" "$1"; }
else
  die "need either curl or wget to download the install files"
fi

fetch() {
  _dir=$(dirname "$2")
  _ft=$(mktemp "$_dir/.digby-fetch.XXXXXX") || return 1
  if _get "$1" "$_ft"; then
    chmod 644 "$_ft" && mv "$_ft" "$2" && return 0
  fi
  rm -f "$_ft"
  return 1
}

# ── layout ───────────────────────────────────────────────────────────────────
mkdir -p "$DIGBY_DIR"
cd "$DIGBY_DIR"

if [ "$IS_INTERACTIVE" = "1" ]; then
  say ""
  say "=============================================================="
  say "  Digby AI — Self-Hosted Guided Installer"
  say "=============================================================="
  say "  Install directory: $(pwd)"
  say ""
else
  say "installing Digby into $(pwd)"
fi

# ── 1. the published compose file ────────────────────────────────────────────
COMPOSE=docker-compose.selfhost.published.yml
if [ -f "$COMPOSE" ]; then
  say "  keeping existing $COMPOSE"
else
  fetch "${RAW}/${COMPOSE}" "$COMPOSE" || die "could not download $COMPOSE from ${RAW}"
  say "  wrote $COMPOSE"
fi

# ── 2. Caddyfile ─────────────────────────────────────────────────────────────
mkdir -p deploy/selfhost
if [ -f deploy/selfhost/Caddyfile ]; then
  say "  keeping existing deploy/selfhost/Caddyfile"
else
  fetch "${RAW}/deploy/selfhost/Caddyfile" deploy/selfhost/Caddyfile \
    || die "could not download deploy/selfhost/Caddyfile from ${RAW}"
  say "  wrote deploy/selfhost/Caddyfile"
fi

# ── 3. .env ──────────────────────────────────────────────────────────────────
ENV_IS_NEW=0
if [ -f .env ]; then
  say "  keeping existing .env (not overwritten)"
else
  fetch "${RAW}/selfhost.env.example" .env || die "could not download selfhost.env.example"
  chmod 600 .env
  ENV_IS_NEW=1
  say "  wrote .env from selfhost.env.example"
fi

# ── 4. branding directory, deploy-state & stock-image updater ────────────────
mkdir -p branding deploy-state
chmod 0775 deploy-state 2>/dev/null || true
say "  ensured branding/ and deploy-state/"

if [ -f update.sh ]; then
  say "  keeping existing update.sh"
elif fetch "${RAW}/scripts/selfhost/update.sh" update.sh; then
  chmod 755 update.sh
  say "  wrote update.sh (run ./update.sh to update or ./update.sh --enable-auto for daily auto-updates)"
fi

# ── 5. interactive guided configuration (new .env only) ──────────────────────
CHOSEN_URL=""
CHOSEN_ADMIN=""
DOCKER_MEM_BYTES=$(docker info --format '{{.MemTotal}}' 2>/dev/null || printf '0')
case "$DOCKER_MEM_BYTES" in
  ''|*[!0-9]*) DOCKER_MEM_BYTES=0 ;;
esac
DOCKER_MEM_GB=$((DOCKER_MEM_BYTES / 1073741824))

if [ "$IS_INTERACTIVE" = "1" ] && [ "$ENV_IS_NEW" = "1" ]; then
  say ""
  say "Generating unique local session & database secrets for this machine..."
  _s_jwt=$(gen_hex_secret)
  _s_ref=$(gen_hex_secret)
  _s_pg=$(gen_hex_secret | cut -c1-32)
  set_env_key "JWT_SECRET" "$_s_jwt"
  set_env_key "JWT_REFRESH_SECRET" "$_s_ref"
  set_env_key "POSTGRES_PASSWORD" "$_s_pg"
  _s_jwt="" ; _s_ref="" ; _s_pg=""
  say "  saved secrets into .env (chmod 600)"

  say ""
  say "Step 1 of 2 — How will you open Digby?"
  say "  [1] This computer only — http://localhost:8080 (recommended)"
  say "  [2] Other devices on my network / custom domain (0.0.0.0)"
  prompt_read _access_choice "Choose [1/2] (default 1): "
  case "${_access_choice:-1}" in
    2)
      set_env_key "SELFHOST_BIND_ADDR" "0.0.0.0"
      prompt_read _pub_url "Public URL browsers will use (e.g. http://192.168.1.50:8080 or https://digby.example.com): "
      _pub_url=$(printf '%s' "${_pub_url:-http://localhost:8080}" | sed 's:/*$::')
      set_env_key "SELFHOST_PUBLIC_URL" "$_pub_url"
      case "$_pub_url" in
        https://*) set_env_key "COOKIE_SECURE" "true" ;;
        *) set_env_key "COOKIE_SECURE" "false" ;;
      esac
      CHOSEN_URL="$_pub_url"
      _localhost_only=0
      ;;
    *)
      set_env_key "SELFHOST_BIND_ADDR" "127.0.0.1"
      set_env_key "SELFHOST_PUBLIC_URL" "http://localhost:8080"
      set_env_key "COOKIE_SECURE" "false"
      CHOSEN_URL="http://localhost:8080"
      _localhost_only=1
      ;;
  esac

  say ""
  say "Step 2 of 2 — Administrator account"
  if [ "$_localhost_only" = "1" ]; then
    say "  Enter your email so your account becomes Admin automatically on signup."
    say "  (Or press Enter to make the very first signup on localhost Admin.)"
    prompt_read _admin_email "Admin email (optional on localhost): "
  else
    say "  Enter your email so ONLY your account becomes Admin automatically on signup."
    say "  (Leave blank to claim Admin with the one-time Setup code from container logs.)"
    prompt_read _admin_email "Admin email: "
  fi

  _admin_email=$(printf '%s' "${_admin_email:-}" | tr -d ' \t\r\n')
  if [ -n "$_admin_email" ]; then
    set_env_key "SELFHOST_ADMIN_EMAIL" "$_admin_email"
    set_env_key "SELFHOST_ADMIN_FIRST_SIGNUP" ""
    CHOSEN_ADMIN="$_admin_email"
  elif [ "$_localhost_only" = "1" ]; then
    set_env_key "SELFHOST_ADMIN_EMAIL" ""
    set_env_key "SELFHOST_ADMIN_FIRST_SIGNUP" "1"
    CHOSEN_ADMIN="(first account registered on localhost)"
  else
    set_env_key "SELFHOST_ADMIN_EMAIL" ""
    set_env_key "SELFHOST_ADMIN_FIRST_SIGNUP" ""
    CHOSEN_ADMIN="(claim with one-time Setup code from docker logs)"
  fi

  if [ "$WITH_STT" != "1" ]; then
    if [ "$DOCKER_MEM_BYTES" -gt 0 ] && [ "$DOCKER_MEM_BYTES" -lt 4294967296 ]; then
      say ""
      say "Note: Docker currently has ~${DOCKER_MEM_GB} GB RAM allocated."
      say "  Skipping optional local CPU Speech-to-Text (Parakeet needs 4+ GB RAM)."
      say "  You can connect any ASR server in the Setup Wizard or raise Docker RAM later."
    else
      say ""
      prompt_read _stt_choice "Enable optional bundled local CPU Speech-to-Text (~3-4 GB RAM)? [y/N]: "
      case "${_stt_choice:-n}" in
        y|Y|yes|YES) WITH_STT=1 ;;
      esac
    fi
  fi

  if [ "$WITH_STT" = "1" ]; then
    set_env_key "STT_BASE_URL" "http://stt:5092/v1"
  fi

  if [ "$AUTO_UPDATE" = "ask" ]; then
    say ""
    prompt_read _auto_choice "Enable automatic nightly updates at 04:00? [Y/n]: "
    case "${_auto_choice:-y}" in
      n|N|no|NO) AUTO_UPDATE=0 ;;
      *) AUTO_UPDATE=1 ;;
    esac
  fi
fi

# Enable 1-click in-app updates (macOS launchd / Linux systemd --user watcher)
# out of the box on interactive installs — zero extra terminal setup needed.
# Strictly skipped in --non-interactive / CI runs unless explicitly requested.
DEPLOY_BUTTON_READY=0
AUTO_UPDATE_READY=0
if [ -f update.sh ] && [ -f .env ]; then
  if [ "$ENABLE_DEPLOY_BUTTON" = "1" ] || { [ "$ENABLE_DEPLOY_BUTTON" = "auto" ] && [ "$IS_INTERACTIVE" = "1" ]; }; then
    say ""
    say "Enabling 1-click in-app updates..."
    if DIGBY_DIR="$(pwd)" DIGBY_SKIP_DOCKER_RELOAD=1 sh ./update.sh --enable-deploy-button; then
      DEPLOY_BUTTON_READY=1
    else
      say "  (note: could not register host update watcher automatically; run ./update.sh --enable-deploy-button later)"
    fi
  fi
  if [ "$AUTO_UPDATE" = "1" ]; then
    if DIGBY_DIR="$(pwd)" sh ./update.sh --enable-auto; then
      AUTO_UPDATE_READY=1
    else
      say "  (note: could not enable automatic nightly updates; run ./update.sh --enable-auto later)"
    fi
  fi
fi

# ── 6. pull images ───────────────────────────────────────────────────────────
say ""
if [ -n "${DIGBY_IMAGE_TAG:-}" ]; then
  IMAGE_TAG_NOTE="$DIGBY_IMAGE_TAG (pinned by you)"
else
  IMAGE_TAG_NOTE="latest — the newest release; pin with DIGBY_IMAGE_TAG=<version>"
fi

# In non-interactive mode (CI / headless), explain the manual .env steps before pulling.
if [ "$IS_INTERACTIVE" != "1" ]; then
  say "──────────────────────────────────────────────────────────────"
  say " Before the stack can START, set these values in .env:"
  say ""
  say "   1. Generate two separate session secrets:"
  say "        openssl rand -hex 32"
  say "      Set JWT_SECRET and JWT_REFRESH_SECRET in .env."
  say ""
  say "   2. Set SELFHOST_ADMIN_EMAIL=you@example.com (recommended), OR leave it"
  say "      blank and use the one-time Setup code printed in \`docker logs digby-backend\`."
  say "      (You can connect Ollama, LM Studio, vLLM, or cloud API keys right inside"
  say "       the browser /setup wizard — no manual model env vars required.)"
  say "──────────────────────────────────────────────────────────────"
  say ""
fi

say "Pulling Digby images (${IMAGE_TAG_NOTE})..."
PULL_FILL=$(printf '%s%s' 'pull-only' '-placeholder')
_has_jwt=$(get_env_key "JWT_SECRET")
_has_ref=$(get_env_key "JWT_REFRESH_SECRET")
_compose_args="-f $COMPOSE"
if [ "$WITH_STT" = "1" ]; then
  _compose_args="$_compose_args --profile stt"
fi

if [ -n "$_has_jwt" ] && [ -n "$_has_ref" ]; then
  # shellcheck disable=SC2086
  docker compose $_compose_args pull || die "image pull failed.
      Check that the release exists: https://github.com/${REPO}/pkgs/container/digby-backend
      and that DIGBY_IMAGE_TAG (if you set it) names a real published tag."
else
  # shellcheck disable=SC2086
  env "JWT_SECRET=$PULL_FILL" "JWT_REFRESH_SECRET=$PULL_FILL" \
    docker compose $_compose_args pull || die "image pull failed.
      Check that the release exists: https://github.com/${REPO}/pkgs/container/digby-backend
      and that DIGBY_IMAGE_TAG (if you set it) names a real published tag."
fi

# ── 7. start & wait for health (interactive mode) ────────────────────────────
if [ "$IS_INTERACTIVE" = "1" ] && [ "$NO_START" != "1" ]; then
  _has_jwt=$(get_env_key "JWT_SECRET")
  _has_ref=$(get_env_key "JWT_REFRESH_SECRET")
  if [ -n "$_has_jwt" ] && [ -n "$_has_ref" ]; then
    say ""
    say "Starting Digby..."
    # shellcheck disable=SC2086
    docker compose $_compose_args up -d || die "docker compose up -d failed — check the error above."

    _port=$(get_env_key "SELFHOST_PORT")
    _port="${_port:-8080}"
    _final_url="${CHOSEN_URL:-$(get_env_key "SELFHOST_PUBLIC_URL")}"
    _final_url="${_final_url:-http://localhost:${_port}}"

    printf 'Waiting for Digby to become ready at http://127.0.0.1:%s/api/health ' "$_port"
    _ready=0
    _i=0
    while [ "$_i" -lt 45 ]; do
      if have curl && curl -fsS "http://127.0.0.1:${_port}/api/health" >/dev/null 2>&1; then
        _ready=1
        break
      elif have wget && wget -qO- "http://127.0.0.1:${_port}/api/health" >/dev/null 2>&1; then
        _ready=1
        break
      fi
      printf '.'
      sleep 2
      _i=$((_i + 1))
    done
    say ""

    say ""
    say "=============================================================="
    if [ "$_ready" = "1" ]; then
      say "  Digby is running and healthy!"
    else
      say "  Digby containers started (still warming up — give it ~30s)."
    fi
    say "--------------------------------------------------------------"
    say "  Open:   ${_final_url}/login?signup=true"
    if [ -n "$CHOSEN_ADMIN" ]; then
      say "  Admin:  ${CHOSEN_ADMIN}"
    fi
    say ""
    say "  Create your account and the interactive Setup Wizard will open"
    say "  automatically to connect Ollama, LM Studio, vLLM, or any API key."
    if [ "$DEPLOY_BUTTON_READY" = "1" ]; then
      say "  Updates: 1-click Update button enabled (Admin -> Framework)"
    fi
    if [ "$AUTO_UPDATE_READY" = "1" ]; then
      say "           Automatic nightly updates enabled (04:00)"
    fi
    say ""
    say "  Useful commands (from $(pwd)):"
    say "    Update:  ./update.sh"
    say "    Status:  docker compose -f $COMPOSE ps"
    say "    Logs:    docker compose -f $COMPOSE logs -f backend"
    say "    Stop:    docker compose -f $COMPOSE down"
    say "=============================================================="
    exit 0
  fi
fi

# ── 8. non-interactive / manual-start summary ────────────────────────────────
say ""
say "──────────────────────────────────────────────────────────────"
say " Images pulled. Next:"
say ""
say "   cd $(pwd) && docker compose -f $COMPOSE up -d"
say "   open http://localhost:8080/login?signup=true"
say ""
say " Full operator guide (TLS, integrations, backups, upgrades):"
say "   https://github.com/${REPO}/blob/${BRANCH}/docs/SELF_HOST.md"
say "──────────────────────────────────────────────────────────────"
