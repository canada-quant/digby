/**
 * Pure-Node interactive CLI composer & TUI helpers (zero runtime dependencies).
 *
 * Powers interactive TTY sessions in `digby code` while keeping `--once`,
 * `--json`, and non-TTY scripted runs on their untouched fast path:
 *  - Multiline paste & continuation (`\` trailing backslash + ANSI bracketed paste)
 *  - Fuzzy `/` slash command completion & categorized help menu
 *  - Live tool-progress spinner & nested subagent tree renderer
 *  - Interactive `/rewind` turn selector
 */

import type { Style } from '../render';
import { listWorkspaceFiles } from '../local/snapshots';
import type { LineAsker } from '../approvals';

export const BRACKETED_PASTE_START = '\u001b[200~';
export const BRACKETED_PASTE_END = '\u001b[201~';
export const BRACKETED_PASTE_ENABLE = '\u001b[?2004h';
export const BRACKETED_PASTE_DISABLE = '\u001b[?2004l';

export interface SlashCommandDef {
  name: string;
  usage: string;
  category: 'session' | 'workspace' | 'control';
  description: string;
  aliases?: string[];
}

export const SLASH_COMMANDS: readonly SlashCommandDef[] = [
  { name: '/help', usage: '/help', category: 'session', description: 'Show all interactive slash commands' },
  { name: '/status', usage: '/status', category: 'session', description: 'Show session ID, mode, model, workspace and sandbox', aliases: ['/session'] },
  { name: '/mode', usage: '/mode [ask|plan|auto]', category: 'session', description: 'Inspect or view permission mode' },
  { name: '/model', usage: '/model [id]', category: 'session', description: 'Show active coding model' },
  { name: '/hooks', usage: '/hooks', category: 'workspace', description: 'Show .digby/hooks.json trust & status' },
  { name: '/sandbox', usage: '/sandbox', category: 'workspace', description: 'Show kernel OS sandbox status' },
  { name: '/diff', usage: '/diff', category: 'workspace', description: 'Show colored working-tree diff (--local)' },
  { name: '/rewind', usage: '/rewind [n|list]', category: 'workspace', description: 'Interactively restore pre-turn snapshot (--local)' },
  { name: '/branch', usage: '/branch', category: 'workspace', description: 'Show current git branch and dirty state' },
  { name: '/context', usage: '/context', category: 'control', description: 'Show session context summary (model, files, snapshots)' },
  { name: '/insights', usage: '/insights', category: 'control', description: 'Show session turn, tool and local-op metrics' },
  { name: '/steer', usage: '/steer <instruction>', category: 'control', description: 'Send a high-priority steering instruction' },
  { name: '/exit', usage: '/exit', category: 'control', description: 'Leave the interactive REPL', aliases: ['/quit'] },
];

export interface FuzzySlashMatch {
  command: SlashCommandDef;
  score: number;
}

/**
 * Score a candidate slash command against a query (e.g. `/rw` → `/rewind`,
 * `/ctx` → `/context`, `/mod` → `/mode`, `/model`). Higher score = better match.
 * Returns null if the query is not a subsequence of the command name.
 */
export function scoreSlashCommand(query: string, candidate: string): number | null {
  const q = query.trim().toLowerCase().replace(/^\/+/, '');
  const c = candidate.toLowerCase().replace(/^\/+/, '');
  if (!q) return 10;
  if (c === q) return 1000;
  if (c.startsWith(q)) return 500 + Math.max(0, 50 - (c.length - q.length));
  const subIdx = c.indexOf(q);
  if (subIdx >= 0) return 300 - subIdx * 5;
  // Ordered fuzzy subsequence match
  let qi = 0;
  let score = 100;
  let lastMatch = -1;
  for (let ci = 0; ci < c.length && qi < q.length; ci++) {
    if (c[ci] === q[qi]) {
      if (lastMatch === ci - 1) score += 15; // consecutive bonus
      if (ci === 0 || c[ci - 1] === '-' || c[ci - 1] === '_') score += 20; // boundary bonus
      lastMatch = ci;
      qi++;
    } else {
      score -= 2;
    }
  }
  return qi === q.length ? Math.max(1, score) : null;
}

/** Return slash commands matching `input`, ranked best-first. Pure. */
export function fuzzyMatchSlashCommands(input: string): FuzzySlashMatch[] {
  const trimmed = input.trim();
  const q = trimmed.startsWith('/') ? trimmed.split(/\s+/)[0] : `/${trimmed}`;
  const matches: FuzzySlashMatch[] = [];
  for (const cmd of SLASH_COMMANDS) {
    let best = scoreSlashCommand(q, cmd.name);
    for (const alias of cmd.aliases ?? []) {
      const s = scoreSlashCommand(q, alias);
      if (s !== null && (best === null || s > best)) best = s - 1;
    }
    if (best !== null) matches.push({ command: cmd, score: best });
  }
  return matches.sort((a, b) => b.score - a.score || a.command.name.localeCompare(b.command.name));
}

/** Format the categorized `/help` menu for terminal display. Pure. */
export function formatSlashHelp(paint: (style: Style, text: string) => string = (_s, t) => t): string {
  const sections: Array<{ key: SlashCommandDef['category']; title: string }> = [
    { key: 'session', title: 'Session' },
    { key: 'workspace', title: 'Workspace' },
    { key: 'control', title: 'Control & Telemetry' },
  ];
  const lines: string[] = [paint('bold', 'Slash commands:')];
  for (const sec of sections) {
    lines.push(`  ${paint('cyan', sec.title)}`);
    for (const cmd of SLASH_COMMANDS.filter((c) => c.category === sec.key)) {
      lines.push(`    ${paint('bold', cmd.usage.padEnd(24))} ${paint('dim', cmd.description)}`);
    }
  }
  lines.push(paint('dim', '  Tips: end a line with \\ for multiline input; Tab completes /commands and @file paths.'));
  return lines.join('\n');
}

/**
 * Readline completer combining fuzzy `/` slash command completion with `@file`
 * workspace path completion.
 */
export function createInteractiveCompleter(root: string | null): (line: string) => [string[], string] {
  let cachedFiles: string[] = [];
  let cachedAt = 0;

  const getFiles = (): string[] => {
    if (!root) return [];
    const now = Date.now();
    if (now - cachedAt > 5_000) {
      cachedFiles = listWorkspaceFiles(root, 1_000);
      cachedAt = now;
    }
    return cachedFiles;
  };

  return (line: string): [string[], string] => {
    if (line.startsWith('/') && !line.includes(' ')) {
      const hits = fuzzyMatchSlashCommands(line).map((m) => m.command.name);
      return [hits.length ? hits : SLASH_COMMANDS.map((c) => c.name), line];
    }
    const atMatch = /(?:^|\s)(@[^\s]*)$/.exec(line);
    if (atMatch && root) {
      const token = atMatch[1];
      const prefix = token.slice(1).toLowerCase();
      const files = getFiles();
      const hits = files
        .filter((f) => f.toLowerCase().startsWith(prefix) || f.toLowerCase().includes(prefix))
        .slice(0, 30)
        .map((f) => `@${f}`);
      return [hits, token];
    }
    return [[], line];
  };
}

/**
 * Stateful multiline input assembler supporting:
 *  - Trailing `\` line continuation (strip trailing `\`, wait for next line)
 *  - ANSI bracketed paste (`\u001b[200~` ... `\u001b[201~`) so pasted multiline
 *    code blocks do not prematurely submit on internal newlines.
 */
export class MultilineBuffer {
  private lines: string[] = [];
  private inBracketedPaste = false;

  get active(): boolean {
    return this.lines.length > 0 || this.inBracketedPaste;
  }

  get pasting(): boolean {
    return this.inBracketedPaste;
  }

  reset(): void {
    this.lines = [];
    this.inBracketedPaste = false;
  }

  /**
   * Push one line from readline. Returns `{ complete: true, text }` when the
   * user finished the prompt, or `{ complete: false }` when more lines are needed.
   */
  pushLine(rawLine: string): { complete: boolean; text?: string } {
    let line = rawLine;

    if (line.includes(BRACKETED_PASTE_START)) {
      this.inBracketedPaste = true;
      line = line.split(BRACKETED_PASTE_START).join('');
    }
    if (this.inBracketedPaste) {
      if (line.includes(BRACKETED_PASTE_END)) {
        this.inBracketedPaste = false;
        line = line.split(BRACKETED_PASTE_END).join('');
        this.lines.push(line);
        const text = this.lines.join('\n').trim();
        this.lines = [];
        return { complete: true, text };
      }
      this.lines.push(line);
      return { complete: false };
    }

    // Trailing single backslash (not escaped `\\`) continues onto next line
    const trailingSlashes = /\\+$/.exec(line)?.[0].length ?? 0;
    if (trailingSlashes % 2 === 1) {
      this.lines.push(line.slice(0, -1));
      return { complete: false };
    }

    this.lines.push(line);
    const text = this.lines.join('\n').trim();
    this.lines = [];
    return { complete: true, text };
  }
}

/** Read one (possibly multiline) prompt through `asker`. */
export async function readMultilinePrompt(
  asker: LineAsker,
  primaryPrompt: string,
  continuationPrompt: string,
  isClosed: () => boolean = () => false,
): Promise<string | null> {
  const buf = new MultilineBuffer();
  for (;;) {
    if (isClosed()) return null;
    const promptStr = buf.active ? continuationPrompt : primaryPrompt;
    const raw = await asker.question(promptStr);
    if (isClosed()) return null;
    const res = buf.pushLine(raw);
    if (res.complete) return res.text ?? '';
  }
}

// ── Live tool-progress spinner & nested tree renderer ────────────────────────

export const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

export interface ToolTreeNode {
  id: string;
  kind: 'tool' | 'subagent';
  name: string;
  detail: string;
  status: 'running' | 'done' | 'failed';
  startedAt: number;
  finishedAt?: number;
  preview?: string;
  children: ToolTreeNode[];
}

/** Tracks in-flight and completed tools/subagents as a compact ANSI tree. */
export class ToolProgressTree {
  private readonly roots: ToolTreeNode[] = [];
  private activeSubagent: ToolTreeNode | null = null;
  private seq = 0;
  private frame = 0;

  startTool(name: string, detail: string, now = Date.now()): string {
    const id = `t-${++this.seq}`;
    const node: ToolTreeNode = { id, kind: 'tool', name, detail, status: 'running', startedAt: now, children: [] };
    if (this.activeSubagent) this.activeSubagent.children.push(node);
    else this.roots.push(node);
    return id;
  }

  finishTool(nameOrId: string, opts: { failed: boolean; preview?: string }, now = Date.now()): boolean {
    const findTarget = (list: ToolTreeNode[]): ToolTreeNode | null => {
      for (let i = list.length - 1; i >= 0; i--) {
        const n = list[i];
        const childHit = findTarget(n.children);
        if (childHit) return childHit;
        if (n.status === 'running' && (n.id === nameOrId || n.name === nameOrId)) return n;
      }
      return null;
    };
    const target = findTarget(this.roots);
    if (!target) return false;
    target.status = opts.failed ? 'failed' : 'done';
    target.finishedAt = now;
    if (opts.preview) target.preview = opts.preview;
    return true;
  }

  startSubagent(role: string, title: string, now = Date.now()): string {
    const id = `sa-${++this.seq}`;
    const node: ToolTreeNode = { id, kind: 'subagent', name: role, detail: title, status: 'running', startedAt: now, children: [] };
    this.roots.push(node);
    this.activeSubagent = node;
    return id;
  }

  finishSubagent(title?: string, now = Date.now()): void {
    const node = this.activeSubagent;
    if (!node) return;
    node.status = 'done';
    node.finishedAt = now;
    if (title) node.detail = title;
    this.activeSubagent = null;
  }

  tickSpinner(): string {
    const glyph = SPINNER_FRAMES[this.frame % SPINNER_FRAMES.length];
    this.frame = (this.frame + 1) % SPINNER_FRAMES.length;
    return glyph;
  }

  get stats(): { totalTools: number; failedTools: number; runningTools: number; subagents: number } {
    let totalTools = 0;
    let failedTools = 0;
    let runningTools = 0;
    let subagents = 0;
    const walk = (list: ToolTreeNode[]) => {
      for (const n of list) {
        if (n.kind === 'subagent') subagents++;
        else {
          totalTools++;
          if (n.status === 'failed') failedTools++;
          if (n.status === 'running') runningTools++;
        }
        walk(n.children);
      }
    };
    walk(this.roots);
    return { totalTools, failedTools, runningTools, subagents };
  }

  reset(): void {
    this.roots.length = 0;
    this.activeSubagent = null;
  }

  renderLines(paint: (style: Style, text: string) => string = (_s, t) => t, now = Date.now()): string[] {
    const spinner = SPINNER_FRAMES[this.frame % SPINNER_FRAMES.length];
    const lines: string[] = [];
    const renderList = (list: ToolTreeNode[], prefix: string) => {
      list.forEach((n, idx) => {
        const last = idx === list.length - 1;
        const branch = last ? '└─' : '├─';
        const icon = n.status === 'running'
          ? paint('cyan', spinner)
          : n.status === 'failed'
            ? paint('red', '✗')
            : paint('green', '✓');
        const elapsedMs = Math.max(0, (n.finishedAt ?? now) - n.startedAt);
        const elapsed = elapsedMs >= 1000 ? `${(elapsedMs / 1000).toFixed(1)}s` : `${elapsedMs}ms`;
        const label = n.kind === 'subagent' ? paint('magenta', `[${n.name}]`) : paint('bold', n.name);
        const det = n.detail ? ` ${paint('gray', n.detail)}` : '';
        const prev = n.preview && n.status !== 'running' ? `  ${paint('dim', n.preview)}` : '';
        lines.push(`${prefix}${branch} ${icon} ${label}${det} ${paint('dim', `(${elapsed})`)}${prev}`);
        if (n.children.length) {
          renderList(n.children, `${prefix}${last ? '   ' : '│  '}`);
        }
      });
    };
    renderList(this.roots, '  ');
    return lines;
  }
}

// ── Interactive /rewind turn selector ────────────────────────────────────────

export interface SnapshotSummaryItem {
  turn: number;
  label: string;
  createdAt: string;
  files: number;
}

/**
 * Display numbered pre-turn snapshots and let the user choose which turn to
 * restore (Enter = latest, `c`/`cancel`/blank-with-invalid = abort).
 */
export async function selectRewindTurn(
  items: SnapshotSummaryItem[],
  asker: LineAsker,
  writeLine: (s: string) => void,
  paint: (style: Style, text: string) => string = (_s, t) => t,
): Promise<number | null> {
  if (!items.length) {
    writeLine(paint('dim', '(no snapshots captured yet)'));
    return null;
  }
  const latest = items[items.length - 1];
  writeLine(paint('bold', 'Select snapshot to rewind to:'));
  for (const it of items) {
    const marker = it.turn === latest.turn ? paint('cyan', ' (latest)') : '';
    writeLine(`  ${paint('bold', `#${it.turn}`)}  ${paint('dim', it.createdAt)}  ${it.label || '(pre-turn)'} ${paint('dim', `[${it.files} files]`)}${marker}`);
  }
  const raw = (await asker.question(paint('cyan', `Rewind to turn [#${latest.turn}, or "c" to cancel]: `))).trim().toLowerCase();
  if (!raw) return latest.turn;
  if (raw === 'c' || raw === 'cancel' || raw === 'q' || raw === 'n') return null;
  const parsed = Number(raw.replace(/^#/, ''));
  if (!Number.isInteger(parsed) || !items.some((i) => i.turn === parsed)) {
    writeLine(paint('red', `Invalid snapshot "${raw}" — rewind cancelled.`));
    return null;
  }
  return parsed;
}
