# What a Self-Hosted Digby needs — required vs optional, per role

> Every verdict on this page was read out of the CODE in this tree, not inferred
> from another document. Each row cites the `file:line` that proves it. Where the
> code does not settle a question, the row says **UNPROVEN** and names what is
> missing — a guessed cell is worse than an admitted gap, because an operator
> will size their infrastructure from it.
>
> If a claim here ever disagrees with the code, the code wins: this page is a
> reading of it, and the citations are how you check that the reading is current.

## The one distinction that matters

Operators ask "is X required?" and get an unhelpful yes. There are **two**
different failure modes and they are not interchangeable:

- **Hard boot failure** — the process validates its environment at startup and
  **exits 1**. Nothing serves. You find out immediately, in the logs.
- **Soft per-request failure** — the process boots, serves HTTP, and each
  affected *request* fails (or degrades) with a named, actionable message.

**No model seat is ever a hard boot failure.** The lead model is `required: true`
in the setup checklist (`backend/src/modules/crossmodel/platform/instance-setup.ts:299`)
— meaning "chat cannot answer without it" — but that is a per-turn error, not a
boot check. An instance with no provider key **boots fine and serves the UI**; it
fails each chat turn with a message naming the seat and the fix
(`chat-agent.service.ts:3476-3478`).

That is deliberate: it lets an operator finish setup in the browser instead of
needing a key before first boot.

## Hard boot requirements (exit 1 without them)

| Requirement | Proof | Why it is fatal |
|---|---|---|
| `DATABASE_URL` | `backend/src/config/env.ts:8` (zod `z.string()`), exit path `env.ts:96-101` | schema parse fails → exit |
| `REDIS_URL` | `backend/src/config/env.ts:10`; awaited at `server.ts:20`, catch `server.ts:207-209` | connect fails → exit |
| `JWT_SECRET` (≥32 chars, not an example placeholder) | `backend/src/config/env.ts:11`; `backend/src/config/jwt-placeholder.ts` | schema parse fails; with `NODE_ENV=production`, a value copied unchanged from `.env.example` / `backend/.env.example` also exits |
| `JWT_REFRESH_SECRET` (≥32 chars, not an example placeholder) | `backend/src/config/env.ts:12`; `backend/src/config/jwt-placeholder.ts` | same as `JWT_SECRET` |
| Postgres **with the `vector` extension** | `backend/prisma/migrations/20260221000000_add_projects_rag_sharing/migration.sql:5` (`CREATE EXTENSION IF NOT EXISTS vector;`) | migration fails → backend never starts |
| `GOOGLE_TOKEN_ENCRYPTION_KEY` — **conditional** | `backend/src/config/env.ts:50-66` | enforced only if any of `GOOGLE_OAUTH_CLIENT_ID` / `XERO_CLIENT_ID` / `PLAID_CLIENT_ID` is set |
| `GITHUB_TOKEN_ENCRYPTION_KEY` — **conditional** | `backend/src/config/env.ts:79-97` | enforced only if `GITHUB_OAUTH_CLIENT_ID` or `GITHUB_MCP_API_KEY` is set |

The two conditional ones are the classic self-host foot-gun: setting an OAuth
client id without its encryption key turns a "nice to have" into a boot failure.
Either set both halves or neither.

### PostgreSQL: pgvector is not optional

Plain `postgres:16` **cannot** serve this schema — the migration calls
`CREATE EXTENSION IF NOT EXISTS vector` and the indexes are `hnsw …
vector_cosine_ops` (`migration.sql:103`). The compose files pin
`pgvector/pgvector:pg16` (`docker-compose.selfhost.yml:29`).

> **UNPROVEN: the PostgreSQL version floor below the image pin.** No runtime
> `SHOW server_version` check exists in the code, so "16 minimum" is a property
> of the pinned image, not something the app enforces. An operator running a
> managed Postgres 15 + pgvector may well be fine — no code here proves either
> way.

## Roles and services

### Generation (chat) seats

All seats are **admin-repointable at runtime** — stored in one context-store row
`['instance','model-roles']/config` (`model-roles.service.ts:19`, `:413-414`),
written by `updateModelRoles` (`:1248`, `:1305`), 30 s cache (`:415`), and
fail-open to built-in defaults if the store read fails (`:487-489`). Headings
below are from `SEAT_RULES` in `instance-setup.ts:298-`.

| Seat | Required? | When absent / unsatisfiable |
|---|---|---|
| **Lead (`chat_orchestrator`)** | **Required for chat** (soft, per-turn) — `instance-setup.ts:299` | Each turn throws `SeatUnservableError` naming the seat and the fix (`chat-agent.service.ts:3476-3478`). Mid-run failover ladder: custom fallback → built-in `kimi-k3` → honest empty-answer note (`model-roles.service.ts:923`) |
| **Double Checker** | Optional — `instance-setup.ts:300` | Answer arrives unchecked, with a user-visible progress line (`chat-agent.service.ts:3869-3877`) |
| **Triple Checker (council)** | Optional — `instance-setup.ts:301` | Deep Research councils "run short one colleague" |
| **Utility** (titles, follow-ups, memory) | Optional — `instance-setup.ts:302` | Titles, follow-up chips and memory extraction are skipped |
| **Coding model** | Optional — `instance-setup.ts:305` | Coding sessions have no servable model |
| **The Helper** (digests, verifier) | Optional — `instance-setup.ts:306` | Web/YouTube digests and helper workers fall back to the lead |
| **Decision gate** | Optional — `instance-setup.ts:307` | Every harness judgment runs its pre-gate behaviour (nothing is removed) |

### Embeddings

**Optional for boot and document/memory search; recommended for semantic vector recall.** `required: false`
with gap *"Uploads and memory use full-text search; add an embedding model for semantic vector recall."*
(`instance-setup.ts`). When no embeddings backend (`embeddings` seat or `DASHSCOPE_API_KEY`) is configured,
uploaded documents store chunks with `embedding = NULL` and mark `status = 'ready'`, while knowledge
retrieval, document outlines (`get_document_outline` with section drill-down), user facts, and unified
memory run cleanly via PostgreSQL GIN full-text search (including zero-row OR fallback) with zero error
noise. If you add an embeddings model later, the background backfill workers automatically populate
vectors for existing `embedding IS NULL` rows.

**Width is pinned to 1536** — `EMBEDDING_DIMENSIONS = 1536`
(`model-roles.service.ts:1353`). A model with a larger native width must be
Matryoshka-truncated or is a hard error; a narrower one cannot be padded
(probe contract `model-roles.service.ts:1456-1501`).

**Switching the embeddings model is a data migration, and nothing does it for
you.** `model-roles.service.ts:215-216` states that switching invalidates
previously embedded documents and that there is deliberately no fallback, because
mixing two embedding models corrupts the vector space. `updateModelRoles` only
asserts, stores and clears the cache (`:1278-1311`) — **there is no reindex
call**. Two repair paths exist and neither is a full reindex: a 15-minute
backfill for NULL `digby_memory` rows (`memory/embed-backfill.service.ts:11`) and
a post-import re-embed (`migration/project-chunk-reembed.service.ts:2-11`).

> **UNPROVEN: whether wrong-space vectors are detected at read time.** The code
> proves NULLs are skipped (`schema.prisma:1295`) and that mixing is
> corruption-by-design (`model-roles.service.ts:216`), but no cosine-drift or
> provenance check in the seat-switch path was found. The code-implied behaviour
> is that stale vectors keep being returned and simply match badly — which looks
> like "search got worse", not like an error. Treat a model switch as requiring a
> manual re-ingest.

### Rerank

**Optional, degrades in ORDER only — never in data.** `required: false` with gap
*"Retrieval falls back to the fused keyword + vector order"*
(`instance-setup.ts:304`). The failure is caught, not propagated:
`rag.service.ts:1873-1878` (*"rerankTexts failed — caller keeps its own order"*)
and `:1912` (*"falling back to RRF order"*). The built-in needs
`DASHSCOPE_API_KEY` (`model-roles.service.ts:703-706`).

Note the asymmetry, because it is easy to get backwards when debugging: **the
embedder fails closed, the reranker fails open.** That is correct — a silent
substitute embedder corrupts storage, while a missing reranker only reorders.

### Redis

**Hard boot requirement, but non-fatal after boot.** Required in the env schema
(`env.ts:10`) and awaited during startup (`server.ts:20` → exit `:207-209`). Once
running, an outage is logged (`config/redis.ts:13-15`): upload staging falls back
to `/tmp` (`upload.controller.ts:148-149`) and the spawn-claim store throws and
fails open (`redis.ts:37-41`).

### Object storage (S3 / any bucket)

**None. There is no object-storage code path to configure.** Grep for
`S3Client` / `@aws-sdk` / `PutObject` across `backend/src` returns **zero**
matches, and `backend/package.json` carries no AWS SDK dependency. This cell
exists because operators reliably assume a bucket is needed — it is not.

Where bytes actually go:

- uploads arrive via multer **memoryStorage** (`upload.controller.ts:73`), are
  staged in **Redis** with a `/tmp/cm_upload_*.json` fallback
  (`upload.controller.ts:124-164`);
- durable bytes live in **Postgres** — `ChatFile.data` is a `Bytes` column
  (`schema.prisma:1123-1140`, comment `:1131`), and generated files likewise.

**Operational consequence:** your backup surface is the Postgres database **and**
the disk-backed volume, and the app will not warn you if you back up only one.
(Some ops scripts elsewhere in the repo do use S3 — that is fleet tooling, not an
application dependency.)

### Bright Data (web search / scraping)

**Optional, and it degrades honestly.** `required: false`
(`instance-setup.ts:573`); status computation `:185-219`; the model-facing
message is `WEB_SEARCH_UNCONFIGURED_MSG` (`:229-232`), which explicitly tells the
model **not to retry** and to tell the user plainly. Agent tools return
`SEARCH_NOT_CONFIGURED_MSG` rather than throwing
(`platform/search-config-state.ts:81-85`), and URL ingestion answers **409
`web_search_not_configured`** (`documents.controller.ts:152-157`) — never a fake
"no results".

Full operator configuration, credential custody and redaction: see
**[SELF_HOST.md](./SELF_HOST.md#web-search-optional)**.

Bright Data is one of four search providers (CHAT-6): an admin can instead
select a self-hosted **SearXNG**, the **Brave Search API** or the **Kagi Search
API** in Account → Admin → Settings → Web search
(`platform/search-provider-config.ts`, `search-providers/`). All are optional;
none is required to boot. The alternatives cover search only — page reading
still uses Bright Data when configured. See
**[SELF_HOST.md → Choosing a search provider](./SELF_HOST.md#choosing-a-search-provider)**.

### Google OAuth

**Optional — and note what it is not: there is no "sign in with Google".**

Sign-in is email + password only (`backend/src/modules/auth/auth.routes.ts:32,41`;
`auth.service.ts:377` sets `provider: 'email'`). No `signInWithGoogle` and no
`provider: 'google'` exists anywhere in `backend/src` or `frontend`, and the login
page has no Google button. A grep hit for `provider: 'google'` in
`coding/credential-proxy.ts:303` is a credential-proxy URL builder, not auth.

Google OAuth here means the **integration** (connect Calendar / Gmail / Drive).
Without credentials, starting the flow redirects to
`/account?tab=integrations&google=not_configured`
(`google-oauth.controller.ts:118-125`); `oauthConfigured()` is the gate (`:43-45`).
The vars are optional (`env.ts:17-21`) and the feature is `required: false`
(`instance-setup.ts:411`). Login and registration are unaffected.

The only hard coupling is the conditional encryption-key rule above
(`env.ts:50-66`).

### digby-mcp (the platform MCP server)

**This is the one row where the repository contradicts itself, so both halves are
stated rather than resolved by picking the convenient one.**

- The compose file carries an explicit owner ruling that it is a **REQUIRED
  COMPONENT** — `docker-compose.selfhost.yml:868` (*"REQUIRED COMPONENT (owner
  correction 518d38f0, 2026-11-11). digby-mcp is a supported part of a
  Self-Hosted install"*).
- The **mechanism** gates it behind an opt-in profile:
  `docker-compose.selfhost.yml:885` `profiles: ["mcp-platform"]`. It is **not**
  started by a default `docker compose up`.
- The backend has **no dependency on it** — grep for `digby-mcp` across
  `backend/src` returns no import or client.

Read precisely: **required as a supported part of the product, optional as a
running process.** A default install is fully functional without it; what you
lose is the ability for an external MCP client (Claude Desktop, an IDE agent) to
drive *this* instance's platform API. That is a capability, not a dependency —
and because it holds no shared secret, enabling a connector must never silently
widen its listener (see the comment at `:874-880`).

Boundary, auth, exposure and rate limiting: see
**[DIGBY_MCP.md](./DIGBY_MCP.md)**.

## Minimum viable configuration

Boot-required: `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `JWT_REFRESH_SECRET`,
reachable Postgres with pgvector, reachable Redis. Conditionally fatal: the two
encryption keys above. That is the whole hard set.

To make **chat** work you then need one resolvable lead seat — either a provider
key from `PROVIDER_KEYS` (`instance-setup.ts:132`: Moonshot, DeepSeek, ZAI,
DashScope) or a registered custom endpoint (`instance-setup.ts:536-552`).
Everything else on this page is a capability you turn on.

## Checking your own instance

The same rules drive the in-product checklist at **Account → Admin → Setup**,
which is generated from `SEAT_RULES` (`instance-setup.ts:298-`) — so the UI and
this page cannot drift: if a seat's requirement changes in code, the checklist
changes with it. When a seat is unservable the checklist names the gap and the
help anchor; use it as the live view of this page.

`GET /health` and `/api/health` return `{status, db, redis, uptime,
inflightRuns}` with 200/503 — the fastest way to separate "infrastructure down"
(hard) from "a seat is unassigned" (soft).