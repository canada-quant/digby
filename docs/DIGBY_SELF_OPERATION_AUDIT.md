# Digby self-operation matrix — what Digby can do for itself, from where

Every user-facing capability mapped across the three surfaces through which Digby
(or an external agent acting for the user) can reach it:

- **In-loop** — a tool the model can call inside a chat or coding run.
- **Platform REST** — a route under `/api/digby/platform` usable with a scoped
  agent token (`dgt_…`, see [DIGBY_PLATFORM_API.md](DIGBY_PLATFORM_API.md)).
- **digby-mcp** — an MCP tool that passes the user's token through to that REST
  route ([DIGBY_MCP.md](DIGBY_MCP.md)).

Cell markers:

| Marker | Meaning |
|---|---|
| `yes` / **NEW** | Available on this surface |
| **no** | Deliberately NOT exposed — see [§ Not exposed](#not-exposed--and-why) |
| **gap** | Not yet exposed on this surface — see [§ Open follow-ups](#open-follow-ups) |
| `n/a` | The surface has no meaning for this action |
| `via chat` | Reachable indirectly via `send_chat_message` |

## Summary

Digby exposes 56 MCP tools across chats, folders, notes, schedules, goals/todos,
coding sessions, account overview, saved prompts, skills (read in MCP; scanSkill-governed create/update over REST), approval rules
(tighten-only), and chat capabilities, while deliberately keeping security-sensitive
writes (OAuth connections, token minting, loosening guardrails, letting outside people
reach a chat, memory writes) owner-session-only.

## The table

### Chats and conversations

| Capability | In-loop | Platform REST (scope) | digby-mcp |
|---|---|---|---|
| List / search chats | `yes` list_chats, search_chats | `yes` GET /chats (chats:read) | `yes` list_chats |
| A chat's live status | `yes` get_chat_status | `yes` GET /chats/:id/status (chats:read) | `yes` get_chat_status |
| Read a transcript | `yes` get_chat_messages | `yes` GET /chats/:id/messages (chats:read) | **NEW** get_chat_messages |
| Create a chat / send a message | `yes` create_chat, send_chat_message | `yes` POST /chats, POST /chats/:id/messages (chats:write) | `yes` create_chat, send_chat_message |
| Rename / move / archive / delete a chat | `yes` rename_chat, move_chat, archive_chat, delete_chat (asks) | `yes` PATCH / DELETE /chats/:id (chats:write) | `yes` rename_chat, move_chat, archive_chat, delete_chat |
| A chat's level / lead model | `yes` set_chat_mode | `yes` PATCH /chats/:id {mode} (chats:write) | **no** (§ depth) |
| Standing per-chat instructions | `yes` set_chat_instructions, get_chat_instructions | `yes` PATCH /chats/:id {systemPrompt} (chats:write) | **gap** |
| Export a chat (Markdown / Digby JSON) | `n/a` | **NEW** GET /chats/:id/export (chats:read) | **NEW** export_chat |
| Import chats (Digby / ChatGPT / Claude) | `n/a` | **NEW** POST /chats/import (chats:write) | **NEW** import_chats |
| Regenerate / edit a turn | `n/a` | **no** (§ human turn) | **no** (§ human turn) |
| Branch from a message | `n/a` | **NEW** POST /chats/:id/branch (chats:write) | **NEW** branch_chat |
| Shared chat — who is in it | **NEW** get_account_overview thisChat.people | **NEW** GET /chats/:id/people (chats:read) | **NEW** list_chat_people |
| Shared chat — invite / change role / remove / share settings | **gap** | **no** (§ access) | **no** (§ access) |
| Shared with me — accept / decline / leave | `n/a` | **no** (§ consent) | **no** (§ consent) |
| Public read-only share link | `yes` create_share_link (card, never autonomous), revoke_share_link | **no** (§ posture) | **no** (§ posture) |
| Stop a run | `yes` stop_run | **gap** | **gap** |
| Answer a run's question / decide its permission request | `yes` answer_chat_question, approve_request | **no** (§ human decision) | **no** (§ human decision) |
| Run receipts (what a run really did) | `yes` get_run_receipts | `yes` GET /chats/:id/receipts (chats:read) | **NEW** get_run_receipts |
| A chat's autonomy grant — read | `yes` get_chat_autonomy | `yes` GET /chats/:id/autonomy (chats:read) | **NEW** get_chat_autonomy |
| A chat's autonomy grant — grant / revoke | `yes` set_chat_autonomy (never autonomous) | `yes` PUT /chats/:id/autonomy (JWT only) | **no** (§ guardrails) |
| Event hooks — read | `yes` hook_list | `yes` GET /hooks (chats:read) | **NEW** list_hooks |
| Event hooks — wire / change / unwire | `yes` hook_subscribe, hook_update, hook_unsubscribe | `yes` POST / PATCH / DELETE /hooks (chats:write) | **gap** |

### Folders, knowledge, goals, coding

| Capability | In-loop | Platform REST (scope) | digby-mcp |
|---|---|---|---|
| Folder tree — list / create / edit / move / delete | `yes` list_projects, create_project, update_project, move_folder, delete_project | `yes` /folders (folders:read / write) | `yes` list / create / update / move / delete_folder |
| Archive / restore a folder | `yes` archive_project | `yes` PATCH /folders/:id {archived} (folders:write) | **NEW** archive_folder |
| Project sharing / members | `yes` share_project, add / remove_project_member (cards, never autonomous) | **no** (§ access) | **no** (§ access) |
| Knowledge base documents | `yes` list_knowledge_documents, add_knowledge_url / note / file / gmail, remove_knowledge_document | **gap** | **gap** |
| Goals and todos | `yes` goal_* , todo_* | `yes` /goals, /todos (folders:read / write) | **NEW** list / get / create / update_goal, list / get / create / update_todo |
| Goal premises (the numbers a goal rests on) | `yes` goal_premise_set | `yes` POST /goals/:id/premises (folders:write) | **gap** |
| Coding sessions | `yes` start_coding_session and the coding tools | `yes` POST /chats/:id/code, POST /folders/:id/workspace, /code/* (code:run) | `yes` start_coding_session (the Digby CLI is the client for the rest) |
| Schedules — create / list / cancel | `yes` schedule_message, list_schedules, schedule_get, cancel_schedule | `yes` /schedules (schedules:write) | `yes` create_schedule, list_schedules, cancel_schedule |
| Schedules — pause / resume / edit | `yes` pause_schedule, resume_schedule, update_schedule | `yes` PATCH /schedules/:id (schedules:write) | **NEW** update_schedule |

### Account

| Capability | In-loop | Platform REST (scope) | digby-mcp |
|---|---|---|---|
| Account overview (integrations, devices, counts, quota) | `yes` get_account_overview | **NEW** GET /account (account:read) | **NEW** get_account_overview |
| Memory — read | `yes` list_memory | **NEW** GET /memory (account:read) | **NEW** list_memory |
| Memory — remember / forget / consolidate / rebuild | `yes` remember_fact, forget_fact, consolidate_memory, rebuild_memory (live user turn) | **no** (§ persistence) | **no** (§ persistence) |
| Preferences (defaults for new sessions, language, display name) | `yes` get_preferences, set_preferences | **gap** | **gap** |
| Saved prompts (/commands) | **NEW** save_prompt (+ overview savedPrompts) | **NEW** GET / POST /prompts, GET / PATCH / DELETE /prompts/:id (account:read / write) | **NEW** list / get / create / update / delete_saved_prompt |
| Skills — read and use | `yes` load_skill, read_skill_file (+ the skill index) | **NEW** GET /skills, GET /skills/:id (account:read) | **NEW** list_skills, get_skill |
| Skills — create / edit user skills (`account:write`) | `yes` propose_skill (attended) | `yes` POST / PATCH /skills (`account:write`; `scanSkill` blocks `secret` & bidi/tag hidden Unicode with `422` and warns on other categories, 50-skill cap, best-effort revision ledger, no delete) | **no** (§ instructions — MCP keeps skills read-only) |
| Skills — CLI surface (`code:run`) | `n/a` | `yes` `GET/POST/PATCH /code/skills`, `POST /code/skills/import`, `POST /code/skills/import-url` (server-side URL fetch), `GET /code/skills/suggestions`, `POST /code/skills/suggestions/:id/accept\|reject` (`code:run`, `code-cli.routes.ts`) | **no** (Digby CLI only) |
| Skill library hide, registry install, registry admin (`account:*` / MCP) | **no** (§ instructions) | **no** on `account:*` tokens (§ instructions) | **no** (§ instructions) |
| Approval rules — read | **NEW** get_account_overview approvalRules | **NEW** GET /approval-rules (account:read) | **NEW** list_approval_rules |
| Approval rules — add (tighten only: ask / hand off) | **NEW** add_approval_rule | **NEW** POST /approval-rules (account:write) | **NEW** add_approval_rule |
| Approval rules — loosen / delete | **no** (§ guardrails) | **no** (§ guardrails) | **no** (§ guardrails) |
| Notes — list / read / create / edit / archive | `yes` list_notes, read_note, create_note, edit_note | **NEW** GET / POST /notes, GET / PATCH /notes/:id (notes:read / write) | **NEW** list_notes, get_note, create_note, update_note |
| Notes — delete | **no** (§ reversible) | **no** (§ reversible) | **no** (§ reversible) |
| Notes — revisions, restore, undo, attach to a chat | `n/a` | **gap** | **gap** |
| Canvases | `yes` list / get / create / update / share / revoke / delete_canvas | **gap** | **gap** |
| Files — chat uploads and generated files | `yes` list / read / delete_chat_upload, stage_upload, create_document, delete_document | **gap** | **gap** |
| Spend (what did X cost) | `yes` get_spend | **gap** | **gap** |
| Owner-questions inbox | `yes` flag / list / answer / dismiss_owner_question | **no** (§ owner answers) | **no** (§ owner answers) |
| Pending confirmation cards | `yes` list_pending_confirmations, cancel_confirmation | **no** (§ human decision) | **no** (§ human decision) |

### Integrations, channels, devices

| Capability | In-loop | Platform REST (scope) | digby-mcp |
|---|---|---|---|
| Integration status (Google, GitHub, X, Xero, Plaid, Slack, Asana, Telegram, Microsoft 365) | `yes` get_account_overview | **NEW** GET /account (account:read) | **NEW** get_account_overview |
| Connect / disconnect an integration, Microsoft 365 feature toggles | `yes` telegram_connect_link (the page only) | **no** (§ OAuth) | **no** (§ OAuth) |
| Connector catalogue (templates, automation bridges, user MCP servers) | **gap** | **NEW** GET /connectors (account:read) | **NEW** list_connectors |
| Add / remove a user MCP server or automation bridge | **no** (§ credentials) | **no** (§ credentials) | **no** (§ credentials) |
| Connector actions (gmail_*, outlook_* / teams_* / onedrive_* / sharepoint_*, slack_*, asana_*, github_*, x_* …) | `yes` (writes need an attended turn) | **no** (§ identity) | **no** (§ identity) |
| Inbound channels — setup status (Slack, Discord, email, iMessage) | **NEW** get_account_overview inboundChannels | **NEW** GET /account (account:read) | **NEW** get_account_overview |
| Inbound channels — pairing code, allowlist, unlink | **no** (§ pairing) | **no** (§ pairing) | **no** (§ pairing) |
| Browser push — status | **NEW** get_account_overview browserPush | **NEW** GET /account (account:read) | **NEW** get_account_overview |
| Browser push — subscribe / test / remove a browser | `n/a` | **no** (§ push keys) | **no** (§ push keys) |
| Telegram push to the user | `yes` notify_user | **no** (§ in-loop only) | **no** (§ in-loop only) |
| Email as Digby | `yes` send_email_as_digby | **no** (§ outbound) | **no** (§ outbound) |
| Saved logins (browser private sign-in) | `n/a` (the browser agent types one under consent) | **no** (§ secrets) | **no** (§ secrets) |
| Coding credentials (`$ENVKEY`) | `yes` store_secret (from the owner's own message); names in get_account_overview | **no** (§ secrets) | **no** (§ secrets) |
| Agent tokens (mint / list / revoke) | `n/a` | `yes` /tokens (JWT only) | **no** (§ tokens) |

### Generation and run tools

| Capability | In-loop | Platform REST (scope) | digby-mcp |
|---|---|---|---|
| Images, including multi-reference edits | `yes` generate_image | `via chat` | `via chat` |
| Video | `yes` generate_video (signed-in human turns only) | **no** (§ video) | **no** (§ video) |
| Documents and decks, run_python, web search, browser_task, computer_task | `yes` | `via chat` | `via chat` |

### Instance

| Capability | In-loop | Platform REST (scope) | digby-mcp |
|---|---|---|---|
| Instance setup (Account → Admin → Setup) | **NEW** get_instance_setup | **NEW** GET /setup (account:read) | **NEW** get_instance_setup |
| Telemetry export status (admin — Observability card) | **NEW** get_instance_setup (admin) | **NEW** GET /setup (admin) | **NEW** get_instance_setup (admin) |
| Model seats, decision gate, fleet telemetry, feedback triage, plugins, registry keys (admin) | `yes` (admin-gated tools) | **no** (§ admin) | **no** (§ admin) |

### Chat capabilities — templates, who can reach a chat, inbox watching, team sharing, background

In Digby, everything is a chat ([CHAT_CAPABILITIES.md](CHAT_CAPABILITIES.md)).
Gate in a chat: turning off / pausing works on any run; turning on needs the
owner's live turn; letting other people in is a never-autonomous confirmation card.

| Capability | In-loop | Platform REST (scope) | digby-mcp |
|---|---|---|---|
| A chat's settings — read (template, who can reach it, inbox watch, team, background, the name others see) | **NEW** get_chat_capabilities | **NEW** GET /chats/:id/capabilities (chats:read) | **NEW** get_chat_capabilities |
| Save a chat as a template | **NEW** set_chat_capability template.save (live user turn) | **NEW** POST /chats/:id/capabilities (chats:write) | **NEW** set_chat_capability |
| Share a template (a person, the workspace gallery) | **NEW** template.share (card, never autonomous) | **no** (§ others in) | **no** (§ others in) |
| List templates / start a chat from one | **gap** | **NEW** GET /templates (chats:read), POST /chats/from-template/:id (chats:write) | **NEW** list_templates, start_chat_from_template |
| Let people reach a chat — connect a Slack / Teams channel, turn meetings on | **NEW** reach.connect (card, never autonomous) | **no** (§ others in) | **no** (§ others in) |
| … disconnect a channel, turn meetings off | **NEW** reach.disconnect (any run) | **NEW** POST /chats/:id/capabilities (chats:write) | **NEW** set_chat_capability |
| Send a chat into a meeting by its link | **NEW** meeting.join (card, never autonomous) | **no** (§ others in) | **no** (§ others in) |
| A meeting's notes and transcript | `yes` the meeting has its own conversation — list_chats / get_chat_messages | `yes` GET /chats/:id/messages (chats:read) | `yes` get_chat_messages |
| Auto-join calendar meetings toggle | `yes` (`reach.connect` `autoJoin`) | **no** (§ others in) | **no** (§ others in) |
| Email / iMessage reaching Digby — status | **NEW** get_chat_capabilities reach.email / imessage | **NEW** GET /chats/:id/capabilities (chats:read) | **NEW** get_chat_capabilities |
| Watch my inbox & calendar — on | **NEW** inbox_watch.enable (live user turn) | **NEW** POST /chats/:id/capabilities (chats:write) | **NEW** set_chat_capability |
| … off | **NEW** inbox_watch.disable (any run) | **NEW** POST /chats/:id/capabilities (chats:write) | **NEW** set_chat_capability |
| Inbox watch findings — the open items, act on / snooze one | **gap** | **gap** | **gap** |
| Share with my team — publish | **NEW** team.publish (card, never autonomous) | **no** (§ others in) | **no** (§ others in) |
| … stop sharing | **NEW** team.unpublish (any run) | **NEW** POST /chats/:id/capabilities (chats:write) | **NEW** set_chat_capability |
| Team members and their roles | **no** (§ access) | **no** (§ access) | **no** (§ access) |
| Team learnings review, team analytics | **gap** | **gap** | **gap** |
| Background — pause | **NEW** background.pause (any run) | **NEW** POST /chats/:id/capabilities (chats:write) | **NEW** set_chat_capability |
| Background — resume | **NEW** background.resume (live user turn) | **NEW** POST /chats/:id/capabilities (chats:write) | **NEW** set_chat_capability |
| The name others see | **NEW** identity.rename (live user turn) | **NEW** POST /chats/:id/capabilities (chats:write) | **NEW** set_chat_capability |
| Chat webhooks (let CI or a monitor wake a chat) | `yes` create_chat_webhook (card unless explicitly granted), get / revoke_chat_webhook | **no** (§ bearer) | **no** (§ bearer) |
| Suggest one of these when it would help | **NEW** the "Offer the next step" chat-settings rows (only what is available here and not on yet; never on machine runs, for guests or kids, or after "stop suggesting") | `n/a` | `n/a` |

Over these 22 rows × 3 surfaces: **NEW** 37, **no** 13, **gap** 10, `yes` 4 (a meeting's conversation is a
chat; chat webhooks in-loop), `n/a` 2.

## Not exposed — and why

- **§ depth** — owner decision: no depth or model picker for users; Auto is the
  default and Dig deeper is the one control. The REST `mode` field predates it.
- **§ human turn** — regenerate and edit re-run a HUMAN turn (they truncate the
  transcript and send as the user). A `dgt_` token is always agent origin
  (`as:"user"` is refused), so it can never re-run a human turn.
- **§ access** — inviting a person, changing their role, or sharing a project
  changes ANOTHER person's access. In-loop these are consequential and never
  autonomous (`share_project`, `add_project_member`); an agent principal outside
  a chat gets no path at all.
- **§ consent** — accepting, declining or leaving a shared chat is the invitee's
  own decision.
- **§ posture** — a public share link changes the account's security posture
  (`NEVER_AUTONOMOUS_TOOLS`).
- **§ human decision** — answering a run's question, deciding a permission
  request and confirming a staged card are what a human is FOR; a machine
  principal deciding them would make every card a formality.
- **§ guardrails** — an agent principal must never loosen its own leash: no
  approval-rule loosening or delete, no autonomy grant (the same rationale as
  `PUT /chats/:id/autonomy` being JWT-only). Tightening is allowed everywhere.
- **§ persistence** — memory writes ride every future turn of every chat; the
  in-loop tools need a live user turn, and a token is never one.
- **§ instructions** — skills are instructions loaded into every run. On the
  REST API, `POST /skills` and `PATCH /skills/:id` accept `account:write` and
  run `scanSkill` (which blocks `secret` findings and bidi/tag hidden Unicode
  with `422`, and surfaces other categories such as `prompt_injection`,
  `safety_bypass`, `exfiltration`, `remote_code`, and `obfuscation` as
  warnings), alongside ownership checks, a best-effort revision ledger, and the
  50-skill cap (no delete here). The separate `code:run` CLI surface
  (`code-cli.routes.ts`) also exposes `/code/skills/*` import and suggestion
  accept/reject endpoints for the Digby CLI. `digby-mcp` keeps skills read-only
  (`list_skills` / `get_skill`), and library hide, registry install, and
  registry admin stay off `account:*` and MCP surfaces.
- **§ reversible** — note delete removes the note and its history; archive is
  the reversible path and is exposed.
- **§ owner answers** — owner answers can carry pasted secrets (the vault
  captures them; machine reads are redacted); answering a question is the
  owner's own decision.
- **§ OAuth** — connecting an app runs in the user's browser; OAuth tokens never
  pass through a model or a token client.
- **§ credentials** — adding an MCP server or bridge needs that server's
  credential (auth header); credentials never pass through the model.
- **§ identity** — connector actions act with the user's OAuth identity on a
  third-party service; a token client should use that provider's own API or MCP
  server, or ask Digby in a chat (`via chat`), where the approval rules apply.
- **§ pairing** — a pairing code is a bearer secret that binds an outside
  identity (a phone number, a Slack user) to the account.
- **§ push keys** — a browser push subscription is an endpoint plus keys; the
  browser alone creates it.
- **§ in-loop only** — `notify_user` is rate-capped per chat and exists so a run
  can reach the user; an outside client already is outside.
- **§ outbound** — email as Digby sends from the instance's own identity to any
  address; a token client would turn it into a relay.
- **§ secrets** — saved logins and coding credential VALUES never leave the
  server (names only, in the overview).
- **§ tokens** — a token must never mint, list or revoke tokens.
- **§ video** — production rule: `generate_video` runs on signed-in HUMAN turns
  only, never a machine run; a token's sends are agent origin, so even
  `send_chat_message` cannot start one.
- **§ admin** — instance-wide settings stay on the admin's own session (JWT, UI)
  and the admin-gated in-loop tools.
- **§ others in** — connecting a Slack / Teams channel, sending a chat into a
  meeting, sharing a chat with a team or a template with a person or the
  gallery gives other people a way to reach the owner's chat. It is the
  owner's decision: in a chat it is consequential and never autonomous (a card no
  autonomy grant, Auto mode or parent→child path skips); on the platform API it
  is the owner's own session only — every `dgt_` token gets
  `403 owner_session_required`. Every token is minted by the owner in
  **Settings → More settings → API & CLI**, and every token call is agent origin,
  so the rule covers every token. Turning any of them OFF works for every caller.
- **§ bearer** — a chat webhook token is a bearer credential that wakes the chat
  as its owner; minting one stays in a chat (a card, or an explicit grant naming
  it) or the app, and a token must never mint bearers (the § tokens rule).

## Open follow-ups

Left open on purpose in this lane (each is a product or security decision, not
plumbing):

- **Standing instructions over MCP** — and a flagged inconsistency: `PATCH
  /platform/chats/:id {systemPrompt}` already accepts a `dgt_` token, while the
  in-loop `set_chat_instructions` needs a live user turn (a persistence
  primitive). Decide which rule wins before adding an MCP tool.
- **Shared-chat invites in-loop** — a consequential, never-autonomous card tool
  (`invite_to_chat`), the `share_project` shape.
- **Stop a run** — a platform route (`POST /platform/chats/:id/stop`) and its
  MCP twin; today a token client can stop only a CLI coding run (`/code/*`).
- **Hook wiring over MCP** — subscribe / update / unsubscribe wire autonomous
  wakes; the REST routes exist.
- **Goal premises over MCP** — the REST route exists.
- **Knowledge base, canvases, files, spend, preferences over REST / MCP** —
  reads first (knowledge ingestion costs web searches and is rate-capped
  in-loop; files are binary).
- **Note revisions / restore / undo / attach over REST / MCP.**
- **The connector catalogue in-loop** — today the run reads its own tool list
  and the `[YOUR INTEGRATION STATUS]` block.
- **Chat capabilities:** listing templates / starting a chat from one
  in-loop (users pick one in New chat; REST and MCP expose it); advanced
  per-meeting settings (summary email, audio fallback); inbox-watch
  finding actions (act / snooze); team learnings review and analytics.

## Security invariants

- **Scopes** are enforced by `requireScope` before any service; a JWT passes
  every scope (full access to its own account), a token only its minted set.
- **Child accounts** (Digby Kids) are refused on every self-operation route
  (`rejectChild`) and in-loop write.
- **Live user turn:** `save_prompt` and `add_approval_rule` refuse machine-triggered
  runs.
- **Owner-only** stays in the services: export and branch are owner-only,
  prompts / notes / rules are scoped by user id, a stranger's id is a `404`.
- **Provenance:** a token's note is created as Digby's and its content edit is
  an `assistant` revision the user can undo; every mutation writes an
  `Activity` row naming the caller type (`via: agent_token | jwt`).
- **Minimal view:** a non-admin's export omits internal machinery, and
  chat-capability tool calls render as one clean "Chat settings" line without
  leaking emails, channels, or template names.
