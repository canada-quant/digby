# digby-mcp — the Digby platform as MCP tools

> Phase P6 of `DIGBY_PLATFORM_UNIFICATION_PLAN.md`: the platform REST API
> (`/api/digby/platform`, see **[DIGBY_PLATFORM_API.md](./DIGBY_PLATFORM_API.md)**)
> exposed as MCP tools so any MCP-capable client/agent can drive Digby **as a
> specific user** — list and manage chats, folders, and schedules, send
> messages, start coding sessions — with that user's permissions.

The server is a **dumb pipe**: 56 tools, each mapping 1:1 to a platform REST
endpoint (the same endpoints the in-loop agent tools and the web UI use). All
authorization — agent-token scopes, owner/member scoping, audit — stays in the
backend (`middleware/agent-auth.ts`, `platform.service.ts`).

## Auth model: per-user pass-through — NEVER shared-key

The MCP client supplies the **end user's own credential** per connection:

- **an agent token** (`dgt_` + 48 hex chars, minted in **Account → Developer**),
  limited to the token's scopes — **USE THIS ONE**;
- or their **Digby session JWT** — accepted, but discouraged (see below).

How it flows:

1. Client connects with the credential — `Authorization: Bearer <token>`
   header (HTTP transport) or `DIGBY_USER_TOKEN` env (stdio transport).
2. digby-mcp forwards it **verbatim** as `Authorization: Bearer <token>` to
   `${DIGBY_API_URL:-http://localhost:4000}/api/digby/platform/*`.
3. The backend validates the JWT *or* resolves the agent token, enforces its
   scopes (`requireScope`), then applies normal owner/member scoping — and
   audits every mutation (`Activity`, resource `platform`).

### Why a scoped `dgt_…` token, and not your JWT

Both are accepted; they are **not** equivalent, and the difference is the whole
point of this section (Self-Hosted release audit L4):

| | scoped agent token (`dgt_…`) | session JWT |
|---|---|---|
| authority | exactly the scopes it was minted with (`requireScope` enforces each one) | **every** scope — a JWT resolves with `agentScopes = null`, i.e. full access to the account |
| blast radius if the MCP client is compromised | the token's scope set (e.g. `chats:read`) | your whole account |
| revocation | revoke that one token row; everything else keeps working | it IS your browser session — revoking signs you out everywhere |
| expiry | set at mint time | short-lived; refreshes keep it alive indefinitely |

A desktop MCP client that holds your JWT is a second copy of your logged-in
identity. Mint a `dgt_…` token with only what the client needs
(`chats:read` + `chats:write` for a chat assistant; add `code:run` only for
clients that should start coding sessions) and pass that instead. The JWT path
stays supported for local development and one-off debugging — it is accepted,
and it is the *wrong* default.

digby-mcp holds **no token of its own, no shared secret, and no permission
logic**. If a request arrives without an `Authorization: Bearer …` header it is
rejected with 401 before any tool exists.

**Why never shared-key (confused-deputy note):** the `mcp/gateway/` BrightData
proxy authenticates every caller with one shared `MCP_API_KEY` and then acts
with a single over-privileged identity. Copied here, that would mean *anyone
holding the shared key could act as any user* — the gateway would become a
confused deputy that turns "can call the MCP server" into "can run coding
sessions / delete chats as someone else". Per-user pass-through keeps the
delegation chain intact: the backend always sees *who* is acting and *with
what scopes*, and a leaked `dgt_…` token is revocable per user in Account →
Developer.

**Error surfacing:**

| Upstream | Tool result |
|---|---|
| 401 (bad/expired/revoked token) | `isError` — "Authentication failed (401): … mint a new agent token in Account → Developer (or sign in again for a fresh JWT)." |
| 403 `insufficient_scope` | `isError` — "Insufficient scope (403): this call requires scope(s): X. Re-mint your agent token with the required scope(s)…" |
| 429 / 4xx / 5xx | `isError` — the API's error message passed through |

## Tools

Names mirror the P1 internal platform tool set; input schemas mirror the REST
bodies (`platform.validation.ts`). Responses are a one-line summary plus the
REST JSON.

| Tool | Endpoint | Required scope |
|---|---|---|
| `list_chats` | `GET /chats` | `chats:read` |
| `get_chat_status` | `GET /chats/:id/status` | `chats:read` |
| `get_chat_messages` | `GET /chats/:id/messages` | `chats:read` |
| `get_run_receipts` | `GET /chats/:id/receipts` | `chats:read` |
| `create_chat` | `POST /chats` | `chats:write` |
| `send_chat_message` | `POST /chats/:id/messages` | `chats:write` |
| `start_coding_session` | `POST /chats/:id/code` | `code:run` |
| `move_chat` | `PATCH /chats/:id` `{folderId}` | `chats:write` |
| `rename_chat` | `PATCH /chats/:id` `{title}` | `chats:write` |
| `archive_chat` | `PATCH /chats/:id` `{archived}` | `chats:write` |
| `delete_chat` | `DELETE /chats/:id` | `chats:write` |
| `list_folders` | `GET /folders` | `folders:read` |
| `create_folder` | `POST /folders` | `folders:write` |
| `update_folder` | `PATCH /folders/:id` | `folders:write` |
| `move_folder` | `PATCH /folders/:id` `{parentId}` | `folders:write` |
| `delete_folder` | `DELETE /folders/:id?reparentTo=` | `folders:write` |
| `create_schedule` | `POST /schedules` | `schedules:write` |
| `list_schedules` | `GET /schedules` | `schedules:write` (list is privileged — a schedule fires with the owner's identity) |
| `cancel_schedule` | `DELETE /schedules/:id` | `schedules:write` |
| `get_chat_capabilities` | `GET /chats/:id/capabilities` | `chats:read` |
| `set_chat_capability` | `POST /chats/:id/capabilities` | `chats:write` (external kinds require owner JWT) |
| `list_templates` | `GET /templates` | `chats:read` |
| `start_chat_from_template` | `POST /chats/from-template/:templateId` | `chats:write` |

**Self-operation tools (`src/tools/self-operation.ts`)** — account, notes, chat transfer, schedules, goals, and todos:

| Tool | Endpoint | Required scope |
|---|---|---|
| `get_account_overview` | `GET /account` | `account:read` |
| `get_instance_setup` | `GET /setup` | `account:read` |
| `list_memory` | `GET /memory` (read-only) | `account:read` |
| `list_saved_prompts` / `get_saved_prompt` | `GET /prompts`, `GET /prompts/:id` | `account:read` |
| `create_saved_prompt` / `update_saved_prompt` / `delete_saved_prompt` | `POST /prompts`, `PATCH` / `DELETE /prompts/:id` | `account:write` |
| `list_skills` / `get_skill` | `GET /skills`, `GET /skills/:id` (read-only in MCP; REST `POST/PATCH /skills` accepts `account:write`, governed by `scanSkill`) | `account:read` |
| `list_approval_rules` | `GET /approval-rules` | `account:read` |
| `add_approval_rule` | `POST /approval-rules` (`ask` / `handoff` tighten-only) | `account:write` |
| `list_connectors` | `GET /connectors` | `account:read` |
| `list_notes` / `get_note` | `GET /notes`, `GET /notes/:id` | `notes:read` |
| `create_note` / `update_note` | `POST /notes`, `PATCH /notes/:id` (no delete) | `notes:write` |
| `export_chat` | `GET /chats/:id/export?format=md\|json` (owner-only) | `chats:read` |
| `list_chat_people` | `GET /chats/:id/people` | `chats:read` |
| `get_chat_autonomy` | `GET /chats/:id/autonomy` | `chats:read` |
| `list_hooks` | `GET /hooks` | `chats:read` |
| `branch_chat` | `POST /chats/:id/branch` (owner-only) | `chats:write` |
| `import_chats` | `POST /chats/import` | `chats:write` |
| `update_schedule` | `PATCH /schedules/:id` | `schedules:write` |
| `archive_folder` | `PATCH /folders/:id` `{archived}` | `folders:write` |
| `list_goals` / `get_goal` / `list_todos` / `get_todo` | `GET /goals[/:id]`, `GET /todos[/:id]` | `folders:read` |
| `create_goal` / `update_goal` / `create_todo` / `update_todo` | `POST /goals`, `PATCH /goals/:id`, `POST /todos`, `PATCH /todos/:id` | `folders:write` |

A user JWT passes every scope check (full access to own resources) — which is
exactly why the guidance above is to prefer a scoped `dgt_…` token. Agent
tokens get exactly the scopes they were minted with.

## Run it

### stdio (local MCP clients — Claude Desktop-style)

```bash
cd mcp/digby
npm ci && npm run build
DIGBY_USER_TOKEN=dgt_… DIGBY_API_URL=https://digby.ai node dist/server.js --stdio
# or: DIGBY_MCP_TRANSPORT=stdio … node dist/server.js
```

- `DIGBY_USER_TOKEN` (required): the raw scoped **`dgt_…` agent token**
  (Account → Developer). A leading `Bearer ` is tolerated and stripped. A session
  JWT also works, but it grants your account's full access — see the steer above.
- `DIGBY_API_URL` (optional): backend base URL, default `http://localhost:4000`.
- All logs go to stderr; stdout carries the JSON-RPC protocol only.

### HTTP (house pattern — how the other `*-mcp` services run)

```bash
cd mcp/digby
npm ci && npm run build
DIGBY_API_URL=http://localhost:4000 node dist/server.js   # listens on :8000 (MCP_SERVER_PORT)
```

- `POST /mcp` — StreamableHTTP (stateless); every request must carry
  `Authorization: Bearer <dgt_… agent token>` and `Accept: application/json, text/event-stream`.
- `GET /health` — liveness.

### Container

Declared as `digby-mcp` in `docker-compose.base.yml` (host port `8206` →
container `8000`), same shape as the other `*-mcp` services — except there is
**no** `*_MCP_API_KEY`; only `DIGBY_API_URL` (default `https://digby.ai` —
the public URL: the ALB routes to the live blue-green color. NEVER pin
`admin-backend-blue`/`admin-backend-green` — the losing color's containers
are stopped after each flip):

**BOUND TO LOOPBACK, DELIBERATELY (todo 924725a4, 2026-11-06).** The other
`*-mcp` services reject a wrong key at the socket (`401`) and are therefore
published on all interfaces, because prod boxes dial box A's connectors
cross-box. This server has **no key to check** — it takes any non-empty
`Bearer` and lets the backend decide — so publishing it on all interfaces put
a listener that cannot authenticate on the public path. It is now
`127.0.0.1:8206:8000` on both prod and self-host. Nothing in the repo dials
8206 from off-box; to expose it you must opt in explicitly with a compose
override, which makes the exposure a decision rather than a default.
`scripts/mcp/probe-public-mcp-surface.sh` is the out-of-band check that the
public gateway still denies anonymous callers.

In a **self-host** install it is not part of `--profile mcp` either: it lives in
its own `--profile mcp-platform` profile, so that enabling a connector can never
silently widen this listener's surface. The capability is a supported, required
part of a Self-Hosted install (owner correction 518d38f0) — it is opt-in to
start, not absent — and on a self-host it re-exports
**the operator's own** platform API (`DIGBY_API_URL` defaults to the bundled
`backend` container), never a Digby-hosted one.

### Boundary — what this server is, and what it is not

Read this before exposing or scaling it.

**It points at the operator's own backend.** In every self-host compose the
default is the bundled container — `DIGBY_API_URL=${DIGBY_API_URL:-http://backend:4000}`
(`docker-compose.selfhost.yml:893`, `selfhost.published.yml:808`, `airgap.yml:842`)
— and the code default is `http://localhost:4000`
(`mcp/digby/src/tools/platform.ts:19`). The one compose that defaults to a
Digby-operated URL is `docker-compose.base.yml:334`
(`${DIGBY_API_URL:-https://digby.ai}`), which is the **production stack where the
operator is Digby**. No self-host file defaults to `digby.ai`.

**It holds no credential and enforces no permission.** The listener validates
only that an `Authorization: Bearer …` header is present
(`mcp/digby/src/server.ts:97-101`) and forwards it verbatim; every scope, owner
and audit decision stays in the backend (`middleware/agent-auth.ts`). That is
why the exposure rule below is not negotiable.

**Exposure: loopback-only, in all four composes that ship it.**
`127.0.0.1:8206:8000` in `docker-compose.base.yml:324`, `selfhost.yml:891`,
`selfhost.published.yml:806`, `airgap.yml:840` — pinned by
`backend/scripts/mcp-surface.test.ts:154`. Inside the container the process binds
all interfaces on `:8000` (`server.ts:116`, no host argument); the loopback
guarantee is the published port, not the bind. Treat any compose override that
publishes it off-host as exposing an unauthenticating listener, and put a real
authenticating proxy in front if you must.

**Start state: opt-in profile.** `profiles: ["mcp-platform"]`
(`docker-compose.selfhost.yml:885`) — a default `docker compose up` does not start
it. The owner ruling calls it a *required component* (`:868`); the mechanism makes
it an optional process. Both are true: supported and expected to work, not
running unless you ask for it. See
[SELFHOST_REQUIRED_VS_OPTIONAL.md](./SELFHOST_REQUIRED_VS_OPTIONAL.md).

**Token material never reaches a log.** The limiter hashes it (`rate-limit.ts:132`)
and every log statement names a variable, never a value (`server.ts:69,76,109,117-121,127`).
`stdio` mode is stricter: with `DIGBY_USER_TOKEN` unset it prints an error naming
the variable and exits 1 (`server.ts:69-70`).

**Body limit and order.** `express.json({ limit: '10mb' })` (`server.ts:81`) runs
**after** the limiter and **after** auth (`server.ts:96`), so neither path buffers
a body it has already rejected.

`POST /mcp` is bounded by **two** fixed-window ceilings at once
(`DEFAULT_RATE_LIMIT`, `mcp/digby/src/rate-limit.ts:80`):

| Tier | Key | Default | Purpose |
|---|---|---|---|
| **Caller** | `tok:sha256(authorization)` truncated to 32 hex (`callerKey`, `:125-137`) | **120 / 60 s** (`MCP_RATE_LIMIT_MAX`) | fairness — one client cannot starve another |
| **Peer** | `peer:<req.ip>` (`peerKey`, `:143-147`) | **600 / 60 s** (`MCP_RATE_LIMIT_PEER_MAX`) | the security control — credential-independent |

A request must pass both (`allowed: caller.allowed && peer.allowed`, `:253`);
both windows are always counted (`:246-248`). The bucket map is capped at
`MAX_TRACKED_BUCKETS = 4096` (`:74`).

**Why the peer tier exists — and this is the important part.** A caller-only
limiter keyed on the credential is **defeatable by design here**: the listener
accepts *any* non-empty `Bearer` and lets the backend decide, so an attacker
changes one header and lands in a fresh bucket. That is not hypothetical — it
was shipped and measured: 500 rotating-`Bearer` requests from one peer produced
**0 refusals and 500 buckets**, while the same limiter happily refused an honest
client reusing one token. The peer tier is what makes the ceiling
credential-independent; it is measured, not asserted
(`backend/scripts/digby-mcp.rate-limit.test.ts`).

- A refusal is `429` with `Retry-After` and `RateLimit-Limit` / `-Remaining` /
  `-Reset`; the body is identical for every caller and echoes no upstream
  detail, so it cannot be used as a token-validity oracle.
- The limiter runs **before** `express.json` **and** before the `Authorization`
  check (`server.ts:96`), so a request is counted before its body is buffered and
  the `401` path is bounded too. It never substitutes for auth — auth still fails
  closed with `401` when no Bearer is present.
- Invalid or zero env values fall back to the default ceiling, never to `0` or
  `Infinity` (`:103-115`).

**Known limit, stated rather than hidden:** with the default Docker bridge,
`req.ip` is the gateway's address, so host-side clients **share one peer
bucket** — the peer tier is an *install-wide* ceiling, not per-machine. That is
why it is the coarser, higher number and why the caller tier remains the
per-user control. The counters are also **per process**: every compose file runs
one replica, but a scaled-out deployment multiplies the ceiling by the replica
count.

**The knobs must be forwarded to take effect.** This service has no `env_file`,
so a value in `.env` reaches nothing until it is listed in the compose
`environment:` block. Every compose in this tree that ships `digby-mcp`
(`docker-compose.selfhost.yml`, `docker-compose.selfhost.published.yml`,
`docker-compose.airgap.yml`) forwards `MCP_RATE_LIMIT_MAX` /
`MCP_RATE_LIMIT_PEER_MAX` / `MCP_RATE_LIMIT_WINDOW_MS`, and
`selfhost.env.example` documents them. `backend/scripts/mcp-surface.test.ts`
pins both halves, so a compose that stops forwarding them — or an env example
that documents a knob nothing forwards — fails a test instead of silently
shipping inert advice.

The private production stack (`docker-compose.base.yml`) forwards the same three
knobs; that file is withheld from this export as production topology, so the
test skips it here and enforces it in the private tree.

```bash
# prod (base stack)
docker compose -f docker-compose.base.yml up -d --build digby-mcp

# self-host — note the profile is mcp-platform, not mcp
docker compose -f docker-compose.selfhost.yml --profile mcp-platform up -d --build digby-mcp

curl -X POST http://localhost:8206/mcp \
  -H "authorization: Bearer $DIGBY_TOKEN" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

### Remote MCP over HTTPS (`/mcp` behind TLS reverse proxy)

To connect cloud MCP clients (such as Grok Bot, Claude, or Cursor) to your
Digby instance without exposing port `8206` directly:

1. Keep `digby-mcp` bound to `127.0.0.1:8206:8000` in Compose (`--profile mcp-platform`).
2. Reverse-proxy `POST /mcp` (and `OPTIONS /mcp` CORS preflight) over HTTPS in
   your TLS front door (Caddy or Nginx) to `http://127.0.0.1:8206/mcp` (or
   `digby-mcp:8000` on the Compose network). `digby-mcp` enables Express
   `trust proxy` (`loopback, linklocal, uniquelocal` by default; configurable
   via `MCP_TRUST_PROXY`) so per-IP peer rate limiting keys on the real client
   IP behind your reverse proxy, answers `204` to `OPTIONS /mcp`, `405` to
   `GET`/`DELETE /mcp`, and includes `WWW-Authenticate: Bearer realm="digby-mcp"`
   on `401`.
3. Mint a scoped `dgt_…` agent token in **Account → Developer** with
   `chats:read` + `chats:write` (add `code:run` only if the remote bot should
   start coding sessions), and paste your instance's `https://<your-domain>/mcp`
   URL and `Authorization: Bearer dgt_…` header into your remote MCP client.

## MCP client config (example)

Generic `mcpServers` block — stdio flavor (the common case for desktop
clients):

```json
{
  "mcpServers": {
    "digby": {
      "command": "node",
      "args": ["/path/to/digby/mcp/digby/dist/server.js", "--stdio"],
      "env": {
        "DIGBY_USER_TOKEN": "dgt_paste_your_agent_token_here",
        "DIGBY_API_URL": "https://digby.ai"
      }
    }
  }
}
```

HTTP flavor (clients that speak StreamableHTTP):

```json
{
  "mcpServers": {
    "digby": {
      "url": "http://localhost:8206/mcp",
      "headers": { "Authorization": "Bearer dgt_paste_your_agent_token_here" }
    }
  }
}
```

Mint the token first: **Account → Developer → Agent tokens** (or
`POST /api/digby/platform/tokens` with your JWT). Give it only the scopes
the client actually needs — e.g. `chats:read` + `chats:write` for a chat
assistant; add `code:run` only for clients that should start coding sessions.

## Development

```bash
npm run dev     # tsx watch (HTTP mode)
npm run build   # tsc → dist/
npm run smoke   # end-to-end: login + mint token + stdio & HTTP JSON-RPC
                # (initialize / tools/list / tools/call) + auth-negative checks,
                # then revokes the token. Needs a live backend (default
                # http://localhost:4000) and the e2e user (override with
                # E2E_EMAIL / E2E_PASSWORD).
```

## See also

- [DIGBY_PLATFORM_API.md](./DIGBY_PLATFORM_API.md) — the REST surface, scopes,
  error shapes, and token management this server forwards to.
- [SELFHOST_REQUIRED_VS_OPTIONAL.md](./SELFHOST_REQUIRED_VS_OPTIONAL.md) — why
  this server is a *supported* part of a Self-Hosted install while still being an
  opt-in profile, and what a default install loses without it.
- [SELFHOST_BRIGHTDATA_OPERATOR_GUIDE.md](./SELFHOST_BRIGHTDATA_OPERATOR_GUIDE.md)
  — the operator-owned data credential path (a different credential from the
  `dgt_…` token above; do not conflate them).
- `DIGBY_PLATFORM_UNIFICATION_PLAN.md` — P6 and design question (a) (why MCP is
  last, and why only with per-user credential pass-through).
