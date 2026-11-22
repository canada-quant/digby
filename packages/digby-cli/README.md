# @digby/cli

Digby Code from your terminal. `digby` streams a coding session, asks you to approve edits and commands inline, and can work on your **local checkout**: tools run on your machine, while the agent stays on your Digby server.

Requires Node 20 or newer. No runtime dependencies.

```bash
npm install -g @digby/cli
digby login                      # instance URL + an agent token with the code:run scope
digby code --local               # work on the checkout in the current directory
```

## Commands

| Command | What it does |
|---|---|
| `digby login [--url URL] [--token TOKEN\|-]` | Save the instance URL and agent token to `~/.config/digby/config.json` (mode 0600) |
| `digby logout` | Remove the saved token |
| `digby status [--json]` | Instance, user, token scopes, protocol check |
| `digby code [prompt]` | Interactive session (REPL) |
| `digby code --once "<prompt>"` | One turn, non-interactive; the exit code is the outcome |
| `digby code --local [path]` | Run on a local checkout (default: the current directory) |
| `digby code --folder <id>` | Run in a repo-backed folder on the server |
| `digby sessions [--local] [--json]` | List sessions (local-checkout ones show `client`) |
| `digby sessions resume <id> [--local [path]]` | Continue a session |

Session flags: `--mode ask|plan|auto` (local default: `ask`), `--allow <pattern>` / `--deny <pattern>` (command policy, repeatable), `--no-default-deny`, `--op-timeout <sec>`, `--title`, `--model`, `-y/--yes` (confirm the local-mode prompt without a terminal). Global flags: `--json` (NDJSON events), `--no-color` (`NO_COLOR` is honored too), `-v/--verbose`.

`DIGBY_URL` and `DIGBY_TOKEN` override the config file.

In the REPL, Ctrl-C stops the running turn and kills any local command; press it again to quit. Approvals look like `? Allow run_command: npm test  [y]es / [n]o / [a]lways`. Without a terminal, requests are denied rather than approved.

Exit codes: 0 completed · 1 failed · 2 usage · 3 auth · 130 interrupted.

## Local mode safety, in short

- Commands and edits run **as you**, with your permissions. The approval prompt (Ask mode, the default) is the main gate.
- File operations are confined to the realpath of the checkout root. `..`, outside absolute paths and symlink escapes are refused, and so are writes into `.git`.
- Every command passes your allow / deny policy first. A built-in deny list covers `sudo`, `rm -rf /`, force-push, `curl | sh` and similar.
- Every operation has a bounded timeout, and commands are killed with their whole process group.
- If the CLI disconnects, the server stops sending operations and stops the run. The CLI kills its own commands when it exits.

The full guide and security model are in [docs/DIGBY_CODE_CLI.md](../../docs/DIGBY_CODE_CLI.md).

## Develop

From the repository root, with the backend and frontend dependencies installed:

```bash
cd packages/digby-cli
npx tsc --noEmit -p tsconfig.json         # typecheck
../../frontend/node_modules/.bin/vitest run   # tests: the repo's vitest
npm run build                             # dist/
node dist/cli.js --help
```

## Publish

```bash
cd packages/digby-cli
npm pack                     # runs the build (prepack) → digby-cli-<version>.tgz
npm publish --access public  # after bumping version in package.json and src/version.ts
```

There is no publish workflow yet. The tarball contains `dist/` and this README only.

## License

MIT — see [`LICENSE`](LICENSE). The Digby server this talks to is AGPL-3.0-or-later or commercial; see the repository's [`LICENSE-COMMERCIAL.md`](../../LICENSE-COMMERCIAL.md).
