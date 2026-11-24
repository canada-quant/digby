# CrossModel — Backend API Reference

> ⚠️ STALE (2026-08-14): endpoint inventory predates the ca-central-1 fleet (dead tailscale URLs); trust backend route files; kept for history.

> 📖 This inventory covers the **core surface only** — see also the OpenAPI spec served by the backend at `/api/openapi.json` (Swagger UI at `/api/docs`).

Base URL: `http://localhost:4000/api` (dev) | `https://digby.ai/api` (prod)
Swagger docs: `http://localhost:4000/api/docs` (alias: `/api-docs`)

---

## Authentication

All protected endpoints require a JWT Bearer token.

SSE endpoints (`/stream`, `/profile/stream`) also accept `?token=<jwt>` as a query parameter because `EventSource` cannot set custom headers.

### Auth Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/auth/register` | Public | Create account (also creates a personal org; the account is email-verified at creation) |
| POST | `/auth/login` | Public | Get access + refresh tokens |
| POST | `/auth/logout` | Required | Revoke refresh token |
| POST | `/auth/refresh` | Cookie | Refresh access token |
| GET | `/auth/me` | Required | Get current user |
| POST | `/auth/verify-email` | Public | Consume an email-verification token (`{ token }`) |
| POST | `/auth/resend-verification` | Required | Re-send the verification link |

Rate limit on `/auth/login` and `/auth/register`: **20 requests per 15 minutes**.

#### Email verification

`register` creates the account **already verified** (`emailVerifiedAt` is stamped at creation),
so signing up needs no confirmation step and the "verify your email" prompt does not appear.
The verification machinery is retained for the resend surface: `resend-verification` mints a
single-use, 24-hour token and emails `<SELFHOST_PUBLIC_URL>/verify-email?token=…`; only the
token's **sha256** is stored, so a database read cannot mint a link. Re-requesting supersedes
the previous link. A mail failure never fails the signup.

**Email verification gates NOTHING** (owner directive 2026-11-07T06:40Z: "we dont want to limit
usage by email verfication at all … people need to freely use digby.ai logged in or not").
`assertEmailVerifiedForSend` is a permanent no-op: it reads no setting and no user row, and
cannot throw, so an unverified account can always send. The `require_email_verification`
SystemSetting is no longer consulted on any send path — do not restore that read.

#### Org quota (Phase 2 Cloud)

Every account is placed in exactly one auto-created **personal organization** (`personal: true`,
an `OWNER` membership flagged `isDefault`). Sends are metered against that org:

- `organizations.dailyMessageLimit` — per-UTC-day messages. **`NULL` means unlimited, and that
  is the default for every org**: new orgs are created with `NULL` and no creation-time default
  exists any more (owner directive 2026-11-07T06:40Z: "we dont want to limit by messages or
  anything for digby.ai"). There is no `ORG_DEFAULT_DAILY_MESSAGE_LIMIT` env var. An operator
  can still cap **one specific** org through the admin quota PUT — that is an abuse lever, not
  a product default.
- `org_model_usage_daily` — per-org, per-day, **per-model** token totals, capped via the
  `org_model_token_limits` SystemSetting (`{"default": n, "<model>": n|null}`).

Exhaustion **fails closed**: the send is refused with `429` and
`code: "ORG_QUOTA_EXCEEDED"`, never silently degraded to a cheaper model. The reservation is
taken before the run starts and the compute plan is chosen inside the run, so no deeper rung
(deeper look, council, double checker) can reach a model without first paying it. Machine
wakes (schedules, hooks, webhooks) are metered too, so they cannot be used to dodge the cap.
A suspended org (`suspended: true`) is refused regardless of remaining quota — the per-tenant
kill switch.

#### Lifetime spend cap (the ONE usage limit)

The only usage ceiling on digby.ai is a hard **lifetime model-spend cap**, enforced per
non-admin user (`org/spend-cap.service.ts`):

- `DIGBY_LIFETIME_SPEND_CAP_USD` — default **100**. Unset/blank, malformed or negative all
  resolve to 100 (a typo must never silently uncap spend); `0`, `unlimited` or `none` disable
  the cap (ops escape hatch).
- `DIGBY_SPEND_RESERVATION_USD` — default **1**. The budget **hold** taken by each admitted
  send. Malformed, negative or `0` all resolve to 1: a zero hold would restore exactly the
  concurrent-admission race the hold exists to close.
- Spend is the user's cumulative `run_spend` — live `loop_metrics` rows attributed to chats
  they own, **plus** `spend_daily_rollups` for older days, so the lifetime total survives the
  30-day `loop_metrics` sweep. It reuses the visitor-analytics attribution rule rather than
  defining a second one.
- **Admins are exempt** (the repo's `isAdminViewer` predicate).
- At or over the cap the send is refused with `402` and `code: "SPEND_CAP_REACHED"`, with a
  message naming the limit. It runs **before** the message reservation.
- **Admission is atomic.** Checking a total and then starting a run is not a cap — two
  concurrent sends read the same number and both pass — so the send guard admits under a
  **per-user Postgres transaction-scoped advisory lock** (`pg_advisory_xact_lock` on the user
  id, `spend_cap_admissions` table): inside that one transaction it reads the settled lifetime
  total, adds the user's live holds, compares `settled + holds + DIGBY_SPEND_RESERVATION_USD`
  against the cap, and writes one hold row before committing. Admissions for one user
  serialize; different users never block each other.
- A hold is a **reservation, not a charge** — it expires **30 minutes** after it is written
  (`RESERVATION_TTL_MS`), so a crashed or killed run cannot permanently occupy budget. Rows
  past their expiry are ignored by the admission read and swept opportunistically.
- **Residual limitation (the honest bound).** The ledger records actual cost *after* a run, so
  a single admitted run can exceed its $1 hold; the hold bounds concurrent-admission overshoot,
  not what one run costs — and because holds are counted alongside settled spend the guard errs
  conservative, refusing a send up to one hold early but never a dollar late.
- An unreadable spend total **fails open** (a database blip must not refuse every user); a
  **known** total at or over the cap **fails closed**, and an unreadable *hold* table is also a
  fail-open (infra) case. Machine wakes honour it too.

**Operator surface (admin only).** Both levers above have a reader in the quota guard, so they
also need a writer an operator can actually reach — a control you cannot apply is not a control.
Mounted behind the normal auth guard; each handler applies `isAdminViewer` (ADMIN role, plus the
owner e-mail on production only — on a self-hosted instance the ADMIN role is the only authority).

- `GET /api/crossmodel/admin/orgs?q=&limit=` — list workspaces (name/slug match, newest first).
  Discovery for the two writes below, which both take an org id.
- `PUT /api/crossmodel/admin/orgs/:orgId/suspension` — body `{ suspended: boolean, reason?: string }`.
  Suspending REQUIRES a non-empty `reason` (400 otherwise); reinstating (`suspended: false`) clears
  it, so a lifted suspension leaves no stale explanation on a live workspace. Members can still
  sign in and read their data while suspended — they cannot send.
- `PUT /api/crossmodel/admin/orgs/:orgId/quota` — body `{ dailyMessageLimit: number | null }`.
  A whole number ≥ 0 meters that tenant per UTC day; `null` restores unlimited (the self-host and
  pre-existing-account posture). `0` is a hard stop: the counter increments before the compare, so
  `0` refuses every send while leaving the tenant un-suspended.

Both writes are idempotent and reversible with the same call, and neither touches usage history.

#### Org roles and capabilities (Phase 3 Enterprise RBAC)

`memberships.role` has carried `OWNER | ADMIN | BILLING | MEMBER` since the Phase 2 Cloud
migration, but until Phase 3 no authorization decision read it. It is now the authority for the
**org-scoped** routes below, interpreted in exactly one place — the capability table in
`backend/src/modules/crossmodel/org/org-access.ts`. No handler compares a role to a literal; a
source-scan test fails the suite if one is added (`org-members.routes.test.ts`).

| Capability | OWNER | ADMIN | BILLING | MEMBER |
| --- | :-: | :-: | :-: | :-: |
| `org:read` | ✓ | ✓ | ✓ | ✓ |
| `org:update` | ✓ | ✓ | — | — |
| `member:read` | ✓ | ✓ | — | — |
| `member:invite` | ✓ | ✓ | — | — |
| `member:role` | ✓ | ✓ | — | — |
| `member:remove` | ✓ | ✓ | — | — |
| `member:grant-senior` | ✓ | — | — | — |
| `billing:read` | ✓ | ✓ | ✓ | — |
| `billing:update` | ✓ | — | ✓ | — |

- `ADMIN` runs the tenant but may only **read** billing (`billing:update` withheld) and may not
  grant or revoke OWNER/ADMIN (`member:grant-senior` is OWNER-only) — an admin must not be able to
  mint a peer of the owner.
- `BILLING` is the mirror image: money, no people.
- `MEMBER` holds `org:read` only. Belonging to a workspace is not permission to enumerate its
  people, so a member gets `403` on the roster.
- Rank (`OWNER` 3 > `ADMIN` 2 > `BILLING` = `MEMBER` 1) additionally forbids acting on a member of
  equal or higher rank — so an ADMIN cannot remove another ADMIN. Two OWNERs may act on each other;
  the last-OWNER guard, not the rank rule, is what protects a workspace at the top.
- An unrecognized role value holds **zero** capabilities and ranks below everyone (deny by default,
  never coerced to MEMBER).

**Non-membership is `404`, never `403`.** A `403` would confirm that the org id exists, turning
these routes into a cross-tenant existence oracle (org ids leak through links, screenshots and
support threads). A member who merely lacks a capability gets `403`, because by then membership is
already proven. The same no-oracle rule applies to a `:userId` that is not a member of the org.

**Grouping (workspace routes, not instance-admin routes).** These are tenant-scoped — every handler
resolves the caller's `memberships.role` for the `:orgId` in its own path on every request (no org
claim in the JWT, so a revoked member loses access on their next request rather than at token
expiry). They are deliberately NOT reachable by an instance admin bypass: operators already have
`/admin/orgs` above.

- `GET /api/crossmodel/orgs` — the workspaces **I** belong to (the tenant switcher). Scoped by the
  caller's own user id; no parameter widens it. Returns each org with the caller's `role`.
- `GET /api/crossmodel/orgs/:orgId` — `org:read`.
- `GET /api/crossmodel/orgs/:orgId/members` — `member:read`.
- `POST /api/crossmodel/orgs/:orgId/members` — `member:invite`, body `{ email }`. The invitee must
  already have an account (`404` otherwise — this is not an invitation-email flow); an existing
  member is `409`; the new member always starts as `MEMBER`. A **personal** workspace refuses with
  `400`: it is single-member by construction and must never become shared.
- `PATCH /api/crossmodel/orgs/:orgId/members/:userId` — `member:role`, body `{ role }`. Changing
  **your own** role is `400` for everyone (it is the self-promotion and owner-demotion hole in one
  rule); a change involving OWNER/ADMIN additionally requires `member:grant-senior`.
- `DELETE /api/crossmodel/orgs/:orgId/members/:userId` — `member:remove`. Removal deletes the
  membership row only — the person's account and every chat/document/file they own are untouched.
  The **last OWNER** can never be removed (`400`), so a workspace cannot be orphaned; personal
  workspaces refuse (`400`).

Scoping note: only `memberships`, `org_usage_daily` and `org_model_usage_daily` carry an
`organizationId`. Chats, memories, documents and files remain **user**-owned; org membership does
not widen what data a member can read. Only the operations above are org-scoped today.

---

## CrossModel Chat

Rate limit on all `/crossmodel` routes: **25 requests per 10 minutes**.

### Stream Endpoint (SSE)

```
GET /api/crossmodel/stream
```

| Param | Type | Values | Description |
|-------|------|--------|-------------|
| `message` | string | any | User's question |
| `mode` | string | `fast` \| `thinking` | Response depth |
| `webSearch` | string | `"true"` \| `"false"` | Enable web search |
| `chatId` | string | UUID | Optional: persist to chat |
| `projectId` | string | UUID | Optional: use project context |
| `token` | string | JWT | Optional: auth token (for EventSource) |
| `sessionId` | string | UUID | Optional: anonymous session ID |
| `modelSet` | string | `"frontier"` \| `"open_source"` | Override user preference |

SSE event types: `init`, `progress`, `model-response`, `chunk`, `followups`, `complete`, `error`

---

### Chat CRUD

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/crossmodel/chats` | Required | Create new chat |
| GET | `/crossmodel/chats` | Required | List user's chats (paginated) |
| GET | `/crossmodel/chats/:id` | Required | Get chat by ID |
| PUT | `/crossmodel/chats/:id` | Required | Update title / mode / projectId |
| DELETE | `/crossmodel/chats/:id` | Required | Delete chat |
| POST | `/crossmodel/chats/:id/messages` | Required | Add message (non-streaming) |
| GET | `/crossmodel/chats/:id/export?format=md\|json` | Owner | Download one chat as Markdown or Digby JSON |
| POST | `/crossmodel/chats/import` | Required (not child accounts) | Import a Digby, ChatGPT or Claude export file as new chats |
| POST | `/crossmodel/chats/:id/messages/:messageId/regenerate` | Owner (not child accounts) | Re-run the turn behind the chat's latest reply |
| POST | `/crossmodel/chats/:id/messages/:messageId/edit` | Owner (not child accounts) | Change one of your messages and re-run from it |
| POST | `/crossmodel/chats/:id/messages/:messageId/branch` | Chat owner (not child accounts) | Copy the conversation up to a message into a new chat |

#### Create Chat Request
```json
{
  "title": "My Chat",
  "mode": "fast",
  "projectId": null
}
```

#### List Chats Query Params
| Param | Type | Default | Description |
|-------|------|---------|-------------|
| `page` | number | 1 | Page number |
| `limit` | number | 20 | Results per page |

### Regenerate, edit and branch

In the app, hover a message (on a phone the buttons are always shown):

- **Regenerate** (on the latest reply): Digby answers your last message again and the new reply
  replaces the old one.
- **Edit** (on your own messages): change the text and press **Send** (or Ctrl/⌘+Enter). Every
  message after it is removed and Digby answers the edited message.
- **Branch from here** (on any message): opens a new chat that holds a copy of the conversation up
  to and including that message, titled "<chat title> (branch)". The original chat is not changed.

Regenerate, Edit and Branch are for the chat's owner only (like export). Regenerate and Edit wait
while Digby is still answering or a message is queued. The new chat a branch creates is yours. None of the
three appear in supervisor chats or coding sessions. Branch is not offered in a ghost chat (see
Ghost mode).

What is kept and what is removed: Regenerate and Edit remove only the messages after the message
being answered, never anything earlier. Files you uploaded to the chat and documents Digby made stay
on the chat. Feedback you gave on a removed reply is kept, no longer linked to that reply. Facts Digby
already saved to memory from a removed reply are not taken back. A branch copies only the messages:
it does not copy the chat's files, instructions, model choice, schedules, sharing or folder.

API: `regenerate` and `edit` (body `{ "content": "…" }` for edit; optional `mode`) change nothing by
themselves. They return `{ "streamToken": "…", "userMessageId": "…" }`, and you open
`GET /crossmodel/stream?streamToken=…` to run the turn. The messages are replaced only once that run
starts, so a refused run (for example a usage limit) leaves the chat as it was. Errors: `404` (no
access), `403` (not the owner), `409` (a reply is still running, a message is queued, a reply that
would be replaced is still being double-checked, or the reply is no longer the latest), `400` (that
message cannot be regenerated or edited, the turn includes a message from an automated run, or the chat
type does not support it). `branch` returns `201` with `{ "id", "title", "messageCount", "sourceChatId",
"branchedFromMessageId" }`; its errors are `404` (no access), `403` (not the owner), `400` (supervisor chat
or coding session) and `409` (ghost chat).

### Chat export and import

In the app: a chat row's **⋮** menu in the sidebar has **Export Markdown** and **Export JSON**; the
account menu (your name at the bottom of the sidebar) has **Import chats**.

#### Export

`GET /crossmodel/chats/:id/export?format=md` (the default) or `?format=json` returns the chat as a file
download (`Content-Disposition: attachment`). Only the chat's **owner** can export it: a chat that does
not exist or that you have no access to is `404`, and a chat you can read through a shared folder but do
not own is `403`.

- **Markdown**: the title, created / updated / exported times, then one `## User` or `## Assistant`
  section per message with its time. Message text is copied as written, so code blocks survive.
- **JSON**: the versioned Digby chat document below. Digby imports it back (see Import).

```json
{
  "format": "digby-chat",
  "version": 1,
  "exportedAt": "2026-11-19T12:00:00.000Z",
  "chat": {
    "title": "Refactor plan",
    "createdAt": "2026-11-01T09:00:00.000Z",
    "updatedAt": "2026-11-02T09:00:00.000Z",
    "messages": [
      {
        "role": "user",
        "content": "Can you refactor this?",
        "createdAt": "2026-11-01T09:00:01.000Z",
        "attachments": [{ "filename": "diagram.png", "type": "image" }]
      },
      { "role": "assistant", "content": "## Plan\n...", "createdAt": "2026-11-01T09:00:05.000Z" }
    ]
  }
}
```

`role` is `user` or `assistant`; `attachments` (names only) appears only on messages that had files.
The document carries no ids, and it does not include file contents, the chat's instructions or
settings, the agent's work trail, or model details.

#### Import

`POST /crossmodel/chats/import` with a multipart form field `file` (at most 25 MB). The format is
detected from the file's contents:

| Source | File | What is imported |
|--------|------|------------------|
| Digby | a chat `.json` export (one document, or an array of them) | every message |
| ChatGPT | `conversations.json` from a ChatGPT data export (unzip it first) | the conversation as you last saw it: the branch ending at the selected message, without edited-away or regenerated-away branches. Hidden system context, tool calls and their output, and reasoning are skipped. |
| Claude | `conversations.json` from a Claude data export (unzip it first) | each message's text (the `text` field or the `content[]` text blocks). Tool use, tool results and thinking are skipped. |

Each conversation becomes a **new chat owned by you**, filed the way a new chat is. Ids in the file are
ignored and nothing in it can add to an existing chat. Message times are kept when the file has them.
Attachments, images and tool output are not imported; a short note such as
`[attachment not imported: photo.png]` marks where they were.

Limits: 500 conversations per file (a larger file is refused, never half-imported), the first 2,000
messages of each conversation (the response reports any it dropped), 50,000 messages per file, and
100,000 characters per message.

Response `201`:

```json
{
  "success": true,
  "data": {
    "format": "chatgpt",
    "imported": 2,
    "skipped": 0,
    "messageCount": 37,
    "chats": [{ "id": "…", "title": "Trip planning", "messageCount": 21, "truncatedMessages": 0 }]
  }
}
```

`skipped` counts conversations that were malformed or had no messages to import. Errors: `400` (no
file, not JSON, a format Digby does not recognize, nothing to import, or over a limit), `413` (file over
25 MB), `403` (child accounts), `409` (another import of yours is still running).

### Saved prompts

Your personal prompt library: the prompts the chat composer offers when you type `/` at the start of a
message (in the app: **Account → Prompts**). Every route works on the caller's own prompts only; another
user's prompt id is `404`, exactly like one that does not exist. Child accounts get `403`.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/crossmodel/prompts` | Required (not child accounts) | List your saved prompts, alphabetical by command |
| POST | `/crossmodel/prompts` | Required (not child accounts) | Save a new prompt |
| GET | `/crossmodel/prompts/:id` | Required (not child accounts) | Get one of your prompts |
| PATCH | `/crossmodel/prompts/:id` | Required (not child accounts) | Edit or rename a prompt (any of `name`, `command`, `body`) |
| DELETE | `/crossmodel/prompts/:id` | Required (not child accounts) | Delete a prompt |

```json
{ "name": "Daily standup", "command": "standup", "body": "Summarize yesterday for {{team}} in three bullets." }
```

- `name`: 1–80 characters, one line.
- `command`: the slash command without the `/`, matching `^[a-z0-9][a-z0-9-]{0,31}$`. A leading `/` and
  uppercase letters are accepted and normalized (`"/Standup"` is saved as `standup`). Unique per user.
- `body`: up to 20,000 characters, not blank, kept exactly as written. `{{placeholder}}` spans are filled
  in by the composer when the prompt is used; the server stores them as plain text.

`GET /crossmodel/prompts` returns `{ "success": true, "data": { "prompts": [ … ], "limit": 200 } }`, each
prompt as `{ id, name, command, body, createdAt, updatedAt }`. `POST` answers `201` with the saved prompt,
`PATCH` `200` with the updated one, `DELETE` `200` with `{ "deleted": true }`.

Errors: `400` (a field out of bounds, an empty `PATCH`, or the limit of 200 prompts per user reached),
`404` (not found or not yours), `409` (you already have a prompt with that command).

### Skills

Your own SKILL.md skills (in the app: **Account → Skills**). The agent sees each skill's name and
description in a bounded index and loads the instructions on demand, in chats and coding sessions; in a
coding session the repository's `.digby/skills/*/SKILL.md` and `.claude/skills/*/SKILL.md` are offered
too, and a repository skill wins over one of yours with the same name. Every route works on the
caller's own skills only; another user's skill id is `404`, exactly like one that does not exist.
Child accounts get `403`.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/crossmodel/skills` | Required (not child accounts) | List your skills (name and description, no instructions), alphabetical |
| POST | `/crossmodel/skills` | Required (not child accounts) | Add a skill |
| POST | `/crossmodel/skills/import` | Required (not child accounts) | Add a skill from the text of a `SKILL.md` file |
| GET | `/crossmodel/skills/:id` | Required (not child accounts) | Get one of your skills, with its instructions |
| PATCH | `/crossmodel/skills/:id` | Required (not child accounts) | Edit or rename a skill (any of `name`, `description`, `body`) |
| DELETE | `/crossmodel/skills/:id` | Required (not child accounts) | Delete a skill |

```json
{ "name": "release-notes", "description": "Write release notes from merged PRs, grouped by area.", "body": "# Steps\n1. …" }
```

- `name`: matches `^[a-z0-9][a-z0-9-]{0,63}$` (surrounding spaces are trimmed and letters lowercased). Unique
  per user.
- `description`: 1–1,024 characters, one line.
- `body`: the Markdown instructions, up to 64 KB (UTF-8 bytes), not blank, kept exactly as written.

`POST /crossmodel/skills/import` takes `{ "content": "<the SKILL.md text>", "name"?: "<override>" }`. The
file (at most 64 KB) must start with a YAML front-matter block holding `name` and `description`;
`when_to_use` / `triggers` are folded into the description, and any other key (such as `allowed-tools`) is
ignored and listed back as `ignoredKeys`. An invalid file is `400` with the reason.

`GET /crossmodel/skills` returns `{ "success": true, "data": { "skills": [ … ], "limit": 50 } }`. `POST`
answers `201` with the saved skill, `PATCH` `200` with the updated one, `DELETE` `200` with
`{ "deleted": true }`.

Errors: `400` (a field out of bounds, an invalid `SKILL.md`, an empty `PATCH`, or the limit of 50 skills
per user reached), `404` (not found or not yours), `409` (you already have a skill with that name, or you
installed a registry skill with that name), `422` (the scan found a problem that blocks the save).

Every save (create, edit, import) is **scanned** for credentials and for instructions that turn the agent
against its owner. A blocking finding is `422` with
`{ "error", "code": "SKILL_SCAN_BLOCKED", "needsOverride": false, "scan": { "verdict", "counts", "findings": [ … ] } }`
and nothing is saved; warnings save, and the saved skill carries `scan`. Each finding has a `rule`, a
`category`, a `severity` (`block` or `warn`), the `field` and `line`, and a masked `excerpt` — a credential's
value is never sent back. `GET /crossmodel/skills` adds each skill's `scan` (verdict and counts).

### Skill registry and suggested skills

The signed skill registry (in the app: **Account → Skills → Registry**) and the skills Digby proposed
from your chats (**Account → Skills → Suggested**). Installs and suggestions are the caller's own;
another user's suggestion is `404`. Child accounts get `403` on every route.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/crossmodel/skill-registry` | Required (not child accounts) | Browse the registry, with your installs, their state and update notices |
| GET | `/crossmodel/skill-registry/:id` | Required (not child accounts) | One registry skill: versions, signature status, scan and instructions |
| POST | `/crossmodel/skill-registry/:id/install` | Required (not child accounts) | Install (the latest verified version, or `{ "versionId" }`), pinned to that version |
| PATCH | `/crossmodel/skill-registry/:id/install` | Required (not child accounts) | Move your pin (default: the latest verified version) |
| DELETE | `/crossmodel/skill-registry/:id/install` | Required (not child accounts) | Uninstall |
| GET | `/crossmodel/skill-suggestions` | Required (not child accounts) | Pending suggestions, plus the recently reviewed |
| GET | `/crossmodel/skill-suggestions/:id` | Required (not child accounts) | One suggestion, with its instructions, source chat and scan |
| PATCH | `/crossmodel/skill-suggestions/:id` | Required (not child accounts) | Edit a pending suggestion (`name`, `description`, `body`) |
| POST | `/crossmodel/skill-suggestions/:id/accept` | Required (not child accounts) | Accept (optionally edited): it becomes one of your skills |
| POST | `/crossmodel/skill-suggestions/:id/reject` | Required (not child accounts) | Reject |
| DELETE | `/crossmodel/skill-suggestions/:id` | Required (not child accounts) | Delete |

A registry item carries `latest` (the highest version whose signature verifies and that is not revoked or
blocked) and `installed` (`{ versionId, version, state, updateAvailable }`). `state` is `ok`, `tampered`,
`untrusted_key`, `malformed`, `revoked` or `blocked`; anything but `ok` means the agent refuses to load
that install. Install and update verify the version first (`409` when it does not verify, is revoked, or
you have a personal skill with that name; `400` at the limit of 50 installs).

Admin routes (ADMIN only — anyone else gets `403 { "error": "Forbidden: admin access required" }`):

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/crossmodel/admin/skill-registry` | Admin | Publishing status, the trusted keys, every version's signature, scan and installs |
| POST | `/crossmodel/admin/skill-registry/scan` | Admin | Scan a skill without saving it |
| POST | `/crossmodel/admin/skill-registry/publish` | Admin | Publish a new signed version |
| POST | `/crossmodel/admin/skill-registry/import` | Admin | Import a signed bundle (`{ "bundle", "dryRun"?, "override"? }`) |
| GET | `/crossmodel/admin/skill-registry/export` | Admin | Download the registry as a signed bundle |
| GET | `/crossmodel/admin/skill-registry/versions/:id` | Admin | One version with its instructions and findings |
| POST | `/crossmodel/admin/skill-registry/versions/:id/revoke` | Admin | Revoke a version (`{ "reason" }`) |

`publish` takes `{ "name", "description", "body" }` or `{ "content": "<SKILL.md>" }`, plus an optional
`"version"` (MAJOR.MINOR.PATCH; it must be higher than the latest) and `"override": { "reason" }`. It is
`409` when no signing key is configured (the message says how to set one), `422` with
`"code": "SKILL_SCAN_BLOCKED"` for a blocking finding, and `422` with `"code": "SKILL_SCAN_NEEDS_OVERRIDE"`
when the scan only warned and no override reason was given. `import` answers per entry (`imported`,
`ready` on a dry run, `present`, or `refused` with the reason) and is `409` when no trusted key is
configured. The bundle format is in [SELF_HOST.md](SELF_HOST.md#skill-registry-optional).

### Assistants

Assistants bundle standing instructions, up to 4 conversation starters, knowledge (references to the
owner's own knowledge-base documents), an optional narrowing of the tool groups and, for admins only, a
model (in the app: **Assistants** in the sidebar; see [ASSISTANTS.md](ASSISTANTS.md)). Every route is
scoped to the assistants the caller may see (owner, a user or group share, the workspace gallery, or an
admin); one the caller may not see is `404`, exactly like one that does not exist. Child accounts may only
list, read and start a chat with assistants their parent or an admin shared with them (`403` elsewhere).

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/crossmodel/assistants` | Required | Your assistants (`mine`) and the ones shared with you (`shared`) |
| GET | `/crossmodel/assistants/gallery` | Required (not child accounts) | The workspace gallery: `q`, `offset`, `limit` (≤ 48) |
| GET | `/crossmodel/assistants/meta` | Required (not child accounts) | Builder data: limits, tool groups, your documents and workspaces; `models` for admins only |
| GET | `/crossmodel/assistants/groups` | Required (not child accounts) | The groups you can share with |
| POST | `/crossmodel/assistants` | Required (not child accounts) | Create an assistant |
| GET | `/crossmodel/assistants/:id` | Required | Get one assistant |
| PATCH | `/crossmodel/assistants/:id` | Required (not child accounts) | Edit (owner or admin; knowledge is owner-only) |
| DELETE | `/crossmodel/assistants/:id` | Required (not child accounts) | Delete (owner or admin); its chats continue as normal chats |
| POST | `/crossmodel/assistants/:id/duplicate` | Required (not child accounts) | Copy into your own assistants (private, no model, no borrowed knowledge) |
| GET | `/crossmodel/assistants/:id/shares` | Required (not child accounts) | List shares (owner or admin) |
| POST | `/crossmodel/assistants/:id/shares` | Required (not child accounts) | Share: `{ "email" }` or `{ "groupId" }` |
| DELETE | `/crossmodel/assistants/:id/shares/:shareId` | Required (not child accounts) | Stop sharing |
| POST | `/crossmodel/assistants/:id/chats` | Required | Start a chat with the assistant |

```json
{ "name": "Brand writer", "emoji": "✍️", "description": "Writes in our voice", "instructions": "Use British spelling.",
  "starters": ["Draft a launch post"], "knowledgeDocumentIds": ["<document id>"], "toolGroups": ["web", "memory"], "visibility": "shared" }
```

- `name` 1–80 characters (one line), `description` ≤ 300, `instructions` ≤ 8,000, `starters` ≤ 4 (each
  ≤ 200), `knowledgeDocumentIds` ≤ 20 of your own documents, `visibility` `private` | `shared` | `org`.
- `toolGroups`: `null` (the default tool set) or a list of group ids that NARROWS the chat's tools; it can
  never add a tool.
- `model`: admins only (`403` for anyone else). It is absent from every response a non-admin receives.

Errors: `400` (a field out of bounds, a document that is not yours, a model the instance does not allow,
or the limit of 50 assistants per user reached), `403` (not allowed to change it, or a non-admin `model`),
`404` (not found or not visible to you).

---

### Projects

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/crossmodel/projects` | Required | Create project |
| GET | `/crossmodel/projects` | Required | List user's projects |
| GET | `/crossmodel/projects/:id` | Member | Get project + chats + docs |
| PUT | `/crossmodel/projects/:id` | Owner | Update name/description/systemPrompt |
| DELETE | `/crossmodel/projects/:id` | Owner | Delete project |
| POST | `/crossmodel/projects/:id/members` | Admin | Add member |
| DELETE | `/crossmodel/projects/:id/members/:memberId` | Admin | Remove member |

#### Create Project Request
```json
{
  "name": "My Project",
  "description": "What this project is about",
  "systemPrompt": "Custom instructions for all chats in this project",
  "emoji": "🚀",
  "color": "violet"
}
```

---

### Documents (RAG Knowledge Base)

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/crossmodel/projects/:id/documents` | Required | Upload file to project (multipart) |
| POST | `/crossmodel/projects/:id/documents/url` | Required | Ingest URL into project knowledge base |
| GET | `/crossmodel/documents/:docId/status` | Required | Get document status (for polling) |
| DELETE | `/crossmodel/documents/:docId` | Required | Delete document + chunks |

#### File Upload
- `Content-Type: multipart/form-data`
- Field: `file` (PDF, DOCX, TXT, XLSX, PNG, JPG, GIF, WEBP)
- The target project is the `:id` path parameter

---

### Canvas

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/crossmodel/canvases` | Required | List all canvases for the user |
| GET | `/crossmodel/chats/:id/canvases` | Required | List canvases for chat |
| POST | `/crossmodel/chats/:id/canvases` | Required | Create canvas in chat |
| GET | `/crossmodel/canvases/:id` | Required | Get canvas document |
| PUT | `/crossmodel/canvases/:id` | Required | Update canvas content |
| DELETE | `/crossmodel/canvases/:id` | Required | Delete canvas |
| GET | `/crossmodel/canvases/:id/share` | Required | Get canvas share status |
| POST | `/crossmodel/canvases/:id/share` | Required | Share canvas |
| DELETE | `/crossmodel/canvases/:id/share` | Required | Revoke canvas share |

Canvas types: `document`, `code`, `html`, `mermaid`, `table`

---

### Generated files

Files Digby makes for you in a chat — documents, spreadsheets, slide decks,
images and videos — are saved to your Files page and to the chat's Files panel,
and appear in the answer as a download card.

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/crossmodel/generated-files` | Required | List your generated files (metadata only; `?chatId=` filters to one chat) |
| GET | `/crossmodel/generated-files/:id/download` | Required | Download the file |
| GET | `/crossmodel/generated-files/:id/inline` | Required | Image / video bytes inline (415 for anything else) |
| GET | `/crossmodel/generated-files/:id/preview-text` | Required | The file's text for the in-app preview: a deck slide by slide with its speaker notes, Word and Excel files read back from the file, text formats as saved (415 for images and videos) |
| DELETE | `/crossmodel/generated-files/:id` | Required | Delete a generated file |

**Formats:** `txt`, `md`, `csv`, `json`, `xlsx`, `docx`, `pdf` and `pptx`.

#### Slide decks (.pptx)

Ask for slides, a deck, a presentation or a pitch and Digby outlines the
storyline first, then builds a standard PowerPoint file (`.pptx`, Office Open
XML) for any presentation app that opens PowerPoint files.

- **Layouts:** title, bullets, two-column, image, quote, section and table.
  Slides use real slide layouts and placeholders, so the deck stays editable.
- **Speaker notes** on any slide — the talk track lives there, not on the slide.
- **Look:** 16:9, a clean brand-neutral theme (`light` by default, or `dark`,
  `ocean`, `forest`), readable type and consistent margins.
- **Images** come only from files already in Digby — an image Digby generated
  or one you uploaded (PNG or JPEG, up to 5 MB each, 20 per deck). Digby never
  downloads an image from a web address to put it in a deck.
- **Limits:** up to 60 slides, 12 bullets a slide, tables up to 8 columns × 15
  rows. A request over a limit is turned down with the reason, never silently cut.
- **Preview:** the Files panel's Preview shows the deck slide by slide with its
  speaker notes — read back from the file itself.
- **Private by design:** the deck is built entirely on your Digby server — no
  outside service sees its contents, and it works on an air-gapped install.

To change a deck, ask for the change; Digby rebuilds it in place (same file,
same link).

---

### Sharing

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| POST | `/crossmodel/chats/:id/share` | Required | Create/get share link |
| DELETE | `/crossmodel/chats/:id/share` | Required | Revoke share link |
| GET | `/crossmodel/shared/chat/:token` | Public | Get shared chat (read-only) |
| GET | `/crossmodel/shared/project/:token` | Public | Get shared project (read-only) |

---

### Memory & Profile

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/crossmodel/memory` | Required | Get user memory facts |
| PUT | `/crossmodel/memory` | Required | Update memory fact |
| DELETE | `/crossmodel/memory` | Required | Clear all memory |
| GET | `/crossmodel/profile/stream` | Optional | SSE: profile interview stream |
| GET | `/crossmodel/preferences` | Required | Get model set preference |
| PUT | `/crossmodel/preferences` | Required | Update model set preference |

---

## Admin Endpoints

### Users (Admin only)
| Method | Path | Description |
|--------|------|-------------|
| GET | `/users` | List all users |
| POST | `/users` | Create user |
| GET | `/users/:id` | Get user |
| PUT | `/users/:id` | Update user |
| DELETE | `/users/:id` | Soft-delete user |

### Worker roles (Admin only)
The coding agent's delegated worker roles (ENG-8). Built-ins ship in the code; an admin can override one
or add a custom role. A definition is validated by the same schema as the built-ins and can never exceed
the worker ceiling (no publishing, no delegation, camera-only device access, connector reads only); a
refused definition is a 400 that lists every reason. See docs/DIGBY_CODE.md, "Worker roles".

| Method | Path | Description |
|--------|------|-------------|
| GET | `/crossmodel/admin/coding-roles` | Effective roles (built-in / override / custom), the shipped definitions, the tool catalog and the ceiling |
| PUT | `/crossmodel/admin/coding-roles/:name` | Save a full role definition: override a built-in or create a custom role |
| DELETE | `/crossmodel/admin/coding-roles/:name` | Restore that built-in, or delete that custom role |
| POST | `/crossmodel/admin/coding-roles/restore-builtins` | Drop every built-in override in one step (custom roles stay) |

### Instance plugins (Admin only)
Plugins the instance admin installed in `DIGBY_PLUGINS_DIR` (ENG-9): hooks around tool and model calls,
and declarative tools. A plugin found there starts disabled; enabling it pins the exact files (a later
change stops it until it is enabled again). There is no route that uploads or writes plugin files.
`409` when plugins are off on the server (the variable is unset). See docs/PLUGINS.md.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/crossmodel/admin/plugins` | A fresh scan of the plugin directory: each plugin's status (enabled / disabled / changed / invalid / missing), version, hooks and tools |
| PUT | `/crossmodel/admin/plugins/:name` | Body `{ "enabled": true \| false }`: enable (after loading its hooks once) or disable one plugin |

### Digby Code CLI (`/crossmodel/platform/code`)
User JWT or an agent token with `code:run`; child accounts refused; session routes owner-only. Used by the `digby` CLI ([docs/DIGBY_CODE_CLI.md](DIGBY_CODE_CLI.md)).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/crossmodel/platform/code/status` | The caller, the token's scopes, and the CLI protocol version |
| GET | `/crossmodel/platform/code/folders` | Repo-backed folders a server session can start in |
| GET | `/crossmodel/platform/code/sessions` | The caller's coding sessions; `?local=1` keeps local-checkout ones; each row carries `clientWorkspace` (null for a server session) |
| POST | `/crossmodel/platform/code/sessions` | Start a session: `{ folderId }` (server) or `{ local: { root, name, fingerprint, platform }, permissionMode }` (local checkout) |
| GET | `/crossmodel/platform/code/sessions/:id` | Detail + the last few transcript rows |
| POST | `/crossmodel/platform/code/sessions/:id/run` | `{ message, client? }`: queue a user-anchored run (`client` is required for, and only accepted by, a local session) |
| GET | `/crossmodel/platform/code/sessions/:id/stream` | SSE run stream; `?local=1&clientId=` makes the open stream the client's presence |
| POST | `/crossmodel/platform/code/sessions/:id/stop` | Stop the running run |
| POST | `/crossmodel/platform/code/sessions/:id/ops/:opId` | `{ clientId, ok, result?, error?, code? }`: the client's reply to one workspace op |
| DELETE | `/crossmodel/platform/code/sessions/:id/client?clientId=` | The client is exiting: drop its presence now |
| POST | `/crossmodel/platform/code/approvals/:approvalId` | `{ decision: allow \| always \| deny }` |
| POST | `/crossmodel/platform/code/questions/:questionId` | `{ answer }` |

### Other Modules
| Module | Base Path | Notes |
|--------|-----------|-------|
| Analytics | `/analytics` | Event log + stats |
| Dashboard | `/dashboard` | Stats aggregation |
| AI Chat (legacy) | `/ai-chats` | Single-model chat |

---

## Error Responses

All errors follow this format:

```json
{
  "status": "error",
  "message": "Human-readable error message"
}
```

| Status Code | Meaning |
|-------------|---------|
| 400 | Validation error (Zod) |
| 401 | Missing or invalid JWT |
| 403 | Authenticated but not authorized |
| 404 | Resource not found |
| 429 | Rate limit exceeded |
| 500 | Internal server error |

---

## Health Check

```
GET /health
→ { "status": "ok", "timestamp": "2026-03-05T..." }
```
