/**
 * Pure transcript & background-progress helpers for FrontierWorkspace (mobile).
 *
 * Mirrors web's minimal-view (`frontend/lib/view-mode.ts`), machine-turn
 * classification (`frontend/lib/machine-wake.ts`), and coding-stream progress
 * formatting so:
 *   - Server-withheld minimal-view stubs (`metadata.minimal.hidden === true`)
 *     never render as blank user or assistant bubbles.
 *   - Inter-agent minimal notes (`metadata.minimal.note === 'message_from'`)
 *     render as quiet one-line pills.
 *   - Coding/supervisor messages carrying structured `parts` surface their text
 *     and tool steps instead of disappearing as blank bubbles.
 *   - Full-view machine wake/relay rows render as collapsed automated-run cards
 *     (never giant right-aligned user bubbles), while owner-facing replies stay
 *     normal assistant messages.
 *   - Coding/agent SSE `tool_call` / `tool_result` events produce clean,
 *     human-readable progress labels.
 */

const MACHINE_USER_ORIGINS = new Set([
  'schedule',
  'hook',
  'webhook',
  'machine',
  'agent',
  'attention-watchdog',
  'orphan-recovery',
  'heartbeat',
  'schedule_notice',
  'background_tool',
  'background_worker',
  'material-gate-ack',
  'report-up-ack',
  'infra-actions.service',
]);

const MACHINE_KINDS = new Set([
  'material_gate_ack',
  'report_up_ack',
  'verify-starve-notice',
]);

const MACHINE_PREFIXES = [
  '[MACHINE-TRIGGERED RUN',
  '[AGENT-SENT MESSAGE',
  '[HARNESS CONTINUATION',
  '[RESUME AFTER PROVIDER LIMIT',
  '[SCHEDULER NOTICE',
  '[SINCE YOUR LAST WAKE',
  '[ACTION VERIFIER',
  '[HARNESS EVIDENCE GUARD',
  '[Owner inbox]',
  '[BACKGROUND TOOL RESULT',
  '[BACKGROUND WORKER REPORT',
  '[BACKGROUND WORKER STARTED',
  '[MATERIAL GATE',
  '[REPORT-UP ACKED',
  '[VERIFY STARVE WATCH',
];

const MACHINE_PREFIX_RE = /^\[\d+\s+(?:agent messages? arrived while this chat was busy|status-only report-up)\b/i;

const OWNER_FACING_KINDS = new Set([
  'owner_briefing',
  'owner_digest',
  'deliverable_handoff',
  'continuation_result',
  'project_status',
  'session_status',
  'proactive_pass',
  'finding_context',
  'meeting_transcript',
  'meeting_summary',
  'meeting_notice',
  'meeting_answer',
]);

const OWNER_FACING_ORIGINS = new Set([
  'deliverable_handoff',
  'project_status',
  'session_status',
]);

export function isMinimalHiddenRow(metadata: Record<string, unknown> | undefined): boolean {
  const minimal = metadata?.minimal;
  return !!(minimal && typeof minimal === 'object' && (minimal as Record<string, unknown>).hidden === true);
}

export function minimalNoteSender(metadata: Record<string, unknown> | undefined): string | null {
  const minimal = metadata?.minimal;
  if (!minimal || typeof minimal !== 'object') return null;
  const obj = minimal as Record<string, unknown>;
  if (obj.note !== 'message_from') return null;
  const label = typeof obj.label === 'string' ? obj.label.trim() : '';
  return label || '';
}

export function extractTextAndStepsFromParts(
  parts: ReadonlyArray<Record<string, unknown>> | undefined
): { text: string; steps: string[] } {
  if (!Array.isArray(parts) || parts.length === 0) return { text: '', steps: [] };
  const textChunks: string[] = [];
  const steps: string[] = [];

  for (const part of parts) {
    if (!part || typeof part !== 'object') continue;
    const type = typeof part.type === 'string' ? part.type : '';
    if (type === 'text' && part.superseded !== true && typeof part.text === 'string' && part.text.trim()) {
      textChunks.push(part.text);
    } else if (type === 'tool_call' || type === 'tool_use') {
      const label = formatToolProgressLabel(
        typeof part.name === 'string' ? part.name : undefined,
        typeof part.label === 'string' ? part.label : undefined
      );
      if (label && steps[steps.length - 1] !== label) {
        steps.push(label);
      }
    }
  }

  return { text: textChunks.join('\n\n').trim(), steps: steps.slice(-20) };
}

export function classifyMachineRow(
  role: 'user' | 'assistant',
  content: unknown,
  metadata: Record<string, unknown> | undefined
): { isMachine: boolean; summary?: string } {
  const trimmed = (typeof content === 'string' ? content : '').trimStart();
  const origin = typeof metadata?.origin === 'string' ? metadata.origin : '';
  const kind = typeof metadata?.kind === 'string' ? metadata.kind : '';

  // Never fold owner-facing briefings, digests, deliverables, or direct owner-ask replies
  if (
    role === 'assistant' &&
    (OWNER_FACING_KINDS.has(kind) ||
      OWNER_FACING_ORIGINS.has(origin) ||
      metadata?.ownerAskReply === true ||
      metadata?.scheduleOwnerArmed === true ||
      metadata?.childResult === true)
  ) {
    return { isMachine: false };
  }

  const hasPrefix = MACHINE_PREFIXES.some((p) => trimmed.startsWith(p)) || MACHINE_PREFIX_RE.test(trimmed);
  const hasOrigin = !!origin && MACHINE_USER_ORIGINS.has(origin);
  const hasKind = !!kind && MACHINE_KINDS.has(kind);
  const isAckFlagged = metadata?.ackOnly === true || metadata?.materialGate === true;
  if (!hasPrefix && !hasOrigin && !hasKind && !isAckFlagged) return { isMachine: false };

  return { isMachine: true, summary: summarizeMachineRow(trimmed, origin, kind) };
}

function summarizeMachineRow(trimmed: string, origin: string, kind = ''): string {
  const agentMatch = trimmed.match(/^\[AGENT-SENT MESSAGE — ([^\]\n]*)\]/);
  if (agentMatch) {
    const fromMatch = agentMatch[1].match(/from chat "([^"]*)"/);
    if (fromMatch?.[1]) {
      const title = fromMatch[1].split(' · ')[0]?.trim();
      if (title) return `Message from ${title}`;
    }
    return 'Message from another session';
  }
  if (
    trimmed.startsWith('[MATERIAL GATE')
    || trimmed.startsWith('[REPORT-UP ACKED')
    || /^\[\d+\s+status-only report-up\b/i.test(trimmed)
    || origin === 'material-gate-ack'
    || origin === 'report-up-ack'
    || kind === 'material_gate_ack'
    || kind === 'report_up_ack'
  ) {
    return 'Status update acknowledged';
  }
  if (/^\[\d+\s+agent messages? arrived while this chat was busy\b/i.test(trimmed)) {
    return 'Coalesced agent messages';
  }
  if (
    trimmed.startsWith('[VERIFY STARVE WATCH')
    || origin === 'infra-actions.service'
    || kind === 'verify-starve-notice'
  ) {
    return 'Infrastructure notice';
  }
  if (trimmed.startsWith('[MACHINE-TRIGGERED RUN')) {
    if (origin === 'schedule') return 'Scheduled run';
    if (origin === 'hook' || origin === 'webhook') return 'Event-triggered run';
    return 'Automated run';
  }
  if (trimmed.startsWith('[BACKGROUND WORKER') || trimmed.startsWith('[BACKGROUND TOOL')) {
    return 'Background update';
  }
  if (trimmed.startsWith('[HARNESS CONTINUATION') || trimmed.startsWith('[RESUME AFTER PROVIDER LIMIT')) {
    return 'Continuation step';
  }
  if (trimmed.startsWith('[ACTION VERIFIER') || trimmed.startsWith('[HARNESS EVIDENCE GUARD')) {
    return 'Verification check';
  }
  if (origin === 'schedule') return 'Scheduled run';
  if (origin === 'agent') return 'Agent message';
  if (origin === 'hook' || origin === 'webhook') return 'Webhook event';
  return 'Automated run';
}

const TOOL_VERBS: Record<string, string> = {
  web_search: 'Searching the web',
  search_engine: 'Searching the web',
  web_fetch: 'Reading web page',
  scrape_as_markdown: 'Reading web page',
  scrape_batch: 'Reading web pages',
  web_pipe: 'Fetching web content',
  consult_checkers: 'Consulting independent checkers',
  collect_research_reports: 'Collecting research reports',
  send_note: 'Coordinating with research team',
  run_python: 'Running Python',
  search_memory: 'Checking memory',
  load_skill: 'Using skill',
  bash: 'Running command',
  shell: 'Running command',
  read_file: 'Reading file',
  edit_file: 'Editing file',
  write_file: 'Writing file',
  search_files: 'Searching files',
  grep: 'Searching codebase',
  glob: 'Finding files',
  list_dir: 'Inspecting workspace',
  browser_task: 'Using browser',
  computer_task: 'Controlling desktop',
  gmail_search: 'Searching email',
  gmail_get_message: 'Reading email',
  calendar_list_events: 'Checking calendar',
  slack_search: 'Searching Slack',
  start_coding_session: 'Starting sub-session',
  delegate: 'Delegating task',
};

export function formatToolProgressLabel(name?: string, label?: string): string {
  const cleanLabel = typeof label === 'string' ? label.trim() : '';
  if (cleanLabel) return cleanLabel;
  const rawName = typeof name === 'string' ? name.trim() : '';
  if (!rawName) return '';
  if (TOOL_VERBS[rawName]) return `${TOOL_VERBS[rawName]}…`;
  const humanized = rawName
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!humanized) return '';
  return `${humanized[0].toUpperCase()}${humanized.slice(1)}…`;
}

const ACTIVE_TASK_STATUSES = new Set(['running', 'pending', 'queued', 'in_progress', 'working']);

export interface ActiveBackgroundTask {
  taskId?: string;
  title: string;
  status: string;
}

export function findActiveBackgroundTask(
  messages: ReadonlyArray<{ role?: string; content?: unknown; metadata?: Record<string, unknown> }> | undefined
): ActiveBackgroundTask | null {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  // Only inspect the trailing turn (stop once we pass a newer settled normal
  // assistant text reply) so a stale `status: 'running'` task card from turns
  // ago never traps the chat in perpetual background polling.
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    const meta = msg?.metadata;
    if (meta && typeof meta === 'object') {
      const rawTasks = (meta.tasks ?? meta.taskCards) as unknown;
      const singularTask =
        meta.task && typeof meta.task === 'object' && !Array.isArray(meta.task)
          ? [meta.task]
          : null;
      const taskList = Array.isArray(rawTasks) && rawTasks.length > 0 ? rawTasks : singularTask;
      if (taskList && taskList.length > 0) {
        for (let j = taskList.length - 1; j >= 0; j--) {
          const t = taskList[j] as Record<string, unknown> | null;
          if (!t || typeof t !== 'object') continue;
          const status = typeof t.status === 'string' ? t.status.toLowerCase() : '';
          if (ACTIVE_TASK_STATUSES.has(status)) {
            const title =
              (typeof t.title === 'string' && t.title.trim()) ||
              (typeof t.summary === 'string' && t.summary.trim()) ||
              (typeof t.note === 'string' && t.note.trim()) ||
              'Working in the background…';
            return {
              taskId: typeof t.taskId === 'string' ? t.taskId : typeof t.id === 'string' ? t.id : undefined,
              title,
              status,
            };
          }
        }
        // The most recent task-card row already settled — do not fall back to older rows.
        return null;
      }
    }
    if (msg?.role === 'assistant' && typeof msg.content === 'string' && msg.content.trim().length > 0) {
      const hidden = isMinimalHiddenRow(meta);
      if (!hidden) return null;
    }
  }
  return null;
}

export function sameBackgroundTask(
  a: ActiveBackgroundTask | null | undefined,
  b: ActiveBackgroundTask | null | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.taskId === b.taskId && a.title === b.title && a.status === b.status;
}

/**
 * Extracts a clean, readable single status line from an accumulated
 * `interim_text` delta buffer so the live progress card never flashes single
 * word fragments 50×/sec.
 */
export function extractInterimLine(buffer: string): string {
  if (!buffer) return '';
  const lines = buffer
    .split(/\r?\n+/)
    .map((l) => l.replace(/^[#>*`\-•\s]+/, '').trim())
    .filter((l) => l.length >= 6);
  const candidate = lines[lines.length - 1] ?? buffer.trim();
  if (!candidate) return '';
  return candidate.length > 140 ? `${candidate.slice(0, 139)}…` : candidate;
}

export function formatElapsedSec(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 1) return '';
  const s = Math.floor(seconds);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}m ${String(rem).padStart(2, '0')}s`;
}

/** Max distinct thinking steps kept in the live disclosure list (mirrors web LiveRunStatus.tsx). */
export const THINKING_STEPS_MAX = 12;

/**
 * Backend elapsed-time heartbeat pulse ("Still digging — 1:32 so far…",
 * backend/src/modules/digby/chat-agent/status-voice.ts). The live run clock
 * already conveys elapsed time, so pulses are never shown as status steps.
 */
export function isHeartbeatStatus(msg: string | undefined | null): boolean {
  return !!msg && /^Still\b.*—\s*\d+:\d{2}\s+so far/i.test(msg.trim());
}

/**
 * Append a distinct, non-heartbeat progress step to the live thinking list
 * (exact parity with web LiveRunStatus.tsx `appendThinkingStep`).
 */
export function appendThinkingStep(steps: readonly string[] | undefined, msg: string): string[] {
  const clean = (msg || '').trim();
  const list = steps ? [...steps] : [];
  if (!clean || list.includes(clean) || isHeartbeatStatus(clean)) return list;
  const next = [...list, clean];
  return next.length > THINKING_STEPS_MAX ? next.slice(next.length - THINKING_STEPS_MAX) : next;
}

export interface LiveStatusDisplay {
  mode: 'thinking' | 'streaming';
  primaryLabel: string;
  detailLine: string | null;
  visibleSteps: string[];
}

/**
 * Pure presentation model for the live borderless Frontier status row
 * (mirrors web ThinkingBlock + StreamingDot in LiveRunStatus.tsx).
 *
 * - Before the first streamed token (`!hasLiveText`): renders the shimmering
 *   primary label ("Thinking" / "Stopping" / "Waiting for your reply") + one
 *   quiet current-step line (and a collapsible left-rail timeline when >1 step).
 * - Once prose is actively streaming (`hasLiveText`): switches to the compact
 *   trailing spinner row and NEVER falls back to "Working in the background…"
 *   while ordinary text is arriving.
 */
export function resolveLiveStatusDisplay(args: {
  liveProgress?: string;
  liveSteps: readonly string[];
  awaitingAnswer: boolean;
  backgroundTaskTitle?: string | null;
  stopping?: boolean;
  hasLiveText: boolean;
  labels: {
    thinking: string;
    stopping: string;
    waiting: string;
    workingInBackground: string;
  };
}): LiveStatusDisplay {
  const filteredSteps = args.liveSteps
    .map((s) => (typeof s === 'string' ? s.trim() : ''))
    .filter((s) => !!s && !isHeartbeatStatus(s));
  const cleanProgress =
    typeof args.liveProgress === 'string' && args.liveProgress.trim() && !isHeartbeatStatus(args.liveProgress)
      ? args.liveProgress.trim()
      : '';
  const visibleSteps =
    cleanProgress && !filteredSteps.includes(cleanProgress)
      ? [...filteredSteps, cleanProgress].slice(-THINKING_STEPS_MAX)
      : filteredSteps;
  const bgTitle = typeof args.backgroundTaskTitle === 'string' ? args.backgroundTaskTitle.trim() : '';

  if (args.hasLiveText && !args.awaitingAnswer) {
    return {
      mode: 'streaming',
      primaryLabel: args.stopping ? args.labels.stopping : '',
      detailLine: args.stopping ? null : cleanProgress || bgTitle || null,
      visibleSteps,
    };
  }

  const primaryLabel = args.stopping
    ? args.labels.stopping
    : args.awaitingAnswer
      ? args.labels.waiting
      : args.labels.thinking;

  const latestStep = visibleSteps[visibleSteps.length - 1] ?? '';
  const detailLine =
    args.stopping || args.awaitingAnswer
      ? null
      : latestStep || bgTitle || null;

  return {
    mode: 'thinking',
    primaryLabel,
    detailLine,
    visibleSteps,
  };
}
