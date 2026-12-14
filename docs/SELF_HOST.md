# Self-hosting Digby

Run the entire Digby stack on your own machine or server — your own database,
UI, coding worker, STT, MCP integrations, and model providers. Nothing talks to
digby.ai unless you configure it to.

> **🧭 Where this sits in the product family.** Digby ships as **two editions
> sharing one core**: this **open-source Self-Hosted** product (the repository you
> are reading) and our **private Cloud** at digby.ai. Cloud's production source
> and deploy workflows live in a private repository and are not published here;
> nothing in this repository deploys digby.ai, and no operator of this instance
> inherits any of Digby's production targets. **Enterprise is not a third
> codebase** — it is a supported, licensed delivery of *this same hardened core*,
> with our technical staff doing the installation and support under the
> commercial licence. Everything you see in this tree is what an Enterprise
> customer runs, and you supply your own backends: MCP servers and their tokens,
> your own Google OAuth app, your own model endpoints and your own database.

> **🔒 Isolation boundary: your self-hosted Digby self-improves on ITS OWN copy only.** `docker-compose.selfhost.yml` sets `DIGBY_INSTANCE=selfhost`: the instance's autonomous loop (merge → deploy → verify → auto-fix) resolves its repo/DB/deploy targets from YOUR environment — never Digby's repository, DB, or infrastructure. Any attempt to resolve a production target from this instance hard-fails with an `ISOLATION BOUNDARY` error by design; to let it improve itself, point it at YOUR fork (see *Updating* / the `GITHUB_REPO_SLUG` notes in `selfhost.env.example`). This instance shares no secrets, database, or deploy path with digby.ai.

> **Distribution:** two install paths, both supported.
> **Published images (no source tree needed)** — `scripts/selfhost/install.sh`
> pulls pre-built images from GHCR; you never clone this repository. See
> *Install from published images* below.
> **From source** — clone the repo and `docker compose up -d --build`, which is
> what the rest of this guide assumes unless a section says otherwise.

> **🪶 Want one container instead?** [Digby Lite](./DIGBY_LITE.md) runs the
> whole product in **one container with one volume**: an embedded PostgreSQL,
> an in-process store instead of Redis, and secrets generated on first boot, so
> there is nothing to configure. It leaves out coding sessions, the bundled STT
> service, the browser service and the MCP connector containers. Its guide shows
> how to move to this full stack with your data.

## Requirements

- Docker + Docker Compose v2
- ~8 GB RAM recommended (4 GB floor without the STT service; STT alone caps at 4g)
- At least one LLM provider API key (DeepSeek, Moonshot, Z.AI, DashScope) — or your own OpenAI-compatible endpoint assigned to the seats (no frontier keys are read anywhere since 2026-09-22)

> **What is actually required, and what merely degrades?** The full per-role
> matrix — every model seat, Postgres + pgvector, Redis, object storage, Bright
> Data, Google OAuth and `digby-mcp`, each with the code that proves it and the
> hard-boot-vs-soft-failure distinction — is
> **[SELFHOST_REQUIRED_VS_OPTIONAL.md](./SELFHOST_REQUIRED_VS_OPTIONAL.md)**.
> Size your install from that page, not from this list.

## Quick start

```bash
cp selfhost.env.example .env
# Edit .env:
#   - JWT_SECRET / JWT_REFRESH_SECRET  → openssl rand -hex 32 (each)
#   - at least ONE model provider key

docker compose -f docker-compose.selfhost.yml up -d --build
```

Then open **http://localhost:8080** and **register your account — it does NOT
become an administrator by itself.** Promotion is fail-closed by default, so a
freshly published instance cannot be taken over by whoever registers first.

Nominate your administrator one of two ways, both in `.env` **before** you
register (or before that account's next sign-in):

- **`SELFHOST_ADMIN_EMAIL=you@example.com`** — recommended. That exact address
  becomes ADMIN; nobody else ever does automatically.
- **`SELFHOST_ADMIN_FIRST_SIGNUP=1`** (with `SELFHOST_ADMIN_EMAIL` unset) — the
  instance's first registered account becomes ADMIN. Convenient on a private
  box; unsafe on a public one, because the first stranger to sign up wins.

With neither set, every account stays a plain user and you promote by hand from
Account → Admin → Users, or with psql:

```bash
docker exec digby-postgres psql -U admin -d admin_db \
  -c "UPDATE users SET role='ADMIN' WHERE email='you@example.com';"
```

Whichever path you use, promotion is **one-time**: it only happens while the
instance has no *usable* admin — a deactivated or deleted admin does not count,
so you can always recover. Once a usable admin exists, no other account is ever
auto-promoted. Every automatic promotion is logged with its reason and actor
(`selfhost admin bootstrap: … promoted to ADMIN (reason=…, actor=…)`) so the
event is never silent.

Admin surfaces, cloud-link pairing and the setup checklist need an admin, so
promote before you go looking for them.

Then go to **Account → Admin → Setup**: it lists every feature of this
instance — ready, partly set up, not set up — with the env names still missing,
the OAuth callback URL to register, and a link to the matching section of this
guide (see *Setup checklist* below). Users who are not admins see the same
state in plain words on the Integrations tab ("not set up on this
instance — an administrator configures it").

Schema migrations run automatically on every `up` via the one-shot `migrate`
service — the backend and worker wait for it to complete.

## Install from published images (no source clone)

The pre-built path. You need Docker, Compose v2, and network — not this
repository.

```bash
curl -fsSLO https://raw.githubusercontent.com/canada-quant/digby/main/scripts/selfhost/install.sh
sh install.sh
```

`install.sh` creates `./digby`, writes the published compose file and
`deploy/selfhost/Caddyfile`, seeds `.env` from `selfhost.env.example`, creates
`branding/`, and pulls the images. It never overwrites an existing `.env`, and
it writes **no secrets** — it prints the two commands you must run yourself
(`openssl rand -hex 32` twice, plus one model provider key).

Then:

```bash
cd digby
docker compose -f docker-compose.selfhost.published.yml up -d
```

### This path is smoke-tested on every release, anonymously

The two commands above are the promise; `Install smoke (anonymous, published
images)` in `canada-quant/digby` is the check that keeps it honest. It runs on a
**credential-free** GitHub runner — no model key, no cloud account, nothing
provisioned — and follows this section end to end: it fetches `install.sh` from
`main`, installs the **previous** release, waits for `/api/health` to report
`healthy` through Caddy on port 8080, registers the `SELFHOST_ADMIN_EMAIL`
account and asserts it really is `ADMIN`, then **upgrades that same instance to
the release under test** using the documented `pull` + `up -d`, and finally
asserts the pre-upgrade account can still log in — a stack that boots on a new
image with an empty database is a reinstall, not an upgrade.

It also asserts two things this page states elsewhere, so neither can drift
silently: the image tag resolves for an **anonymous** pull, and the `revision`
reported by `/api/health` equals the running image's
`org.opencontainers.image.revision` label (see *Checking which revision an
instance runs*).

Start it yourself from **Actions → Install smoke → Run workflow**, choosing
`from_tag` (the upgrade baseline — an older release, default `1.0.3`) and
`to_tag` (the release under test, default `1.1.0`). The two must be **different
releases**: the run asserts the revision actually changed, so a pair that
resolves to the same build is rejected as not-an-upgrade. It also fires weekly
against that pair. A green run is the evidence that a release is installable —
not merely published.

The two session secrets this path requires are generated **on the runner** at
run time with `openssl rand -hex 32`, exactly as this guide tells you to; the
job never carries one, and the instance it creates is destroyed
unconditionally when the job ends.

### Pinning a release

`:latest` means **the newest release** — the release path writes it, so the
default install is current. A pinned tag is still what you want for anything
you care about, because it is reproducible. The published images carry three
tag families:

- `latest` — the newest released version. A `v*` tag push applies the version
  tag, the sha tag **and** `latest`, so `latest` advances with every release
  and a default install always lands on the newest one. (Workflow:
  `.github/workflows/publish-images.yml`; the tag step yields the version on a
  tag push, else the dispatch input.)
- `sha-<full 40-char commit sha>` — one per published commit. This is the
  tightest pin: it names the precise source the image was built from.
- `<version>` — a released version, e.g. `1.0.2`. The workflow strips the
  leading `v` from the git tag, so git tag `v1.0.2` produces image tag `1.0.2`.

Want to confirm what you are running? `GET /api/health` reports `revision`,
which is the exact commit baked into the image
(`org.opencontainers.image.revision`), so a version tag and a sha tag of the
same release report the same revision.

```bash
# pin to a specific release
DIGBY_IMAGE_TAG=1.0.2 \
  docker compose -f docker-compose.selfhost.published.yml up -d
```

**Releases.** `canada-quant/digby` publishes a git tag and a GitHub release per
version, and `publish-images.yml` builds every image from that exact tagged
commit. **`v1.1.0`** is the current release; its images are published as
`1.1.0`, `latest` and `sha-<commit>`, so you can pin by version or by source
commit and get byte-identical images.

`v1.0.3` was cut at public commit `9f6f48d9dc53` and `v1.0.2` at `ee9b91a21a67`.
Their images remain published and pullable, but they predate everything in
1.1.0 (the sovereign profile, named and team agents, the Digby-built images and
the rest of the 1.1.0 release notes) — prefer `1.1.0` for new installs, and
upgrade existing ones with the documented `pull` + `up -d`.

`v1.0.0` was **withdrawn**. Its source archive predates a public-tree fix and
carried material that should not have shipped — no credentials, but not part of
the product. Use a current release.

> ℹ️ **Check the releases page before trusting this page.** A documented tag
> that fails to pull means this guide is behind: see
> `https://github.com/canada-quant/digby/releases`.

### What is different from the from-source path

Only one thing: `docker-compose.selfhost.published.yml` has an `image:` where
the source compose has a `build:`. Services, ports, volumes, healthchecks,
profiles, `depends_on` and every environment variable are identical — the
published file is **generated** from `docker-compose.selfhost.yml` by
`scripts/selfhost/render-published-compose.mjs`, and a test fails the build if
the two disagree. So every other section of this guide applies verbatim; just
substitute the filename.

Two consequences worth knowing:

- **No `--build`.** `docker compose ... up -d --build` on the published file is
  harmless but rebuilds nothing — there is no build context. Use
  `docker compose ... pull && up -d` to update.
- **Updating is `pull`, not `git pull`.** `DIGBY_IMAGE_TAG` selects what you
  run; the `migrate` service applies schema migrations on the way up, exactly as
  in the source path. The worker drains in-flight coding runs before it restarts
  (a 25-minute soft hand-off inside a 29-minute bound, inside a 30-minute Docker
  grace — see *Updating*).

### The frontend image is hostname-portable

A published frontend cannot be rebuilt per operator, so it is built with a
**relative** API base (`/api`) instead of a baked absolute URL. The browser
therefore calls `<whatever-origin-you-served-it-from>/api/...`, which Caddy
routes to the backend. One image is correct on `http://localhost:8080`, on a LAN
IP, and on a real domain.

`SELFHOST_PUBLIC_URL` is still read by the **backend** (cookie scope, OAuth
redirect URLs, share links) — set it to the URL browsers actually use. Changing
it does **not** require a frontend rebuild on this path.

## What you get

| Service | Purpose | Exposed |
|---|---|---|
| caddy | single entrypoint: `/api/*` → backend, rest → frontend | `:8080` |
| frontend | Next.js UI | internal |
| backend | Express API + chat agent | `127.0.0.1:4000` (debug) |
| relay | Digby Edge (Phase 3): holds paired edges' WS tunnels + proxies admin API/SSE down them | `127.0.0.1:4100` (debug) |
| worker | coding-session runner (claims runs from Postgres) | internal |
| postgres | app DB (pgvector) | internal |
| redis | cross-process state, rate limits, run mirrors | internal |
| stt | voice notes + YouTube-audio transcription (Parakeet, CPU) | internal |
| docker-socket-proxy | filtered Docker API for coding-session containers | internal |

Optional profiles:

```bash
# MCP integration servers — the CONNECTOR options of one gateway
# (Google/GitHub/X/Slack/Asana/Discord + the BrightData gateway).
# Note: `digby-mcp` is NOT included — it is its own opt-in profile,
# `--profile mcp-platform` (see docs/MCP_GATEWAY.md and docs/DIGBY_MCP.md).
docker compose -f docker-compose.selfhost.yml --profile mcp up -d --build

# Platform MCP server — THIS instance's own API as MCP tools, so an external
# MCP client can drive Digby as a user with a SCOPED dgt_… token. Required
# component, opt-in profile, loopback-only (127.0.0.1:8206) and rate-limited.
docker compose -f docker-compose.selfhost.yml --profile mcp-platform up -d --build

# Database shell (the old --profile tools Adminer UI was removed)
docker exec -it digby-postgres psql -U admin -d admin_db

# Hosted hardened browser for browser_task when no Mac is paired
# (.env: BROWSER_SERVICE_ENABLED=1 + BROWSER_SERVICE_SECRET)
docker compose -f docker-compose.selfhost.yml --profile browser up -d --build
```

## Operator credentials (what to generate, what to paste, what to leave empty)

Everything an operator must set lives in **one file**: `.env`, next to the
compose file. `selfhost.env.example` is the contract — copy it and edit. This
section is the map of it: which values you **generate**, which you **collect**
from a vendor console, and which you should leave **empty** until you want the
feature.

**The stack boots with three values.** Two secrets you generate and one model
key you already have. Everything else is optional, and every feature whose keys
are unset reports itself unavailable in **Account → Admin → Setup** instead of
failing silently.

### 1. Generate these (never paste one from a guide, including this one)

| Variable | Command | Notes |
|---|---|---|
| `JWT_SECRET` | `openssl rand -hex 32` | signs access tokens. Changing it logs everyone out. |
| `JWT_REFRESH_SECRET` | `openssl rand -hex 32` **again** | must be a **different** value from `JWT_SECRET`. |
| `POSTGRES_PASSWORD` | `openssl rand -hex 24` | the DB is not exposed and the default placeholder works, but set it before you have data you care about. |

Compose hard-fails at startup if either JWT secret is empty (`${VAR:?...}`), but
**deliberately does not fail** on `POSTGRES_PASSWORD` — a missing DB password on
a first run is a convenience, not a security boundary (the port is not
published). Set it anyway.

### 1b. Token lifetimes (you normally leave these alone)

The compose files set both explicitly, and the defaults are the intended
posture:

| Variable | Default | Effect |
|---|---|---|
| `JWT_EXPIRES_IN` | `15m` | access-token TTL. These are stateless — **logout only deletes the refresh row**, so a leaked `cm_access` cookie stays valid until this expires. Keep it short. |
| `JWT_REFRESH_EXPIRES_IN` | `7d` | refresh-token TTL; the refresh token rotates on every use and is an httpOnly cookie. |

Raising `JWT_EXPIRES_IN` is a real trade-off: fewer `/auth/refresh` calls
against a window in which a stolen cookie outlives logout.

The same "generate, don't reuse" rule applies to every shared secret in the
integration block — one per service, each generated fresh:

```
MCP_DIGBY_TOKEN                  openssl rand -hex 32
BROWSER_SERVICE_SECRET           openssl rand -hex 32
TELEGRAM_WEBHOOK_SECRET          openssl rand -hex 32
GOOGLE_TOKEN_ENCRYPTION_KEY      openssl rand -hex 32   (also covers Xero + Plaid)
GITHUB_TOKEN_ENCRYPTION_KEY      openssl rand -hex 32
X_TOKEN_ENCRYPTION_KEY           openssl rand -hex 32
SLACK_TOKEN_ENCRYPTION_KEY       openssl rand -hex 32
ASANA_TOKEN_ENCRYPTION_KEY       openssl rand -hex 32
GOOGLE_MCP_API_KEY               openssl rand -hex 32   (one per *_MCP_API_KEY)
GITHUB_MCP_API_KEY  X_MCP_API_KEY  SLACK_MCP_API_KEY
ASANA_MCP_API_KEY   DISCORD_MCP_API_KEY
```

> **⚠ The `*_TOKEN_ENCRYPTION_KEY` values are not rotatable in place.** They
> encrypt OAuth tokens already stored in your database. Changing one orphans
> every connection made under the old key — users must reconnect each
> integration. Generate once, back it up with your `.env`, keep it.

### 2. Paste these from a vendor console (Digby issues none of them)

| Variable | Where it comes from |
|---|---|
| `DEEPSEEK_API_KEY` | api.deepseek.com — Digby's lead cross-checker |
| `MOONSHOT_API_KEY` | api.moonshot.ai — Kimi K3, the orchestrator and supervisors |
| `ZAI_API_KEY` | api.z.ai — GLM-5.3, coding + Triple Checker |
| `DASHSCOPE_API_KEY` | dashscope-intl.aliyuncs.com — embeddings, rerank, TTS, Kids |
| `TYPESAFE_API_KEY` | the decision gate's "decision" seat. Unset = decisions fail open |
| `BRIGHTDATA_API_TOKEN` | web search. Empty = search is dark (models say so) |
| Google / GitHub / X / Slack / Asana / Discord | each service's own OAuth app. Register the callback URL the Setup checklist prints for you |
| `PLAID_CLIENT_ID` / `PLAID_SECRET` | Plaid dashboard (`PLAID_ENV=sandbox` by default) |
| `DISCORD_BOT_TOKEN`, `TELEGRAM_BOT_TOKEN` | the provider's bot console |
| `DIGBY_SMTP_USER` / `DIGBY_SMTP_PASS` | your mail provider. Use an **app password**, never an account password |

**At least one of the four model keys is required** — with none, chat has no
model to call. The lineup adapts to whatever you configure; no frontier key
(OpenAI / Anthropic / Google / xAI) is read anywhere.

### 3. Choose these (not secrets, but instance-defining)

| Variable | Meaning |
|---|---|
| `SELFHOST_PUBLIC_URL` | the URL browsers use. Cookie scope, OAuth redirects and share links derive from it |
| `SELFHOST_PORT` / `SELFHOST_BIND_ADDR` | Caddy's bind (`8080`, all interfaces by default) |
| `COOKIE_SECURE` | `true` once you are on HTTPS. Leaving it `false` under TLS is a downgrade |
| `SELFHOST_ADMIN_EMAIL` | the address that becomes the first ADMIN (only while the instance has no **usable** admin). With it unset nobody is auto-promoted unless `SELFHOST_ADMIN_FIRST_SIGNUP=1`, which promotes the first registered user |
| `SELFHOST_ADMIN_FIRST_SIGNUP` | opt-in (`1`) for the "first registrant becomes admin" convenience, used only when `SELFHOST_ADMIN_EMAIL` is unset. Safe on a private box; **not** on a public host |
| `DIGBY_IMAGE_REGISTRY` / `DIGBY_IMAGE_TAG` | published-image path only: which images to pull |


### 4. Leave empty until you want the feature

The MCP integration servers, Telegram, email-as-Digby, the hosted browser,
Xero/Plaid, the coding sandbox and the self-improvement loop are all off until
their keys exist. Nothing breaks by leaving them unset — the Setup checklist
lists exactly which env names are still missing, per feature.

### 5. The Deploy button (optional)

`Manager → Framework → Deployment` can queue a **pull-and-recreate** of the
running stack from the published images, so an operator never needs SSH plus a
remembered command to take a fix. It is **off by default** and needs five
host-side steps, because the backend never runs docker itself — it only writes
an atomic request file; a systemd path unit does the work. The host needs
`python3` on PATH (the script parses the request and writes the status with
it — same as the auto-updater):

1. **Enable it in `.env`**: `DEPLOY_ENABLED=1` (the button stays read-only
   otherwise) and mount the state dir (already wired in the compose:
   `./deploy-state:/deploy-state`).
2. **Copy the host files** from the repo to the deployment directory:
   `deploy/selfhost/deploy.sh`, `digby-deploy.service`, `digby-deploy.path`,
   and **`scripts/selfhost/deploy-lock.sh`** — deploy.sh sources the lock
   library and fails closed without it (keep the standard layout
   `<deploy-dir>/scripts/selfhost/deploy-lock.sh`, or symlink the deploy dir
   into a checkout, or set `DIGBY_REPO_DIR` to a checkout that has it). Keep
   the script executable.
3. **Install the units** — the shipped files default to `DIGBY_DIR=/opt/digby`;
   if your deployment directory differs, override with a drop-in
   (`systemctl edit digby-deploy.service`: reset `ExecStart=` to your path and
   set `Environment=DIGBY_DIR=/your/dir`, `ReadWritePaths=-/your/dir/deploy-state`
   (`ProtectSystem=strict` blocks writes outside it), and — only when the dir
   is under `/home` — `ProtectHome=`; also `systemctl edit digby-deploy.path`
   to point `PathModified=` at your dir), then:
   `sudo systemctl daemon-reload && sudo systemctl enable --now digby-deploy.path`
4. **Provision the deploy lock**:
   `sudo cp deploy/selfhost/digby-deploy-tmpfiles.conf /etc/tmpfiles.d/ && sudo systemd-tmpfiles --create /etc/tmpfiles.d/digby-deploy-tmpfiles.conf`
   — every path that can recreate the stack (this button, the auto-update
   timer, `digby-up.sh`, maintenance shells) serializes on
   `/run/digby/deploy.lock` (`0660 root:docker`); the hardened deploy unit needs
   the file to exist (see `scripts/selfhost/deploy-lock.sh` for the full story).
5. **Create the state dir with the right owner** — the backend container runs
   the server as uid 1001 (`nodejs`), so the directory must be owned by it:
   `mkdir -p deploy-state && sudo chown 1001:1001 deploy-state`
   (the backend image's entrypoint also chowns the mount on boot).

What one click does depends on the mode — the request's `mode`, or the host's
default when the request omits it (`DEPLOY_DEFAULT_MODE` in the backend's
environment; `pull` when unset):

- **`pull`** (the default): `docker compose -f docker-compose.selfhost.published.yml
  pull` + `up -d --wait` at the release your `.env` pins (the button **never
  changes `DIGBY_IMAGE_TAG`** — a pinned install stays pinned), then a health
  probe of the backend; the card shows the result, tag, revision and log tail.
- **`fork`**: advance the instance's own checkout (`DIGBY_REPO_DIR`,
  `DIGBY_BRANCH` — keep them in sync with `digby-selfhost-update.service`) and
  rebuild via `scripts/selfhost/auto-update.sh`, the SAME sanctioned path as
  the update timer: isolation boundary, ff-only merge, `DEPLOY_SHA`
  provenance, build-failure rollback — plus drift reconciliation: if the
  checkout is current but the RUNNING containers are not (e.g. a pull deploy
  replaced them), they are rebuilt to match. Set
  `DEPLOY_DEFAULT_MODE=fork` in `.env` for a fork-first install — the box
  that tracks its own fork, self-enhances and self-deploys.
- **Smart Upstream Sync & Deploy** (fork installs): right inside the same
  Deployment card, Digby compares your fork against upstream
  (`DIGBY_UPSTREAM_REPO`, default `canada-quant/digby`, branch
  `DIGBY_UPSTREAM_BRANCH`, default `main`; your fork branch is `DIGBY_BRANCH`,
  default `main`), flags incoming config/compose/migration/deploy-script
  changes, and lets you launch a **Smart sync** coding session. The instance's
  configured coding model merges upstream onto a branch, resolves conflicts,
  audits self-hosted config compatibility (reading **env key names only** —
  never secret values), runs verification tests, and opens a PR on your fork.
  By default it stops for review and offers one-click **Merge & deploy**
  (exact-head guarded); toggle **Auto-merge & deploy when checks pass** to
  auto-merge green PRs and trigger the `fork` deploy immediately (it still
  falls back to manual review if a new mandatory secret is required).

Either way a deploy is reported `success` only when the stack comes back
**healthy**, and every deploy holds the **deploy lock** for its whole docker
phase (a busy lock is reported as a failed deploy with a reason — never a
silent skip).

Boundaries, stated honestly:

- `pull` deploys **published releases only**. Fork-only changes that are not
  merged and released upstream are not included — that flow is fork fix → PR →
  merge → publish → Deploy, or the `fork` mode below it.
- `fork` needs a **checkout + build toolchain on the host** (the same
  requirements as the auto-update timer); without one it fails with a clear
  reason instead of a silent no-op.
- On a **non-production instance** (`DIGBY_INSTANCE=selfhost|edge|…`, which
  the shipped unit arms) the deploy script enforces an isolation boundary
  (ticket c75b5f34) keyed on the **resolved registry**: pulling this repo's
  own published channel proceeds (that is the button's purpose); a registry
  that resolves to the cloud production repo refuses. Point
  `DIGBY_IMAGE_REGISTRY` at your instance's own registry to deploy a fork.
  The production repo's slug is redacted from this public tree (the shipped
  default is a placeholder): set `DIGBY_PROD_REGISTRY=<real slug>` in the
  unit's environment for the refusal to key on the real production repo —
  without it the boundary still refuses interpolation, quoting and YAML-key
  shapes it cannot resolve, but the slug compare matches only the placeholder.
  `up -d --wait` needs **Docker Compose ≥ v2.17** — on older compose every
  deploy fails with `unknown flag: --wait`.
- It is not a rollback: a failed deploy is reported as failed with its log —
  the previous release tag can be restored by re-running with that tag via
  `.env`.

### The shared-secret rule for a public install

This repository is public and contains **zero production credentials**. If you
are publishing your own fork's images, do not bake `.env` into an image: both
`backend/.dockerignore` and `frontend/.dockerignore` exclude it, and the
published images are built from the public tree, which never had one. A
credential belongs in the operator's `.env` at run time, never in a layer.

## Branding (rebrand this instance — no source edits)

A self-hosted instance can carry its own product name, logos, spinner, icons
and colours. Everything comes from **two places only**: `DIGBY_BRAND_*`
environment variables, and a **`branding/` asset directory** mounted next to
`docker-compose.selfhost.yml`. Nothing in the source is edited, and with
nothing set the instance renders the shipped Digby identity exactly.

**What needs a rebuild.** The `DIGBY_BRAND_*` *values* are baked at build time
(they feed page metadata, the PWA manifest, social cards and the public site),
so changing one is:

```bash
docker compose -f docker-compose.selfhost.yml up -d --build frontend
```

The **files** in the asset directory are served live at `/branding/asset/*`,
so you can swap a logo, spinner or icon with **no rebuild** (just hard-reload
the page; the route sends `Cache-Control: max-age=60`).

**What you cannot rebrand, by design — the instance-scoped lines.** A few
sentences describe facts about OUR production topology (Canadian hardware, data
stored in Canada, "double-checked answers"), so a self-hosted instance does not
render them at all and there is no variable to switch them on:

- the **social-card footer** (L2/R2b) — production says "Models on Canadian
  hardware · data stored in Canada · answers double-checked"; a self-host card
  reads "Private AI you run yourself", asserting neither.
- the **marketing CTA subline** (todo 3d99ed08) — production reads "No account
  needed. Models and data stay in Canada." (FR: "Sans compte. Modèles et
  données restent au Canada."); a self-host reads "No account needed. Your
  instance, your rules." (FR: "Sans compte. Votre instance, vos règles.") —
  true of any install, residency-free.
- the **default `<title>` suffix**, when you have not set
  `DIGBY_BRAND_TITLE_SUFFIX` — production composes `NAME — Private, Canadian
  AI Assistant`; a self-host composes `NAME — Private AI you run yourself`
  (see the knob table below).
- the **default `<meta name="description">` and JSON-LD**, when you have not set
  `DIGBY_BRAND_DESCRIPTION`. Production's sentence carries the same residency
  claim; a self-host gets a neutral one instead.
- the **"every answer double-checked"** claim specifically is gone on a
  self-host even though `DIGBY_BRAND_DESCRIPTION` is yours to set: a
  single-model instance renders **no check pill at all** (see "A single-model
  instance gets no second opinion" above), so the default does not promise one.
  If your instance really does run an independent checker on a different model,
  set `DIGBY_BRAND_DESCRIPTION` to say so — that is your claim to make, not ours.

Set `DIGBY_BRAND_DESCRIPTION` (or `DIGBY_BRAND_TAGLINE` for the card's sibling
text) to replace these with wording that is true of *your* deployment.

### The asset directory

Create `branding/` next to the compose file (the compose file mounts it
read-only at `/branding`), drop files in, and point the `DIGBY_BRAND_*` path
knobs at `/branding/asset/<file>`:

> **On the published-image path this is still the only step**, and it is
> enough for the common case. Because only the asset *directory* is read at
> request time, swapping logos, spinner, favicons, app icons and theme colours
> needs **no rebuild** at all. Only the **text** knobs (name, tagline,
> description, title) are baked into the image, so changing those means
> rebuilding your own frontend:
>
> ```bash
> git clone https://github.com/canada-quant/digby && cd digby/frontend
> docker build \
>   --target production \
>   --build-arg NEXT_PUBLIC_API_URL=/api \
>   --build-arg DIGBY_INSTANCE=selfhost \
>   --build-arg NEXT_PUBLIC_GOOGLE_ADS_TAG_DISABLED=1 \
>   --build-arg NEXT_PUBLIC_GOOGLE_ANALYTICS_DISABLED=1 \
>   --build-arg NEXT_PUBLIC_META_PIXEL_DISABLED=1 \
>   --build-arg DIGBY_BRAND_NAME="Acme AI" \
>   --build-arg DIGBY_BRAND_TAGLINE="Ask once." \
>   -t acme/digby-frontend:1.0.0 .
> ```
>
> **Ad-free is the built default, and these flags are belt and braces.**
> `frontend/Dockerfile` declares all three disabled by default, so a bare
> `docker build` produces an image with no first-party ad or analytics tag. The
> self-host compose does not forward them at all — there is nothing to turn on.
> Passing the three flags anyway stays documented because it is explicit and
> survives a revert. Your instance makes no ad or measurement request; the only
> outbound traffic is to the model providers you configure.
>
> `--target production` is stated explicitly for clarity, not necessity:
> `frontend/Dockerfile` has two stages — `build` then `production` — and Docker
> builds the LAST stage, which is already `production`. Leaving the flag off
> gets you the same image; naming it just means the build says which stage it
> means instead of relying on file order.
>
> Then point the compose frontend service at your tag — here `1.0.0` is **your
> own** tag for the image you just built and pushed to your own registry, not a
> tag published by this project (see *Pinning a release* above):
>
> ```bash
> # in .env, next to the published compose file
> DIGBY_IMAGE_REGISTRY=acme        # your namespace
> DIGBY_IMAGE_TAG=1.0.0            # the tag YOU built and pushed
> ```
>
> Everything else in this section applies unchanged on both paths.

```
branding/
  logo.png              # full mark — login panel, error page, share headers, site chrome
  mark.png              # compact mark — sidebar brand row, install prompt, small chrome
  logo-light.png        # optional: the variant used in light mode
  logo-dark.png         # optional: the variant used in dark mode
  spinner.gif           # the animated loader (GIF / APNG / animated SVG)
  spinner-static.png    # the reduced-motion twin (a still image)
  favicon-16.png
  favicon-32.png
  icon-192.png
  icon-512.png
  apple-touch-icon.png  # 180×180
```

Rules the server enforces (a violation falls back to Digby's asset — it never
breaks a page):

- paths must be **same-origin absolute** (`/branding/asset/logo.png`); a
  scheme, a protocol-relative `//`, or a `..` segment is refused;
- the asset route serves **images only** (png / jpg / webp / gif / svg / avif /
  ico / apng), refuses dotfiles, and cannot read outside `/branding`;
- text values are trimmed, stripped of control characters and angle brackets,
  and length-capped (a 200-character product name is refused, not rendered);
- colours must be hex (`#0b7285`); anything else keeps the shipped colour.

### Every knob

Set these in `.env` (see `selfhost.env.example` § Branding). Leave all of them
empty for the stock Digby identity.

| Variable | Surface it drives | Default |
|---|---|---|
| `DIGBY_BRAND_NAME` | every visible product name: headers, sidebar, `<title>`, page metadata, JSON-LD, error/login/share copy, help + site page titles — max 40 chars | `Digby` |
| `DIGBY_BRAND_NAME_SHORT` | home-screen name, `apple-mobile-web-app-title` — max 16 chars | `DIGBY_BRAND_NAME` |
| `DIGBY_BRAND_TAGLINE` | the login panel's one-liner and social-card alt text — max 140 chars | `Ask once. Get the best of every AI.` |
| `DIGBY_BRAND_DESCRIPTION` | meta description + PWA manifest description — max 400 chars | Digby's shipped description |
| `DIGBY_BRAND_TITLE` | the full `<title>` default (overrides the composed `NAME — SUFFIX`) | `NAME — Private, Canadian AI Assistant` (self-host: `NAME — Private AI you run yourself`) |
| `DIGBY_BRAND_TITLE_SUFFIX` | the half after the em dash in the composed title | `Private, Canadian AI Assistant` (self-host: `Private AI you run yourself` — instance-aware, L2/R2b round 4) |
| `DIGBY_BRAND_LOGO_ALT` | accessible text for logo imagery | `DIGBY_BRAND_NAME` |
| `DIGBY_BRAND_LOGO` | full logo | `/digbyhat.png` |
| `DIGBY_BRAND_LOGO_COMPACT` | compact mark | `DIGBY_BRAND_LOGO` |
| `DIGBY_BRAND_LOGO_LIGHT` / `DIGBY_BRAND_LOGO_DARK` | per-scheme variants (unset ⇒ `DIGBY_BRAND_LOGO`) | — |
| `DIGBY_BRAND_SPINNER` | the animated loading mark (hero, thinking block, streaming dot, queue rows) | `/digbyspin.gif` |
| `DIGBY_BRAND_SPINNER_STATIC` | the still twin shown under `prefers-reduced-motion: reduce` | `DIGBY_BRAND_LOGO` |
| `DIGBY_BRAND_FAVICON_16` / `_FAVICON_32` | browser tab icons | Digby's |
| `DIGBY_BRAND_ICON_192` / `_ICON_512` | PWA / home-screen / install-prompt icons | Digby's |
| `DIGBY_BRAND_APPLE_TOUCH_ICON` | iOS home-screen icon + startup image | Digby's |
| `DIGBY_BRAND_THEME_COLOR` / `_DARK` | browser-chrome + PWA theme colour per scheme | `#ffffff` / `#171717` |
| `DIGBY_BRAND_BACKGROUND_COLOR` / `_DARK` | PWA splash background per scheme | `#ffffff` / `#171717` |
| `DIGBY_BRANDING_DIR` | where the asset route reads from (already set to `/branding` by the compose file) | unset (route 404s) |

### Instance identity — the origin this instance claims for itself

A self-hosted instance must not tell the world it is digby.ai. Before the L2
decoupling wave (todo 3c01f38c) the tree hardcoded `https://digby.ai` in the
OAuth fallbacks, the platform-identity system prompt, the coding workspace's
git author, the admin-delete protected-account default, and every canonical /
Open Graph / sitemap / JSON-LD URL. All of those now resolve from this
instance's own configuration, and **with nothing set they return the shipped
Digby values byte-for-byte** — production is unaffected. (One exception,
below: with nothing set on a self-host build, the canonical, `og:url`,
robots.txt and sitemap surfaces no longer fall back to the shipped values —
they are relative, omitted, or request-derived, so nothing claims our origin.)

| Variable | Surface it drives | Default |
|---|---|---|
| `SELFHOST_PUBLIC_URL` | **the one key most operators need.** The public origin for OAuth callbacks, share links, webhook URLs, the frontend's canonical/OG/sitemap/JSON-LD, and the host the model is told it is running at | `http://localhost:8080` in the compose file |
| `NEXT_PUBLIC_SITE_URL` | overrides the frontend's public origin when it differs from the API origin (e.g. a CDN in front). **Baked at BUILD time** — rebuild the frontend after changing it | `SELFHOST_PUBLIC_URL` |
| `ADMIN_DELETE_PROTECTED_EMAILS` | accounts an admin may never delete or deactivate. **On a self-host this defaults to EMPTY** — the shipped default protects a production smoke account that does not exist on your box | production: `claudebot@digby.ai`; self-host: empty |
| `DIGBY_OPERATOR_CONTACT_EMAIL` | the address `/privacy`, `/terms` and the schema.org contact node tell readers to write to. `/privacy` and `/terms` are dynamic routes and read it at REQUEST time — no rebuild needed for them, footer and JSON-LD included; the `/learn` index renders per request too, so its JSON-LD follows the runtime value. The marketing-site footer on the statically-generated marketing pages, the Organization JSON-LD those pages and the prerendered `/learn/<slug>` guides emit, and the prerendered login page's footer are baked at BUILD time. The in-app footer links render from the branding snapshot the server resolves once (a client bundle cannot read the env var) — at build on a prerendered route, at server start on a dynamic one; rebuild (or restart, for the dynamic case) to change them. **On a self-host, unset means no contact address is shown at all** rather than pointing your users at ours | production: `digby@digby.ai`; self-host: unset (no mailto) |

Canonical URLs and social cards are baked at build time, so after changing
`SELFHOST_PUBLIC_URL` or `NEXT_PUBLIC_SITE_URL`:

```bash
docker compose -f docker-compose.selfhost.yml up -d --build frontend
```

**Published/airgap installs without a configured origin** (the default image
pull — the image is shared, so it cannot bake any one operator's URL, and the
compose files' `http://localhost:8080` placeholder counts as unconfigured too)
emit no absolute canonical or `og:url` at all: every page that carried a
canonical now hoists a RELATIVE one (`<link rel="canonical" href="/about">`),
and `/robots.txt` + `/sitemap.xml` derive the origin from each REQUEST (the
`Host` the crawler reached, or `X-Forwarded-Host` when a proxy sets it —
`X-Forwarded-Proto: https` is respected when your proxy sets it, which the
shipped Caddy does), so they always advertise the origin the crawler actually
reached. No rebuild is needed. The social-card images and the JSON-LD ids
follow the same rule (89c05fc8): `og:image`/`twitter:image` are omitted
outright (a relative image URL would be re-absolutized against the build's
placeholder origin by the framework, so omission is the only honest carrier —
and the Twitter card drops to `summary`, since `summary_large_image` promises
an image), while the JSON-LD `@id`/`url`/`logo`/`image` fields go RELATIVE
(`/#organization`, `/about`) — JSON-LD resolves them against the document's
own base, so they always name the origin actually serving the page, and the
graph's internal cross-references stay intact. The custom 404 page carries
the same gate (a 404 render resolves its metadata through a different
framework path that would otherwise re-emit the card image). Canonicals,
`og:url`, robots, the sitemap, the card images and the JSON-LD are all clean.
Setting `SELFHOST_PUBLIC_URL` to a real origin restores absolute canonicals/`og:url`
on the routes that read it per request once the change reaches the process
(a `docker compose up -d` re-creates the container, which is that moment); the
prerendered pages keep whatever the image was built with, which is relative —
the operator's own origin resolves it.

### What a self-host does not serve (Cloud-only public surfaces)

The shipped marketing site and help centre describe **digby.ai's hosted cloud**.
Some of that is legitimately about you — the self-hosting guide, the platform
API, the MCP server — and some of it is not: pages that assert facts about our
own infrastructure, or document desktop clients that sign into our account.

A build with `DIGBY_INSTANCE` set to anything other than `prod` therefore
withholds the following. Production sets no `DIGBY_INSTANCE`, so **nothing here
changes on digby.ai**.

| Surface | Withheld on a self-host | Why |
|---|---|---|
| The 30 generated city × sector landing pages (`/ai-legal-victoria`, …) | yes — not generated, not in the sitemap, not in the footer | they assert "data stored in Canada (AWS Canada Central, Montréal)", "models on Canadian hardware" and a Victoria tuning lab: true of our cloud, false about your server |
| `/help/macos-app`, `/help/imessage-agent`, `/help/imessage-agent-install`, `/help/api-reference` | yes — absent from `/help` **and 404 at their own URLs** | they document desktop/iMessage clients that pair with digby.ai, a one-line installer that fetches a tarball from digby.ai, and our backend's endpoint inventory |
| `/help/self-host`, `/help/platform-api`, `/help/digby-mcp`, and the rest | no — served as before | they describe software you actually run |
| `/privacy` and `/terms` operator + contact | rewritten to name **you** as the operator and to use `DIGBY_OPERATOR_CONTACT_EMAIL` | telling your users that Digby operates your instance is false, and routing their privacy requests to our mailbox is worse |
| Organization / Service JSON-LD jurisdiction (`areaServed`, `address`, `contactPoint.areaServed`) | yes — omitted from the structured data on every page of a self-host build | schema.org would otherwise place YOUR organization in a country you never named; no default is true of every operator, so a self-host claims none (see `lib/site/seo.ts`) |

Digby is still named throughout as the **software** (the AGPL requires the
attribution, and your users should be able to find the upstream project); what
changes is only the claim about who runs this instance. Set
`DIGBY_BRAND_NAME` and `DIGBY_OPERATOR_CONTACT_EMAIL` to put your own name and
address on those pages. **If you set neither, the page says the instance is run
by its own operator and explicitly not by Digby** — it never falls back to
naming us, because that would be the false claim this section exists to remove.

**Which of these need a rebuild, and which do not** (review D1/D2/D4, 2026-11-11):

- `/privacy` and `/terms` are rendered **per request**, so `DIGBY_BRAND_NAME`
  and `DIGBY_OPERATOR_CONTACT_EMAIL` reach their JSON-LD and footer surfaces
  from the container's runtime environment; their page-body operator sentence
  resolves at the next server-process start. `/help` renders per request too
  but reads its branding snapshot at module scope and renders nothing from
  `DIGBY_OPERATOR_CONTACT_EMAIL`; `/sitemap.xml` reads neither key; the
  login, chat-home and marketing footers are prerendered **static**, so they
  follow the build-time copy (a rebuild changes them). Compose interpolates
  `${…}` at container **creation**: after editing `.env`, re-create with
  `docker compose up -d frontend` — a bare `docker restart` keeps the old
  environment. `docker-compose.selfhost.yml` forwards both keys in **both**
  places (build args *and* `environment:`) precisely because the runtime copy
  governs these routes and the build copy governs the prerendered ones — an
  earlier revision forwarded them as build args only, which silently rendered
  the operator as "Digby".
- The **30 city × sector pages are not served at all** on a self-host (they
  assert facts about Digby's own cloud). They are prerendered, so the
  from-source compose passes `--build-arg DIGBY_INSTANCE=selfhost`; on an
  **image-pull install** (published/airgap) there is no build step, so the
  request path 404s them instead.

```bash
docker compose -f docker-compose.selfhost.yml up -d --build frontend
```

### Reduced motion, and what happens when a file is missing

- The **spinner swaps to `DIGBY_BRAND_SPINNER_STATIC`** when the visitor's OS
  asks for reduced motion. This matters because CSS `prefers-reduced-motion`
  rules cannot stop an animated GIF's own frames — only an asset swap can. The
  CSS float is disabled too (globals.css).
- A **missing or 404 asset** falls back to the static twin, then to the shipped
  Digby mark — never a broken-image box.
- A **component rendered outside the branding provider** (an error boundary
  above the layout, a unit test) renders the shipped Digby identity, never an
  empty string.
- **SVG logos work**, but render through a plain `<img>` rather than Next's
  image optimizer (`next.config.ts` does not set `dangerouslyAllowSVG`, so the
  optimizer answers 400 for an SVG). Prefer PNG/WebP if you want the
  optimizer's resizing; both are served by the asset route.

### What the name rewrites, and what it does not

`DIGBY_BRAND_NAME` reaches every **product-chrome** surface and every
**metadata title** (including the help-doc and marketing page titles, which are
data in `content.ts`). It does **not** rewrite long-form editorial body copy —
the marketing site's prose, guide articles and FAQs keep their authored wording.
If you need that copy changed, it is content, not configuration.

### Surfaces that carry the branding

Page metadata and viewport colours; the PWA manifest (a rebranded instance
links `/branding/manifest`, which keeps the installed-app `id` — changing it
would orphan every existing home-screen install); the browser tab title; login
and signup; the app-root error page; the loading spinner everywhere it appears;
the sidebar brand row; the empty-chat hero; public share links for chats and
folders (including their "Open …" buttons); the in-app browser's back button;
the install prompt; the public marketing site's header/footer/breadcrumbs; and
social cards.

Social cards (Open Graph / Twitter) inline the mark from disk, so they only
follow a `DIGBY_BRAND_LOGO` that lives under `frontend/public/`. A logo served
from the operator directory renders the card with Digby's mark instead — the
card never fetches a URL at render time.

The static `public/manifest.json` is deliberately left untouched: it is the
installed-app identity (`id: "/crossmodel"`) for the shipped build.

## Setup checklist (Account → Admin → Setup)

The checklist is the one place that says what **this** instance can and cannot
do, so you never have to guess from a silent button. It reads the server's own
configuration (names and booleans — never a value) and groups it:

| Group | Rows | Not set up means |
|---|---|---|
| This instance | public URL, cookies / TLS, first admin, analytics isolation, cloud link | share links / OAuth callbacks / the Mac agent cannot be derived; or the build still carries Digby's production ad tags |
| Models | provider keys, every model seat (Digby, Double Checker, coding, image reader, speech …) | chat stops (providers) or that one seat falls to its fallback; with no provider key AND no Utility seat, headlines and starter questions say so once instead of retrying forever |
| Web search & browsing | web search, feeds, hosted browser | the model says "web search is NOT configured on this instance", web pipes / feeds / headlines are off |
| Integrations | Google, GitHub, X, Slack, Asana, Xero, Plaid, Discord | the Integrations tab shows *Not set up on this instance* instead of Connect |
| Messaging & devices | Telegram (incl. whether the webhook is registered), email as Digby, Mac agent, desktop app | — |
| Voice, images & documents | speech-to-text, text-to-speech, image generation, PDF OCR, Digby Kids | that feature reports itself unavailable |
| Coding sessions | Docker sandbox, registered endpoints | coding sessions cannot run containers |

Each row carries the exact env names to set, a one-line how-to, the callback
URL to register at the provider and a link to the section of this guide. The
same endpoint (`GET /api/crossmodel/instance/setup`) feeds the Integrations tab,
the home headlines card and the "How Digby answered" pill, so a
missing key reads the same everywhere. Production digby.ai has every key set
and shows no such notices.

## LAN access (other devices on your network)

In `.env`:

```
SELFHOST_PUBLIC_URL=http://<your-lan-hostname-or-ip>:8080
```

Then rebuild (the frontend bakes its API URL at build time):

```bash
docker compose -f docker-compose.selfhost.yml up -d --build
```

Cookies are already non-Secure by default here (`COOKIE_SECURE=false`), so
plain-http LAN login works.

## Login throttling (why a user sees 429)

Three layers, all keyed per account or per IP, so an operator needs to know
which one fired:

| Layer | Limit | Storage | Clears |
|---|---|---|---|
| Per-IP request limit | 20 attempts / 15 min per address | Redis (`rl:auth:`) | with the window |
| Per-account lockout | 10 failures / 15 min, checked **before** the password is compared | Redis (`login:fail:<sha256(email)>`) | on a successful sign-in, or when the window expires |
| Exponential cooldown | after 4 failures each retry waits 2^(n-4) s (max 60) | Redis (`login:cool:<…>`) | when the cooldown expires |

The responses differ, and that is deliberate:

- **cooldown** → `429 Too many failed login attempts. Try again in N seconds.`
- **lockout** → `429 Too many failed login attempts for this account. Try again in 15 minutes.`
- **per-IP** → `429 Too many authentication attempts. Please try again in 15 minutes.`

A user locked out by their own typos waits it out, or an admin resets their
password. To clear it immediately:

```bash
docker exec digby-redis redis-cli --scan --pattern 'login:*' | xargs -r docker exec -i digby-redis redis-cli DEL
```

All three fail **open** on a Redis outage: a login is never blocked because the
counter could not be read.

## TLS with a real domain

Caddy can terminate TLS automatically (Let's Encrypt):

1. Point DNS at the machine, open ports 80+443.
2. Edit `deploy/selfhost/Caddyfile`: replace the `:8080` block header with your
   domain (`digby.example.com {`). The file already ships HSTS
   (`Strict-Transport-Security: max-age=31536000`) from inside the block —
   once you are on TLS, browsers pin HTTPS automatically; nothing to add.
   The header uses Caddy's replace form (`>`). If a TLS terminator sits in
   FRONT of this Caddy, set HSTS there with the replace form too
   (`header >Strict-Transport-Security "max-age=31536000; includeSubDomains"`)
   — an outer `>` plus this inner `>` yields exactly one header (the
   terminator's value wins); a bare `header` there would append a second.
3. Publish 443 on the caddy service in `docker-compose.selfhost.yml`.
4. `.env`: `SELFHOST_PUBLIC_URL=https://digby.example.com`, `COOKIE_SECURE=true`.
5. `docker compose -f docker-compose.selfhost.yml up -d --build`.

> **Upgrading an existing install?** If `install.sh` found an existing
> `deploy/selfhost/Caddyfile`, it kept yours untouched, so HSTS (and any
> other hardening added to the shipped file) does NOT reach installs that
> kept their own file — add the same one line to your site block:
> `header >Strict-Transport-Security "max-age=31536000"`.
> (Do NOT hand-edit the file in a git-checkout install: the auto-updater
> fast-forwards the tracked Caddyfile on update, and refuses to run at all
> while the working tree is dirty. The `install.sh`-kept file is outside the
> updater's reach and is the right place for local hardening.)

## Browser notifications (Web Push)

Each person can turn on browser notifications for their own browsers under
**Account → Profile → Browser notifications**. It is off until they switch it
on, and each browser or device opts in separately. Once on, Digby sends a
notification when:

- it asks them a question (a question card in a chat, or a "Needs owner" card
  in their Inbox that is delivered to them now — cards batched into the 12-hour
  decision digest, or held for the Fleet Supervisor, notify when they reach
  the person, not before);
- an approval is waiting for them (a tool approval or a staged action to
  confirm);
- a run they left finishes in the background (a queued message or a
  continued task — the same signal the mobile app uses).

Clicking the notification opens the chat. **Send a test** checks the whole
path. Switching it off, or signing out, removes that browser's subscription.
Child (Digby Kids) accounts never get browser notifications.

**What leaves your server.** A browser notification is relayed by the
browser vendor's push service (Google for Chrome, Edge on Android, Opera,
Samsung Internet and Brave; Mozilla for Firefox; Apple for Safari; Microsoft
for Edge on Windows). So the message only ever contains a fixed title ("Digby
has a question", "Approval needed", "Digby finished"), a generic line, and a
link to the chat by id. It never contains message text, a question, a tool
name or tool output, and it is encrypted end to end to the browser (RFC 8291).
This is the same under the sovereign profile; there the settings page says so
next to the switch.

**Nothing to configure.** On first use the backend creates this instance's
VAPID key pair and stores it in the database, with the private key encrypted
under `JWT_SECRET` like the other stored credentials. There are no new
environment variables. Two things to know:

- Browsers only allow push on a secure origin: HTTPS (see
  [TLS with a real domain](#tls-with-a-real-domain)) or `localhost`. On a
  plain-http LAN address the switch is greyed out and says why.
- Sending needs outbound HTTPS from the backend to those push services. On an
  air-gapped network the browser usually cannot subscribe either, and the
  settings page says so. If a send fails, the backend logs one warning and
  carries on; a chat turn is never held up or failed by a notification.

The VAPID `sub` contact is your `SELFHOST_PUBLIC_URL` when it is a public
`https://` address. Changing `JWT_SECRET` later makes the stored key
unreadable. Browser notifications then switch off, with one warning in the
log. The key is not regenerated, because every browser subscription is tied
to it.

## Model providers

### Sovereign profile (the default for new installs)

`MODEL_PROFILE=sovereign` keeps every model call on servers you run. It is
what `selfhost.env.example` (and therefore both installers) ships. An `.env`
without the line behaves as `hosted`, so an existing install never changes on
upgrade until you opt in.

What it does, at process boot (backend, worker and relay):

1. **Removes every hosted-vendor key from the process** — `DEEPSEEK_API_KEY`,
   `MOONSHOT_API_KEY`, `ZAI_API_KEY`, `DASHSCOPE_API_KEY`, `TYPESAFE_API_KEY`,
   `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, the Gemini / xAI / Cohere keys. The
   built-in vendor models and every fallback that checks its key become
   simply "not configured".
2. **Refuses any outbound request to a hosted model API** at the transport
   layer (Node `http`/`https` and `fetch`): Moonshot, DeepSeek, Z.AI / BigModel,
   Alibaba DashScope, TypeSafe, OpenAI, Anthropic, Google Generative Language /
   Vertex AI, xAI, Mistral, Cohere, Groq, Together, Fireworks, OpenRouter,
   Perplexity, MiniMax, SiliconFlow, Volcengine. This catches the paths that do
   not check a key first, whatever the call site. The refused host is logged
   once. GitHub, Google Workspace connectors, search providers, user MCP servers
   and your own endpoints are unaffected. Allow a specific host anyway with
   `SOVEREIGN_EGRESS_ALLOW_HOSTS=host1,host2`.
3. **Points every unset model seat at your server.** With
   `SOVEREIGN_BASE_URL` + `SOVEREIGN_CHAT_MODEL` set, the backend registers an
   endpoint labelled `sovereign` at boot, and the lead, supervisor, checkers,
   coding, browser agent and Kids seats run that model. Optional
   `SOVEREIGN_FAST_MODEL`, `SOVEREIGN_VISION_MODEL`, `SOVEREIGN_EMBEDDINGS_MODEL`,
   `SOVEREIGN_RERANK_MODEL`, `SOVEREIGN_ASR_MODEL`, `SOVEREIGN_TTS_MODEL`,
   `SOVEREIGN_IMAGE_MODEL` and `SOVEREIGN_VIDEO_MODEL` fill the remaining seats;
   any of them can live on its own server with `SOVEREIGN_<KIND>_BASE_URL` (and
   `SOVEREIGN_<KIND>_API_KEY`), which registers a `sovereign-<kind>` endpoint.
   An explicit seat assignment in **Account → Admin → Endpoints → Model roles**
   always wins, and model flags you toggle in the UI survive restarts (boot only
   adds missing model ids and follows a changed URL or key).

**What the guard is, and is not.** The key strip and the egress guard run
inside Digby's own Node processes (backend, worker, relay and the CLI scripts).
They are defence in depth, not a network boundary:

- The guard matches **hostnames** of known hosted model APIs. A relay or proxy
  you run, or an IP literal, that forwards to a vendor is not recognised.
  Saving such a vendor host as a model endpoint is refused while the profile is
  sovereign.
- The separate containers — coding sandboxes, MCP sidecars, the browser
  service — are not covered by it.
- Docker still shows any vendor key you leave in `.env` (`docker inspect`,
  `docker exec … env`). The process removes them, but **delete them from `.env`**
  for a sovereign install.

The hard boundary is network egress control: the air-gap compose's internal
network, the Helm chart's default-deny `NetworkPolicy`, or a host firewall that
allows only your model servers and the integrations you use.

Minimal sovereign `.env` (besides the JWT secrets):

```bash
MODEL_PROFILE=sovereign
SOVEREIGN_BASE_URL=http://vllm:8000/v1
SOVEREIGN_CHAT_MODEL=<the model id your server serves>
```

Without a `SOVEREIGN_*` model for a capability, that capability is off rather
than sent to a vendor: no embeddings means RAG and memory search are off, no
TTS means Read aloud is off, and speech-to-text uses the bundled local `stt`
service. The decision seat stays unset; the harness gates then use their
deterministic rules. Embedding models must return 1536 dimensions, or be an MRL
model with more (set `SOVEREIGN_EMBEDDINGS_MATRYOSHKA=1`, e.g. Qwen3-Embedding-4B).

### Hosted profile

With `MODEL_PROFILE=hosted` the backend adapts its lineup to whichever provider
keys are set — with zero keys, chat simply has nothing to call. Set any subset
in `.env`.

Beyond env keys, admins can register any OpenAI-compatible server (Ollama,
vLLM, LM Studio, OpenRouter, …) as a custom model endpoint — no env vars or
restart needed: **Account → Admin → Endpoints** (REST
`/api/crossmodel/admin/model-endpoints/*`). The dialog auto-discovers the
server's model list; registered models are addressable as
`<label>:<modelId>` in coding sessions.

**Model roles** (same admin section, below the registry): every named seat of
the Digby experience — Digby the lead, the Double Checker (the one secondary
model: the preset-2 second opinion — which runs BEHIND the answer since the
2026-09-26 compute policy, see the "How deep Digby thinks" help page — + first
preset-3 council chair), the Triple Checker (the preset-3 research council),

> **A single-model instance gets no second opinion (2026-11-06).** If every seat
> above resolves to the SAME model — the usual shape when you register one
> endpoint and point every seat at it — a Double Checker on the lead's own model
> is skipped: a second inference from the identical model cannot disagree, so
> the run would pay for it while the status line promised an independent check.
> Such turns render **no check pill at all** — a skipped check is deliberately
> silent in the UI (`pillFromMeta` maps `state:'skipped'` to no badge: a quiet
> answer needs no badge). The skip is recorded server-side as
> `check_state: 'skipped'` plus a `chat-agent: cross-checker skipped …` log
> line naming the model, so it is provable from the trace rather than from the
> bubble.
> Give the Double Checker seat a genuinely different model to get the second
> opinion back. Set `CHECKER_SAME_MODEL_GUARD_DISABLED=1` to restore the old
> behaviour (e.g. a deliberate same-model two-sample run).
The Helper fast tier, the
background utility model, the RAG **embeddings**/**reranker**, and
**speech-to-text (ASR)** — can be pointed at a built-in model or any
registered endpoint model (REST `/api/crossmodel/admin/model-roles`). This is
how a self-hosted box with NO cloud provider keys runs the core chat, coding,
and RAG experience on its own servers. Each role has a live **Test** button
that exercises the real call shape (a streamed chat completion to first token;
`/embeddings` with the 1536-dimension check; a Cohere-style `/rerank`; a
multipart `/audio/transcriptions` with a tiny silent WAV) — not just
`GET /models`. Notes:

- Agent seats need the model's `[coding]` flag; the fast seats (Helper,
  Utility) reject reasoning built-ins (they're called non-streaming).
- **Thinking models on the fast seats.** The Helper (web/YouTube digests, the
  utility fallback leg, the role Test probe) and Utility seats call the model
  **non-streaming with a small budget**. (The verifier worker also uses the
  Helper seat, but it runs a full STREAMING agent loop — its thinking control
  is the "no-think" chip, not this non-streaming path.) A model that thinks by default (Qwen3, DeepSeek…) spends that
  budget reasoning and returns nothing — Digby now sends the thinking-disable
  directive to every custom endpoint automatically, but the reliable fix is
  the **"no-think" chip** on the model's entry in the endpoint dialog. The
  Test button on those seats now runs the real non-streaming shape and tells
  you when a model came back empty for this reason; web/YouTube digests name
  the model that wrote them ("Digest by …") so you can see the seat working.
- **Which model edits code.** The **editor** worker runs on the session's
  coding model (the same model as the coding agent); only the **verifier**
  defaults to the Helper seat. The agent can still send a trivial pass to the
  Helper with `delegate({model:"helper"})`.
- **Registering endpoints alone assigns NO seats.** A seat you don't assign
  stays on its cloud built-in and needs that provider's API key — except the
  **lead and supervisor**, which use the first of Kimi → GLM → DeepSeek → Qwen
  whose key is set, so any ONE of the four gives a working chat. On a keyless
  box a dead seat shows a badge naming the exact variable to add (e.g.
  "add MOONSHOT_API_KEY") in Model roles, and the section's **Provider API
  keys on this instance** panel lists each built-in provider variable
  (`MOONSHOT_API_KEY`, `DEEPSEEK_API_KEY`, `ZAI_API_KEY`,
  `DASHSCOPE_API_KEY`) as set/missing with what it serves — key values never
  leave the server. In chat, a dead lead seat fails fast naming the same
  variable (instead of hanging on "Still writing the answer"), and a dead
  Double Checker/council seat is skipped with an honest note. At minimum, add
  ONE of those four keys — or assign the Digby lead seat to one of your
  endpoint models.
- An embeddings override must yield 1536-dimension vectors, and switching
  embedding models means re-ingesting previously embedded documents. A
  configured embeddings override that stops resolving FAILS the embed call
  rather than silently reverting to DashScope (mixed vector spaces corrupt
  retrieval) — fix or clear the role. **Qwen3-Embedding / other MRL models**
  natively return more than 1536 (Qwen3-Embedding-8B: 4096). Digby asks for
  `dimensions: 1536`; DashScope honors it server-side, but a self-hosted vLLM
  only does with `--hf-overrides '{"is_matryoshka": true}'` (and a LiteLLM
  proxy must forward the param). Easiest: tick the **"MRL" chip** on the
  model's entry in the endpoint dialog — Digby then truncates to the leading
  1536 dimensions and renormalizes client-side, which is exactly the
  `dimensions` operation for Matryoshka-trained models. Only flag genuine MRL
  models (truncating anything else silently degrades retrieval). Save refuses
  an embeddings model whose Test fails the dimension check, and the message
  now says whether the server *rejected* or *ignored* `dimensions`.
- **Streaming format matters.** Digby always streams and expects OpenAI
  **JSON delta chunks** (`data: {"choices":[{"delta":{"content":"…"}}]}`).
  Some gateways (certain LiteLLM/vLLM proxy configs) instead stream **plain
  text** in each `data:` line — Digby tolerates that (you'll get answers), but
  a raw-text stream **cannot carry tool calls**, so agentic work (the Double
  Checker's independent check, the coding agent) degrades to prose-only. Test with
  `curl -N .../v1/chat/completions -d '{"model":"…","messages":[…],"stream":true}'`:
  if the `data:` lines aren't JSON objects, configure the gateway to emit
  standard OpenAI streaming chunks to unlock function-calling. (A green Test
  button only proves tokens arrive, not that they're JSON.)
- Still cloud-only on a keyless box: image attachments in chat need either a
  `[vision]`-flagged custom model on the Digby seat or `MOONSHOT_API_KEY`
  (without either, images are dropped with an honest notice); Digby Kids
  needs `DASHSCOPE_API_KEY`; YouTube speech-to-text for caption-less videos
  needs `STT_BASE_URL` (or `DASHSCOPE_API_KEY` for the qwen3-asr-flash leg) — or an admin-pointed
  **speech-to-text (ASR)** role override on a registered endpoint (a bad
  override warns and falls back to this env chain). Text-to-speech, image
  description, PDF OCR, the browser agent, computer use and Digby Kids are
  seats too (Account → Admin → Endpoints → Model roles) — point any of them at
  your own endpoint.

### Decision gate (typed judgments, optional)

The **Decision gate** seat answers the framework's own small yes/no, choice
and score judgments (is this supervisor wake worth a turn, did a watched value
change materially, which depth for an Auto send (the preset router and, since
2026-09-26, the compute policy's depth / stakes / drafts-agree / revision-material
questions — see [How deep Digby thinks](./DEPTH_AND_DIG_DEEPER.md)), is the user asking to send a
message, cloud or Mac browser, is there anything to remember, does a coding
final need a self-audit) with a Jev-class decision model — one prefill, zero
output tokens, calibrated probabilities — instead of a reasoning-model
generation. It ships in SHADOW mode: it records what it would have decided
(`loop_metrics` kind `decision_gate`) and changes nothing until you flip a
purpose to `act` (Account → Admin → Endpoints → Model roles → Decision gate;
`DECISION_GATE_MODE_<PURPOSE>=act` is the env fallback). Backends, in the
order the seat tries them:

- the purpose's own **primary** when you set one on the seat's "Decision
  backends per purpose" panel (see below);
- built-in **`jev`** — TypeSafe Jev (`TYPESAFE_API_KEY`; `TYPESAFE_BASE_URL`
  and `TYPESAFE_MODEL` override the host / model id, e.g. the Vercel AI
  Gateway at `https://ai-gateway.vercel.sh/typesafe/v1`);
- built-in **`deepseek-flash`** — a logprob readout on your DeepSeek key
  (no extra service);
- a registered endpoint of type **Decision model (/systemone)** — a
  self-hosted Laya, JevK5, NeoHorse-Jev or openjev server (below), Kev — or
  any OpenAI-compatible server that returns `logprobs` (vLLM, SGLang,
  llama.cpp).

Kill switch `DECISION_GATE_DISABLED=1`. Every gated site runs its pre-gate
behaviour whenever the seat cannot answer.

#### Self-hosting an open-weight decision model (Laya / JevK5 / NeoHorse / openjev)

TypeSafe publishes no official open weights; every community rebuild speaks
the same `POST /v1/systemone` request and response, so each one is registered
the same way — Account → Admin → Endpoints → **Add endpoint**, Server type
**Decision model (TypeSafe-compatible /systemone)**.

> **Which parts your build has.** The
> per-purpose panel, challengers and "Promote to primary" come with the
> backend's `platform/decision-gate-backends.ts` (the panel hides when the
> route is absent). Laya's wire quirks (`distribution` score lists, no `model`
> in the response, required `noul` criteria), the **[calibrated]** and **max
> state chars** model fields and the temperature auto-fit ship in the same
> build (`platform/decision-gate.ts`; `grep -rn
> DECISION_GATE_SYSTEMONE_NOUL_CRITERIA_DISABLED backend/src` answers). On an
> OLDER backend the Endpoints dialog warns after a save that dropped those two
> fields. The auto-fit only WRITES temperatures when the operator opts in with
> `DECISION_GATE_TEMP_AUTOFIT_ENABLED=1` — until then the fits are reported on
> the readiness page and a self-hosted server stays UNCALIBRATED (its answers
> are shadow under an act purpose) unless you tick **[calibrated]** yourself.

| Server | Start it | Base URL | Model id(s) | Notes |
|---|---|---|---|---|
| [Laya](https://huggingface.co/convaiinnovations/laya) (Apache-2.0) | `pip install "laya[serve]"` then `LAYA_DEVICE=cuda LAYA_PRELOAD=1 laya-serve` (`LAYA_API_KEY` for a bearer) | `http://host:8000/v1` | `typed-decisions`, `multilingual`, `english` (add them manually — Laya serves no `/models`) | 512-token context: set **max state chars ≈ 1200** on each model. Ships over-confident — leave **[calibrated] unset** and let the readiness job fit a temperature on your labels. |
| [JevK5](https://github.com/allebee/jevk5) (Apache-2.0) | `jevk5-serve --model alibiserikbay/JevK5 --port 8090` | `http://host:8090/v1` | `alibiserikbay/JevK5` | Applies its own calibration temperature server-side — flag **[calibrated]** if you trust the card. The GGUF build runs under `llama-server`: register that one as an OpenAI-compatible chat endpoint (Digby's logprob readout), not as systemone. |
| [NeoHorse-Jev-4B](https://huggingface.co/TokenRhythm/NeoHorse-Jev-4B) (Apache-2.0) | `neohorse-decision serve --model-dir … --port 8080` (`NEOHORSE_API_KEY` bearer) | `http://host:8080/v1` | the served model id | No `/v1/models` — add the id manually; CUDA BF16 required; takes one image. |
| [openjev](https://huggingface.co/openjev/openjev) | vLLM serving `POST /v1/systemone` (see the model card) | `http://host:<port>/v1` | the served model id | **Licence CC BY-NC 4.0 (non-commercial)** — register it for testing only unless you hold a licence. |

Then **Test** the endpoint (GET `/models` — a 404 is tolerated when you listed
the models yourself — followed by one typed `noul` + `choice` through
`POST /systemone`; it proves the answer parses, not that it is calibrated),
and open Model roles → Decision gate → **Decision backends per purpose**:

1. Add the new model as a **challenger** (per purpose, or in "Default
   challengers"). Challengers are asked in parallel with the primary and only
   ever add shadow telemetry rows — they never answer, never act, and add no
   latency: a slow one keeps running in the background under its own
   `DECISION_GATE_CHALLENGER_TIMEOUT_MS` (default 5 s) and records its row
   when it settles (`challenger_timeout` on expiry). At most
   `DECISION_GATE_CHALLENGER_MAX` (default 2) run per decision.
2. Wait for the worker's readiness job (every 6 h): the **Comparison** table
   fills with one row per (purpose, backend) — labelled n, agreement, act-band
   precision, Brier, ECE, AUROC, p50/p95 latency and fail rate on the SAME
   outcome labels as TypeSafe Jev.
3. **Promote to primary** when the challenger's row holds the flip bars. On a
   purpose that runs in `act`, act drops to shadow until the readiness job
   re-stamps this backend (≤ 6 h); thresholds fitted on the old backend are
   never carried over.

Kill switches: `DECISION_GATE_PURPOSE_BACKENDS_DISABLED=1` (ignore the
per-purpose primaries — the seat chain answers everything),
`DECISION_GATE_CHALLENGERS_DISABLED=1` (no challenger calls),
`DECISION_GATE_CHALLENGER_DETACH_DISABLED=1` (wait the old 400 ms grace and
cut slow challengers at once, as before 2026-09-26),
`DECISION_GATE_SYSTEMONE_NOUL_CRITERIA_DISABLED=1` (stop filling absent
`noul` criteria for registry servers — Laya requires them),
`DECISION_GATE_TEMP_AUTOFIT_DISABLED=1` (the job stops writing temperature
fits per backend). Everything fails open: a bad backends row is the plain
seat chain, and challengers can only add telemetry.

#### Laya behind LiteLLM (a typed-decision proxy serving e.g. `exampleaccel-laya`)

A LiteLLM proxy can front Laya as a **typed-decision model on the chat
route**: `POST <base URL>/chat/completions` with `{ model, messages:[{ role:
"user", content: <state> }], questions }` (Digby's question map, unchanged)
answers with an OpenAI chat completion whose `message.content` is a JSON
envelope `{ result: { answers, usage, model } }`. On such a proxy
`/v1/systemone` does not exist and a normal chat call with `logprobs` is
refused ("a typed-decision model, not a chat model"), so the model must be
flagged, not guessed:

> **⚠ A typed-decision route on a gateway is a TYPED-DECISION SERVICE — never
> target it with bare chat completions.** A bare
> completion (with or without `logprobs`) is refused by the gateway's own
> guard, in ~30 ms, HTTP 400, body verbatim: `litellm.BadRequestError:
> exampleaccel-laya is a typed-decision model, not a chat model. Send "questions":
> {key: {...}} ... or "preset": ...`. The guard fires BEFORE logprobs is
> considered, so an `allowed_openai_params` pin cannot bypass it and no model
> can read token logprobs out of it — only the questions shape above answers
> (200 in ~80 ms, class probabilities in `result.answers.{key}`). The runtime
> LEARNS this: when a decision-gate logprob-readout leg 400s with that guard
> body, the same leg is retried over the questions shape and the spec is
> latched for later asks — so an unflagged registration self-heals on its first
> ask. The `decision:'systemone_chat'` flag (below) remains the declarative
> first choice; a utility-shaped chat sibling is NOT a logprob-readout candidate
> either (500, invalid response object). The learned
> latch is reported by the admin decision-readiness API (`GET
> /admin/model-roles/decision-readiness` — the `typedDecisionLatched` field;
> no dedicated frontend surface yet) and can be cleared with `POST
> /admin/model-roles/decision-latch/clear` (`{}` forgets every learned spec,
> `{ "spec": "label:model" }` one) — after flagging the model properly or
> retiring the endpoint.

1. If the proxy also serves chat models (the usual LiteLLM case — one
   endpoint listing `exampleaccel-laya` next to the chat / embedding ids), keep the
   endpoint as **OpenAI-compatible chat** and, on the decision model's row in
   the Endpoints dialog, tick **[typed decisions]** and set **max state chars
   ≈ 3800** (the proxy silently truncates the state at 1,024 input tokens;
   Digby then cuts first and stamps `stateTruncated`). Leave **[calibrated]**
   unset — Laya's `confidence` is 1 − normalised entropy; Digby puts every
   non-Jev systemone backend's confidence on the max-probability scale
   (`DECISION_GATE_CONFIDENCE_NORMALIZE_DISABLED=1` keeps the server value)
   and the readiness job fits a temperature on your labels.
2. If the proxy serves ONLY decision models, register it with Server type
   **Typed-decision proxy** (`systemone_chat`) instead; Test then requires
   `GET /models` and probes the first listed model through the chat route.
3. Model roles → Decision gate → add `<label>:exampleaccel-laya` as a challenger (or
   the seat Test button / the model's **Verify** button run one typed noul +
   choice through the chat route).

**A typed-decision route on a plain chat endpoint.** A
LiteLLM-style gateway registered as Server type **OpenAI-compatible** lists
its decision routes next to chat models. The endpoint **Test** button is
kind-aware for them: a model flagged **[typed decisions]** (or kind
"decision", or a decision id like `exampleaccel-laya`) is never sent the 1-token chat
probe — a chat sibling answers the auth probe and the decision model is
probed with one typed decision through the chat route; when the endpoint has
no chat sibling, the typed-decision probe is the verdict. A model that
answers the chat probe with the proxy's typed-decision **usage guide** (a
400) is automatically re-probed with the decision shape — a pass renders as
*Connected* with a note naming the model and suggesting the **[typed
decisions]** flag, never as a broken endpoint. The per-model **Verify**
button and the Decision-gate seat Test drive decision-kind models through
the questions map too (never the logprob readout's plain chat call).

**Sampled-state corpus + the offline cascade ruler.** Decision rows keep only
a hash of the state. To collect a fine-tuning / eval set, set
`DECISION_GATE_STATE_SAMPLE_RATE` (0..1, default 0 = off) or a per-purpose
`DECISION_GATE_STATE_SAMPLE_RATE_<PURPOSE>`: a drawn ask writes one extra
`loop_metrics` row (`decision_gate_state`, the state cut at
`DECISION_GATE_STATE_SAMPLE_MAX_CHARS` = 12 000) that the readiness job prunes
after `DECISION_GATE_STATE_RETENTION_DAYS` (28). Export it as laya-evals JSONL
(`{ state, questions, expected, tags }`) with
`npm run decision-gate:export -- --purpose=wake_triage --days=28 > out.jsonl`
(inside the image: `node dist/scripts/decision-gate-export.js …`). Once a
challenger has ≥ 1 week of paired rows, `npm run decision-gate:cascade --
--days=14 --purpose=wake_triage --first='<label>:<modelId>' --margin=0.03`
prints, per confidence cutoff τ, how much of the purpose the cheap first leg
could answer at ≤ 10 % in-band error (exact-binomial Learn-then-Test at level
0.05, fixed-sequence strict→loose) without being worse than the primary by
more than the margin. There is **no act-path cascade** yet — the table is the
ruler an act-path cascade would be admitted against.

## Web search (optional)

Without a search provider the chat answers from the models' own knowledge and
says so: the model's search tool returns *"Web search is NOT configured on this
Digby instance"* (never a fake "no results"), the answer's "How Digby answered"
pill notes it, feeds cannot be created, the home headlines card explains why it
is empty, and Account → Admin → Setup names this section.

### Choosing a search provider

Digby can search through any one of four providers. Pick it in **Account →
Admin → Settings → Web search**: the selector at the top shows each provider as
`active`, `configured` or `not configured`, and `hosted` or `self-hosted`.

| Provider | What you enter | Where queries go | Notes |
|---|---|---|---|
| **Bright Data** (default) | API key (+ zone) — see below | Bright Data (hosted) | Also powers page reading (`scrape_as_markdown`, the hosted browser's cloud reads). |
| **SearXNG** | Base URL of **your own** instance, e.g. `http://searxng:8080` | Only your SearXNG, and from there the engines you enabled in its `settings.yml` | No third-party search vendor; air-gap safe when the instance is on your private network. |
| **Brave Search API** | Subscription token (api-dashboard.search.brave.com) | Brave (hosted) | Has a separate news endpoint, used for the news briefing. |
| **Kagi Search API** | API token (kagi.com → Settings → API) | Kagi (hosted, paid per query) | No news endpoint: the news briefing uses ordinary search. |

How the choice behaves:

- **Nothing switches on its own.** An instance that never chooses keeps using
  Bright Data exactly as before. Saving a SearXNG URL or a Brave/Kagi key does
  not select it — **Use <provider> for web search** does. A provider can only be
  selected once it is configured, and the active provider cannot be cleared
  until you select another one.
- **The choice covers every search**: the chat and coding `search_engine` tool,
  `web_pipe({query})`, `youtube_pipe`, the deterministic search injection and
  the home **news briefing**. It does **not** cover page reading:
  `scrape_as_markdown` still needs Bright Data (or the gateway); `web_pipe`
  falls back to its own direct page fetch when Bright Data is not configured.
- **No silent failover.** If the selected provider fails (bad key, JSON format
  off, timeout, rate limit), the search tool says that provider failed and
  why — never "no results", and never by quietly sending the query to a
  different provider. The panel shows the last failure of the active provider,
  and **Test search** runs one fixed probe query ("open source software") on any
  configured provider, before or after you select it (it spends one query of
  that provider's quota).
- **Keys are stored like the Bright Data key**: AES-256-GCM at rest (derived
  from `JWT_SECRET`), never returned to the browser — the panel shows only
  `set ••••1234` / `not set`. Rotating `JWT_SECRET` makes stored keys
  unreadable; the panel then says so and asks you to re-enter them, and search
  fails honestly until you do (it does not fall back to Bright Data).
- **Under `MODEL_PROFILE=sovereign`** hosted search providers (Bright Data,
  Brave, Kagi) stay reachable: the sovereign egress guard blocks hosted *model*
  APIs only. The Web search panel says so whenever a hosted provider is shown on
  a sovereign instance. Choose SearXNG to keep search on servers you run, and
  use network egress control if search must be blocked outright.
- Responses are treated as untrusted: redirects from a search API are never
  followed (the panel reports the redirect target instead), bodies are capped,
  at most 20 results are kept, and titles/snippets are stripped of markup and
  length-capped.

There are no environment variables for SearXNG, Brave or Kagi — they are
configured only in the admin panel.

#### Pointing Digby at your own SearXNG

Digby does not ship a SearXNG container; run your own (any recent
`searxng/searxng` image works) and give Digby its URL.

1. **Enable the JSON API.** SearXNG answers only HTML by default. In its
   `settings.yml`:

   ```yaml
   search:
     formats:
       - html
       - json
   ```

   Restart SearXNG. Without this every request from Digby answers HTTP 403 — the
   save is refused with exactly that fix named.
2. **Make it reachable from the backend container.** On the same Docker host,
   attach SearXNG to Digby's compose network (or publish a port) and use the
   service name, e.g. `http://searxng:8080`. For a private instance, turn its bot
   limiter off (`server.limiter: false`) or allow the backend's address
   (`botdetection` → `pass_ip`), otherwise searches answer HTTP 429.
3. **Do not put it behind an authenticating proxy.** Digby sends no credentials
   to SearXNG, and the base URL may not contain `user:pass@` (it is shown back
   in the panel).
4. In **Admin → Settings → Web search** pick **SearXNG**, paste the base URL
   (the root, or a path prefix such as `https://search.example.org/searx`; a
   pasted `…/search` is trimmed) and **Save**. The backend probes
   `GET <base>/search?q=…&format=json`: a JSON-disabled, redirecting or
   non-SearXNG answer is refused; an instance that is merely unreachable right
   now is saved with an "unverified" notice. Then **Test search**, then **Use
   SearXNG for web search**.

For the air-gap compose, SearXNG on the internal network is the way to have web
search with no outbound vendor at all (its engines still need whatever upstream
access you allow it).

### Bright Data

Three ways to configure Bright Data, in resolution order:

- **Admin UI (recommended)** — Admin → Settings → Web search: paste your Bright
  Data API key (+ zone). It is stored server-side ENCRYPTED (never echoed back
  after save) and arms search within ~30 s — no restart, no `.env` edit.

  The zone is **validated at save time**: the backend asks your account for its
  real zone list (`GET https://api.brightdata.com/zone/get_active_zones`) and
  refuses a save naming a zone that is not there — including a save that names
  no zone at all when the built-in default is not on your account. The error
  names the bad zone, Bright Data's own err-code (`client_10002`) and the zones
  you DO have, so the fix is one paste; nothing is written until the zone
  resolves. The panel always shows the **zone actually in use** (not just the
  stored one) and marks it `verified` / `unverified` / `does not exist — search
  is dead`, so a saved key can no longer sit next to a green default that makes
  every search return nothing. When the provider cannot be reached the save
  proceeds and the zone reads `unverified` — it is never reported as healthy.
- **Direct API via env** — set `BRIGHTDATA_API_TOKEN` in `.env`
  (https://brightdata.com, a Web Unlocker zone; `BRIGHTDATA_WEB_UNLOCKER_ZONE`
  defaults to `web_unlocker1`). No gateway needed. Takes precedence over the
  admin store when set. The env path is NOT validated at boot (an env var cannot
  be rejected), so the panel's zone check is how you confirm it.

  ⚠ Verify the zone actually EXISTS on your account before relying on that
  default — `GET https://api.brightdata.com/zone/get_active_zones` with the same
  token lists them. A missing zone does NOT surface as an auth error: Bright Data
  answers **HTTP 200 with a zero-byte body**, and the reason only appears in the
  headers (`x-brd-err-code: client_10002`, `x-brd-status-code: 407`,
  `x-brd-error: Zone not found`). Search then fails silently while the settings
  page still shows a saved key. If your real zones differ (e.g. `web_unlocker2`),
  set `BRIGHTDATA_WEB_UNLOCKER_ZONE` to the one that exists — the key itself is
  almost certainly fine, so do not rotate it.

  The search backend now classifies that response for what it is: a
  `zone_client_10002` provider ZONE/config error (logged as `ZONE CONFIG ERROR`
  naming the zone and the fix) — never `empty_body` and never "search returned
  no results".
- **Local gateway** — run with `--profile mcp` and set
  `MCP_DIGBY_URL=http://brightdata-mcp:8000/mcp` plus a `MCP_DIGBY_TOKEN` you
  invent (it gates your own gateway). The gateway container reads
  `BRIGHTDATA_API_TOKEN` from `.env` — it is a front for the same account, so
  it needs the env key (a store-only instance searches through the direct API
  instead). A self-hosted instance never falls back to Digby's production
  Digby's hosted gateway: a token without `MCP_DIGBY_URL` is reported as a
  misconfiguration on the checklist and ignored.

With none of these configured (and no SearXNG / Brave / Kagi provider
selected), the web-search tools answer "web search is not configured — set a
Bright Data key in Admin → Settings → Web search" instead of a generic outage
error, so the operator knows exactly what to do.

### How search, reading, RAG, embeddings and reranking fit together

These are **five separate stages**, and an operator debugging "search is broken"
needs to know which one failed — they fail independently and look similar from
the outside (a saved key does not prove any of them work).

| Stage | What it does | Where | Fails as |
|---|---|---|---|
| **1. Search discovery** | asks the SERP backend for result URLs + snippets | `search_engine`; `web_pipe({query})` | "web search is not configured", a provider/auth error, or zero results |
| **2. Page reading** | fetches one URL and extracts readable text | `scrape_as_markdown`; each parallel leg of `web_pipe({urls})` | `unreadable — …` per source |
| **3. Store (chunk → embed)** | chunks the text and writes vectors | `web_pipe` → `storeFindings` → session RAG | digest delivered but "NOTE: session-memory store failed" (or no "N chunks embedded" line) |
| **4. Retrieval** | semantic (pgvector) + keyword (tsvector) → RRF merge | `search_memory` | empty results over material that was stored |
| **5. Reranking** | cross-encoder reorders the merged candidates | DashScope `qwen3-rerank`, or your Rerank seat | degrades to RRF order, silently |

Two rules that explain most "search doesn't work" reports:

- **`web_pipe` is not a search engine.** It is the parallel reader and ingestion
  layer (stage 2→3). With `urls` it never searches at all; with `query` it asks
  stage 1 for links first. A broken search backend therefore does not make
  `web_pipe({urls})` fail — and a page it cannot extract is a *reading* failure,
  not a *search* failure.
- **A short page reads as "unreadable", which is not the same as the site being
  down.** A page whose usable text is under `MIN_GOOD_CHARS` (200 characters,
  `coding/web-pipe.ts`) is classified `unreadable — scrape returned no usable
  content` even when the fetch succeeded. Thin landing pages, JS shells and
  placeholder domains hit this every time. Compare with `scrape_as_markdown` on
  the same URL before concluding the provider is at fault.

**A failure early starves everything later.** Stages 4 and 5 only ever see what
stage 3 stored: if search or reading yields nothing, embeddings have nothing to
embed and the reranker has nothing to order — so a search outage presents as
"RAG returns nothing", not as a RAG bug. Diagnose in order (1 → 5) and stop at
the first failing stage.

**Embeddings fail closed; reranking fails open** (`rag.service.ts`). If a
configured Embeddings seat stops resolving, the embed call **errors** rather than
quietly substituting another model — two models producing 1536-dim vectors would
mix vector spaces and corrupt retrieval permanently. A configured Rerank seat
that stops resolving only changes ordering, so it degrades to RRF order instead.

Like search, these stages are optional and each names itself when missing:
uploads report "no embeddings backend configured" and memory rows stay
keyword-only until the Embeddings seat is assigned (see *Troubleshooting*).

## Integrations (Google, GitHub, X, Slack, Asana, Xero, Discord — optional)

Account → Integrations opens with the **connector catalogue**. It holds these
built-in connectors, one-click MCP servers, the automation bridge to your own
n8n or Node-RED, and computer control for apps with no connector:
[CONNECTORS.md](CONNECTORS.md) and [AUTOMATION_BRIDGE.md](AUTOMATION_BRIDGE.md).
On an instance with no internet, set `DIGBY_AIRGAP=1` to hide and refuse
connectors that need egress.

On **Kubernetes**, the Helm chart (1.5.0) sets it from `airgap.enabled: true`
in `charts/digby/values.yaml`, on the backend and the worker. The chart's
default-deny egress `NetworkPolicy` already keeps the pods off the internet, so
turn it on unless you open egress yourself: Digby then hides what cannot work
instead of letting it time out. With it off the chart renders nothing, so a
`DIGBY_AIRGAP=1` kept in the backend's env Secret still applies.

Until a provider is configured its card on Account → Integrations reads
**Not set up on this instance** (admins see the env names, the callback URL to
register and a link here; users see who to ask), the chat's integration status
tells the model the same, and a Connect attempt that still reaches the backend
bounces back with the reason instead of a 500. Each integration needs its own
OAuth app created at the provider's console:

1. Create the OAuth app; set its callback/redirect URL to
   `<SELFHOST_PUBLIC_URL>/api/crossmodel/<provider>/callback`
   (e.g. `…/api/crossmodel/google/callback`). The backend derives exactly that
   URL from `SELFHOST_PUBLIC_URL`; set `*_OAUTH_REDIRECT_URI` only when the
   callback you registered lives on a different host.

   **Both `/api/crossmodel/*` and `/api/digby/*` are served** (the additive
   dual-route window of the `crossmodel` → `digby` rename, phase 1). A callback
   registered as `<SELFHOST_PUBLIC_URL>/api/digby/<provider>/callback` works
   identically — both prefixes reach the same handler. Use whichever you
   register in the console: the backend emits the `…/api/crossmodel/…` form by
   default (that literal is what the provider must already have registered), so
   the **simplest** setup is to keep registering the `crossmodel` URL. The
   `digby` form exists so you can move consoles at your own pace, or never.
   `GET /api/health` on a non-production instance reports
   `apiPrefixes: ["/api/crossmodel","/api/digby"]` — if you see both, the
   overlap is live.
2. Put the client id/secret in `.env`.
3. Generate the token-encryption key (`openssl rand -hex 32`) and the shared
   backend↔MCP secret (`<PROVIDER>_MCP_API_KEY`). **Xero and Plaid** encrypt
   their tokens with `GOOGLE_TOKEN_ENCRYPTION_KEY` — the backend refuses to boot
   when `XERO_CLIENT_ID` / `PLAID_CLIENT_ID` is set without it, and a consent
   that cannot be stored bounces back as "cannot store the token" naming the key.
4. Run with `--profile mcp`.

**Microsoft 365** (Outlook mail and calendar, Teams, OneDrive, SharePoint) is
configured the same way but needs no MCP container or profile: register an app
in Microsoft Entra ID with the callback `<SELFHOST_PUBLIC_URL>/api/crossmodel/microsoft/callback`,
then set `MS_GRAPH_CLIENT_ID` (plus `MS_GRAPH_CLIENT_SECRET` and, for a
single-tenant app, `MS_GRAPH_TENANT`). Its tokens are encrypted with
`GOOGLE_TOKEN_ENCRYPTION_KEY`. Scopes, admin consent and per-feature switches:
[MICROSOFT_365.md](MICROSOFT_365.md).

**Work files (permission-aware sync).** Once Microsoft 365 or Google is set
up, people can turn on **Sync my files** and an admin can connect SharePoint
libraries and Google shared drives under **Account → Admin → Work sources**.
There is nothing extra to configure: no new environment variable, no extra
container. The sync runs in the existing worker (`work-sync` job, every 5
minutes) and stores text, embeddings and each file's access list in Postgres
(migration `20261121230000_work_sync`). It embeds with the instance's
**Embeddings** seat — put that seat on a self-hosted endpoint to keep file text
on your network. Two notes for operators:

- If your Entra ID tenant requires admin consent for `Files.Read.All` /
  `Sites.Read.All`, grant it once for the app before an admin connects a
  SharePoint library. Google group-aware permissions need a Workspace admin to
  allow `admin.directory.group.readonly`; without it, files shared with a
  Google Group are not visible to its members (they fail closed).
- With `DIGBY_AIRGAP=1` work sync is off and hidden.

Scopes, the permission model, revocation timing and limits:
[WORK_SYNC.md](WORK_SYNC.md).

**Slack user-token scopes** (set on your Slack app under *OAuth & Permissions →
User Token Scopes* — Digby requests them via `user_scope` at connect time; the
app config must not conflict with them):

```
channels:read  groups:read  channels:history  groups:history
im:history  mpim:history  im:read  mpim:read
search:read  users:read  chat:write
```

`im:history` / `mpim:history` (added 2026-10-12) are what
DM / group-DM message reads need — `im:read` / `mpim:read` alone only LIST
those conversations. Connections made before they were requested must be
reconnected once: Slack grants are additive, so re-authorizing appends the new
scopes without dropping the old ones. After a successful connect,
`GET /api/crossmodel/slack/status` reports `missingScopes` — an empty array
means DM reads work.

**Telegram** needs a real TLS public URL (Telegram calls your webhook), so it
only works in the domain/TLS setup. Create the bot with @BotFather, set
`TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME` and a `TELEGRAM_WEBHOOK_SECRET`
you invent, restart, then tell Telegram your webhook **once** (the Setup
checklist prints this command with your URL filled in, and shows whether
Telegram has it registered):

```bash
curl "https://api.telegram.org/bot<TOKEN>/setWebhook" \
  -d url=<SELFHOST_PUBLIC_URL>/api/crossmodel/telegram/webhook \
  -d secret_token=<TELEGRAM_WEBHOOK_SECRET>
# check: url = your webhook, last_error_message empty
curl "https://api.telegram.org/bot<TOKEN>/getWebhookInfo"
```

Until that call is made the Telegram card says *Webhook not registered* and
messages to the bot go nowhere.

**The Mac agent** (iMessage, browser, computer use) pairs against **this**
instance: the one-liner on Account → Integrations → Your Mac builds its command
from your own origin and passes your `/api` as the pairing URL —
`curl -fsSL <SELFHOST_PUBLIC_URL>/install-digby-agent.sh | DIGBY_INSTALL_HOST=<SELFHOST_PUBLIC_URL> bash -s -- <code> <SELFHOST_PUBLIC_URL>/api`.
A hand-typed install must pass the same second argument, or the agent pairs
with digby.ai.

Self-contained installs need the agent tarball at `/digby-imessage-agent.tar.gz`
on your own origin. A stock Self-Hosted image does **not** include it (see the
desktop paragraph below) — publish your own build there, or use the pairing
flow your instance documents for a tarball hosted elsewhere. Agent
self-updates come from your server too — only when `SELFHOST_PUBLIC_URL` is
https; on a plain-http instance the agent ignores update adverts.

**The desktop app and the published installers** (`Digby.dmg`,
`Digby-Setup.exe`, `DigbyAgent.pkg`, `digby-imessage-agent.tar.gz`) and the two
update feeds (`desktop-latest.json`, `windows-latest.json`) are production
builds: the apps sign into digby.ai and each feed's `url` is an absolute
`https://digby.ai/...` origin. A Self-Hosted build does not ship them — the
image removes all six from `public/` at build time, and the Integrations tab and
the public site hide the download links. Use the browser (Add to Home Screen on
phones) or rebuild the app with your own home / update URLs
(`macos-app/README.md`).

Two details worth knowing:

- **The pruning runs when `DIGBY_INSTANCE` is set to anything other than
  `prod`** — which `docker-compose.selfhost.yml` does for you. A bare
  `docker build frontend` with no build args is treated as production and keeps
  every artifact, so if you build the frontend image by hand, pass
  `--build-arg DIGBY_INSTANCE=selfhost`.
- The removal covers both places the files can appear in the build: `public/`
  itself and the copy Next's output-file tracer puts under
  `.next/standalone/**/public` (the runtime image is assembled from that
  standalone bundle, so pruning only `public/` would not be enough).

The hosted digby.ai build sets no `DIGBY_INSTANCE`, so it is unchanged.
Pinned by `frontend/lib/selfhost-artifact-posture.test.ts`.

**GitHub without an OAuth app:** you can skip creating the OAuth app entirely
and paste a personal access token in the UI (Account → Integrations → GitHub).
`GITHUB_TOKEN_ENCRYPTION_KEY` is still required — the backend encrypts every
saved GitHub credential (OAuth or PAT) with it. Without it the backend refuses
to boot when the GitHub integration is active (set `GITHUB_OAUTH_CLIENT_ID`
or `GITHUB_MCP_API_KEY`), and a PAT-only instance returns
`503 GITHUB_TOKEN_ENCRYPTION_KEY is not set on the server…` on save instead of
a bare 500 — set the key (`openssl rand -hex 32`) and restart the stack.

**Discord** is different — it has no per-user OAuth here; it uses one shared
bot token. Create a Discord application
(https://discord.com/developers/applications → New Application → Bot →
Reset Token), put that token in `DISCORD_BOT_TOKEN`, and set
`DISCORD_MCP_API_KEY` (a strong random key you generate). The compose file
defaults `DISCORD_MCP_URL` to `http://mcp-connectors:8000/discord/mcp` (and
aliases `discord-mcp` onto the same container so older overrides keep working).
The bot token lives ONLY in the `mcp-connectors` container; the backend never
sees it.

## Phone calls and texts (optional)

Agents (and people's own Digby) can have Canadian phone numbers from **Twilio** or **Telnyx**: they answer
texts and calls from their owner and the people the owner allows, and can call or text someone once the
owner approves each one. It is off until you set `TELEPHONY_PROVIDER` (`twilio` or `telnyx`) and the
provider's credentials in `.env` (or point `TWILIO_AUTH_TOKEN_FILE` / `TELNYX_API_KEY_FILE` at a mounted
secret file), then add the numbers you own there in **Account → Admin → Phone**. Texts need an address the
provider can reach; calls need this Digby on a public **https** address (`TELEPHONY_PUBLIC_URL`, default
`SELFHOST_PUBLIC_URL`), because the live call audio is a `wss://` WebSocket. The bundled Caddy entrypoint
already forwards the webhooks and the WebSocket (`/api/*`, upgrades included); a proxy of your own must pass
WebSocket upgrades on `/api/crossmodel/telephony/media/` and keep them open for up to 10 minutes. An
air-gapped install (`DIGBY_AIRGAP=1`) has no phone features. The provider setup, the webhook URLs, the
consent and CRTC notes, costs and caps are in [TELEPHONY.md](TELEPHONY.md).

## Plugins (optional)

Instance plugins add hooks around the agent's tool and model calls, and extra tools, without
editing Digby's source. They are off by default. To turn them on, put plugin folders in `./plugins`
next to the compose file (it is mounted read-only into the backend and worker at `/app/plugins`), set
`DIGBY_PLUGINS_DIR=/app/plugins` in `.env`, recreate the stack, and enable each plugin in
Account → Admin → Settings → Plugins. A plugin starts disabled, and enabling it pins its files.
See [PLUGINS.md](PLUGINS.md) for the format, the hook rules and the trust model.

## Skill registry (optional)

Admins can publish **signed skills** that everyone on the instance can install (Account → Skills →
Registry), and exchange them with other Digby instances as signed bundles — with no network fetch, so it
works air-gapped. It is managed in **Account → Admin → Settings → Skill registry**. Every variable below is
optional; with none set, the registry still lists nothing and users' own skills work as before.

**Keys live in the deployment, never in the database.** A trusted-key list in the database would let
anyone with database write access re-sign a row they changed; keeping the keys in configuration means a
row edited in the database is refused when it is installed or loaded ("tampered").

| Variable | What it is |
|---|---|
| `DIGBY_SKILL_REGISTRY_SIGNING_KEY_FILE` | Path to this instance's ed25519 **private** key (PKCS#8 PEM), mounted as a secret. Enables publishing. |
| `DIGBY_SKILL_REGISTRY_SIGNING_KEY` | The same key inline (`\n`-escaped PEM is accepted). Prefer the file. |
| `DIGBY_SKILL_REGISTRY_TRUSTED_KEYS` | Public keys of other publishers whose bundles you accept: comma-separated `label=key` entries, the key as 64 hex characters or base64 of the raw 32 bytes. |
| `DIGBY_SKILL_REGISTRY_TRUSTED_KEYS_FILE` | A file of trusted public keys: PEM blocks, each with an optional `# label` line above it, and/or the one-line forms. |

- **No signing key** ⇒ publishing is disabled, and the admin page says how to enable it.
- **No trusted key** ⇒ imports are refused and no registry skill loads. The instance's own public key
  (derived from its signing key) is always trusted for its own versions.
- **Rotating the signing key**: add the old public key to the trusted keys first, or every version signed
  with it stops loading ("untrusted key").

Generate a key pair with OpenSSL, keep the private half on the server only, and share the public half
with instances that should accept your bundles:

```bash
openssl genpkey -algorithm ed25519 -out skill-registry.pem
chmod 600 skill-registry.pem
openssl pkey -in skill-registry.pem -pubout            # the public key (PEM) to share
```

Mount it into **both** the backend and the worker (the worker verifies skills when the agent loads them),
for example in a `docker-compose.override.yml`:

```yaml
services:
  backend:
    volumes: ["./secrets/skill-registry.pem:/run/secrets/skill-registry.pem:ro"]
  worker:
    volumes: ["./secrets/skill-registry.pem:/run/secrets/skill-registry.pem:ro"]
```

and set `DIGBY_SKILL_REGISTRY_SIGNING_KEY_FILE=/run/secrets/skill-registry.pem` in `.env`, then recreate
the stack.

On **Kubernetes**, the Helm chart (1.5.0) has a `skillRegistry` block in `charts/digby/values.yaml`. The
signing key comes from a Secret key, never a plain value (a `signingKey` value fails the render). The chart
mounts it read-only into the backend and the worker at `/etc/digby/skill-registry/signing-key.pem` and
points `DIGBY_SKILL_REGISTRY_SIGNING_KEY_FILE` at it. The trusted keys are public, so they are a value: a
string in the `DIGBY_SKILL_REGISTRY_TRUSTED_KEYS` format, or a list of entries.

```bash
kubectl -n digby create secret generic digby-skill-registry \
  --from-file=skill-registry-signing-key=skill-registry.pem
```

```yaml
skillRegistry:
  signingKeyRef: { name: digby-skill-registry, key: skill-registry-signing-key }
  trustedKeys:
    - "Partner Digby=<base64 public key>"
```

Each one renders only when set, so the same variables can stay in the backend's env Secret instead. Don't
also put `DIGBY_SKILL_REGISTRY_SIGNING_KEY` in that Secret: the inline key wins over the file.

**What is signed.** Each published version is immutable. Its ed25519 signature covers a canonical,
length-prefixed encoding of exactly six fields — name, version, description, instructions, author and
creation time — so a change to any of them breaks it. Versions are `MAJOR.MINOR.PATCH` and only go up; to
withdraw one, **Revoke** it (it can no longer be installed, and installs pinned to it stop loading).

**Bundles.** **Export bundle** downloads a JSON file of every unrevoked, verified version:

```json
{
  "format": "digby-skill-bundle",
  "formatVersion": 1,
  "issuer": "Digby (ed25519:0123456789abcdef)",
  "exportedAt": "2026-11-20T10:00:00.000Z",
  "keys": [{ "keyId": "ed25519:0123456789abcdef", "publicKey": "<base64 raw key>" }],
  "skills": [
    { "name": "release-notes", "version": "1.2.0", "description": "…", "body": "…",
      "author": "Ada Admin", "createdAt": "2026-11-20T09:58:12.345Z",
      "keyId": "ed25519:0123456789abcdef", "signature": "<base64>" }
  ]
}
```

On the receiving instance, add the publisher's public key to the trusted keys (compare it with the
publisher out of band — the `keys` list in a bundle is for display only and is never trusted on its own),
then **Import a signed bundle**: **Check bundle** shows what would happen to each skill, and **Import**
writes the ones that verify. A skill already present with the same signature is skipped; the same name
and version with different content is refused. At most 100 skills per bundle. Nothing is fetched.

**Scanning.** Every publish, import, user save and suggestion is scanned for credentials (which block)
and for risky instructions — sending data out, disabling approvals or safety, running downloaded code,
encoded payloads, prompt-injection markers, invisible characters (which warn; text-direction controls
block). To publish or import over warnings an admin gives an **override reason**, which is kept with the
version's scan record. A block cannot be overridden: fix the skill, or ask the publisher for a new version.

## Observability: OpenTelemetry and Langfuse (optional)

Digby can send its traces, metrics and logs to an OpenTelemetry Collector
(OTLP/HTTP), and its model calls to a self-hosted Langfuse. Both are off until
you set `OTEL_EXPORTER_OTLP_ENDPOINT` or the three `LANGFUSE_*` values. Under
the sovereign profile they only send to a host on your own network or one in
`SOVEREIGN_EGRESS_ALLOW_HOSTS`. No message text, e-mail, API key or
Authorization header is exported, and ghost chats export only anonymous
aggregate counts. **Account → Admin → Jobs → Observability** shows whether
export is working. The setup, examples for a Collector with Grafana and Tempo
and for Langfuse, and the full privacy rules are in
[OBSERVABILITY.md](./OBSERVABILITY.md).

## Updating

```bash
git pull
DEPLOY_SHA=$(git rev-parse HEAD) docker compose -f docker-compose.selfhost.yml up -d --build
```

The `migrate` service applies any new schema migrations on the way up.

**Stopping the worker is a drain, not a kill.** On `up -d`, `stop` or a reboot
the worker stops claiming new runs and exits when idle. Three ordered budgets
govern how long that may take, and **each must stay strictly inside the next**:

| Budget | Shipped value | Env | What happens |
|---|---|---|---|
| Soft yield | 25 min | `DRAIN_YIELD_AFTER_MS=1500000` | Active runs are asked to hand off at their next step boundary; a run that does is moved to the new worker from its checkpoint. |
| Hard bound | 29 min | `WORKER_DRAIN_MAX_MS=1740000` | Runs still active are interrupted (checkpoints retained) so the retiring worker can exit. |
| Docker grace | 30 min | `stop_grace_period: 30m` | The outer backstop; past it Docker SIGKILLs the container. |

The order matters, and it is not cosmetic. The drain loop checks the yield and
the bound at the same elapsed instant, so setting `WORKER_DRAIN_MAX_MS` **equal
to or below** `DRAIN_YIELD_AFTER_MS` makes the soft yield unreachable: the
worker then interrupts the run instead of handing it off. Equal to 25 minutes
also silently replaces the 6-hour default bound, so every coding run longer than
25 minutes dies on every `up -d` — the exact opposite of the intent. That
misconfiguration shipped in the first cut of this fix and is now both clamped in
code (`drainWindow()`) and pinned by tests.

`docker compose up -d` waits for the drain before it starts the new worker: on a
busy box an upgrade can take up to ~29 minutes, and in-flight coding runs finish
(or checkpoint and resume) instead of being cut off at 45 seconds. Raise the
yield and the bound together if you want a longer window, and keep the bound
below `stop_grace_period`.

`DEPLOY_SHA` is the source revision stamp. Compose forwards it as a build arg,
the Dockerfiles bake it into the images (`org.opencontainers.image.revision`)
and the backend reports it as `revision` on `GET /api/health`. Setting it is
what makes "which commit is this instance running?" answerable from the running
stack instead of from a host-side `git rev-parse` plus dist mtimes. It is
optional: leave it out and the build simply carries no revision (reported as
`null`, never a guess).

### Checking which revision an instance runs

```bash
# what the running backend was BUILT from (no credentials needed)
curl -s http://localhost:8080/api/health | grep -o '"revision":"[^"]*"'

# the same value, straight off the image (works before the container starts)
docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.revision" }}' \
  "$(docker inspect --format '{{.Image}}' digby-backend)"

# and what the checkout on this host actually is
git -C /opt/digby rev-parse HEAD
```

If the first two agree with the third, the instance is up to date. A `null` or
empty revision means the running image predates this stamp (rebuild) or was
built without `DEPLOY_SHA` (re-run the command above). The auto-updater below
sets it for you on every update.

### Rolling back an update

```bash
# 1. find the revision you were on (the health endpoint above, or the image label)
git log --oneline -5
# 2. pin the checkout to it and rebuild from that tree
git checkout <previous-sha>
DEPLOY_SHA=$(git rev-parse HEAD) docker compose -f docker-compose.selfhost.yml up -d --build
```

Published-image installs roll back by changing the tag in `.env` and re-running
the deploy (see *Pinning a release* above).

**The schema does not roll back.** Prisma migrations are forward-only: the
`migrate` service applies them on the way up and there are no down migrations,
so an older image runs against a NEWER schema. That is safe for additive
migrations (the normal case) and breaks when the newer release renamed or
dropped a column the old code still reads — in that case restore the database
dump taken before the update (see *Backup*), then start the older image.

Check what the running stack reports after a rollback:

```bash
curl -s http://localhost:8080/api/health | grep -o '"revision":"[^"]*"'
docker compose -f docker-compose.selfhost.yml ps
```

Both should show the older revision and healthy services; if a service is
unhealthy, `docker logs <container>` names the failing step.

### Auto-updates (recommended for always-on servers)

A systemd timer pulls `main`, rebuilds, and restarts the stack every 10
minutes when there are changes (no-op otherwise):

```bash
# on the self-host box, from the repo checkout:
sudo cp deploy/selfhost/digby-selfhost-update.{service,timer} /etc/systemd/system/
# edit the service if your checkout is NOT at /opt/digby (DIGBY_REPO_DIR),
# or if you run compose profiles (DIGBY_COMPOSE_PROFILES=mcp):
sudo systemctl edit digby-selfhost-update.service   # or: sudoedit /etc/systemd/system/digby-selfhost-update.service
sudo systemctl daemon-reload
sudo systemctl enable --now digby-selfhost-update.timer
```

Watch it work: `journalctl -u digby-selfhost-update.service -f`.

The updater fast-forwards a clean checkout and **refuses to touch a dirty
one** (hand-edited files) — set `DIGBY_UPDATE_FORCE=1` in the unit to
hard-reset instead. It restarts the whole stack on update, which briefly
interrupts running coding sessions; they auto-resume from checkpoint.

#### The isolation boundary: an Edge never tracks production `main`

The updater advances along the checkout's **`origin`** and `DIGBY_BRANCH`. On a
production install that is the Digby repo and `main` — correct. On a
self-hosted / Edge install, tracking production `main` would mean **every merge
to Digby's own main rebuilds your instance**, moving its schema and features
with a repo you do not own. That is refused explicitly.

`DIGBY_INSTANCE` names the deployment kind. Unset (or `prod`) is production and
keeps the historical behaviour above — nothing changes for an existing box.
Any other value (`selfhost`, `edge`, …) puts the updater behind the isolation
boundary:

- it reads the checkout's `origin` **before** fetching (so production objects
  never even enter the object store);
- if `origin` resolves to the production repo — in **any** spelling (`https://`,
  `ssh://`, scp-like `git@github.com:`, a `.git` suffix, a trailing slash, or
  different casing, which GitHub resolves to the production repo) — it exits
  **3** and refuses;
- if there is no `origin` at all, it also exits **3** rather than falling back
  to production;
- otherwise it logs the repo/branch it tracks and updates normally.

```ini
# in the unit / a drop-in, for a self-hosted or Edge install:
Environment=DIGBY_INSTANCE=selfhost
```

> **Already set in the shipped unit, and that matters.** `deploy/selfhost/digby-selfhost-update.service`
> now ships `Environment=DIGBY_INSTANCE=selfhost`, so a fresh install is behind the
> boundary with no extra step. It was **not** there before: the unit set only
> `DIGBY_REPO_DIR` and `DIGBY_BRANCH`, and `auto-update.sh` defaults the kind to
> `prod` when the variable is unset — so the guard below was skipped entirely and a
> box installed from the shipped unit kept fast-forwarding **production** `main`
> after every upstream merge. If your box was installed before this change, add the
> line with a drop-in (`sudo systemctl edit digby-selfhost-update.service`, then
> `sudo systemctl daemon-reload`) or re-copy the unit.

Point the box at **its own** fork before enabling the timer, or every fire will
refuse (which is the intended, loud failure — not a silent production pull):

```bash
sudo DIGBY_REMOTE=ssh://git@github.com/<your-org>/<your-fork>.git \
     DIGBY_REPO_DIR=/opt/digby ./scripts/selfhost/provision-update-checkout.sh
```

`DIGBY_REMOTE` is **required** — `provision-update-checkout.sh` has no production
default either, for the same reason: provisioning a box onto the production repo is
worse than updating from it, because it also registers a deploy key there.

The same boundary is enforced by `backend/src/modules/digby/platform/instance-targets.ts`,
`scripts/deploy/red-window-guard.sh` and `scripts/backup/digby-backup.sh`, so the
whole autonomous loop — merge, deploy, probe, backup — resolves targets from the
instance's own environment. `scripts/selfhost/auto-update.test.sh` pins it
(production still proceeds; every production-repo spelling is refused before any
fetch).

#### If your tree is NOT a git checkout

The updater opens with `git fetch`, so a directory that was copied or rsynced
onto the host (rather than `git clone`d) makes the service exit `128` on every
fire. `install.sh` / published-image installs are unaffected — they track image
tags, not source. For a source-tree install, `scripts/selfhost/provision-update-checkout.sh`
turns the directory into a checkout driven by a **read-only** deploy key:

> **The shipped unit assumes `/opt/digby`.** `deploy/selfhost/digby-selfhost-update.service`
> hard-codes `DIGBY_REPO_DIR=/opt/digby` and `ExecStart=/opt/digby/scripts/selfhost/auto-update.sh`.
> If your compose root is anywhere else, you **must** add a drop-in — copying the unit
> alone silently runs the wrong path. Use `systemctl edit digby-selfhost-update.service`
> and remember to **reset `ExecStart=`** before overriding it, or systemd keeps both:
>
> ```ini
> [Service]
> Environment=DIGBY_REPO_DIR=/opt/your/compose/root
> Environment=HOME=/root
> Environment=USER=root
> ExecStart=
> ExecStart=/opt/your/compose/root/scripts/selfhost/auto-update.sh
> ```

```bash
sudo ./scripts/selfhost/provision-update-checkout.sh --keygen   # prints ONLY the public key
# register that key on your repo as a READ-ONLY deploy key, then:
sudo DIGBY_REMOTE=ssh://git@github.com/<your-org>/<your-fork>.git \
     DIGBY_REPO_DIR=/opt/digby ./scripts/selfhost/provision-update-checkout.sh
```

`DIGBY_REMOTE` is required at this step (it has no production default); `--keygen`
above does not need it. Omitting it now fails fast rather than quietly pointing the
box at Digby's own repo.

It verifies `github.com`'s host key against GitHub's published fingerprints
before pinning `known_hosts`, and it excludes operator/runtime state
(`.env`, `.deploy-sha`, `.admin-credentials`, `branding/`) via
`.git/info/exclude` so the dirty-tree guard passes.

> **Two traps that only appear under systemd.** A `Type=oneshot` service gets
> **no `HOME`** (measured: `HOME=[]`), so git cannot find `$HOME/.gitconfig` and
> ssh cannot find your key — set `Environment=HOME=` in the unit. And if the
> checkout is owned by a different user than the unit runs as, git aborts with
> `detected dubious ownership`; a `--global` `safe.directory` does **not** fix
> that (it lives in the very `HOME` git cannot find) — it must be **system-wide**
> (`git config --system`, i.e. `/etc/gitconfig`).
>
> Also reset `ExecStart=` before overriding it in a drop-in; the shipped unit
> points at `/opt/digby`, and an unreset `ExecStart` silently keeps both.

> **The boot-time key unit discovers its own checkout — no drop-in needed.**
> `deploy/selfhost/digby-selfhost-bootstrap-key.service`, which restores the
> read-only deploy key at boot, does **not** hard-code a root. It tries a
> configured `DIGBY_REPO_DIR` first, then `/opt/digby-selfhost`, then
> `/opt/digby`, and if none holds `scripts/selfhost/bootstrap-update-key.sh` it
> says so loudly and exits `0` (boot is never blocked). So a **re-imaged** box —
> which has no operator drop-in — still reconciles its key, which is the case the
> unit exists for. This is the deliberate asymmetry with the update unit above:
> that one still needs the `ExecStart=` override. `scripts/selfhost/bootstrap-unit.test.sh`
> pins the discovery, the `DIGBY_REPO_DIR` precedence, and the loud exit.

A reference deployment's measured result of this procedure is recorded in
`docs/SUPPORT_RUNBOOK.md` §8.3.

### Self-improvement (autonomous fix loop — YOUR copy only)

Your instance can run Digby's autonomous loop (fix → PR → merge → rebuild →
verify) against **its own copy of the repo**. Two things make that safe by
design:

1. **`DIGBY_INSTANCE=selfhost`** (set by `docker-compose.selfhost.yml`): the
   backend/worker resolve their loop targets from YOUR env —
   `SELF_REPO` / `GITHUB_REPO_SLUG` / `INFRA_WATCH_REPO` — and there is NO
   fallback to production Digby's repo. Point them at **your fork**:

   ```
   # .env
   SELF_REPO=you/digby-fork
   GITHUB_REPO_SLUG=you/digby-fork
   INFRA_WATCH_REPO=you/digby-fork
   ```

   With them unset, the fleet pulse / deploy telemetry / self-merge simply
   report nothing about any repo; setting any of them to Digby's own production
   repository **hard-fails** with an `ISOLATION BOUNDARY` error — that is the
   boundary working, not a bug.
2. **Your own stack**: your postgres (the `digby_postgres_data` volume),
   your redis, your deploy = the `git pull` + rebuild above. Digby's own
   production infrastructure and secrets are unreachable from this compose file
   — nothing here is forwarded to it.

Connect a GitHub account (Settings → Integrations) whose token can write your
fork, and the loop runs end-to-end on your copy.

## Backups

Back up **the database, the `.env`, and the coding-workspaces volume together**.
A database dump alone is not a restore — the `.env` holds the keys that decrypt
what is inside the database.

**Quiesce first, and know what you are getting.** `pg_dump` takes a consistent
snapshot *of its own transaction*: that is enough for a normal restore, but it is
**not** a point-in-time backup of a database being written to, so rows committed
after the dump started are simply absent. For the "only path back" after a bad
migration, either stop the writers first or take a real snapshot:

```bash
# Preferred for a migration rollback: stop the writers, THEN dump. Nothing is
# half-written and the dump matches one wall-clock instant.
docker compose -f docker-compose.selfhost.published.yml stop backend worker relay
docker exec digby-postgres pg_dump -U admin -d admin_db -Fc --no-owner \
  > digby-db-$(date +%F).dump
docker compose -f docker-compose.selfhost.published.yml start backend worker relay

# Alternative for a LARGE instance where stopping is unacceptable: a filesystem
# snapshot of the postgres volume. This is crash-consistent (like pulling the
# power), so keep the WAL with it — `pg_dump` above stays the portable form.
#
# ⚠ VOLUME NAMES. This compose sets `name: digby-selfhost`, so every volume that
# has no explicit `name:` is PROJECT-PREFIXED at runtime: the postgres volume is
# `digby-selfhost_digby_postgres_data`, NOT `digby_postgres_data`. Passing the
# un-prefixed name makes Docker CREATE a new empty volume and tar nothing — exit
# 0, a "successful" backup with no data in it. Resolve the name, never assume it:
PG_VOL=$(docker volume ls -q | grep -E '(^|_)digby_postgres_data$' | head -1)
[ -n "$PG_VOL" ] || { echo "postgres volume not found — check docker volume ls"; }
docker compose -f docker-compose.selfhost.published.yml stop postgres
docker run --rm -v "$PG_VOL":/data -v "$PWD":/backup alpine \
  tar czf /backup/digby-pgdata-$(date +%F).tgz -C /data .
docker compose -f docker-compose.selfhost.published.yml start postgres
```

Run the rest of the backup with the stack quiesced the same way:

```bash
# 1. Database (custom format: restorable with pg_restore, no ownership noise)
docker exec digby-postgres pg_dump -U admin -d admin_db -Fc --no-owner \
  > digby-db-$(date +%F).dump

# 2. .env — JWT_SECRET, JWT_REFRESH_SECRET, POSTGRES_PASSWORD, and the
#    *_TOKEN_ENCRYPTION_KEY values that decrypt every stored OAuth token.
#    Write it 0600: it is a key copy, not a config file.
install -m 600 .env digby-env-$(date +%F).bak

# 3. Coding workspaces (uncommitted session work), plus the other stateful volumes.
#    Resolve each by suffix: the compose gives `digby_coding_workspaces`,
#    `digby_coding_session_env` and `digby_feedback_images` an EXPLICIT `name:`
#    (unprefixed), while `digby_caddy_data` and `digby_browser_contexts` are
#    project-prefixed like postgres. Matching on the suffix is correct for both.
for want in digby_coding_workspaces digby_coding_session_env digby_feedback_images \
            digby_caddy_data digby_browser_contexts; do
  vol=$(docker volume ls -q | grep -E "(^|_)${want}$" | head -1)
  if [ -z "$vol" ]; then echo "skip $want: no such volume (see docker volume ls)"; continue; fi
  docker run --rm -v "$vol":/data -v "$PWD":/backup alpine \
    tar czf "/backup/${want}-$(date +%F).tgz" -C /data .
done
```

> **These artefacts are secrets and must never be committed.** `digby-db-*.dump`
> contains every message and stored token; `digby-env-*.bak` is a plaintext copy
> of `JWT_SECRET` and the `*_TOKEN_ENCRYPTION_KEY` values. `.gitignore` already
> excludes `*.dump`, `*.tgz` and `*.bak` (plus named `digby-db-*` / `digby-env-*` /
`digby-*-*.tgz` patterns) — but **choose a backup
> directory outside the repository anyway** (`-v "$PWD":/backup` above writes to
> the repo root only because that is where an operator is standing). A `git add
> -A` in a source install would otherwise stage the dump, and ignoring `.env`
> does not ignore `.env`'s `.bak`. Prefer an encrypted, off-host target; a
> mounted path such as `-v /mnt/backups:/backup` is the safer habit.

> **The `.env` is part of the backup, not optional.** The `*_TOKEN_ENCRYPTION_KEY`
> values decrypt every OAuth token in the database and are **not rotatable in
> place**. Restoring a dump into a stack with a different `.env` brings the rows
> back but leaves every connected integration undecryptable — the only fix is
> re-authorising each account. `POSTGRES_PASSWORD` must match too, or the
> restore target cannot load the dump at all.

### Restore

Source installs: swap `docker-compose.selfhost.published.yml` for
`docker-compose.selfhost.yml` below.

```bash
# 1. Stop the stack (volumes are kept).
docker compose -f docker-compose.selfhost.published.yml down

# 2. Put the MATCHING .env back (same JWT + encryption keys as the dump).
cp digby-env-2026-11-10.bak .env

# 3. Recreate an EMPTY database, then load the dump into it.
docker compose -f docker-compose.selfhost.published.yml up -d --wait postgres
docker exec digby-postgres dropdb -U admin --if-exists admin_db
docker exec digby-postgres createdb -U admin admin_db
docker exec -i digby-postgres pg_restore -U admin -d admin_db --no-owner \
  < digby-db-2026-11-10.dump

# 4. Restore the workspaces volume (only if you backed it up).
#    The filename is EXACTLY the one the backup loop above writes — the volume
#    name, not a shortened form: `digby_coding_workspaces-<date>.tgz`. Restoring
#    from a renamed copy fails with "No such file"; keep the name as produced.
docker run --rm -v digby_coding_workspaces:/data -v "$PWD":/backup alpine \
  sh -c 'cd /data && tar xzf /backup/digby_coding_workspaces-2026-11-10.tgz'

# 5. Start everything and verify.
docker compose -f docker-compose.selfhost.published.yml up -d
curl -s http://localhost:8080/api/health
```

`/api/health` returning **HTTP 200** with `{"status":"healthy",…}` means the
backend is up and the database is reachable. Read those two fields, not a
generic "ok" — `status` is `healthy` or `unhealthy` (there is no `ok` value),
the endpoint answers **503** when `db` or `redis` is not `connected`, and a
restored stack that cannot reach its database reports exactly that:

```bash
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:8080/api/health   # 200
curl -s http://localhost:8080/api/health | grep -o '"status":"[a-z]*"'        # "status":"healthy"
```

Every instance returns `db` and `redis` (both `connected` when healthy); only
`revision` and `apiPrefixes` are added on NON-production instances, so on a
self-hosted box this is also the fastest check that the restore came up on the
build you expect. Then sign in
and open Settings → Integrations to confirm the accounts decrypt.

> A server-side digest script exists for Digby's own hosted service; it is not
> part of this repository. The commands above are the documented self-host
> backup + restore.

## Troubleshooting

> **Running Digby as a customer instance and supporting someone else's box?**
> See **[SUPPORT_RUNBOOK.md](SUPPORT_RUNBOOK.md)** — it covers identifying which
> of the two stack shapes you are on, build-revision verification, log
> collection, upgrade/rollback (including why an image rollback does not roll
> back the schema), and entitlement triage. The section below is the
> customer-facing quick list.

- **Login works but immediately logs out / "Chat not found"** — you're on
  plain http with `COOKIE_SECURE=true` (or NODE_ENV-driven Secure cookies).
  Keep `COOKIE_SECURE=false` until you enable TLS.
- **Changed the URL and the UI still calls the old one** — `NEXT_PUBLIC_API_URL`
  is baked into the frontend bundle; rebuild with `--build`.
- **Check logs**: `docker logs digby-backend`, `docker logs digby-worker`,
  `docker compose -f docker-compose.selfhost.yml ps` for health states.
- **DB access**: `docker exec -it digby-postgres psql -U admin -d admin_db`.
- **"Web search is NOT configured on this Digby instance"** in answers, no
  headlines, "New feed" disabled — no search provider: see *Web search* above
  and the checklist row.
- **Headlines card says news needs a "background summarizer model"** (or the
  starter-question chips never become personalized) — search is on but the
  Utility seat is not: no `DEEPSEEK_API_KEY` / `DASHSCOPE_API_KEY` and no model
  assigned to the Utility seat (Account → Admin → Endpoints → Model roles).
  The card says so once and stops retrying — this is a terminal state, not an
  outage: assign the Utility seat (any cheap non-streaming model, e.g. via
  your gateway endpoint) and the next scheduler tick (≤ 15 min) builds
  briefings again. Same fix for starter questions.
- **Document upload fails with "no embeddings backend configured"** — no
  embeddings model: assign the Embeddings seat (an OpenAI-compatible
  `/embeddings` endpoint that returns 1536 dimensions) or set
  `DASHSCOPE_API_KEY`; until then uploads stay un-indexed (search still works
  keyword-only) and memory rows store keyword-only.
- **Connect button missing, card says "Not set up on this instance"** — that
  provider's OAuth app env is unset (admins see which); after setting it, restart
  the stack. A Connect that bounces with "cannot store the token" means the
  token-encryption key for that provider is missing.
- **Telegram bot never answers** — the webhook was never registered or points
  elsewhere: Account → Admin → Setup → Telegram shows the registered URL and
  the `setWebhook` command.
- **The Mac agent pairs with digby.ai instead of this instance** — the install
  command was typed without the API URL argument; copy it from the Your Mac
  card (it carries `DIGBY_INSTALL_HOST` and your `/api`).
- **Not an admin on your own instance** — a fresh install promotes **nobody**
  automatically (fail-closed): the first account to register stays a plain user
  unless `SELFHOST_ADMIN_EMAIL` named that exact address, or
  `SELFHOST_ADMIN_FIRST_SIGNUP=1` was already in `.env` before it registered.
  Set `SELFHOST_ADMIN_EMAIL` to your address and sign in again **while the
  instance has no usable admin** (or run the psql line under *Quick start*, or
  promote yourself from Account → Admin → Users).

## Connecting this instance to a cloud Digby (Digby Edge, Phase 3)

This instance can pair TO a cloud Digby instance over an OUTBOUND WebSocket
tunnel — no port forwarding or inbound connectivity needed (NAT/CGNAT-safe).
The cloud stores none of this instance's data; it proxies API/SSE requests
down the tunnel to this instance's own REST API.

- On the CLOUD (an instance with the relay running, e.g. this stack): an ADMIN
  mints a 10-min pairing code via `POST /api/crossmodel/instances/pair/start`.
- On THIS (edge) instance: an ADMIN redeems it via
  `POST /api/crossmodel/cloud-link/pair` with `{ cloudUrl, pairingCode }`.
  The returned `dgi_` tunnel token is stored AES-256-GCM (`cloud_link` row,
  singleton) and the backend holds the tunnel to
  `<cloudUrl>/api/crossmodel/instances/tunnel` from then on.
- Management: `GET /api/crossmodel/cloud-link` (status), `POST
  /api/crossmodel/cloud-link/unlink`; cloud side: `GET/DELETE
  /api/crossmodel/instances[/:id]` (list/revoke, owner-scoped).
- **Tenant attribution + entitlement sync (Phase 3 Enterprise).** A newly paired
  instance is bound to the pairing admin's **default organization**, and can read
  its own identity, that tenant, and the tenant's live licence entitlements from
  the cloud with its tunnel token:

  ```bash
  curl -s "$CLOUD/api/crossmodel/instances/self" \
    -H "Authorization: Bearer $DGI_TOKEN"
  ```

  The response carries `attributed` (false for rows paired before this binding
  existed — those report `entitlements: null` rather than a guess) and
  `entitlements.{state,source,held,known,missing}`. A tenant with **no licence
  row** is `source:"unlicensed"` with every entitlement held: no row still means
  nothing is gated, so a self-hosted edge stays complete. The same token revokes
  the pairing with `DELETE /api/crossmodel/instances/self`.
  Fresh installs need `backend/prisma migrate deploy` for the column.
- Set `CLOUD_LINK_DISABLED=1` in `.env` to keep the tunnel client off even
  when paired. Caddy routes the tunnel + proxy paths to the `relay` service
  (deploy/selfhost/Caddyfile).

Device activation (the inverse flow — the EDGE mints the code): an ADMIN on
THIS instance calls `POST /api/crossmodel/cloud-link/code/start` with the
cloud URL; the edge then dials the cloud with that code until an ADMIN on the
cloud redeems it via `POST /api/crossmodel/instances/pair/redeem` — pairing
completes on the same socket, no copy of a `dgi_` token needed. Walkthrough:
`docs/DIGBY_EDGE_TESTING.md` §3b.

**Tenant attribution + entitlement sync:** a newly paired instance is bound to the
pairing admin's default organization and can read its own identity, that tenant
and the tenant's live licence entitlements with its tunnel token
(`GET /api/crossmodel/instances/self`). The full contract — what an edge may call,
what it may never do, and which features actually require pairing — is
`docs/DIGBY_EDGE_CONNECTED_FEATURES.md`.

**End-to-end testing guide (two instances, curl walkthrough, UI check,
troubleshooting): `docs/DIGBY_EDGE_TESTING.md`.**
