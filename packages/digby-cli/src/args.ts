/**
 * Argument parsing for `digby` — node:util parseArgs per subcommand, plus the
 * one shape parseArgs cannot express: `--local [path]` (an OPTIONAL value).
 * Pure: argv in, a typed command out, UsageError on anything malformed.
 */

import { parseArgs } from 'node:util';
import { validateProfileName } from './config';
import { SANDBOX_MODES, type SandboxMode } from './local/sandbox';

export type { SandboxMode };

export type PermissionMode = 'auto' | 'plan' | 'ask';
export const PERMISSION_MODES: readonly PermissionMode[] = ['auto', 'plan', 'ask'];

export type ImportSource =
  | 'auto'
  | 'hermes'
  | 'claude-code'
  | 'cursor'
  | 'codex'
  | 'openclaw'
  | 'gemini'
  | 'windsurf'
  | 'opencode'
  | 'copilot'
  | 'cline'
  | 'aider'
  | 'generic';
export const IMPORT_SOURCES: readonly ImportSource[] = [
  'auto',
  'hermes',
  'claude-code',
  'cursor',
  'codex',
  'openclaw',
  'gemini',
  'windsurf',
  'opencode',
  'copilot',
  'cline',
  'aider',
  'generic',
];
const IMPORT_SOURCE_ALIASES: Record<string, ImportSource> = {
  antigravity: 'gemini',
  'gemini-cli': 'gemini',
  claude: 'claude-code',
  roo: 'cline',
  'roo-code': 'cline',
  'github-copilot': 'copilot',
  agents: 'generic',
  agentskills: 'generic',
  'agents-standard': 'generic',
};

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
  /** Named config profile (`--profile <name>`). */
  profile?: string;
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

export type SkillsAction = 'list' | 'install' | 'import' | 'review';

export type Command =
  | ({ kind: 'help'; topic?: string } & GlobalFlags)
  | ({ kind: 'version' } & GlobalFlags)
  | ({ kind: 'login'; url?: string; token?: string; browser?: boolean } & GlobalFlags)
  | ({ kind: 'logout' } & GlobalFlags)
  | ({ kind: 'status' } & GlobalFlags)
  | ({ kind: 'doctor'; fix: boolean } & GlobalFlags)
  | ({ kind: 'sessions'; limit: number; localOnly: boolean } & GlobalFlags)
  | ({ kind: 'skills'; action: SkillsAction; target?: string; name?: string; accept?: string; reject?: string } & GlobalFlags)
  | ({ kind: 'code' } & CodeOptions)
  | ({ kind: 'import'; source: ImportSource; targetPath?: string; apply: boolean; update: boolean } & GlobalFlags)
  | ({ kind: 'acp'; mode?: PermissionMode; yes: boolean; allow: string[]; deny: string[]; noDefaultDeny: boolean; opTimeoutSec?: number; sandbox?: SandboxMode; trustProjectHooks?: boolean } & GlobalFlags);

const GLOBAL_OPTIONS = {
  json: { type: 'boolean' },
  'no-color': { type: 'boolean' },
  verbose: { type: 'boolean', short: 'v' },
  profile: { type: 'string' },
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
  let profile: string | undefined;
  if (typeof v.profile === 'string') {
    try {
      profile = validateProfileName(v.profile);
    } catch (err: any) {
      throw new UsageError(String(err?.message ?? err));
    }
  }
  return {
    json: v.json === true,
    noColor: v['no-color'] === true,
    verbose: v.verbose === true,
    ...(profile ? { profile } : {}),
  };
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
      const { values: v, positionals } = parse(rest, {
        ...GLOBAL_OPTIONS,
        url: { type: 'string' },
        token: { type: 'string' },
        browser: { type: 'boolean' },
      });
      if (v.help) return { kind: 'help', topic: 'login', ...globals(v) };
      if (positionals.length) throw new UsageError(`unexpected argument: ${positionals[0]}`);
      return {
        kind: 'login',
        ...globals(v),
        ...(typeof v.url === 'string' ? { url: v.url } : {}),
        ...(typeof v.token === 'string' ? { token: v.token } : {}),
        ...(v.browser === true ? { browser: true } : {}),
      };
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
    case 'doctor': {
      const { values: v, positionals } = parse(rest, { ...GLOBAL_OPTIONS, fix: { type: 'boolean' } });
      if (v.help) return { kind: 'help', topic: 'doctor', ...globals(v) };
      if (positionals.length) throw new UsageError(`unexpected argument: ${positionals[0]}`);
      return { kind: 'doctor', ...globals(v), fix: v.fix === true };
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
    case 'import': {
      const { values: v, positionals } = parse(rest, {
        ...GLOBAL_OPTIONS,
        source: { type: 'string' },
        apply: { type: 'boolean' },
        update: { type: 'boolean' },
      });
      if (v.help) return { kind: 'help', topic: 'import', ...globals(v) };
      if (positionals.length > 1) throw new UsageError(`unexpected argument: ${positionals[1]}`);
      const rawSrc = typeof v.source === 'string' ? v.source.trim().toLowerCase() : 'auto';
      const resolvedSrc = (IMPORT_SOURCES as readonly string[]).includes(rawSrc)
        ? (rawSrc as ImportSource)
        : IMPORT_SOURCE_ALIASES[rawSrc];
      if (!resolvedSrc) {
        throw new UsageError(`--source must be one of ${IMPORT_SOURCES.join(', ')} (aliases: ${Object.keys(IMPORT_SOURCE_ALIASES).join(', ')})`);
      }
      return {
        kind: 'import',
        ...globals(v),
        source: resolvedSrc,
        ...(positionals[0] ? { targetPath: positionals[0] } : {}),
        apply: v.apply === true,
        update: v.update === true,
      };
    }
    case 'skills': {
      const subCmd = rest[0] && !rest[0].startsWith('-') ? rest[0] : 'list';
      const subRest = rest[0] && !rest[0].startsWith('-') ? rest.slice(1) : rest;
      if (!['list', 'install', 'import', 'review'].includes(subCmd)) {
        throw new UsageError(`unknown skills subcommand: ${subCmd} (use list, install, import, or review)`);
      }
      const { values: v, positionals } = parse(subRest, {
        ...GLOBAL_OPTIONS,
        name: { type: 'string' },
        accept: { type: 'string' },
        reject: { type: 'string' },
      });
      if (v.help) return { kind: 'help', topic: 'skills', ...globals(v) };
      const action = subCmd as SkillsAction;
      if ((action === 'install' || action === 'import') && !positionals[0]) {
        throw new UsageError(`usage: digby skills ${action} <${action === 'install' ? 'url-or-path' : 'path'}> [--name <slug>]`);
      }
      if (action === 'review' && v.accept && v.reject) {
        throw new UsageError('pass only one of --accept or --reject');
      }
      return {
        kind: 'skills',
        action,
        ...globals(v),
        ...(positionals[0] ? { target: positionals[0] } : {}),
        ...(typeof v.name === 'string' ? { name: v.name } : {}),
        ...(typeof v.accept === 'string' ? { accept: v.accept } : {}),
        ...(typeof v.reject === 'string' ? { reject: v.reject } : {}),
      };
    }
    case 'acp': {
      // The Agent Client Protocol adapter: an editor spawns `digby acp` and
      // speaks JSON-RPC on stdio; its cwd becomes a local-checkout session.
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
  digby login [--url <instance>] [--token <dgt_…|->] [--browser]   save your instance URL and agent token
  digby logout [--profile <name>]                                  forget the saved token
  digby status [--profile <name>] [--json]                         check the connection, token and server
  digby doctor [--fix] [--profile <name>] [--json]                 diagnose config, sandbox, tools, hooks and snapshots
  digby code [prompt]                                              interactive session (REPL)
  digby code --once "<prompt>"                                     one turn, non-interactive; exit code = outcome
  digby code --local [path] [prompt]                               work on a LOCAL checkout (tools run on this machine)
  digby sessions [--local] [--limit N] [--json]                    list your coding sessions
  digby sessions resume <id> [--local [path]]                      continue a session
  digby import [path] [--source auto|gemini|...] [--apply] [--update]   preview or sync skills from Antigravity/Gemini/Claude/Cursor/Codex/Hermes/OpenCode/Windsurf/Copilot/Cline/Aider/generic
  digby skills <list|install|import|review> [...]                  manage SKILL.md skills & review proposals
  digby acp [--mode ask|plan|auto]                                 Agent Client Protocol on stdio (Zed, JetBrains)

Global flags: --profile <name>, --json (NDJSON events on stdout), --no-color, -v/--verbose, -h/--help
Environment:  DIGBY_URL, DIGBY_TOKEN, DIGBY_PROFILE override the saved config; NO_COLOR disables colors.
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
  --profile <name>     use a named config profile
  -y, --yes            skip the start-of-session confirmation (needed for --local without a TTY)

Local checkout safety (--local):
  --allow <pattern>    only run commands matching a pattern (repeatable; "*" wildcard, "re:<regex>")
  --deny <pattern>     never run commands matching a pattern (repeatable; wins over --allow)
  --no-default-deny    drop the built-in deny list (sudo, rm -rf /, force-push, …)
  --op-timeout <sec>   kill any single command after this many seconds (default 300, max 600)

In the REPL: type a prompt (end a line with \\ for multiline, Tab completes /commands & @file); Ctrl-C stops the running turn (again to exit); /help for all commands.`,
  login: `digby login [--url <instance>] [--token <token>|-] [--browser] [--profile <name>]

Saves the instance URL and an agent token to ~/.config/digby/config.json (mode 0600).
Create the token in Digby: Account → Developer → Agent tokens, with the code:run scope.
--browser opens <instance>/account?tab=developer in your browser (or prints the URL).
--profile <name> stores credentials under a separate named profile.
--token - reads the token from stdin. DIGBY_URL / DIGBY_TOKEN / DIGBY_PROFILE override the file.`,
  logout: 'digby logout [--profile <name>] — remove the saved token from the config file (or named profile).',
  status: 'digby status [--profile <name>] [--json] — show the instance, profile, token (masked), scopes, and protocol compatibility.',
  doctor: `digby doctor [--fix] [--profile <name>] [--json]

Checks config existence and 0600 permissions, server URL & protocol health, local toolchain
(git, rg, OS kernel sandbox bwrap / sandbox-exec), .digby/hooks.json trust & syntax, and
stale temporary snapshot index files. Pass --fix to tighten open config permissions and clean
stale snapshot index files automatically.`,
  acp: `digby acp [--mode ask|plan|auto] [--yes] [--profile <name>] [--allow p] [--deny p] [--op-timeout sec]

Speaks the Agent Client Protocol (agentclientprotocol.com) on stdin/stdout so an editor
(Zed, JetBrains) can drive Digby Code. Supports full session lifecycle (session/new,
session/load, session/list, session/resume, session/fork, session/close, session/set_mode,
session/set_model, session/prompt with images & queueing, session/cancel), inline diff
approvals with sensitive-path protection, and JSON Schema form elicitation.

  --mode <m>   ask (default: the editor approves every edit and command) | plan (read-only) | auto
  --yes        required with --mode auto (edits and commands run without asking)

Zed settings.json:
  "agent_servers": { "Digby": { "command": "digby", "args": ["acp"] } }`,
  sessions: `digby sessions [--local] [--limit N] [--profile <name>] [--json]
digby sessions resume <id> [--local [path]] [prompt]

Lists your coding sessions, newest first. Sessions on a local checkout carry a "client" badge.`,
  import: `digby import [path] [--source auto|gemini|antigravity|hermes|claude-code|cursor|codex|openclaw|windsurf|opencode|copilot|cline|aider|generic] [--apply] [--update] [--json]

Scans a local agent configuration directory across any supported harness (or open-standard
skills/**/SKILL.md & .agents/ conventions via generic), scrubs all secrets locally, and prints
a dry-run preview. Defaults to ~/.gemini/config for --source gemini/antigravity and ~/.hermes
for --source hermes; --source auto checks cwd then standard home harness directories.
Pass --apply to upload discovered SKILL.md files to your Digby account (requires code:run),
and --apply --update to continuously upsert existing skills in place.`,
  skills: `digby skills <list|install|import|review> [flags]

  digby skills list [--json]
      List your personal skills, built-in library skills, and pending proposal count.
  digby skills install <https-url|agentskills.io/...|path> [--name <slug>] [--json]
      Fetch, scan, and install a SKILL.md from agentskills.io, GitHub, or a local file/directory.
  digby skills import <file-or-dir> [--name <slug>] [--json]
      Import one local SKILL.md file or every */SKILL.md under a directory.
  digby skills review [--accept <id-prefix>] [--reject <id-prefix>] [--json]
      List pending Digby-proposed skills or accept/reject one by ID or unique prefix.`,
};
