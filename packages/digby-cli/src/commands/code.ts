/**
 * digby code — an interactive REPL (or one --once turn) on a coding session:
 * a SERVER session in a repo-backed folder, or a LOCAL-CHECKOUT session whose
 * tools run on this machine (--local [path]).
 */

import * as readline from 'node:readline';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { ApiError, type DigbyApi, type ClientBinding, type SessionDetail } from '../api';
import { UsageError, type CodeOptions, type PermissionMode } from '../args';
import { Approver, type LineAsker } from '../approvals';
import { Renderer, summarizeArgs, summarizeResult } from '../render';
import { runTurn, type LocalContext, type TurnResult } from '../session-runner';
import { LocalExecutor } from '../local/executor';
import { probeLocalWorkspaceHints } from '../local/hints';
import { DEFAULT_DENY, validatePatterns } from '../local/policy';
import { TurnSnapshotStore } from '../local/snapshots';
import {
  BRACKETED_PASTE_DISABLE,
  BRACKETED_PASTE_ENABLE,
  createInteractiveCompleter,
  formatSlashHelp,
  fuzzyMatchSlashCommands,
  readMultilinePrompt,
  selectRewindTurn,
  ToolProgressTree,
} from '../tui/interactive-composer';
import type { RunEvent } from '../sse';
import { connect, ask, EXIT, type Io } from './common';

const MODE_BLURB: Record<PermissionMode, string> = {
  ask: 'Digby asks before every edit or command',
  plan: 'read-only: Digby reads and plans, but cannot edit or run commands',
  auto: 'Digby edits files and runs commands WITHOUT asking',
};

function gitOut(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, timeout: 5_000 }, (err, stdout) => resolve(err ? '' : String(stdout).trim()));
  });
}

/** ~/src/app instead of /Users/me/src/app. */
export function displayPath(p: string, home = os.homedir()): string {
  if (home && (p === home || p.startsWith(home + path.sep))) return `~${p.slice(home.length).split(path.sep).join('/')}`;
  return p;
}

function exitFor(r: TurnResult): number {
  if (r.ok) return EXIT.ok;
  return r.status === 'stopped' ? EXIT.interrupted : EXIT.failed;
}

async function resolveSessionId(api: DigbyApi, raw: string): Promise<string> {
  if (raw.length >= 32) return raw;
  const { sessions } = await api.listSessions({ limit: 100 });
  const hits = sessions.filter((s) => s.id.startsWith(raw));
  if (hits.length === 1) return hits[0].id;
  if (!hits.length) throw new UsageError(`no session starts with "${raw}" (see digby sessions)`);
  throw new UsageError(`"${raw}" matches ${hits.length} sessions — use more characters`);
}

async function waitReady(api: DigbyApi, id: string, render: Renderer): Promise<SessionDetail> {
  const deadline = Date.now() + 180_000;
  let s = await api.getSession(id);
  if (s.status === 'provisioning') render.info('Preparing the workspace…');
  while (s.status === 'provisioning' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1_500));
    s = await api.getSession(id);
  }
  return s;
}

/** Wraps Renderer to track live tool/subagent tree metrics for `/insights`. */
class TrackingRenderer extends Renderer {
  constructor(
    opts: ConstructorParameters<typeof Renderer>[0],
    readonly tree: ToolProgressTree,
  ) {
    super(opts);
  }
  override event(e: RunEvent): void {
    const d = e.data ?? {};
    if (e.type === 'tool_call') {
      const name = String(d.name ?? 'tool');
      this.tree.startTool(name, summarizeArgs(name, d.args));
    } else if (e.type === 'tool_result') {
      const name = String(d.name ?? 'tool');
      const r = summarizeResult(d.result);
      this.tree.finishTool(name, { failed: r.failed, preview: r.preview });
    } else if (e.type === 'subagent_start') {
      this.tree.startSubagent(String(d.role ?? 'worker'), String(d.title ?? d.task ?? '').slice(0, 80));
    } else if (e.type === 'subagent_end') {
      this.tree.finishSubagent(String(d.title ?? '').slice(0, 80));
    }
    super.event(e);
  }
}

export async function codeCommand(cmd: CodeOptions, io: Io): Promise<number> {
  const tree = new ToolProgressTree();
  const render = new TrackingRenderer({ out: io.stdout, err: io.stderr, env: io.env, json: cmd.json, noColor: cmd.noColor, verbose: cmd.verbose }, tree);
  const tty = !!io.stdin.isTTY;
  if (!cmd.once && !tty) throw new UsageError('the interactive session needs a terminal — use --once "<prompt>" for scripts');
  const { api, config } = await connect(io, { profile: cmd.profile });

  // ── Resolve the session ──
  let session: SessionDetail | null = null;
  if (cmd.resume) {
    session = await api.getSession(await resolveSessionId(api, cmd.resume));
    if (session.clientWorkspace && !cmd.local) {
      throw new UsageError(`session ${session.id.slice(0, 8)} works on a local checkout (${session.clientWorkspace.root}) — resume it with --local from that checkout`);
    }
    if (!session.clientWorkspace && cmd.local) throw new UsageError(`session ${session.id.slice(0, 8)} runs in a server workspace — resume it without --local`);
    if (cmd.mode && cmd.mode !== session.permissionMode) {
      throw new UsageError(`session ${session.id.slice(0, 8)} is in ${session.permissionMode} mode — change the mode in Digby, or start a new session with --mode ${cmd.mode}`);
    }
  }

  // ── Local checkout ──
  let local: LocalContext | undefined;
  const mode: PermissionMode = session?.permissionMode ?? cmd.mode ?? (cmd.local ? 'ask' : 'auto');
  if (cmd.local) {
    const allow = [...(config.local?.allow ?? []), ...cmd.allow];
    const deny = [...(cmd.noDefaultDeny ? [] : DEFAULT_DENY), ...(config.local?.deny ?? []), ...cmd.deny];
    const bad = validatePatterns([...allow, ...deny]);
    if (bad) throw new UsageError(bad);
    const raw = cmd.localPath ?? io.cwd;
    const expanded = raw === '~' || raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(1)) : raw;
    const opTimeoutSec = cmd.opTimeoutSec ?? config.local?.opTimeoutSec ?? 300;
    const sandboxMode = cmd.sandbox ?? 'auto';
    let executor: LocalExecutor;
    try {
      executor = await LocalExecutor.create({
        root: path.resolve(io.cwd, expanded),
        policy: { allow, deny },
        opTimeoutMs: Math.min(600, Math.max(1, opTimeoutSec)) * 1000,
        sandbox: sandboxMode,
        trustProjectHooks: cmd.trustProjectHooks === true,
        hooksDisabled: mode === 'plan',
      });
    } catch (err: any) {
      throw new UsageError(err?.message ?? String(err));
    }
    if (sandboxMode === 'on' && !executor.sandboxStatus.active) {
      throw new UsageError(`--sandbox on requested, but no kernel OS sandbox is available: ${executor.sandboxStatus.reason}`);
    }
    const root = executor.root;
    const label = displayPath(root);
    const branch = await gitOut(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (session?.clientWorkspace && session.clientWorkspace.root !== label) {
      render.warn(`this session was started on ${session.clientWorkspace.root}; you are resuming it on ${label}`);
    }
    const user = (() => { try { return os.userInfo().username; } catch { return 'you'; } })();
    if (!cmd.json) {
      render.line(render.paint('bold', 'Digby Code — local checkout'));
      render.line(`  ${render.paint('dim', 'checkout')}  ${label}${branch ? render.paint('dim', `  (git: ${branch})`) : ''}`);
      render.line(`  ${render.paint('dim', 'runs as ')}  ${user} on ${os.hostname()} — edits and commands happen on THIS machine with your permissions`);
      render.line(`  ${render.paint('dim', 'mode    ')}  ${render.paint(mode === 'auto' ? 'yellow' : 'bold', mode)} — ${MODE_BLURB[mode]}`);
      render.line(`  ${render.paint('dim', 'sandbox ')}  ${executor.sandboxStatus.active ? render.paint('green', executor.sandboxStatus.reason) : render.paint('dim', executor.sandboxStatus.reason)}`);
      if (sandboxMode === 'auto' && !executor.sandboxStatus.active) {
        render.info(`warning: OS sandbox unavailable (${executor.sandboxStatus.reason}) — running local shell commands without kernel isolation.`);
      }
      render.line(`  ${render.paint('dim', 'policy  ')}  deny ${deny.length} pattern(s)${allow.length ? `, allow only ${allow.length} pattern(s)` : ', any other command allowed'}; ${opTimeoutSec}s per command`);
    }
    if (!cmd.yes) {
      if (!tty) throw new UsageError('local mode needs your confirmation — pass --yes to confirm without a terminal');
      const a = (await ask(io, `Start in ${mode} mode? [y/N] `)).trim().toLowerCase();
      if (a !== 'y' && a !== 'yes') { render.info('Not started.'); return EXIT.ok; }
    }
    const localHints = probeLocalWorkspaceHints(root);
    const binding: ClientBinding = {
      v: 1, clientId: randomUUID().replace(/-/g, ''), root: label, name: path.basename(root) || label,
      platform: process.platform, shell: executor.shellLabel, permissionAck: mode, opTimeoutMs: Math.min(600, Math.max(1, opTimeoutSec)) * 1000,
      ...(localHints ? { localHints } : {}),
    };
    local = { executor, binding };
    if (!session) {
      const created = await api.createSession({
        ...(cmd.title ? { title: cmd.title } : {}), permissionMode: mode, ...(cmd.model ? { model: cmd.model } : {}),
        local: {
          root: label, name: binding.name, platform: process.platform, hostname: os.hostname(),
          fingerprint: createHash('sha256').update(`${os.hostname()}:${root}`).digest('hex'),
          ...(branch && branch !== 'HEAD' ? { gitBranch: branch } : {}),
        },
      });
      session = await api.getSession(created.id);
    }
  } else if (!session) {
    if (!cmd.folder) {
      const { folders } = await api.listFolders().catch(() => ({ folders: [] as Array<{ id: string; name: string }> }));
      const hint = folders.length ? `\nYour repo-backed folders:\n${folders.slice(0, 15).map((f) => `  ${f.id}  ${f.name}`).join('\n')}` : '';
      throw new UsageError(`choose where to work: --local [path] for a checkout on this machine, or --folder <id> for a repo-backed folder on the server.${hint}`);
    }
    const created = await api.createSession({ ...(cmd.title ? { title: cmd.title } : {}), ...(cmd.mode ? { permissionMode: cmd.mode } : {}), ...(cmd.model ? { model: cmd.model } : {}), folderId: cmd.folder });
    session = await waitReady(api, created.id, render);
  }
  const s = session!;

  const cleanup = async () => {
    if (!local) return;
    local.executor.killAll();
    await api.releaseClient(s.id, local.binding.clientId).catch(() => undefined);
  };

  // ── One turn (--once) — fast path kept untouched ──
  if (cmd.once) {
    const approver = new Approver(render, tty ? { question: (q) => ask(io, q) } : null);
    const ac = new AbortController();
    let sigints = 0;
    const onSigint = () => {
      sigints++;
      if (sigints > 1) { local?.executor.killAll(); process.exit(EXIT.interrupted); }
      ac.abort();
    };
    process.on('SIGINT', onSigint);
    try {
      const r = await runTurn({ api, sessionId: s.id, message: cmd.prompt!, render, approver, local, signal: ac.signal });
      if (!r.ok && r.message) render.error(r.message);
      if (cmd.json) render.emitJson({ type: 'turn_result', data: { sessionId: s.id, ...r } });
      return exitFor(r);
    } finally {
      process.off('SIGINT', onSigint);
      await cleanup();
    }
  }

  // ── Interactive TTY REPL ──
  const snapshots = local ? new TurnSnapshotStore(local.executor.root) : null;
  if (io.stdout.isTTY && !cmd.json) io.stdout.write(BRACKETED_PASTE_ENABLE);
  const rl = readline.createInterface({
    input: io.stdin,
    output: io.stdout,
    terminal: true,
    historySize: 200,
    completer: createInteractiveCompleter(local?.executor.root ?? null),
  });
  let closed = false;
  rl.on('close', () => { closed = true; });
  const asker: LineAsker = { question: (q) => new Promise((resolve) => { if (closed) resolve(''); else rl.question(q, resolve); }) };
  const approver = new Approver(render, asker);
  let current: AbortController | null = null;
  let turnsRun = 0;
  let totalOps = 0;
  rl.on('SIGINT', () => {
    if (current) {
      if (current.signal.aborted) { local?.executor.killAll(); rl.close(); return; }
      current.abort();
      return;
    }
    rl.close();
  });
  render.line(`${render.paint('bold', s.title)} ${render.paint('dim', `· ${s.id.slice(0, 8)} · ${s.permissionMode} mode · ${s.model || 'default'}${local ? ` · local ${local.binding.root}` : s.folder ? ` · ${s.folder.name}` : ''}`)}`);
  if (cmd.resume && s.recent?.length) {
    const last = [...s.recent].reverse().find((m) => m.role === 'assistant' && m.content.trim());
    if (last) render.info(`last reply: ${last.content.trim().split('\n')[0].slice(0, 160)}`);
  }
  render.info('Type a prompt (\\ for multiline, Tab completes /commands & @file). Ctrl-C stops a turn (twice to quit); /help for commands.');
  const turn = async (message: string) => {
    if (snapshots) {
      await snapshots.capture(message).catch(() => undefined);
    }
    current = new AbortController();
    turnsRun++;
    try {
      const r = await runTurn({ api, sessionId: s.id, message, render, approver, local, signal: current.signal });
      totalOps += r.opsExecuted;
      if (!r.ok && r.message) render.error(r.message);
      else if (r.status === 'stopped') render.info('Stopped.');
      if (r.status === 'disconnected' && local) render.warn('the run stopped because this client lost its connection; nothing more runs locally');
    } catch (err: any) {
      render.error(err instanceof ApiError ? err.message : String(err?.message ?? err));
    } finally {
      current = null;
    }
  };
  try {
    if (cmd.prompt) await turn(cmd.prompt);
    for (;;) {
      if (closed) break;
      const line = await readMultilinePrompt(
        asker,
        render.paint('cyan', '> '),
        render.paint('dim', '… '),
        () => closed,
      );
      if (line === null || closed) break;
      if (!line) continue;
      if (line === '/exit' || line === '/quit') break;
      if (line === '/help') {
        render.line(formatSlashHelp((st, t) => render.paint(st, t)));
        continue;
      }
      if (line === '/session' || line === '/status') {
        render.line(`${s.id}  ${s.permissionMode} mode  model=${s.model || 'default'}${local ? `  local ${local.binding.root}  sandbox=${local.executor.sandboxStatus.active ? local.executor.sandboxStatus.reason : 'off'}` : '  server workspace'}`);
        continue;
      }
      if (line === '/mode' || line.startsWith('/mode ')) {
        render.line(`Permission mode: ${s.permissionMode} (restart with --mode plan|ask|auto to change).`);
        continue;
      }
      if (line === '/model' || line.startsWith('/model ')) {
        render.line(`Active model: ${s.model || 'default'} (start a new session with --model <id> to switch).`);
        continue;
      }
      if (line === '/hooks') {
        render.line(local ? `Local project hooks: ${s.permissionMode === 'plan' ? 'disabled in plan mode' : (cmd.trustProjectHooks || config?.local?.trustProjectHooks ? 'trusted' : 'untrusted (pass --trust-hooks to enable .digby/hooks.json)')}` : 'Server-side .digby/hooks.json active in worktree.');
        continue;
      }
      if (line === '/sandbox') {
        render.line(local ? `OS sandbox: ${local.executor.sandboxStatus.reason} (active=${local.executor.sandboxStatus.active})` : 'Server workspace (container-isolated on server)');
        continue;
      }
      if (line === '/branch') {
        if (local) {
          const b = await gitOut(local.executor.root, ['rev-parse', '--abbrev-ref', 'HEAD']);
          const dirty = await gitOut(local.executor.root, ['status', '--short']);
          const changedCount = dirty ? dirty.split('\n').filter(Boolean).length : 0;
          render.line(`Git branch: ${b || '(not a git repo)'}${changedCount ? ` (${changedCount} changed path(s))` : ' (clean)'}`);
        } else {
          render.line(`Session branch: ${s.branch ?? '(server managed)'}`);
        }
        continue;
      }
      if (line === '/context') {
        render.line([
          `Session: ${s.id} (${s.title})`,
          `Model: ${s.model || 'default'} · Mode: ${s.permissionMode}`,
          `Workspace: ${local ? `local ${local.binding.root}` : s.folder ? s.folder.name : 'server'}`,
          `Snapshots: ${snapshots ? snapshots.count : 0} · Turns: ${turnsRun}`,
        ].join('\n'));
        continue;
      }
      if (line === '/insights') {
        const st = tree.stats;
        render.line(`Turns: ${turnsRun} · Tools: ${st.totalTools} (${st.failedTools} failed) · Subagents: ${st.subagents} · Local ops: ${totalOps}`);
        const treeLines = tree.renderLines((style, txt) => render.paint(style, txt));
        if (treeLines.length) render.line(treeLines.slice(-12).join('\n'));
        continue;
      }
      if (line === '/steer' || line.startsWith('/steer ')) {
        const steerMsg = line.slice('/steer'.length).trim();
        if (!steerMsg) {
          render.error('Usage: /steer <instruction>');
          continue;
        }
        await turn(`[Steering note] ${steerMsg}`);
        continue;
      }
      if (line === '/diff') {
        if (!snapshots) { render.info('/diff is available in --local mode.'); continue; }
        const rawDiff = await snapshots.diff();
        const colored = rawDiff
          .split('\n')
          .map((l) => (l.startsWith('+') && !l.startsWith('+++') ? render.paint('green', l) : l.startsWith('-') && !l.startsWith('---') ? render.paint('red', l) : l.startsWith('@@') ? render.paint('cyan', l) : l))
          .join('\n');
        render.line(colored);
        continue;
      }
      if (line === '/rewind' || line.startsWith('/rewind ')) {
        if (!snapshots) { render.info('/rewind is available in --local mode.'); continue; }
        const arg = line.slice('/rewind'.length).trim();
        if (arg === 'list') {
          const items = snapshots.list();
          render.line(items.length ? items.map((it) => `  #${it.turn}  ${it.createdAt}  ${it.label}`).join('\n') : '(no snapshots yet)');
          continue;
        }
        let turnNum: number | undefined;
        if (!arg) {
          const items = snapshots.list();
          if (items.length > 1) {
            const chosen = await selectRewindTurn(items, asker, (l) => render.line(l), (st, t) => render.paint(st, t));
            if (chosen === null) { render.info('Rewind cancelled.'); continue; }
            turnNum = chosen;
          }
        } else {
          turnNum = Number(arg);
          if (!Number.isInteger(turnNum) || turnNum < 1) {
            render.error('Usage: /rewind [turn-number | list]');
            continue;
          }
        }
        const res = await snapshots.rewind(turnNum);
        if (res.ok) render.info(res.message);
        else render.error(res.message);
        continue;
      }
      if (line.startsWith('/')) {
        const suggestions = fuzzyMatchSlashCommands(line).slice(0, 3).map((m) => m.command.name);
        render.info(suggestions.length ? `Unknown command "${line.split(/\s+/)[0]}". Did you mean: ${suggestions.join(', ')}? (Type /help)` : `Unknown command "${line.split(/\s+/)[0]}". Type /help.`);
        continue;
      }
      await turn(line);
    }
  } finally {
    if (io.stdout.isTTY && !cmd.json) io.stdout.write(BRACKETED_PASTE_DISABLE);
    rl.close();
    await cleanup();
  }
  return EXIT.ok;
}
