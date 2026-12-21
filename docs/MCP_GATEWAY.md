# The MCP gateway — one surface, connector options

> **Status:** current as of 2026-11-24 (Stage-2 consolidation complete). This is the doc to read
> before changing anything under `mcp/` (`mcp/gateway/`, `mcp/connectors/`, `mcp/servers/*`, `mcp/digby/`), or the
> MCP section of a compose file.

## What the product is

Digby exposes **one documented MCP surface**, configured one way, with the
connectors as **options** rather than seven products you install and upgrade
separately.

**Precisely how that surface is built — read this before quoting the doc.** The topology is:

- **`mcp/gateway/`** is a real HTTP gateway, and it fronts **Bright Data only**
  (`auth-proxy.js` routes to exactly two upstreams: `SUPERGATEWAY_PORT` 8001
  stateless and `SUPERGATEWAY_BROWSER_PORT` 8002 stateful — see "The two mounts"
  below). It is the only MCP service a stranger's MCP client points at.
- **`mcp/connectors/`** hosts **all six provider connectors** (`github`, `google`,
  `slack`, `asana`, `discord`, `x`) inside **one image and one process**
  (`ghcr.io/canada-quant/digby-mcp-connectors`), dialled directly by the backend
  over the compose / cluster network (`http://mcp-connectors:8000/<name>/mcp`),
  with each connector enforcing its **own** `*_MCP_API_KEY`. The legacy
  `<name>-mcp` / `<name>-mcp-prod` hostnames stay network aliases so existing
  `*_MCP_URL` overrides keep working.

"One surface" therefore means: one place to enable them (`--profile mcp`), one
auth convention (a shared `*_MCP_API_KEY` per connector), one connector image,
one doc, and one release.

| Connector option | Env key | Package (internal) | Reached how |
|---|---|---|---|
| GitHub | `GITHUB_MCP_API_KEY` | `mcp/servers/github/` | backend → `mcp-connectors:8000/github/mcp` |
| Google (Gmail/Calendar/Drive) | `GOOGLE_MCP_API_KEY` | `mcp/servers/google/` | backend → `mcp-connectors:8000/google/mcp` |
| Slack | `SLACK_MCP_API_KEY` | `mcp/servers/slack/` | backend → `mcp-connectors:8000/slack/mcp` |
| Asana | `ASANA_MCP_API_KEY` | `mcp/servers/asana/` | backend → `mcp-connectors:8000/asana/mcp` |
| Discord | `DISCORD_MCP_API_KEY` | `mcp/servers/discord/` | backend → `mcp-connectors:8000/discord/mcp` |
| X (Twitter) | `X_MCP_API_KEY` | `mcp/servers/x/` | backend → `mcp-connectors:8000/x/mcp` |
| Web search (Bright Data) | `MCP_DIGBY_TOKEN` | `mcp/gateway/` | **public** — the gateway itself |

The `mcp/servers/*` directories are **implementation detail of the connector** — internal
packages compiled into `mcp/connectors/Dockerfile`. They are not separate products
or standalone container images.

## One process for the six connectors: `mcp/connectors/`

The six connector packages are the same stack: a small Express server on the
MCP SDK. **None of them holds a provider credential of its own.** The user's
token arrives with each request (`X-GitHub-Token`, `X-Google-Token`, …), and
Discord's bot token is the only server-side secret. So six containers bought six
images, six ports and six idle Node runtimes, with no real isolation in return.
Measured locally with all six enabled: **one host process ≈ 216 MB RSS against
588 MB for six standalone processes**, before counting the second process (the
auth proxy) inside the standalone Google image.

`mcp/connectors/` runs them in one process:

| Request | Goes to |
|---|---|
| `/<name>/mcp`, `/<name>/health` | that connector, prefix stripped (`name`: `github`, `google`, `slack`, `asana`, `discord`, `x`) |
| `/health` | the host: `{"ok":true,"connectors":[…]}` |
| Host `<name>-mcp` or `<name>-mcp-prod`, path `/mcp` or `/health` | that connector. The old service names stay network aliases, so an existing `*_MCP_URL` keeps working. |

- **Which connectors run:** `MCP_CONNECTORS=github,slack` (or `all`). When it's
  unset, a connector runs when its `*_MCP_API_KEY` is set. An unknown name stops
  startup. A disabled connector's code is never loaded, and its routes answer
  `404 connector_disabled` with the setting to change.
- **Auth is unchanged:** each connector still checks its own `*_MCP_API_KEY`.
  Google's never did (its standalone image runs `auth-proxy.ts` in front), so
  the host applies the same check to Google, fail closed: `X-API-Key` or
  `Authorization: Bearer`, and no start without `GOOGLE_MCP_API_KEY`.
- **How it's built:** each connector's routes live in `mcp/servers/<name>/src/app.ts`
  as an exported Express router. `mcp/servers/<name>/src/server.ts` is now a thin
  standalone entry, so each per-connector image behaves exactly as before.
  `mcp/connectors/Dockerfile` (built from the repository root) compiles each
  package with its own lockfile and ships one production `node_modules`.
  `mcp/connectors/src/deps.test.ts` keeps that in step with every connector's
  dependency ranges.
- **Tests:**
  - `mcp/connectors/src/*.test.ts`: routing, legacy hostnames, Google's key
    check, and every real connector's `tools/list` through the host (CI job
    `mcp-connectors · build + tests`);
  - `mcp/connectors/smoke.sh`: the same against the built image
    (`own-images.yml`).

**Consolidation history (completed 2026-11-24):**

1. **Stage 1:** added `mcp-connectors/`, its CI and smoke test, and the
   `publish-images.yml` entry; published `digby-mcp-connectors` alongside the
   six legacy images.
2. **Stage 2 (complete):**
   - `docker-compose.selfhost.yml`, `docker-compose.selfhost.published.yml`,
     `docker-compose.airgap.yml`, `deploy/airgap/images.lock.json`, the Helm
     chart (`charts/digby` v1.6.0), and the hosted production stack all run
     the single `mcp-connectors` service;
   - `mcp-connectors` carries `DIGBY_INSTANCE=selfhost` in self-host compose
     and Helm so the X connector never defaults to the hosted gateway;
   - the Helm chart targets port `8000` and wires `<NAME>_MCP_URL` into
     `backend` and `worker` for every enabled connector;
   - the six legacy per-connector Dockerfiles and `publish-images.yml` matrix
     entries have been removed.

## DNS / ingress (measured 2026-11-06T20:27Z)

`mcp.digby.ai` is a CNAME onto the shared app ALB:

```
mcp.digby.ai → example-alb.ca-central-1.elb.amazonaws.com
               (203.0.113.26, 203.0.113.27)
```

Only the ALB is reachable from the internet. The connector host ports
(8200-8207) are **not** published to the world — measured directly:

```
curl http://mcp.digby.ai:8201/health  → 000   (google-mcp)
curl http://mcp.digby.ai:8206/health  → 000   (digby-mcp)
curl http://mcp.digby.ai:8200/health  → 000   (the gateway's own host port)
```

So the public path to any MCP tool goes through the gateway listener and its
key gate, never a bare connector port. The host ports exist for **intra-VPC
cross-box reach** (the FW29-F path in `scripts/ec2-ops/playbook.sh`), which is
why the six keyed connectors stay bound to all interfaces inside the VPC.

### The one exception, and why it is separate

`mcp/digby/` re-exports the **hosted** Digby platform REST API as MCP tools, so
an external agent can drive a Digby account as a specific user. It is a
different kind of thing from a connector:

- it is **vendor-specific** — it talks to Digby's own API, so it has no meaning
  on a product that must stay model- and vendor-neutral;
- it holds **no shared secret**. Every connector above compares an exact
  `*_MCP_API_KEY` and answers `401` before doing anything. `digby-mcp`
  deliberately does not (see the confused-deputy note in
  [DIGBY_MCP.md](./DIGBY_MCP.md)) — it accepts a `Bearer` and forwards it
  verbatim, letting the backend authorize.

It is therefore **out of the default surface** everywhere:

- self-host: its own `--profile mcp-platform` profile, *not* `--profile mcp`;
- prod: bound to **loopback only** (`127.0.0.1:8206`), not all interfaces.

Both are pinned by `backend/scripts/mcp-surface.test.ts`.

## Authentication model

Two layers, and the distinction is what the listener-audit test enforces:

1. **At the socket (the gate).** The gateway's `auth-proxy.js` requires a key
   and **fails closed**: its predicate is
   `if (!providedKey || providedKey !== API_KEY)` → `401`. A missing key
   rejects; it never means "no auth required". This matters because an unset
   `MCP_DIGBY_TOKEN` is the most common real-world state on a fresh install.
2. **Per connector.** Each connector independently re-checks its own
   `*_MCP_API_KEY` and also requires the provider token it acts with
   (`X-GitHub-Token`, `X-Google-Token`, …). A connector never holds a
   long-lived user credential it does not need.

The key is accepted as either `X-API-Key: <key>` or
`Authorization: Bearer <key>`.

## Public exposure: the rule

> **A connector may be published on a non-loopback interface only if it
> enforces a shared `*_MCP_API_KEY`. No shared key ⇒ loopback only.**

`backend/scripts/mcp-surface.test.ts` encodes exactly that, so a future compose
edit that adds a public binding to a keyless service fails the suite instead of
silently widening the surface.

**Do not "fix" this by binding everything to loopback.** The consolidated
`mcp-connectors` service is reached **cross-box** in production: Box C dials
Box A on port `8201` (`http://10.0.0.11:8201/<name>/mcp`). Rebinding that to
`127.0.0.1` breaks coding sessions on the other boxes. The test guards this
direction too.

### Out-of-band verification

Config tests cannot see a proxy, a security-group rule or a DNS change. The
denial probe speaks only HTTP, sends no credentials, and must be run against the
real deployed host:

```bash
sh scripts/mcp/probe-public-mcp-surface.sh              # defaults to mcp.digby.ai
sh scripts/mcp/probe-public-mcp-surface.sh https://mcp.example.com
```

Verdicts: `401/403` = denied (good); `000/404/405` = no listener (ok);
`2xx` = **exposed** (fail); `5xx` = **inconclusive, treated as fail** so a
broken gateway can never read as secure.

Measured 2026-11-06T19:14Z (UTC) against `https://mcp.digby.ai`:

| Path | Anonymous POST | Verdict |
|---|---|---|
| `/mcp` | `401` | denied |
| `/browser/mcp` | `401` | denied |

`GET /health` answers `200` **by design** — it is the liveness endpoint for the
container healthcheck and the ALB target group, and it exposes no tools. The
probe deliberately does not count it as a leak.

## The two mounts (why there are two supergateways)

`mcp/gateway/entrypoint.sh` runs **two** supergateways behind the one auth
proxy, and this is intentional (ticket `5f69fdc4`):

- `/mcp` → stateless. Serves search/scrape and the `x-mcp` reads. A stateless
  gateway spawns a child per POST, which is correct for one-shot tool calls.
- `/browser/mcp` → **stateful**. The interactive cloud browser keeps a browser
  in a process-level singleton, so navigate → snapshot → click must land on one
  long-lived stdio child. Stateless broke the sequence ("Page: about:blank",
  "Ref e12 not found").

They cannot be merged: a stateful gateway answers a session-less POST with
`400 No valid session ID provided`, and `mcp/servers/x/src/brightdata-client.ts` posts
session-less to `/mcp` by design. Merging would `400` every X read.

## Images

`.digby/publish/publish-images.yml` (public tree:
`.github/workflows/publish-images.yml`) builds one image per build context so a
published compose can `pull` instead of `build`:
`-backend`, `-frontend`, `-mcp-connectors`, `-mcp-gateway`, `-digby-mcp`,
`-browser-service` (plus the infrastructure images under `docker/images/`).

Publishing an image is **not** a product claim. `digby-mcp` shipping an image
does not put it in anyone's default install — the profile (self-host) and the
loopback binding (prod) decide that, and both are tested.

## Where things live

| Path | Role |
|---|---|
| `mcp/gateway/` | the gateway: `auth-proxy.js` (key gate + routing), `entrypoint.sh` (two supergateways + supervision), `Dockerfile` |
| `mcp/connectors/` | the unified connector host (`Dockerfile`, `src/host.ts`, `src/server.ts`, `smoke.sh`) |
| `mcp/servers/{github,google,slack,asana,discord,x}/` | connector packages compiled into `mcp-connectors` (internal) |
| `mcp/digby/` | hosted platform API re-export (own profile; loopback in prod) |
| `backend/src/modules/digby/mcp-session.ts` | the backend's gateway client (sessions, re-init on `404`) |
| `backend/scripts/mcp-surface.test.ts` | the listener/auth regression suite |
| `scripts/mcp/probe-public-mcp-surface.sh` | the anonymous denial probe |

## Changing this safely

1. Edit the **source** compose (`docker-compose.selfhost.yml`) — the published
   file is generated; hand-editing it is undone by the next render.
2. Re-render and check: `node scripts/selfhost/render-published-compose.mjs`
   then `... --check` (must print `PASS`).
3. Run the surface suite: `cd backend && npx jest scripts/mcp-surface.test.ts`.
4. If you touched the deployed surface, run the denial probe and record the
   result above with a UTC timestamp.