# Digby Code CLI

`digby` runs Digby Code from your terminal. It streams a coding session as it works, asks you to approve edits and commands inline, and can work on a **local checkout**: the files and the shell on your own machine instead of a repository imported to the server.

The agent itself (the model, the plan, the memory, the guards) always runs on your Digby server. In local mode, only the **workspace operations** come to your machine: run a command, read, write or list a file, glob, grep, and a small set of git commands. The CLI runs each one inside your checkout and sends the result back.

- Package: `@digby/cli` (`packages/digby-cli` in this repo). Node 20 or newer, no runtime dependencies.
- Server API: `/api/digby/platform/code/*` (see [Platform API](DIGBY_PLATFORM_API.md#digby-code-cli)).

## Install

Every Digby instance serves a one-line POSIX installer script pre-configured with its own URL:

```bash
curl -fsSL https://your-digby.example.com/api/digby/coding/cli/install.sh | sh
```

Once published to npm, you can also install globally:

```bash
npm install -g @digby/cli
digby --version
```

From a checkout of this repository (TypeScript and `@types/node` are the only dev tools; the backend's `node_modules` has both):

```bash
cd packages/digby-cli
npm run build        # tsc → dist/
npm link             # puts `digby` on your PATH
```

## Log in

1. In Digby, open **Account → Developer** and create an agent token with the **`code:run`** scope. The section "Use Digby Code from your terminal" has a shortcut that preselects it.
2. Run:

```bash
digby login                       # asks for the instance URL and the token (input hidden)
digby login --url https://digby.example.com --token -   # token from stdin, for scripts
digby status                      # instance, user, token scopes, protocol check
```

The URL and token are saved to `~/.config/digby/config.json` (`$XDG_CONFIG_HOME/digby/` if set, `%APPDATA%\digby\` on Windows). The file is written owner-only (`0600`, its directory `0700`), atomically, and `digby status` warns if its permissions were loosened. `DIGBY_URL` and `DIGBY_TOKEN` override the file, which suits CI and containers. `digby logout` removes the token (revoke it in Account → Developer if it may have leaked).

## Sessions

```bash
digby code --local                       # REPL on the checkout in the current directory
digby code --local ~/src/app "fix the failing test"
digby code --folder <folderId>           # REPL in a repo-backed folder on the server
digby code --once --local "add a CHANGELOG entry"   # one turn, then exit
digby sessions                           # list; local-checkout sessions show "client"
digby sessions resume 3f2a9c1d --local   # continue a session (an 8-character prefix works)
```

In the REPL, type a prompt and press Enter. Assistant text streams as it arrives; each tool call is one line (`> edit_file src/app.ts`), followed by a one-line result (failures marked with `x`). `/session` prints the session, `/exit` quits.

- **Ctrl-C** stops the running turn: the CLI asks the server to stop the run *and* kills every local command still running. Press it again to quit.
- **Approvals.** In Ask mode, every edit and command shows `? Allow run_command: npm test  [y]es / [n]o / [a]lways`. "Always" covers that tool for the rest of the run. Without a terminal (`--once` in a script), requests are denied, not approved. Pick `--mode auto` or `plan` for unattended runs.
- **Questions.** When Digby asks you something, answer with the option number or your own text.

### Output

Colors appear only when the output is a terminal. Set `NO_COLOR` (or pass `--no-color`) to turn them off; `FORCE_COLOR=1` turns them on. `--json` prints one JSON object per run event on stdout (NDJSON), puts human notes on stderr, and ends `--once` with a `turn_result` object. `-v/--verbose` adds progress lines and each local operation.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | the turn completed |
| 1 | the run failed, or a request failed |
| 2 | usage error |
| 3 | not logged in, or the token was rejected or lacks `code:run` |
| 130 | interrupted (Ctrl-C) |

## Local checkout mode

`digby code --local [path]` creates (or resumes) a **client-workspace session**. Before anything runs, the CLI shows what you are agreeing to and waits for **y**:

```
Digby Code — local checkout
  checkout  ~/src/app  (git: main)
  runs as   alice on alice-mbp — edits and commands happen on THIS machine with your permissions
  mode      ask — Digby asks before every edit or command
  policy    deny 22 pattern(s), any other command allowed; 300s per command
Start in ask mode? [y/N]
```

Local sessions default to **Ask** mode. `--mode plan` is read-only, and `--mode auto` lets Digby edit and run commands without asking. `--yes` confirms the prompt above for scripts; it does not approve anything else.

Each checkout gets its own folder in Digby (named "`<dir>` (local)"), so project memory stays per repository. In the browser, these sessions carry a **client** badge.

### Local repo skills & instructions

Local sessions automatically discover repository-level `AGENTS.override.md` / `AGENTS.md` (falling back to `CLAUDE.md`), `.digby/notes/learnings.md`, `.digby/rules/*.md`, and repository `SKILL.md` skills under `.digby/skills/` and `.claude/skills/` directly from your checkout (symlinks and secret paths are refused), alongside your Account → Skills.

### Importing configs from Hermes, Claude Code, Cursor, Codex, or OpenClaw

```bash
digby import ~/.hermes --source hermes            # dry-run preview (all secrets scrubbed locally)
digby import ~/.hermes --source hermes --apply    # upload discovered skills to your Digby account
digby import .                                    # auto-detect .claude / .cursor / .codex / .openclaw / .hermes
```

### What is not available locally

The server-side extras need the server workspace, so they are not offered (and refused by name): push, pull requests, CI checks, `verify`, background processes and dev servers, language-server tools, AST search and rewrite, the semantic code index, rewind checkpoints, `view_image`, and the web / YouTube pipes. Digby commits locally with `git_commit` when you ask, and you push.

## Security model

**Commands run as you.** That is the point of local mode: Digby uses your toolchain, your PATH, and your credentials (git, cloud CLIs, package registries). So Ask mode is the default, and the approval prompt is the real gate. Treat Auto mode on a local checkout like letting a colleague type in your terminal.

What the CLI enforces, on your machine:

- **Confinement to the checkout root.** Every file operation is resolved through the realpath of the checkout root. `..` and absolute paths outside it are refused, and so is any symlink that leads out of it, including a dangling one a write would follow. Writes into the repository's `.git` directory are refused. Command working directories are confined the same way. A command itself can still `cd` anywhere you can: confinement covers file operations, while commands are covered by your approval and policy.
- **An allow / deny policy for commands.** `--deny <pattern>` (repeatable) never runs a matching command. `--allow <pattern>` runs *only* matching commands. Deny wins. Patterns use `*` and `?` over the whole command, or `re:<regex>`. Each command is checked as a whole and segment by segment (split on `&&`, `||`, `;`, `|`). A built-in deny list covers `sudo`, `su`, `rm -rf /` and `~`, force-push, `mkfs`, `dd of=/dev/…`, shutdown, and `curl … | sh`. `--no-default-deny` drops it. Defaults can live in the config file under `"local": { "allow": [], "deny": [], "opTimeoutSec": 300 }`. The policy is a guard rail, not a sandbox.
- **A bounded timeout per operation.** A command is killed (its whole process group) after `--op-timeout` seconds (default 300, max 600). Grep runs in a worker thread that is terminated at its timeout, so a pathological regex cannot wedge the CLI. Command output is capped at 1 MiB per stream (head and tail kept), and file reads at 2 MiB.
- **git is restricted.** It runs without a shell, only as `status`, `diff`, `log`, `show`, `ls-files`, `rev-parse`, `add -A` and `commit -m`. Options such as `--output` and `--ext-diff` are refused.
- **No interactive prompts.** Commands get no stdin, `GIT_TERMINAL_PROMPT=0`, and a `cat` pager, so nothing hangs waiting for input.

What the server enforces:

- **Ops go only to a CLI that opted in.** A local session's runs start only from the CLI with `--local`. Each run carries that CLI's random per-process client id, and every workspace op is addressed to it. A CLI started without `--local` never registers as present, so the server never sends it an op, and the CLI ignores any op not addressed to it. Runs of a local session from anywhere else (the browser, a schedule, a hook, a harness continuation) are refused, and never fall back to a server workspace. A server session refuses a client binding.
- **Nothing runs if the CLI disconnects.** The open stream is the CLI's presence: the server refreshes it every 5 s and allows a 10 s grace after the stream drops, so a quick reconnect keeps the run. When presence lapses, the pending operation fails, no further operation is sent, and the run is stopped. The CLI also kills its own commands when it exits, when you press Ctrl-C, or when it cannot reconnect.
- **The permission mode you approved is the one that runs.** The CLI sends the mode you confirmed. If the session's mode changes later (say, in the browser), the next run is refused until you restart `digby code` and approve the new mode. Plan and Ask apply exactly as in the browser: the permission gate runs on the server **before** an operation is sent, so a denied or plan-blocked edit never reaches your machine.
- **Server credentials never reach your shell.** Your connected GitHub, Google and other tokens are not injected into local commands, and the harness itself never runs its own shell commands on your machine. It only reads `git diff` to measure progress, never touching your index.
- **Auth and ownership.** Every CLI endpoint needs a user session or an agent token with `code:run`, refuses child accounts, and is owner-only per session (another user's session is a 404). An operation's reply is accepted only from the client it was sent to, and only once.

**CLI runs are user turns.** The person at the terminal is typing prompts and answering approvals, so a CLI run is anchored like a browser send (origin `user`). That is deliberately different from the platform API's message endpoint, where an agent token always sends as `agent`. Grant `code:run` only to tokens used by people at a terminal.

## Skills CLI (`digby skills`)

Manage your personal `SKILL.md` library and Digby's self-proposed skills directly from the terminal:

```sh
digby skills list
digby skills install https://agentskills.io/skills/deploy-check
digby skills install https://github.com/owner/repo/blob/main/skills/audit/SKILL.md
digby skills import ./my-skills
digby skills review
digby skills review --accept <id-prefix>
digby skills review --reject <id-prefix>
```

Remote `SKILL.md` URLs are restricted to allowlisted HTTPS hosts (`agentskills.io`, `github.com`, `raw.githubusercontent.com`, `gist.githubusercontent.com`, plus any comma-separated hosts in `SKILL_URL_IMPORT_EXTRA_HOSTS`), reject private/loopback IPs and off-allowlist redirects, enforce the 64 KB cap, ignore `allowed-tools`, and run Digby's secret and hidden-Unicode scanner before saving.

## Protocol

For client authors. Protocol version 1; `GET /code/status` returns `protocol`.

1. `POST /code/sessions` with `{ permissionMode, local: { root, name, fingerprint, platform, hostname?, gitBranch? } }` creates a local session (`folderId` instead of `local` creates a server session).
2. `POST /code/sessions/:id/run` with `{ message, client }`, where `client` is `{ v: 1, clientId, root, name, platform, shell?, permissionAck, opTimeoutMs }`. The server registers the client's presence and queues a user-anchored run.
3. `GET /code/sessions/:id/stream?local=1&clientId=…` is Server-Sent Events: `id: <runId>:<seq>` plus `data: {"type", "data"}`. Resume with `Last-Event-ID`. Workspace operations arrive as `workspace_op` events: `{ protocol, opId, clientId, method, params, timeoutMs }`.
4. `POST /code/sessions/:id/ops/:opId` with `{ clientId, ok, result?, error?, code? }` returns the result. This is the device-agent dispatch shape (`imessage/agent-link.ts`): the reply is queued in Redis for whichever worker is waiting.
5. `POST /code/approvals/:id` with `{ decision: "allow" | "always" | "deny" }`, `POST /code/questions/:id` with `{ answer }`, `POST /code/sessions/:id/stop`, and `DELETE /code/sessions/:id/client?clientId=…` (on exit).

| Method | Params | Result |
|---|---|---|
| `exec` | `command`, `cwd` | `stdout`, `stderr`, `exitCode`, `timedOut`, `truncated?` |
| `read` | `path` | `content`, `bytes`, `sha256` |
| `write` | `path`, `content`, `ifMatchSha256?` | `bytes`, `created`, `sha256` |
| `list` | `path` | `entries[{ name, type }]` |
| `glob` | `pattern`, `limit` | `paths`, `truncated` |
| `grep` | `pattern`, `ignoreCase`, `path`, `glob?`, `limit`, `maxLineChars` | `matches["path:line:text"]`, `truncated` |
| `git` | `args` | `stdout`, `stderr`, `exitCode` |

Failure codes: `outside_root`, `symlink_escape`, `protected`, `not_found`, `is_directory`, `binary`, `too_large`, `conflict` (`ifMatchSha256` mismatch: the file changed since it was read), `policy_denied`, `timeout`, `bad_pattern`, `bad_request`, `internal`.

### Why the CLI, not the paired device agent

The paired Mac / Windows agent already "dials home", and its broker shape is reused here. It is still not the host for workspace operations, and there is no `--via-device`:

- It is a background daemon holding broad OS permissions (Full Disk Access, Accessibility, screen recording). Routing arbitrary shell and file writes through it would hand the model those permissions, with no checkout root to confine to.
- With the CLI, the person is present: approvals, Ctrl-C and "disconnect means stop" all fall out of the terminal session.
- It does not exist on Linux, where many checkouts live.

The server adapter (`backend/src/modules/digby/coding/client-workspace.ts`) keeps the transport thin and isolated, so a device target can be added behind the same surface later if there is a need.

## Publishing

`npm pack` in `packages/digby-cli` builds `dist/` (the `prepack` script) and produces `digby-cli-<version>.tgz` with `dist/` and this package's README. To release: bump `version` in `package.json` and `src/version.ts` together, run the tests, then `npm publish --access public` from `packages/digby-cli`. There is no publish workflow yet.
