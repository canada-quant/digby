# Digby Lite — the whole product in one container

Digby Lite runs Digby as **one container with one volume**: the backend, the
web app, its own PostgreSQL database and an in-process store in place of Redis.
There is no `.env` to write and no secret to generate. It boots in seconds and
idles at about 300 MB of memory.

It is the quickest way to try Digby, and a complete instance for one person or
a small team. When you need coding sessions, the bundled speech-to-text service
or the integration containers, [move to the full stack](#moving-to-the-full-stack).
Your data comes with you.

## Quick start

```bash
docker run -d --name digby --restart unless-stopped --stop-timeout 60 -p 127.0.0.1:8080:8080 -v digby-lite:/data ghcr.io/canada-quant/digby-lite:latest
```

Open **http://localhost:8080** and register. On a localhost URL with no admin
email set, **the first account registered becomes the administrator**. Then
open Account → Admin → Endpoints, register your model endpoint (Ollama, vLLM,
LM Studio, LiteLLM, or any OpenAI-compatible server) and assign it to the
seats. Account → Admin → Setup shows what is ready and what is not.

With Compose, from a checkout of this repository:

```bash
docker compose -f docker-compose.lite.yml up -d
```

Prebuilt multi-arch images (`linux/amd64`, `linux/arm64`) are published to
`ghcr.io/canada-quant/digby-lite:latest` on every release. To build the image
locally from source instead, run from the repository root and use `digby-lite`
as the image name:

```bash
docker build -f docker/images/lite/Dockerfile -t digby-lite .
```

`docker compose -f docker-compose.lite.yml up -d --build` does the same in one
step.

## The settings you might set

Everything is optional. Pass settings with `-e NAME=value` on `docker run`, or
in the `environment:` list of `docker-compose.lite.yml`.

| Setting | When | What it does |
| --- | --- | --- |
| A model endpoint | Always, unless you pick it in the UI | Either `SOVEREIGN_BASE_URL` + `SOVEREIGN_CHAT_MODEL` (+ `SOVEREIGN_API_KEY`, `SOVEREIGN_EMBEDDINGS_MODEL`) for a server you run, or `MODEL_PROFILE=hosted` plus a provider key. Lite defaults to `MODEL_PROFILE=sovereign`, like new full-stack installs: hosted model APIs are refused. See [SELF_HOST.md § Model providers](./SELF_HOST.md#model-providers). |
| `SELFHOST_PUBLIC_URL` | The instance is not reached at `http://localhost:8080` | The URL browsers use, for example `https://digby.example.com`. Secure cookies turn on by themselves for an `https://` URL (`COOKIE_SECURE` overrides). |
| `SELFHOST_ADMIN_EMAIL` | Recommended whenever the URL is not localhost | That address becomes the administrator when it registers. Without it, on a non-localhost URL **nobody** is promoted automatically (set `SELFHOST_ADMIN_FIRST_SIGNUP=1` on a private network to let the first account win). |

To serve other machines, publish the port on all interfaces and give the URL
and admin:

```bash
docker run -d --name digby --restart unless-stopped --stop-timeout 60 -p 8080:8080 -v digby-lite:/data -e SELFHOST_PUBLIC_URL=http://192.168.1.20:8080 -e SELFHOST_ADMIN_EMAIL=you@example.com ghcr.io/canada-quant/digby-lite:latest
```

Any other backend setting from `selfhost.env.example` reaches the backend
unchanged: web search (`BRIGHTDATA_API_TOKEN`, or a SearXNG URL in Account →
Admin), Telegram, SMTP, LDAP, SSO, OpenTelemetry, branding (`DIGBY_BRAND_*`),
and so on. Lite fixes a few settings itself and ignores yours for them:
`DATABASE_URL`, the bind address, `DOCKER_HOST`, `CODING_CONTAINER_MODE`,
`CODING_WORKER_CONCURRENCY` (always 0) and `DEPLOY_ENABLED`.

**Air-gap mode** works the same way. On a machine with no internet, pass
`-e DIGBY_AIRGAP=1` (`docker-compose.lite.yml` forwards `DIGBY_AIRGAP` from your
shell or `.env`). Connectors that need internet egress are then hidden and
refused, and work sync and phone features are off, as in the full stack (see
[CONNECTORS.md § Air-gap mode](./CONNECTORS.md#air-gap-mode)). Lite has no
air-gap setting of its own: the one backend process runs the background jobs
too, so the flag covers everything. The air-gapped bundle does not carry the
Lite image, so copy it across yourself (`docker save` on a connected machine,
`docker load` on the air-gapped one).

Settings specific to Lite:

| Setting | Default | What it does |
| --- | --- | --- |
| `REDIS_URL` | `memory://` | The in-process store. Point it at a real Redis (`redis://host:6379`) to use that instead. `memory://?maxmemory=128mb` changes the store's memory cap (default 64 MB; past it, the least recently used keys are evicted, as the full stack's Redis does). |
| `LITE_TRUSTED_PROXY_HOPS` | `0` | How many reverse proxies you run in front of Lite (a TLS terminator counts as 1). Lite then takes the client address and `X-Forwarded-Proto` from them; with 0 it trusts no forwarded header. |
| `LITE_HTTP_PORT` | `8080` | The port inside the container. |
| `LITE_BACKEND_NODE_OPTIONS` | `--max-old-space-size=1536` | Node options for the backend. |
| `LITE_FRONTEND_NODE_OPTIONS` | `--max-old-space-size=512` | Node options for the web app. |
| `LITE_DB_START_TIMEOUT_SEC` | `600` | How long the first database start may take. |
| `LITE_CLIENT_CODING_CONCURRENCY` | `2` | Concurrent local-checkout coding sessions (`digby code --local` / `digby acp`) handled in-process (0–8; `0` disables). Server Docker sandboxes stay off. |

## What is in Lite, and what is not

| In Lite | Not in Lite (full stack only) |
| --- | --- |
| Chat, the Double Checker and Deep Research, on the endpoints you register | **Server-side Docker coding sandboxes** and the **code interpreter**: they need a Docker daemon and the dedicated coding worker |
| **Local-checkout coding sessions** via the CLI (`digby code --local`) and editors (`digby acp`), running safely inside your local checkout with `bwrap` / `seatbelt` | The **bundled speech-to-text** service (Parakeet). Voice notes work when the ASR seat points at a speech-to-text server you run (`SOVEREIGN_ASR_BASE_URL`, or `STT_BASE_URL`) |
| The background jobs: memory upkeep, embedding backfill, chat archiving, audit retention, news and the rest of the cron tier, inside the backend process | The **browser service** container. `browser_task` uses a paired Mac when one is online, or a browser service you run elsewhere (`BROWSER_SERVICE_URL`) |
| Web search through Bright Data or your SearXNG, by URL | The **MCP connector containers**: Google, GitHub, X, Slack, Asana and Discord reads, and the Bright Data gateway. `digby-mcp` is not included either |
| Integrations that call their API directly: Microsoft 365, Xero, Plaid (each needs its OAuth app) | The **Digby Edge relay**: the cloud side that edges pair to. Pairing this instance to a cloud works, because it is an outbound tunnel |
| Telegram, email, LDAP, SSO, SCIM, the admin console, branding | The **Deploy** button and the auto-updater. Update by pulling a new image (see [Upgrading Lite](#upgrading-lite)) |
| A paired Mac (iMessage, computer use) | More than one replica. Lite is one process by design |

The app says so rather than failing:

- **Account → Admin → Setup** opens with a **Digby Lite** row that lists what
  the edition leaves out. The **Coding sandbox** row reads **Off (optional)**,
  not "Not set up".
- Importing a coding project or starting a coding session answers
  **503** with an explanation, and the chat agent's `start_coding_session` tool
  reports the same reason.
- Integrations whose container is missing read "Not set up on this instance",
  and an unservable seat shows its gap (for example "Voice notes … cannot be
  transcribed"). This is the same reporting the full stack uses.

## How it works

| Process | Runs as | Listens on |
| --- | --- | --- |
| `tini` (Debian package): PID 1, reaps zombies, forwards signals | root | — |
| The supervisor (`backend/src/lite/supervisor.ts`): prepares the volume, generates the secrets, starts and stops the rest | root | — |
| PostgreSQL 16 + pgvector, the build [`docker/images/postgres`](../docker/images/postgres/Dockerfile) ships, started by that image's own entrypoint | uid 999 (`postgres`) | 127.0.0.1:5432 |
| The backend: the API **and** the durable cron tier in one Node process, with the in-process store | uid 1001 (`digby`) | 127.0.0.1:4000 |
| The web app (Next.js standalone server) | uid 1001 | 127.0.0.1:3000 |
| The proxy: `/api/*` to the backend, everything else to the web app (the Caddyfile's job in the full stack) | uid 1001 | **0.0.0.0:8080**, the only published port |

Each boot runs these steps in order, and each must succeed before the next:

1. Create the directories in the volume, with their owners and modes.
2. Load the secrets, generating any that are missing.
3. Start the proxy. Until the app is up, it answers with a "Digby is starting"
   page.
4. Start PostgreSQL. On the first boot it is initialised with the generated
   password.
5. Apply migrations with `prisma migrate deploy`. The server never starts on
   a half-migrated schema, so the backend cannot come up before its
   migrations.
6. Start the backend and the web app.

If any service exits on its own, the container stops, and its restart policy
starts it again. `docker stop` stops the Node services first, then shuts
PostgreSQL down cleanly.

**The in-process store.** Every lock, counter, rate limit, dedupe key and
pub/sub message the backend keeps in Redis exists to coordinate several
processes. Lite runs the web tier and the cron tier in **one** Node process, so
an in-memory copy is the shared copy. The store
(`backend/src/config/redis-memory.ts`) implements exactly the Redis commands
the code uses, with Redis' TTL, MULTI/WATCH and pub/sub behaviour. Its Lua
scripts are rewritten in TypeScript. A CI test fails if the code starts using
a command the store does not implement. Its contents are lost on restart. The
full stack's Redis is also configured to evict under memory pressure, so the
code already treats these keys as disposable. The full stack still needs a real
Redis, because its backend, worker and relay are separate processes; nothing
changes there.

## The data volume and backups

The volume mounted at `/data` holds everything:

| Path | Owner | What |
| --- | --- | --- |
| `/data/postgres` | uid 999, `0700` | The database (PostgreSQL 16 data directory) |
| `/data/secrets/lite.env` | root, `0600` in a `0700` directory | `JWT_SECRET`, `JWT_REFRESH_SECRET`, `GOOGLE_TOKEN_ENCRYPTION_KEY`, `POSTGRES_PASSWORD`, generated on first boot and reused after |
| `/data/app` | uid 1001 | Files the backend writes (feedback images, its home directory) |

**Keep the secrets file with the database.** Stored model-endpoint API keys and
OAuth tokens only decrypt with these keys. A database restored without its
secrets file loses them, and every session is signed out. If you set
`JWT_SECRET` (or `JWT_REFRESH_SECRET`, `GOOGLE_TOKEN_ENCRYPTION_KEY`) yourself
on the first boot, Lite stores your value. If you set it later, it overrides
the stored value without saving it, so keep it set. `POSTGRES_PASSWORD` is
always the stored one.

**A backup while running**: a database dump plus the secrets file.

```bash
docker exec digby pg_dump -U admin -d admin_db -Fc > digby-$(date +%F).dump
docker exec digby cat /data/secrets/lite.env > digby-secrets.env   # keep it private
```

**A backup of the whole volume**: stop the container first, so PostgreSQL is
consistent.

```bash
docker stop digby
docker run --rm -v digby-lite:/data -v "$PWD":/backup --entrypoint tar ghcr.io/canada-quant/digby-lite:latest czf /backup/digby-lite-$(date +%F).tgz -C /data .
docker start digby
```

To restore, extract the archive into an empty volume the same way (`tar xzf`).

## Upgrading Lite

Pull the new image and recreate the container on the same volume. Its
migrations apply on start, before the server listens.

```bash
docker pull ghcr.io/canada-quant/digby-lite:latest
docker rm -f digby
docker run -d --name digby --restart unless-stopped --stop-timeout 60 -p 127.0.0.1:8080:8080 -v digby-lite:/data ghcr.io/canada-quant/digby-lite:latest
```

If a future image moves to a newer PostgreSQL major version, it refuses to
start on the old data directory and says so. To move across, dump with the old
image, start the new one on a fresh volume, restore the dump, and copy the
secrets file into the new volume first.

## Moving to the full stack

The full stack ([SELF_HOST.md](./SELF_HOST.md)) uses the same database schema,
the same PostgreSQL 16 + pgvector build on the same Debian 12 base, and the
same role and database names (`admin` / `admin_db`). You can move with a dump
(recommended) or by reusing the data directory.

**Either way, first carry the secrets over.** Put `JWT_SECRET`,
`JWT_REFRESH_SECRET` and `GOOGLE_TOKEN_ENCRYPTION_KEY` from
`/data/secrets/lite.env` into the full stack's `.env`, so stored model keys and
OAuth tokens keep decrypting:

```bash
docker exec digby cat /data/secrets/lite.env
```

**With a dump (recommended).** This works across versions and needs no
downtime until the switch.

```bash
docker exec digby pg_dump -U admin -d admin_db -Fc > digby.dump
docker compose -f docker-compose.selfhost.yml up -d postgres
docker exec -i digby-postgres pg_restore -U admin -d admin_db --no-owner --clean --if-exists < digby.dump
docker stop digby
docker compose -f docker-compose.selfhost.yml up -d
```

The `migrate` service then finds nothing to apply (or applies the newer
migrations, if the full stack is ahead).

**By reusing the data directory.** This is faster for a big database, but the
target volume must be empty: never run the full stack's database on it first.
Lite's database lives in `postgres/` inside its volume, while the full stack's
volume holds the data directory at its root. Copy it with both stopped:

```bash
docker stop digby
docker volume create digby-selfhost_digby_postgres_data
docker run --rm -v digby-lite:/from -v digby-selfhost_digby_postgres_data:/to --entrypoint bash ghcr.io/canada-quant/digby-lite:latest -c 'cp -a /from/postgres/. /to/'
```

Then set `POSTGRES_PASSWORD` in the full stack's `.env` to the value in
`lite.env`, because the cluster keeps the password it was initialised with,
and start the stack. Lite binds PostgreSQL to 127.0.0.1 on its command line,
not in `postgresql.conf`, so the copied directory keeps the configuration the
full stack's database image expects. (Checked: a copied Lite directory starts
under `digby-postgres` with every migration and pgvector in place, listening
on all interfaces as the stack needs.)

What does not move: the in-process store (rate-limit windows, dedupe keys and
locks, all disposable by design) and `/data/app` (copy `feedback-images/` into
the full stack's `digby_feedback_images` volume if you want it).

## Resources

Measured on the image built from this repository (amd64, 4 vCPU):

- **Memory:** about 300 MB at idle. The backend uses about 245 MB, the web app
  about 80 MB, PostgreSQL about 60 MB, and the proxy and supervisor about 90 MB
  together. Chat traffic adds to the backend's share.
- **First boot:** about 6 seconds from start to ready. That covers database
  initialisation and all migrations. A restart takes about 4 seconds.
- **Disk:** the image is 1.9 GB unpacked (about 430 MB to download). A fresh
  database is about 55 MB.
- **Recommended:** 1 vCPU and 1 GB RAM at minimum; 2 vCPU and 2 GB RAM is
  comfortable. Model inference runs on your endpoint, not in this container.

## Security notes

- Only port 8080 is published. The database, backend and web app listen on
  127.0.0.1 inside the container. The quick-start command also binds 8080 to
  the host's loopback.
- The supervisor runs as root, so it can own the volume and drop privileges,
  and it listens on nothing. PostgreSQL runs as uid 999 and every Node service
  as uid 1001. The code under `/app` is owned by root, so the services cannot
  rewrite it. The secrets file is root-only: the app user cannot read it, and
  the backend gets its secrets through its environment, as in the full stack.
- `--user` is not supported: the supervisor needs root to start each service
  as its own user.
- For TLS, put your reverse proxy in front. Set
  `SELFHOST_PUBLIC_URL=https://…` and `LITE_TRUSTED_PROXY_HOPS=1`, and publish
  8080 only to that proxy.

## Troubleshooting

- `docker logs digby`: every line is prefixed with its service (`postgres |`,
  `migrate |`, `backend |`, `frontend |`, `proxy |`), and the supervisor's own
  lines start with `[digby-lite]`.
- `[digby-lite] cannot start: …` names the problem, such as a malformed
  secrets file, a data directory from another PostgreSQL major version, or
  failed migrations. The container then exits, and its restart policy retries.
- `docker exec -it digby psql -U admin -d admin_db` opens a database shell.
- To start over, remove the container and the volume
  (`docker volume rm digby-lite`). This deletes all data.
