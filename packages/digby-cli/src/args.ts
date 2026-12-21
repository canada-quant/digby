/**
 * Argument parsing for `digby` — node:util parseArgs per subcommand, plus the
 * one shape parseArgs cannot express: `--local [path]` (an OPTIONAL value).
 * Pure: argv in, a typed command out, UsageError on anything malformed.
 */

import { parseArgs } from 'node:util';
import { SANDBOX_MODES, type SandboxMode } from './local/sandbox';

export type { SandboxMode };

export type PermissionMode = 'auto' | 'plan' | 'ask';
export const PERMISSION_MODES: readonly PermissionMode[] = ['auto', 'plan', 'ask'];

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

export interface GlobalFlags {
  json: boolean;
  /** --no-color (NO_COLOR / non-TTY are handled by the renderer). */
  noColor: boolean;
  verbose: boolean;
}

export interface CodeOptions extends GlobalFlags {
  prompt?: string;
  once: boolean;
  local: boolean;
  localPath?: string;
  folder?: string;
  mode?: PermissionMode;
  resume?: string;
  title?: string;
  model?: string;
  allow: string[];
  deny: string[];
  noDefaultDeny: boolean;
  opTimeoutSec?: number;
  /** Kernel OS sandbox mode for local commands (`auto` | `on` | `off`). */
  sandbox?: SandboxMode;
  /** Explicitly trust repo-supplied `.digby/hooks.json` in the local checkout (default `false`). */
  trustProjectHooks?: boolean;
  /** Skip the start-of-session confirmation (required for --local without a TTY). */
  yes: boolean;
}

export type Command =
  | ({ kind: 'help'; topic?: string } & GlobalFlags)
  | ({ kind: 'version' } & GlobalFlags)
  | ({ kind: 'login'; url?: string; token?: string } & GlobalFlags)
  | ({ kind: 'logout' } & GlobalFlags)
  | ({ kind: 'status' } & GlobalFlags)
  | ({ kind: 'sessions'; limit: number; localOnly: boolean } & GlobalFlags)
  | ({ kind: 'code' } & CodeOptions)
  | ({ kind: 'acp'; mode?: PermissionMode; yes: boolean; allow: string[]; deny: string[]; noDefaultDeny: boolean; opTimeoutSec?: number; sandbox?: SandboxMode; trustProjectHooks?: boolean } & GlobalFlags);

const GLOBAL_OPTIONS = {
  json: { type: 'boolean' },
  'no-color': { type: 'boolean' },
  verbose: { type: 'boolean', short: 'v' },
  help: { type: 'boolean', short: 'h' },
} as const;

const CODE_OPTIONS = {
  ...GLOBAL_OPTIONS,
  once: { type: 'boolean' },
  local: { type: 'boolean' },
  folder: { type: 'string' },
  mode: { type: 'string' },
  resume: { type: 'string' },
  title: { type: 'string' },
  model: { type: 'string' },
  allow: { type: 'string', multiple: true },
  deny: { type: 'string', multiple: true },
  'no-default-deny': { type: 'boolean' },
  'op-timeout': { type: 'string' },
  sandbox: { type: 'string' },
  'trust-hooks': { type: 'boolean' },
  yes: { type: 'boolean', short: 'y' },
} as const;

function globals(v: Record<string, unknown>): GlobalFlags {
  return { json: v.json === true, noColor: v['no-color'] === true, verbose: v.verbose === true };
}

type OptionSpec = Record<string, { type: 'string' | 'boolean'; short?: string; multiple?: boolean }>;

function parse(args: string[], options: OptionSpec): { values: Record<string, any>; positionals: string[] } {
  try {
    const r = parseArgs({ args, options, allowPositionals: true, strict: true });
    return { values: r.values as Record<string, any>, positionals: r.positionals };
  } catch (err: any) {
    throw new UsageError(String(err?.message || err).replace(/^TypeError \[[A-Z_]+\]: /, ''));
  }
}

/** A token that can only be a path (not a prompt): ., .., ~, /…, ./…, ../…, C:\… */
function looksLikePath(tok: string): boolean {
  return tok === '.' || tok === '..' || tok === '~' || /^(\.{1,2}[\\/]|~[\\/]|\/|[A-Za-z]:[\\/])/.test(tok);
}

/**
 * Pull `--local [path]` / `--local=path` out of argv before parseArgs sees it.
 * The next token is taken as the path only when it cannot be a prompt
 * (looksLikePath) — `digby code --local "fix the bug"` keeps its prompt.
 */
export function extractLocal(args: string[]): { args: string[]; local: boolean; localPath?: string } {
  const out: string[] = [];
  let local = false;
  let localPath: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { out.push(...args.slice(i)); break; }
    if (a === '--local') {
      local = true;
      const next = args[i + 1];
      if (next !== undefined && looksLikePath(next)) { localPath = next; i++; }
      continue;
    }
    if (a.startsWith('--local=')) {
      local = true;
      localPath = a.slice('--local='.length) || undefined;
      if (!localPath) throw new UsageError('--local= needs a path (or use --local alone for the current directory)');
      continue;
    }
    out.push(a);
  }
  return { args: out, local, ...(localPath ? { localPath } : {}) };
}

function parseMode(v: unknown): PermissionMode | undefined {
  if (v === undefined) return undefined;
  if (typeof v === 'string' && (PERMISSION_MODES as readonly string[]).includes(v)) return v as PermissionMode;
  throw new UsageError(`--mode must be one of ${PERMISSION_MODES.join(', ')}`);
}

function parseSandbox(v: unknown): SandboxMode | undefined {
  if (v === undefined) return undefined;
  if (typeof v === 'string' && (SANDBOX_MODES as readonly string[]).includes(v)) return v as SandboxMode;
  throw new UsageError(`--sandbox must be one of ${SANDBOX_MODES.join(', ')}`);
}

function parseCode(rest: string[], extra: Partial<CodeOptions> = {}): Command {
  const pre = extractLocal(rest);
  const { values: v, positionals } = parse(pre.args, CODE_OPTIONS);
  if (v.help) return { kind: 'help', topic: 'code', ...globals(v) };
  let opTimeoutSec: number | undefined;
  if (v['op-timeout'] !== undefined) {
    const n = Number(v['op-timeout']);
    if (!Number.isFinite(n) || n < 1 || n > 600) throw new UsageError('--op-timeout must be a number of seconds between 1 and 600');
    opTimeoutSec = Math.round(n);
  }
  const prompt = positionals.join(' ').trim() || undefined;
  const once = v.once === true;
  if (once && !prompt) throw new UsageError('--once needs a prompt: digby code --once "<prompt>"');
  if (pre.local && v.folder) throw new UsageError('--local and --folder are mutually exclusive (a local session runs on your checkout, a folder session on the server)');
  const cmd: Command = {
    kind: 'code',
    ...globals(v),
    ...(prompt ? { prompt } : {}),
    once,
    local: pre.local,
    ...(pre.localPath ? { localPath: pre.localPath } : {}),
    ...(typeof v.folder === 'string' ? { folder: v.folder } : {}),
    ...(v.mode !== undefined ? { mode: parseMode(v.mode) } : {}),
    ...(typeof v.resume === 'string' ? { resume: v.resume } : {}),
    ...(typeof v.title === 'string' ? { title: v.title } : {}),
    ...(typeof v.model === 'string' ? { model: v.model } : {}),
    allow: (v.allow as string[] | undefined) ?? [],
    deny: (v.deny as string[] | undefined) ?? [],
    noDefaultDeny: v['no-default-deny'] === true,
    ...(opTimeoutSec ? { opTimeoutSec } : {}),
    ...(v.sandbox !== undefined ? { sandbox: parseSandbox(v.sandbox) } : {}),
    ...(v['trust-hooks'] === true ? { trustProjectHooks: true } : {}),
    yes: v.yes === true,
    ...extra,
  };
  if (cmd.resume !== undefined && !/^[A-Za-z0-9-]{4,80}$/.test(cmd.resume)) throw new UsageError('--resume needs a session id');
  return cmd;
}

/** Parse the full argv (without node + script). */
export function parseCommandLine(argv: string[]): Command {
  const [sub, ...rest] = argv;
  if (!sub || sub === '-h' || sub === '--help' || sub === 'help') {
    return { kind: 'help', ...(rest[0] && !rest[0].startsWith('-') ? { topic: rest[0] } : {}), json: false, noColor: false, verbose: false };
  }
  if (sub === '--version' || sub === '-V' || sub === 'version') return { kind: 'version', json: false, noColor: false, verbose: false };
  switch (sub) {
    case 'login': {
      const { values: v, positionals } = parse(rest, { ...GLOBAL_OPTIONS, url: { type: 'string' }, token: { type: 'string' } });
      if (v.help) return { kind: 'help', topic: 'login', ...globals(v) };
      if (positionals.length) throw new UsageError(`unexpected argument: ${positionals[0]}`);
      return { kind: 'login', ...globals(v), ...(typeof v.url === 'string' ? { url: v.url } : {}), ...(typeof v.token === 'string' ? { token: v.token } : {}) };
    }
    case 'logout': {
      const { values: v } = parse(rest, GLOBAL_OPTIONS);
      if (v.help) return { kind: 'help', topic: 'logout', ...globals(v) };
      return { kind: 'logout', ...globals(v) };
    }
    case 'status': {
      const { values: v, positionals } = parse(rest, GLOBAL_OPTIONS);
      if (v.help) return { kind: 'help', topic: 'status', ...globals(v) };
      if (positionals.length) throw new UsageError(`unexpected argument: ${positionals[0]}`);
      return { kind: 'status', ...globals(v) };
    }
    case 'sessions': {
      // `digby sessions resume <id> [code flags…]` is `digby code --resume <id> …`.
      if (rest[0] === 'resume') {
        const id = rest[1];
        if (!id || id.startsWith('-')) throw new UsageError('usage: digby sessions resume <id> [--local [path]] [prompt]');
        return parseCode(rest.slice(2), { resume: id });
      }
      if (rest[0] === 'list') rest.shift();
      const { values: v, positionals } = parse(rest, { ...GLOBAL_OPTIONS, limit: { type: 'string' }, local: { type: 'boolean' } });
      if (v.help) return { kind: 'help', topic: 'sessions', ...globals(v) };
      if (positionals.length) throw new UsageError(`unknown sessions subcommand: ${positionals[0]} (use list or resume)`);
      const limit = v.limit === undefined ? 20 : Number(v.limit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new UsageError('--limit must be an integer between 1 and 100');
      return { kind: 'sessions', ...globals(v), limit, localOnly: v.local === true };
    }
    case 'code':
      return parseCode(rest);
    case 'acp': {
      // Agent Client Protocol adapter: an editor spawns `digby acp` and speaks
      // JSON-RPC 2.0 on stdio; its cwd becomes a local-checkout session.
      const { values: v, positionals } = parse(rest, {
        ...GLOBAL_OPTIONS, mode: { type: 'string' }, yes: { type: 'boolean', short: 'y' },
        allow: { type: 'string', multiple: true }, deny: { type: 'string', multiple: true },
        'no-default-deny': { type: 'boolean' }, 'op-timeout': { type: 'string' },
        sandbox: { type: 'string' }, 'trust-hooks': { type: 'boolean' },
      });
      if (v.help) return { kind: 'help', topic: 'acp', ...globals(v) };
      if (positionals.length) throw new UsageError(`unexpected argument: ${positionals[0]} (the editor sends the project over the protocol)`);
      let opTimeoutSec: number | undefined;
      if (v['op-timeout'] !== undefined) {
        const n = Number(v['op-timeout']);
        if (!Number.isFinite(n) || n < 1 || n > 600) throw new UsageError('--op-timeout must be a number of seconds between 1 and 600');
        opTimeoutSec = Math.round(n);
      }
      return {
        kind: 'acp', ...globals(v),
        ...(v.mode !== undefined ? { mode: parseMode(v.mode) } : {}),
        yes: v.yes === true,
        allow: (v.allow as string[] | undefined) ?? [],
        deny: (v.deny as string[] | undefined) ?? [],
        noDefaultDeny: v['no-default-deny'] === true,
        ...(opTimeoutSec ? { opTimeoutSec } : {}),
        ...(v.sandbox !== undefined ? { sandbox: parseSandbox(v.sandbox) } : {}),
        ...(v['trust-hooks'] === true ? { trustProjectHooks: true } : {}),
      };
    }
    default:
      throw new UsageError(`unknown command: ${sub} (try digby --help)`);
  }
}

export const HELP: Record<string, string> = {
  main: `digby — Digby Code from your terminal

Usage:
  digby login [--url <instance>] [--token <dgt_…|->]   save your instance URL and agent token
  digby logout                                         forget the saved token
  digby status [--json]                                check the connection, token and server
  digby code [prompt]                                  interactive session (REPL)
  digby code --once "<prompt>"                         one turn, non-interactive; exit code = outcome
  digby code --local [path] [prompt]                   work on a LOCAL checkout (tools run on this machine)
  digby sessions [--local] [--limit N] [--json]        list your coding sessions
  digby sessions resume <id> [--local [path]]          continue a session
  digby acp [--mode ask|plan|auto]                     Agent Client Protocol on stdio (Zed, JetBrains)

Global flags: --json (NDJSON events on stdout), --no-color, -v/--verbose, -h/--help
Environment:  DIGBY_URL, DIGBY_TOKEN override the saved config; NO_COLOR disables colors.
Run "digby help code" for the session flags.`,
  code: `digby code [prompt] [flags]

Session:
  --local [path]       run on the local checkout at path (default: current directory)
  --folder <id>        run in a repo-backed folder on the server (see "digby status")
  --resume <id>        continue an existing session
  --mode <m>           permission mode: ask (default for --local) | plan | auto
  --once               run one prompt and exit (0 = completed, 1 = failed, 130 = interrupted)
  --title <t>          session title
  --model <id>         coding model
  -y, --yes            skip the start-of-session confirmation (needed for --local without a TTY)

Local checkout safety (--local):
  --allow <pattern>    only run commands matching a pattern (repeatable; "*" wildcard, "re:<regex>")
  --deny <pattern>     never run commands matching a pattern (repeatable; wins over --allow)
  --no-default-deny    drop the built-in deny list (sudo, rm -rf /, force-push, …)
  --op-timeout <sec>   kill any single command after this many seconds (default 300, max 600)

In the REPL: type a prompt; Ctrl-C stops the running turn (again to exit); /help, /session, /exit.`,
  login: `digby login [--url <instance>] [--token <token>|-]

Saves the instance URL and an agent token to ~/.config/digby/config.json (mode 0600).
Create the token in Digby: Account → Developer → Agent tokens, with the code:run scope.
--token - reads the token from stdin. DIGBY_URL / DIGBY_TOKEN override the file.`,
  logout: 'digby logout — remove the saved token from the config file.',
  status: 'digby status [--json] — show the instance, the token (masked), its scopes, and whether the server speaks this CLI\'s protocol.',
  acp: `digby acp [--mode ask|plan|auto] [--yes] [--allow p] [--deny p] [--op-timeout sec]

Speaks the Agent Client Protocol (agentclientprotocol.com) on stdin/stdout so an editor
(Zed, JetBrains) can drive Digby Code. The project the editor opens becomes a local-checkout
session: Digby's file and shell tools run there, on this machine, with the same safety rails
as "digby code --local". Uses the token saved by "digby login" (or DIGBY_URL / DIGBY_TOKEN),
always in the Authorization header.

  --mode <m>   ask (default: the editor approves every edit and command) | plan (read-only) | auto
  --yes        required with --mode auto (edits and commands run without asking)

Zed settings.json:
  "agent_servers": { "Digby": { "command": "digby", "args": ["acp"] } }`,
  sessions: `digby sessions [--local] [--limit N] [--json]
digby sessions resume <id> [--local [path]] [prompt]

Lists your coding sessions, newest first. Sessions on a local checkout carry a "client" badge.`,
};
