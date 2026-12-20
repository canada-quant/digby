/**
 * Periodic concise progress digests for background tasks — chats AND coding sessions.
 *
 * When a background task runs (a deep-research child chat, a background chat
 * continuation, a spawned coding sub-session, or a background delegated worker),
 * users otherwise stare at a spinning loader for minutes with no idea what is
 * happening. This module observes the task's live events and distills them every
 * ~15s (first beat at 10s, quiet check-in at 30s) into ONE short, plain-English
 * update — never model/vendor names, raw tool ids, HTTP codes, token counts, or
 * repetitive boilerplate.
 *
 * Pure core (`BackgroundDigestTracker`) + thin timer driver
 * (`createBackgroundDigestLoop`). Zero I/O — callers decide where to deliver
 * each digest (TaskCard persist + SSE emit, or live subagent_progress).
 */

import { leaksArchitecture, scrubStatusLine } from '../../crossmodel/view/disclosure-scrub';

/** First digest fires once at least this much time has passed AND real activity arrived. */
export const BACKGROUND_DIGEST_FIRST_MS = 10_000;
/** Standard cadence between updates when new activity has occurred. */
export const BACKGROUND_DIGEST_INTERVAL_MS = 15_000;
/** Quiet check-in cadence when one long operation is still in flight with no new events. */
export const BACKGROUND_DIGEST_QUIET_MS = 30_000;
/** Max digest updates kept on a task card (oldest drop first). */
export const TASK_UPDATES_MAX = 8;
/** Max length of one digest sentence. */
export const TASK_UPDATE_SUMMARY_MAX_CHARS = 220;

export interface TaskProgressUpdate {
  /** ISO timestamp when this digest was recorded. */
  at: string;
  /** Concise, user-friendly plain-English summary of recent progress (≤ 220 chars). */
  summary: string;
}

export interface BackgroundDigestOptions {
  /** Clock injection for deterministic tests (defaults to Date.now). */
  now?: () => number;
  /** Override first-beat delay (ms). Default: 10s. */
  firstMs?: number;
  /** Override active-progress cadence (ms). Default: 15s. */
  intervalMs?: number;
  /** Override quiet check-in cadence (ms). Default: 30s. */
  quietMs?: number;
  /** Cap on stored update history. Default: 8. */
  maxUpdates?: number;
  /** Optional subject label (e.g. "research", "sub-session") for fallback copy. */
  subject?: string;
}

// ── Helpers (pure) ──────────────────────────────────────────────────────────

const clip = (s: unknown, n: number): string => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const quoted = (s: string): string => `“${s}”`;

/** Last path segment of a file path ("backend/src/auth/login.ts" → "login.ts"). */
function baseName(raw: unknown): string {
  const s = String(raw ?? '').trim().replace(/[\\/]+$/, '');
  if (!s) return '';
  const seg = s.split(/[\\/]/).pop() ?? '';
  return seg.length > 48 ? `${seg.slice(0, 45)}…` : seg;
}

/** Bare hostname ("https://www.reuters.com/world/x" → "reuters.com"). Skips search-engine hosts. */
function cleanHost(raw: unknown): string {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    const host = new URL(s.includes('://') ? s : `https://${s}`).hostname.toLowerCase().replace(/^www\./, '');
    if (!host || /^(google\.[a-z.]+|bing\.com|duckduckgo\.com|search\.yahoo\.com|vertexaisearch\.cloud\.google\.com|docs\.brightdata\.com)$/.test(host)) {
      return '';
    }
    return host.slice(0, 48);
  } catch {
    return '';
  }
}

/** Plain-language classification of a shell command (never leaks raw shell flags or secrets). */
function describeCommand(cmd: unknown): string {
  const c = String(cmd ?? '').trim();
  if (!c) return 'running a command';
  if (/\b(jest|vitest|pytest|phpunit|cargo test|go test|rspec|mocha|npm (?:run )?test|yarn test|pnpm test)\b/i.test(c)) return 'running tests';
  if (/\b(tsc\b|typecheck|mypy|pyright|cargo check)\b/i.test(c)) return 'running a typecheck';
  if (/\b(eslint|lint|prettier|ruff|flake8|clippy)\b/i.test(c)) return 'checking code style';
  if (/\b(npm (?:run )?build|yarn build|pnpm build|next build|vite build|webpack|cargo build|go build|make\b|docker build)\b/i.test(c)) return 'building the project';
  if (/\b(npm (?:ci|install)|yarn install|pnpm install|pip install|poetry install|uv sync)\b/i.test(c)) return 'installing dependencies';
  if (/\b(git (?:status|diff|log|show|branch))\b/i.test(c)) return 'checking git changes';
  if (/\b(git (?:commit|push|rebase|merge|checkout))\b/i.test(c)) return 'updating git branch';
  if (/\b(prisma|migrate)\b/i.test(c)) return 'checking database schema';
  if (/\b(curl|wget)\b/i.test(c)) return 'checking an endpoint';
  if (/\b(python3?|node)\b/i.test(c)) return 'running a script';
  return 'running a command';
}

/** Plain app name for connected-integration tool prefixes. */
function integrationAppForTool(name: string): string | null {
  const n = name.toLowerCase();
  if (/^(gmail|google_|gcal|gdrive|gdocs|gsheets)/.test(n)) return 'Google Workspace';
  if (/^(microsoft_|outlook_|onedrive_|teams_)/.test(n)) return 'Microsoft 365';
  if (/^slack_/.test(n)) return 'Slack';
  if (/^asana_/.test(n)) return 'Asana';
  if (/^github_/.test(n)) return 'GitHub';
  if (/^xero_/.test(n)) return 'Xero';
  if (/^plaid_/.test(n)) return 'bank accounts';
  if (/^(x_|twitter_)/.test(n)) return 'X';
  if (/^imessage_/.test(n)) return 'iMessages';
  if (/^apple_calendar/.test(n)) return 'Mac Calendar';
  if (/^discord_/.test(n)) return 'Discord';
  if (/^telegram_/.test(n)) return 'Telegram';
  return null;
}

/** True for harness heartbeat lines ("Still digging — 1:32 so far…"). */
function isHeartbeatLine(s: string): boolean {
  return /^Still\b.*—\s*\d+:\d{2}\s+so far/i.test(s.trim());
}

/** Clean a helper / researcher display name — never surface raw model ids. */
function cleanHelperName(raw: unknown): string {
  const s = clip(raw, 48);
  if (!s) return 'a helper';
  if (leaksArchitecture(s)) return 'a helper';
  if (/^double[_ ]checker$/i.test(s)) return 'Double Checker';
  if (/^triple[_ ]checker$/i.test(s)) return 'Triple Checker';
  if (/^web[_ ]researcher$/i.test(s)) return 'a researcher';
  if (/^code[_ ]?reviewer$/i.test(s) || /^reviewer$/i.test(s)) return 'a reviewer';
  if (/^explorer$/i.test(s)) return 'an explorer';
  return s;
}

/** Join up to N unique labels nicely: ["a", "b", "c", "d"] with max=2 → "a, b and 2 more". */
function formatList(items: readonly string[], max = 2, unit = 'more'): string {
  const uniq: string[] = [];
  for (const x of items) {
    if (x && !uniq.includes(x)) uniq.push(x);
  }
  if (!uniq.length) return '';
  if (uniq.length <= max) return uniq.join(', ');
  return `${uniq.slice(0, max).join(', ')} and ${uniq.length - max} ${unit}`;
}

/** Hard architecture/vendor/credential leak detector for composed summaries (never clobbers user filenames like rate-limit.ts). */
const DIGEST_HARD_LEAK_RE = /\b(?:kimi|moonshot|glm|zhipu|z\.ai|zai|deepseek|qwen|dashscope|alibaba|openai|chatgpt|gpt-?\d[\w.-]*|gemini|grok|xai|anthropic|claude|llama|mistral|cohere|litellm|vllm|ollama|openrouter|lm ?studio|brightdata)\b|\b[a-z0-9][a-z0-9._-]{1,40}:[A-Za-z0-9][A-Za-z0-9._-]{1,60}\b|\bHTTP\s*[45]\d\d\b|\b(?:coding|lead|helper|checker|fallback)\s+seat\b|\b[A-Z][A-Z0-9]*_API_KEY\b/iu;

/** Ensure the finished digest line stays plain-English, concise, and free of model/vendor/infra leaks. */
export function sanitizeDigestSummary(raw: string): string {
  const collapsed = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (DIGEST_HARD_LEAK_RE.test(collapsed)) {
    const scrubbed = scrubStatusLine(collapsed);
    return scrubbed.slice(0, TASK_UPDATE_SUMMARY_MAX_CHARS);
  }
  if (collapsed.length <= TASK_UPDATE_SUMMARY_MAX_CHARS) return collapsed;
  return `${collapsed.slice(0, TASK_UPDATE_SUMMARY_MAX_CHARS - 1).trimEnd()}…`;
}

// ── Window activity accumulator ─────────────────────────────────────────────

interface WindowStats {
  searches: string[];
  hostsRead: string[];
  filesRead: string[];
  filesEdited: string[];
  commands: string[];
  appsChecked: string[];
  checkedNotes: boolean;
  ranPython: boolean;
  browsed: string[];
  helpersStarted: string[];
  helpersFinished: string[];
  verifyRunning: boolean;
  verifyPassed: boolean | null;
  prOpened: boolean;
  branchPushed: boolean;
  plainProgress: string;
  eventCount: number;
}

function emptyWindow(): WindowStats {
  return {
    searches: [],
    hostsRead: [],
    filesRead: [],
    filesEdited: [],
    commands: [],
    appsChecked: [],
    checkedNotes: false,
    ranPython: false,
    browsed: [],
    helpersStarted: [],
    helpersFinished: [],
    verifyRunning: false,
    verifyPassed: null,
    prOpened: false,
    branchPushed: false,
    plainProgress: '',
    eventCount: 0,
  };
}

function pushUnique(arr: string[], val: string, cap = 12): void {
  if (!val || arr.includes(val) || arr.length >= cap) return;
  arr.push(val);
}

// ── Pure state machine ──────────────────────────────────────────────────────

export class BackgroundDigestTracker {
  private readonly nowFn: () => number;
  private readonly firstMs: number;
  private readonly intervalMs: number;
  private readonly quietMs: number;
  private readonly maxUpdates: number;
  private readonly subject: string;

  private readonly startedAtMs: number;
  private lastEmitAtMs: number | null = null;
  private lastSummary = '';
  private quietStreak = 0;

  private window: WindowStats = emptyWindow();
  private readonly updates: TaskProgressUpdate[] = [];

  // Cumulative totals across the whole run (for grounded context in digests).
  private totalActionsDone = 0;
  private totalSourcesRead = 0;
  private totalFilesEdited = 0;
  private activeHelpers = new Set<string>();
  private activeOperation = '';
  private writingStarted = false;
  private planDone = 0;
  private planTotal = 0;
  private currentPlanStep = '';

  constructor(opts: BackgroundDigestOptions = {}) {
    this.nowFn = opts.now ?? Date.now;
    this.firstMs = Math.max(1_000, opts.firstMs ?? BACKGROUND_DIGEST_FIRST_MS);
    this.intervalMs = Math.max(2_000, opts.intervalMs ?? BACKGROUND_DIGEST_INTERVAL_MS);
    this.quietMs = Math.max(this.intervalMs, opts.quietMs ?? BACKGROUND_DIGEST_QUIET_MS);
    this.maxUpdates = Math.max(1, opts.maxUpdates ?? TASK_UPDATES_MAX);
    this.subject = clip(opts.subject, 40);
    this.startedAtMs = this.nowFn();
  }

  /** Current plan step counts if the task reported a plan, else undefined. */
  planSteps(): { done: number; total: number } | undefined {
    return this.planTotal > 0 ? { done: this.planDone, total: this.planTotal } : undefined;
  }

  /** Immutable snapshot of emitted digest updates (oldest first, capped). */
  history(): TaskProgressUpdate[] {
    return this.updates.slice();
  }

  /** True if enough time has passed for the next digest beat. */
  due(nowMs: number = this.nowFn()): boolean {
    if (this.lastEmitAtMs === null) {
      const elapsed = nowMs - this.startedAtMs;
      if (this.window.eventCount > 0 && elapsed >= this.firstMs) return true;
      return elapsed >= this.quietMs;
    }
    const sinceLast = nowMs - this.lastEmitAtMs;
    if (this.window.eventCount > 0) return sinceLast >= this.intervalMs;
    return sinceLast >= this.quietMs && this.quietStreak < 2;
  }

  /** Ingest one live event from a chat agent, coding agent, or worker stream. */
  observe(type: string, data: any): void {
    if (!type) return;
    const d = data && typeof data === 'object' ? data : {};

    // Normalize chat-agent's `agent-activity` wrapper into the same paths.
    if (type === 'agent-activity') {
      if (d.kind === 'tool') {
        this.observeToolCall(String(d.name ?? ''), d.args ?? (d.detail ? { detail: d.detail } : {}));
      } else if (d.kind === 'tool_done') {
        this.totalActionsDone += 1;
        this.window.eventCount += 1;
      } else if (d.kind === 'sub_start') {
        this.observeSubStart(d.label || d.role, d.detail);
      } else if (d.kind === 'sub_end') {
        this.observeSubEnd(d.label || d.role);
      }
      return;
    }

    if (type === 'tool_call') {
      this.observeToolCall(String(d.name ?? ''), d.args);
      return;
    }

    if (type === 'tool_result') {
      this.totalActionsDone += 1;
      this.window.eventCount += 1;
      return;
    }

    if (type === 'plan_update' && d.plan && Array.isArray(d.plan.steps)) {
      const steps = d.plan.steps as Array<{ status?: string; title?: string; text?: string; description?: string }>;
      this.planTotal = steps.length;
      this.planDone = steps.filter((s) => s?.status === 'completed' || s?.status === 'done').length;
      const active = steps.find((s) => s?.status === 'in_progress') ?? steps.find((s) => s?.status === 'pending');
      const title = clip(active?.title ?? active?.text ?? active?.description ?? '', 64);
      if (title && title !== this.currentPlanStep) {
        this.currentPlanStep = title;
        this.window.eventCount += 1;
      }
      return;
    }

    if (type === 'subagent_start') {
      this.observeSubStart(d.role, d.title);
      return;
    }

    if (type === 'subagent_end') {
      this.observeSubEnd(d.role || d.title);
      return;
    }

    if (type === 'verify_start') {
      this.window.verifyRunning = true;
      this.window.verifyPassed = null;
      this.activeOperation = 'running verification checks';
      this.window.eventCount += 1;
      return;
    }

    if (type === 'verify_result') {
      this.window.verifyRunning = false;
      this.window.verifyPassed = d.passed === true;
      this.activeOperation = d.passed === true ? 'wrapping up after checks passed' : 'fixing a check failure';
      this.window.eventCount += 1;
      return;
    }

    if (type === 'pr_opened') {
      this.window.prOpened = true;
      this.window.eventCount += 1;
      return;
    }

    if (type === 'branch_pushed') {
      this.window.branchPushed = true;
      this.window.eventCount += 1;
      return;
    }

    if (type === 'progress') {
      const msg = clip(d.message, 160);
      if (!msg || isHeartbeatLine(msg)) return;
      // Ignore noisy/operator stages and anything that leaks internal architecture.
      const stage = String(d.stage ?? '');
      if (['container', 'tool-groups', 'tool-group', 'tool-limit', 'transcript-repair', 'compact', 'reflect', 'loop', 'monitor', 'plugins', 'isolation', 'seat-fallback', 'background', 'digest'].includes(stage)) return;
      if (leaksArchitecture(msg)) return;
      this.window.plainProgress = msg;
      this.window.eventCount += 1;
      return;
    }

    if ((type === 'text' || type === 'chunk') && !this.writingStarted) {
      const delta = String(d.delta ?? d.content ?? '').trim();
      if (delta.length >= 40) {
        this.writingStarted = true;
        this.activeOperation = 'writing up the findings';
        this.window.eventCount += 1;
      }
    }
  }

  private observeSubStart(roleOrLabel: unknown, titleOrDetail: unknown): void {
    const who = cleanHelperName(roleOrLabel);
    this.activeHelpers.add(who);
    const detail = clip(titleOrDetail, 50);
    const label = detail && detail.toLowerCase() !== who.toLowerCase() && !leaksArchitecture(detail)
      ? `${who} (${detail})`
      : who;
    pushUnique(this.window.helpersStarted, label, 4);
    this.activeOperation = `waiting on ${who}`;
    this.window.eventCount += 1;
  }

  private observeSubEnd(roleOrLabel: unknown): void {
    const who = cleanHelperName(roleOrLabel);
    this.activeHelpers.delete(who);
    pushUnique(this.window.helpersFinished, who, 4);
    this.window.eventCount += 1;
  }

  private observeToolCall(name: string, rawArgs: any): void {
    if (!name) return;
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    const detail = clip(args.detail, 80);
    this.window.eventCount += 1;

    // Web search
    if (name === 'search_engine' || name === 'web_pipe' || name === 'youtube_pipe') {
      const q = clip(args.query ?? detail, 56);
      if (q) pushUnique(this.window.searches, q, 4);
      this.activeOperation = q ? `searching for ${quoted(q)}` : 'searching the web';
      return;
    }

    // Reading web pages
    if (name.startsWith('scrape') || name === 'fetch_url' || name === 'web_fetch') {
      const host = cleanHost(args.url ?? detail);
      if (host) pushUnique(this.window.hostsRead, host, 6);
      else if (Array.isArray(args.urls)) {
        for (const u of args.urls.slice(0, 4)) {
          const h = cleanHost(u);
          if (h) pushUnique(this.window.hostsRead, h, 6);
        }
      }
      this.totalSourcesRead += Array.isArray(args.urls) ? Math.max(1, args.urls.length) : 1;
      this.activeOperation = host ? `reading ${host}` : 'reading web sources';
      return;
    }

    if (name === 'browser_task' || name === 'computer_task') {
      const task = clip(args.task ?? args.url ?? detail, 56);
      const host = cleanHost(args.url);
      if (host) pushUnique(this.window.hostsRead, host, 6);
      else if (task) pushUnique(this.window.browsed, task, 3);
      this.activeOperation = host ? `browsing ${host}` : 'browsing the web';
      return;
    }

    // Reading / inspecting workspace files
    if (['read_file', 'view_image', 'list_dir', 'glob', 'grep', 'ast_search', 'search_code_semantic', 'lsp_diagnostics', 'lsp_definition', 'lsp_references', 'read_session_file', 'list_session_files'].includes(name)) {
      const f = baseName(args.path ?? args.file ?? args.target ?? args.filePath);
      if (f) pushUnique(this.window.filesRead, f, 8);
      this.activeOperation = f ? `reviewing ${f}` : 'exploring the codebase';
      return;
    }

    // Editing / creating files & documents
    if (['edit_file', 'write_file', 'apply_patch', 'create_file', 'delete_file', 'lsp_rename', 'create_document', 'update_document', 'fill_pdf_form', 'create_canvas', 'update_canvas', 'patch_canvas', 'generate_image', 'generate_video'].includes(name)) {
      const f = baseName(args.path ?? args.file ?? args.filename ?? args.title ?? args.name);
      if (f) pushUnique(this.window.filesEdited, f, 8);
      this.totalFilesEdited += 1;
      this.activeOperation = f ? `updating ${f}` : 'making changes';
      return;
    }

    // Running shell commands / background processes
    if (name === 'run_command' || name === 'start_background_process' || name === 'wait_for_process_output') {
      const desc = describeCommand(args.command ?? args.cmd ?? args.name ?? detail);
      pushUnique(this.window.commands, desc, 4);
      this.activeOperation = desc;
      return;
    }

    // Python code interpreter
    if (name === 'run_python') {
      this.window.ranPython = true;
      this.activeOperation = 'running Python analysis';
      return;
    }

    // Memory / notes / knowledge base
    if (['search_memory', 'list_memory', 'search_chats', 'get_chat_messages', 'read_document', 'list_knowledge_documents', 'get_canvas', 'list_canvases'].includes(name)) {
      this.window.checkedNotes = true;
      this.activeOperation = 'checking notes and saved files';
      return;
    }

    // Git / PR
    if (name === 'open_pull_request') {
      this.window.prOpened = true;
      this.activeOperation = 'opening a pull request';
      return;
    }
    if (name.startsWith('git_')) {
      pushUnique(this.window.commands, 'checking git changes', 4);
      this.activeOperation = 'checking git changes';
      return;
    }

    // Connected apps
    const app = integrationAppForTool(name);
    if (app) {
      pushUnique(this.window.appsChecked, app, 4);
      this.activeOperation = `checking ${app}`;
      return;
    }

    // Delegation / sub-session
    if (name === 'delegate' || name === 'delegate_parallel' || name === 'start_coding_session') {
      const t = clip(args.title ?? args.task ?? detail, 50);
      this.activeOperation = t ? `coordinating ${t}` : 'coordinating a helper';
    }
  }

  /**
   * Produce and record the next digest update if there is anything worth telling
   * the user. Returns null when nothing meaningful changed (avoids spam).
   */
  flush(nowMs: number = this.nowFn()): TaskProgressUpdate | null {
    const w = this.window;
    const hasFreshActivity = w.eventCount > 0;
    const summary = hasFreshActivity ? this.composeActiveSummary(w) : this.composeQuietSummary();
    const cleaned = sanitizeDigestSummary(summary);
    this.window = emptyWindow();

    if (!cleaned || cleaned === this.lastSummary) {
      this.lastEmitAtMs = nowMs;
      if (!hasFreshActivity) this.quietStreak += 1;
      return null;
    }

    this.lastEmitAtMs = nowMs;
    this.lastSummary = cleaned;
    this.quietStreak = hasFreshActivity ? 0 : this.quietStreak + 1;

    const entry: TaskProgressUpdate = { at: new Date(nowMs).toISOString(), summary: cleaned };
    this.updates.push(entry);
    if (this.updates.length > this.maxUpdates) {
      this.updates.splice(0, this.updates.length - this.maxUpdates);
    }
    return entry;
  }

  private composeActiveSummary(w: WindowStats): string {
    const clauses: string[] = [];

    // 1. Plan step context (coding sub-sessions / structured plans).
    const planPrefix = this.planTotal > 0
      ? `Step ${Math.min(this.planDone + 1, this.planTotal)} of ${this.planTotal}${this.currentPlanStep ? ` (${this.currentPlanStep})` : ''}: `
      : '';

    // 2. Concrete milestones first (PR opened, verification result, helpers finished).
    if (w.prOpened) clauses.push('opened a pull request');
    else if (w.branchPushed) clauses.push('pushed the latest changes');

    if (w.verifyPassed === true) clauses.push('verification checks passed');
    else if (w.verifyPassed === false) clauses.push('fixing a failed check');
    else if (w.verifyRunning) clauses.push('running verification checks');

    if (w.helpersFinished.length) {
      clauses.push(`${formatList(w.helpersFinished, 2, 'other helpers')} finished`);
    }

    // 3. Code edits & commands (coding tasks).
    if (w.filesEdited.length) {
      clauses.push(`updating ${formatList(w.filesEdited, 2, 'other files')}`);
    } else if (w.filesRead.length) {
      clauses.push(`reviewing ${formatList(w.filesRead, 2, 'other files')}`);
    }

    if (w.commands.length && !w.verifyRunning && w.verifyPassed === null) {
      clauses.push(w.commands[w.commands.length - 1]);
    }

    // 4. Research / web / integrations.
    if (w.searches.length) {
      clauses.push(`searching for ${quoted(w.searches[w.searches.length - 1])}`);
    }
    if (w.hostsRead.length) {
      const count = w.hostsRead.length;
      clauses.push(`reading ${count === 1 ? w.hostsRead[0] : `${count} sources (${formatList(w.hostsRead, 2, 'more')})`}`);
    } else if (w.browsed.length) {
      clauses.push(`browsing ${w.browsed[w.browsed.length - 1]}`);
    }
    if (w.appsChecked.length) {
      clauses.push(`checking ${formatList(w.appsChecked, 2, 'other apps')}`);
    }
    if (w.ranPython) {
      clauses.push('running Python analysis');
    }
    if (w.checkedNotes && clauses.length === 0) {
      clauses.push('checking notes and saved files');
    }

    // 5. Active helpers still working in parallel.
    if (w.helpersStarted.length && clauses.length < 2) {
      clauses.push(`${formatList(w.helpersStarted, 2, 'more')} digging in alongside`);
    }

    // 6. Drafting final answer once prose begins.
    if (this.writingStarted && clauses.length === 0) {
      const contextBit = this.totalSourcesRead > 0
        ? ` after reviewing ${this.totalSourcesRead} source${this.totalSourcesRead === 1 ? '' : 's'}`
        : this.totalFilesEdited > 0
          ? ` after updating ${this.totalFilesEdited} file${this.totalFilesEdited === 1 ? '' : 's'}`
          : '';
      clauses.push(`pulling the full answer together${contextBit}`);
    }

    // 7. Fallback to clean plain-language progress line if no structured tool beat ran.
    if (!clauses.length && w.plainProgress) {
      const p = w.plainProgress.replace(/\.+$/, '').replace(/…$/, '').trim();
      if (p) return `${planPrefix}${p}.`;
    }

    if (!clauses.length) {
      if (this.activeHelpers.size > 0) {
        const who = formatList([...this.activeHelpers], 2, 'more');
        clauses.push(`${who} still working through the details`);
      } else if (this.activeOperation) {
        clauses.push(this.activeOperation);
      } else {
        return '';
      }
    }

    const joined = clauses.slice(0, 2).join('; ');
    const lead = planPrefix ? `${planPrefix}${joined}` : `${joined.charAt(0).toUpperCase()}${joined.slice(1)}`;
    return /[.!?…]$/.test(lead) ? lead : `${lead}.`;
  }

  private composeQuietSummary(): string {
    const stepNote = this.planTotal > 0
      ? ` on step ${Math.min(this.planDone + 1, this.planTotal)} of ${this.planTotal}${this.currentPlanStep ? ` (${this.currentPlanStep})` : ''}`
      : '';

    if (this.writingStarted) {
      return `Still writing up the final summary${stepNote}.`;
    }
    if (this.activeHelpers.size > 0) {
      const who = formatList([...this.activeHelpers], 2, 'more');
      const countBit = this.totalSourcesRead > 0 ? ` (${this.totalSourcesRead} source${this.totalSourcesRead === 1 ? '' : 's'} reviewed so far)` : '';
      return `Waiting on ${who} to wrap up${countBit}.`;
    }
    if (this.activeOperation) {
      const countBit = this.totalActionsDone >= 3 ? ` (${this.totalActionsDone} steps completed so far)` : '';
      return `Still ${this.activeOperation}${stepNote}${countBit}.`;
    }
    if (stepNote) {
      return `Still working${stepNote}.`;
    }
    if (this.subject) {
      return `Still working on ${this.subject} — pulling details together.`;
    }
    return '';
  }
}

// ── Thin timer driver ───────────────────────────────────────────────────────

export interface BackgroundDigestLoopOptions extends BackgroundDigestOptions {
  /** Called whenever a new concise digest update is ready. Serialized; errors swallowed. */
  onUpdate: (update: TaskProgressUpdate, tracker: BackgroundDigestTracker) => Promise<void> | void;
  /** How often the loop checks `tracker.due()`. Default: 5s. */
  pollMs?: number;
}

export interface BackgroundDigestLoop {
  observe(type: string, data: any): void;
  tracker: BackgroundDigestTracker;
  stop(): void;
}

/**
 * Start a lightweight periodic digest timer around a background task.
 * Safe to stop multiple times; unref'd so it never holds Node open.
 */
export function createBackgroundDigestLoop(opts: BackgroundDigestLoopOptions): BackgroundDigestLoop {
  const tracker = new BackgroundDigestTracker(opts);
  const pollMs = Math.max(1_000, opts.pollMs ?? 5_000);
  let stopped = false;
  let inFlight = false;

  const tick = () => {
    if (stopped || inFlight) return;
    if (!tracker.due()) return;
    const update = tracker.flush();
    if (!update) return;
    inFlight = true;
    Promise.resolve()
      .then(() => opts.onUpdate(update, tracker))
      .catch(() => { /* digest updates are best-effort — never break the task */ })
      .finally(() => { inFlight = false; });
  };

  const timer = setInterval(tick, pollMs);
  (timer as any)?.unref?.();

  return {
    observe: (type, data) => { if (!stopped) tracker.observe(type, data); },
    tracker,
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
}
