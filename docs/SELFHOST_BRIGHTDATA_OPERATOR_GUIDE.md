# Bright Data on a Self-Hosted Digby — the operator's own account, end to end

> Self-Hosted release audit, L5 (todo 3c01f38c). Every statement here was read
> from the code in this tree and cites it. Where the code cannot settle a point
> the row says **UNPROVEN** instead of guessing.
>
> Companion pages: **[SELF_HOST.md](./SELF_HOST.md#web-search-optional)** (the
> operator walkthrough), **[SELFHOST_REQUIRED_VS_OPTIONAL.md](./SELFHOST_REQUIRED_VS_OPTIONAL.md)**
> (why web search is optional at all), **[DIGBY_MCP.md](./DIGBY_MCP.md)** (the
> platform MCP boundary — a different server).

> **Bright Data is not the only search option.** Since CHAT-6 the instance can
> search through Bright Data (the default), your own **SearXNG**, the **Brave
> Search API** or the **Kagi Search API** — chosen explicitly in Account →
> Admin → Settings → Web search. This guide covers the Bright Data case; for
> the others (and for keeping search entirely on your own servers with
> SearXNG) see [SELF_HOST.md → Choosing a search provider](./SELF_HOST.md#choosing-a-search-provider).
> The alternatives replace the *search* leg only: page reading
> (`scrape_as_markdown`) still uses Bright Data when it is configured.

## The one rule

**The Bright Data credential on a self-hosted instance is yours.** You create
the account, you paste the key, and Digby never supplies one. There is **no
fallback to a Digby-operated Bright Data service from a self-hosted instance** —
not for search, not for scraping. If you configure nothing, web search is off and
the product says so.

This was not always true. Audit finding **F4** (2026-11-11) removed a defect where
the `x-mcp` client defaulted its gateway URL to `https://mcp.digby.ai/mcp`
**unconditionally**, and `docker-compose.base.yml` carried the same cloud
literal — so a base-compose non-prod deployment that set a token but not a URL
would have sent every X tool call, and that token, to production. Both are gone;
see *Cloud-default gate* below, including how to verify it yourself.

## Credential custody

There are two places a key can live, and **the environment wins**.

| Holder | How set | Precedence |
|---|---|---|
| Environment | `BRIGHTDATA_API_TOKEN` in `.env` | **First** — the admin store can never override it (`search-provider-config.ts:210-214`) |
| Admin store | Admin → Settings → Web search | Second; used only when the env var is empty |

- Env read: `backend/src/modules/crossmodel/brightdata-direct.ts:23` —
  `const TOKEN = process.env.BRIGHTDATA_API_TOKEN;` with the zone from
  `BRIGHTDATA_WEB_UNLOCKER_ZONE` (default `web_unlocker1`).
- Store read: one row `searchProviderConfig` for provider `brightdata`
  (`search-provider-config.ts:71`, `:145-147`), decrypted at `:164`.
- **Encrypted at rest: AES-256-GCM.** `coding/credentials.service.ts:33-35`
  (`ALGO = 'aes-256-gcm'`, 12-byte IV, 16-byte tag); the key is
  `sha256("digby-coding-credentials:" + JWT_SECRET)` (`:320-324`). Encrypt
  `:326-331`, decrypt `:333-338`.
- **Never echoed back.** Reads are masked to the last 4 characters —
  `search-provider-config.ts:262` (`••••` + tail) used at `:275`. The save log
  carries no value at all: `:486` logs only *"key saved / configuration updated
  (by <actor>)"*.

**Consequence worth planning for:** because the encryption key is derived from
`JWT_SECRET`, **rotating `JWT_SECRET` makes every stored Bright Data key
undecryptable.** Re-paste it after a rotation. (The env path is unaffected.)

## Redaction — what is guaranteed, and what is not

The shared logger applies `redactUrlCredentialsDeep` as the *last* line of defence
before any transport (`backend/src/utils/logger.ts:4`, `:19-31`), using the leaf
`backend/src/utils/redact-credentials.ts:69`.

**Be precise about its scope.** That module masks the URL-userinfo shape
(`//user:pass@` → `//***@`), `x-access-token:` / `oauth2:` forms and GitHub-shaped
tokens (`redact-credentials.ts:36-47`). Its own comment says plainly that it is
*"deliberately NOT a general secret scan … this module only knows the
URL-credential shape"* (`:22-24`).

> **So a bare Bright Data token is NOT caught by a token-shape scrubber.** The
> guarantee that it never reaches a log is **call-site discipline**, verified
> here: no Bright Data log statement interpolates the credential. The token
> appears only in outbound headers —
> `brightdata-direct.ts:630` (`Authorization: Bearer <token>`) and
> `brightdata-zone.ts:113`. Everything logged names the *variable*, never the
> value (`brightdata-direct.ts:519-521`, `news.service.ts:1545`,
> `search-provider-config.ts:486`). The zone probe caches on a truncated digest
> that is never reversed (`brightdata-zone.ts:103-106`).

**UNPROVEN:** that no future log line could leak the token — this rests on
call-site discipline, not on a structural guard. If you add logging near the
Bright Data path, do not interpolate `creds.token`.

## Enabling it — and the restart question

Two supported paths, and they differ in whether a restart is needed:

**Path A — Admin UI (recommended).** Admin → Settings → Web search, paste key
(+ optional zone). Stored encrypted, **live within ~30 s, no restart**
(`search-provider-config.ts:72` — `CACHE_TTL_MS = 30_000`; the save clears the
cache immediately at `:477`; a primer refreshes on the TTL at `:195`).

The zone is validated at save time against
`GET https://api.brightdata.com/zone/get_active_zones`; a save naming a zone your
account does not have is refused, naming the zone, Bright Data's `client_10002`
and the zones you *do* have. When the provider is unreachable the save proceeds
and the zone reads `unverified` — never falsely healthy.

**Path B — `.env`.** `BRIGHTDATA_API_TOKEN=…` (+ `BRIGHTDATA_WEB_UNLOCKER_ZONE`).
**This DOES need a restart**: `brightdata-direct.ts:23` and `mcp-search.ts:59`
read `process.env` into module-level constants at import.

Path B takes precedence over Path A when both are set.

**Path C — local gateway (optional, `--profile mcp`).** Run the bundled
`brightdata-mcp` container and set `MCP_DIGBY_URL=http://brightdata-mcp:8000/mcp`
plus an `MCP_DIGBY_TOKEN` you invent (it gates *your* gateway). The gateway reads
`BRIGHTDATA_API_TOKEN`, so a gateway without the env key reports
`configured: false` (`instance-setup.ts:216`).

## What happens with no credential — explicit, non-fatal, and never a lie

This is the part operators most need to trust: an unconfigured instance **tells
you it is unconfigured** and does not manufacture an empty result.

| Surface | Behaviour | Proof |
|---|---|---|
| Agent search tool | Returns `SEARCH_NOT_CONFIGURED_MSG` — *"Web search is not configured on this Digby instance … Do not retry this tool this session"* — as a **return value, not an exception** | `platform/search-config-state.ts:81-85`; returned at `tool-executor.ts:1653-1655`, `:1737-1739`; web-pipe at `coding/web-pipe.ts:798-801` |
| Model-facing wording | `WEB_SEARCH_UNCONFIGURED_MSG` tells the model to say so plainly and not retry | `instance-setup.ts:229-232`, gate `tool-executor.ts:95` |
| URL ingestion (HTTP) | **409** with `code: 'web_search_not_configured'` | `documents.controller.ts:152-157` |
| Agent account tools | `refuse(...)` → a JSON string, never an exception | `platform/account-tools.ts:949`, `:395-397` |
| Direct tier probe | Warns **once**, returns unavailable, and does not escalate to the gateway tier | `brightdata-direct.ts:514-525` (`:517-518` warn-once flag) |

The last row is the F4 fix's other half: a token-less deployment used to fall
through to the gateway tier *with zero trace* (`:511-512`). It no longer does —
absence is now visible instead of silently covered.

A pre-flight failure also never blocks a search that could otherwise work:
*"a pre-flight failure NEVER blocks search"* (`mcp-search.ts:727-729`).

## Egress guards (applies to every fetch the key enables)

Both the web-pipe path and the PDF path share one implementation,
`backend/src/modules/crossmodel/safe-fetch.ts`. What it refuses:

- non-`http(s)` schemes — `:73`; URLs carrying credentials — `:74`;
- private hostnames (`localhost`, `.local`, `.internal`, `.localhost`) — `:79`;
- **any IP-literal host**, including `169.254.169.254` — `:81`;
- ports other than 80/443 — `:82`;
- resolved private addresses (RFC1918, loopback, link-local, CGNAT, IPv6
  groups), **fail-closed** on a transient resolver error, fail-open only for
  `ENOTFOUND`/`ENODATA` (`:155-157`);
- more than 3 redirects (`:65`), with **each hop re-judged by its actual
  connection** via `beforeRedirect` + `guardedLookup` (`:243-257`) — the
  DNS-rebinding defence;
- response bodies over the caller's byte cap, aborted mid-stream (`:401`).

Refusals are marker-tagged with two **distinct** strings — `refused non-public
target` (`:299`, attacker evidence) and `unresolved host (resolver unavailable)`
(`:303`, operational evidence) — so a DNS outage is never mistaken for an attack.

> **Note:** no consumer reads those two markers yet. They are groundwork; code
> that sweeps on them does not exist, and any doc claiming otherwise is wrong.

## Cloud-default gate — and how to verify it yourself

The invariant: **the production gateway URL is a PROD-ONLY default.**
`isProdInstance` is `DIGBY_INSTANCE` unset/empty/`prod`
(`backend/src/modules/crossmodel/platform/instance-targets.ts:53-55`).

- `x-mcp/src/brightdata-client.ts:58-61` —
  `resolveBrightdataMcpUrl`: an explicit `BRIGHTDATA_MCP_URL` always wins;
  otherwise the cloud endpoint is returned **only** on a prod instance, else `''`.
- `:205-210` — with no gateway URL it **fails fast before any network call**
  (`FAIL_GATEWAY_URL_MISSING`).
- Backend: `mcp-search.ts:59` —
  `process.env.MCP_DIGBY_URL || (isProdInstance() ? 'https://mcp.digby.ai/mcp' : '')`.
- The base compose forwards `${BRIGHTDATA_MCP_URL:-}` with **no cloud literal**
  (`docker-compose.base.yml:209`, rationale `:203-208`).
- The direct tier talks to the **vendor**, not to Digby:
  `brightdata-direct.ts:21` → `https://api.brightdata.com/request`, used only
  when a credential resolved.

Pinned by tests you can run: `x-mcp/src/gateway-isolation.f4.test.ts:55`
(self-host + blank URL → `''`) and
`backend/scripts/xmcp-cloud-default.f4.test.ts:72` (rejects the naive
`|| '…mcp.digby.ai'` shape). The regression they exist to prevent is precisely
the one-line `||` default that started this.

## Failure modes worth knowing before you debug

- **A wrong zone is not an auth error.** Bright Data answers **HTTP 200 with a
  zero-byte body**; the reason is in headers (`x-brd-err-code: client_10002`,
  `x-brd-status-code: 407`, `x-brd-error: Zone not found`). The backend
  classifies it as a `zone_client_10002` config error and logs `ZONE CONFIG
  ERROR` naming the zone — never `empty_body`, never "no results". **Do not
  rotate a working key over this**; fix the zone name.
- **Zone probe results are cached 60 s** (`brightdata-zone.ts:46`), so a fix can
  take up to a minute to show as healthy.
- **A saved key proves nothing.** Search, page reading, embedding store,
  retrieval and reranking are five independent stages; a failure in an early one
  presents as empty RAG. The staged table in
  [SELF_HOST.md](./SELF_HOST.md#how-search-reading-rag-embeddings-and-reranking-fit-together)
  is the diagnostic order.

## What this page does not cover

- The **refusal-vs-outage marker consumers** (above) — not implemented.
- **Runtime end-to-end proof** of a live Bright Data retrieval on a running
  self-hosted instance: that is release-gate evidence (L6) and is **not** claimed
  here. This page documents configuration and degradation as the *code* defines
  them.