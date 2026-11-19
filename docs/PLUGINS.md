# Plugins

Plugins let an instance admin add behaviour to Digby's agent without editing its source: run code
before and after every tool call and model call, and offer extra tools. They are installed on the
server by the admin, are off until the admin enables them one by one, and can never loosen a guard.

- [Trust model](#trust-model)
- [Turning plugins on](#turning-plugins-on)
- [The package format](#the-package-format)
- [Hook points](#hook-points)
- [Order, timeouts and failures](#order-timeouts-and-failures)
- [What a hook cannot do](#what-a-hook-cannot-do)
- [Plugin tools](#plugin-tools)
- [The reference plugin: audit-log](#the-reference-plugin-audit-log)
- [Admin screen and API](#admin-screen-and-api)
- [Limits](#limits)

## Trust model

Digby has one kind of plugin: an **instance plugin**.

- **Who installs it:** the instance admin, by copying a folder into the server's plugin directory
  (`DIGBY_PLUGINS_DIR`). In the self-host stack that is `./plugins` next to the compose file, mounted
  read-only into the backend and worker containers at `/app/plugins`.
- **Where it can never come from:** a user upload, a chat, a repository, a skill or any API. There is
  no route that writes plugin files. Repository skills (`.digby/skills`) are text only and are not plugins.
- **Off until enabled:** a plugin found in the directory starts **disabled**. An admin enables it in
  Account → Admin → Settings → Plugins.
- **Pinned files:** enabling a plugin records a SHA-256 digest of every file in its folder. If any file
  changes later, the plugin stops running and shows **Changed since enabled** until an admin enables
  it again. Its hook modules are compiled from exactly the bytes that were hashed.
- **What runs in-process:** only hook modules (`.js` / `.cjs`) from the admin's plugin directory. They
  run inside the Digby backend with the backend's permissions, so treat a plugin like any other code
  you deploy: read it before you enable it. Symlinks, `..` paths and world-writable files are refused.
- **What never runs:** plugin *tools* are declarative (a text template, or a call to an MCP-style HTTP
  endpoint). Digby never executes JavaScript for a tool.

## Turning plugins on

1. Set `DIGBY_PLUGINS_DIR` to an absolute path on the server. In the self-host stack, add this to `.env`
   and recreate the stack:

   ```
   DIGBY_PLUGINS_DIR=/app/plugins
   ```

   Unset (the default) means plugins are off: Digby reads no directory, and runs are exactly what they
   were without plugin support.
2. Copy each plugin folder into the directory (`./plugins/<name>/digby-plugin.json`, …). The folder's
   name must equal the plugin's `name`.
3. Open Account → Admin → Settings → Plugins, check what the plugin declares (hooks, tools), and turn it
   on. New runs pick the change up within 30 seconds.

## The package format

A plugin is a folder with a `digby-plugin.json` manifest and, if it has hooks, the JavaScript modules
they point to:

```
plugins/
  audit-log/
    digby-plugin.json
    hooks.js
```

```json
{
  "manifestVersion": 1,
  "name": "audit-log",
  "version": "1.0.0",
  "description": "Writes one JSON line per tool call to the backend log.",
  "hooks": [
    { "point": "afterToolCall", "module": "hooks.js", "export": "afterToolCall", "timeoutMs": 500 }
  ],
  "tools": []
}
```

| Field | Rules |
|-------|-------|
| `manifestVersion` | Optional; `1`. |
| `name` | 2–32 chars: a lowercase letter, then lowercase letters, digits or `-`. Must equal the folder name. |
| `version` | Semver, e.g. `1.2.0`. |
| `description` | 1–500 chars, shown to the admin. |
| `hooks[]` | Up to 8. Each: `point` (one of the four below), `module` (a `.js` / `.cjs` path inside the folder, no `..`), `export` (the function's name), optional `timeoutMs` (50–10,000; default 2,000), `order` (0–1,000; default 100) and `required` (only on `beforeToolCall`). |
| `tools[]` | Up to 16. See [Plugin tools](#plugin-tools). |

The manifest is validated strictly: an unknown key, a duplicate hook or tool, a `required` flag on a
point other than `beforeToolCall`, or a plugin with neither hooks nor tools is refused with the reason,
and the admin screen shows it as **Invalid**.

## Hook points

A hook module is plain CommonJS that exports functions. Each function may be `async`.

```js
exports.beforeToolCall = (ctx, call) => { /* … */ };
exports.afterToolCall = (ctx, call, result) => { /* … */ };
exports.beforeModelCall = (ctx, request) => { /* … */ };
exports.afterModelCall = (ctx, response) => { /* … */ };
```

| Point | Receives | May return |
|-------|----------|------------|
| `beforeToolCall` | `call` = `{ id, name, args }` | `{ allow: true }` or nothing (no objection), `{ deny: true, reason }` (the call does not run; the model is told why), or `{ rewriteArgs: {…} }` (replace the arguments). |
| `afterToolCall` | `call`, and `result`: the text the model is about to read | A string to replace what the model reads, or nothing to leave it unchanged. |
| `beforeModelCall` | `request` = `{ model, step, messageCount, toolNames }` | `{ systemNotes: ["…"] }`: up to 3 notes, each up to 2,000 chars, added as system messages to this one request. |
| `afterModelCall` | `response` = `{ model, step, finishReason, content, toolCalls: [{ id, name }] }` | Ignored. Observe only. |

Every hook also gets `ctx`: `plugin`, `runId`, `sessionId`, `userId`, `kind` (`coding` or `chat`),
`role` (`orchestrator`, or the worker's role such as `explorer`), `model`, `permissionMode`,
`machineTriggered`, `step`, and `log(level, message)`, which writes one line to the backend log
prefixed with the plugin's name. `ctx`, `call.args`, `request` and `response` are deep-frozen copies:
a hook cannot change the run's state by mutating them.

Hooks apply to every run of the agent loop: chat and Digby Code, the lead and every worker, signed-in
users and guests. `call.name` is Digby's internal tool name (`write_file`, `mcp_linear_create_issue`,
`plugin_audit_lookup`, …). The harness's own control tools (`finish_run`, `list_tool_groups`,
`load_tools`, `load_tool_group`, the frontier council) are not passed to tool hooks. The model hooks
wrap the agent loop's own turns; internal harness model calls (compaction summaries, judges, the turn
planner) are not hooked.

## Order, timeouts and failures

- **Order.** Hooks of one point run one at a time, sorted by `order` (lowest first), then plugin name,
  then their position in the manifest. In `beforeToolCall` the first `deny` stops the chain, and a
  rewrite is what the next hook sees. `afterToolCall` passes the result through every hook in turn.
- **When.** `beforeToolCall` runs for all of a turn's tool calls before any of them starts (including
  read-only calls that run in parallel). `afterToolCall` runs as each result is handed to the model.
- **Timeouts.** Each call to a hook is limited to its `timeoutMs` (default 2 s, at most 10 s).
- **Failures are isolated.** A hook that throws, times out or returns something other than the shapes
  above is logged and skipped: the run continues as if that hook were not installed (fail-open).
- **Required checks fail closed.** A `beforeToolCall` hook with `"required": true` is a check no tool may
  skip: if it throws, times out or returns a malformed answer, the call is **denied**. And if a plugin
  that was enabled with a required check can no longer load (its files changed, its folder is gone,
  its module fails to load), every tool call is denied until an admin re-enables or disables it.
- **The event loop.** A timeout cannot stop code that never yields (a synchronous infinite loop blocks
  the backend). That is one reason hook code only comes from the admin's directory: keep hooks small,
  fast and asynchronous for any I/O.

## What a hook cannot do

The guards stay authoritative. A hook can only add restriction or transform input that the guards then
judge; it can never grant anything.

- **No approval.** There is no "approve" answer. `{ allow: true }` means "no objection": the call still
  goes through the pre-flight checks, the session's permission mode (Plan / Ask / Auto), the human
  approval prompt, the URL and egress fences and the confirmation protocol for consequential actions.
  An answer with any other key (for example `{ allow: true, approve: true }`) is malformed and ignored,
  or denied when the hook is required.
- **Rewrites are judged, not trusted.** `rewriteArgs` is checked against the tool's own argument schema;
  a rewrite the schema refuses denies the call (Digby never falls back to the original arguments, which
  would undo what the hook asked for). A valid rewrite then goes through every guard, so the person
  approving a call sees, and approves, exactly what will run. The model is told its call was adjusted.
- **No routing changes.** `beforeModelCall` can add notes to one request. It never sees or changes the
  model, the seat, the endpoint or the tool list, so the sovereign profile, ghost mode and the model
  routing are out of reach. Notes are not saved in the transcript.
- **No forged evidence.** `afterToolCall` changes only the text the model reads. Receipts, the read
  cache, the finish-run checks, the evidence ledger and the evidence guard all keep the tool's real
  result. The transcript card shows the real result too.
- **No state.** Hooks receive frozen copies; they cannot reach into the run.

## Plugin tools

A plugin can offer tools to the model, named `plugin_<plugin>_<tool>` (the plugin name without `-`,
up to 12 characters). They go to the lead of a signed-in run (not to workers, not to guests, and not
to Digby Kids accounts; the instance's hooks still apply to those runs), and sit in the `plugins` tool
group, which a run that has them starts with in view.

```json
"tools": [
  {
    "kind": "prompt",
    "name": "release_checklist",
    "description": "The steps for shipping a release of this product.",
    "inputSchema": { "type": "object", "properties": { "version": { "type": "string" } }, "required": ["version"] },
    "template": "Release {{version}}: tag it, write the notes, announce it in #releases."
  },
  {
    "kind": "mcp",
    "name": "find_ticket",
    "description": "Look up a support ticket by id.",
    "readOnly": true,
    "inputSchema": { "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"] },
    "endpoint": { "url": "https://tickets.example.com/mcp", "tool": "tickets.find", "headers": { "Authorization": "Bearer …" } }
  }
]
```

- **`prompt` tools** return their `template` with `{{name}}` replaced by the call's arguments (each up
  to 4,000 chars; unknown placeholders become empty). They change nothing and are always read-only.
- **`mcp` tools** call one tool on an MCP-style HTTP endpoint (Streamable HTTP or SSE) with the same
  client as a user-added MCP server, so the same fence applies: https only and public hosts only,
  unless the instance sets `USER_MCP_ALLOW_HTTP=1` / `USER_MCP_ALLOW_PRIVATE_HOSTS=1`. `endpoint.tool`
  is the tool's name on the endpoint (default: the plugin tool's `name`); optional `transport`
  (`auto`, `streamable_http`, `sse`) and `timeoutMs` (1–120 s, default 60 s).
- **Data-changing tools.** `readOnly` defaults to `false`. A tool that changes data follows the
  session's permission mode, exactly like a data-changing MCP tool: Plan mode blocks it, Ask mode asks
  the person, Auto runs it. An unattended run (a schedule, a wake) is offered only read-only plugin tools.
- **Headers** are sent as written and are never returned by the admin API or shown in a tool result
  or error. Keep the plugin directory readable by the server only if a manifest holds a token.

## The reference plugin: audit-log

`plugins/examples/audit-log` in the repository is a complete plugin: one `afterToolCall` hook that logs
one JSON line per tool call (tool, run, step, role, the argument *names* and the result size; never
argument values) and returns nothing, so nothing the model sees changes.

```
cp -r plugins/examples/audit-log ./plugins/      # next to the self-host compose file
# set DIGBY_PLUGINS_DIR=/app/plugins, recreate, then enable "audit-log" in Admin → Settings → Plugins
```

Its log lines look like:

```
[plugin audit-log] {"event":"tool_call","plugin":"audit-log","runId":"…","sessionId":"…","kind":"coding","role":"orchestrator","step":2,"tool":"write_file","argNames":["content","path"],"resultChars":41}
```

## Admin screen and API

Account → Admin → Settings → Plugins lists every plugin in the directory with its version, status,
hooks and tools, and a switch to enable or disable it. Statuses:

| Status | Meaning |
|--------|---------|
| Enabled | Running on new runs. |
| Disabled | Found, valid, not running. |
| Changed since enabled | A file changed after it was enabled. Not running; enable it again to pin the new files. |
| Invalid | The manifest or folder is refused; the reasons are listed. |
| Missing | Enabled, but its folder is gone. Disable it to clear the entry. |

The same is available to admins over the API (both routes are admin-only, behind sign-in, and refused
for child accounts):

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/crossmodel/admin/plugins` | A fresh scan of the directory and each plugin's status, hooks and tools. |
| PUT | `/api/crossmodel/admin/plugins/:name` | Body `{ "enabled": true }` or `{ "enabled": false }`. `404` unknown plugin, `400` invalid or failing to load, `409` plugins are off on this server. |

The enable list is stored in the instance context store (no database migration).

## Limits

| Limit | Value |
|-------|-------|
| Plugins read from the directory | 32 |
| Files per plugin / total size / folder depth | 64 / 2 MB / 4 |
| Manifest size | 64 KB |
| Hooks / tools per plugin | 8 / 16 |
| Hook timeout | 50 ms – 10 s (default 2 s) |
| `afterToolCall` replacement | 200,000 chars (longer is clipped) |
| `beforeModelCall` notes | 3 per hook, 2,000 chars each |
| Prompt template / tool result | 16,000 / 30,000 chars |
