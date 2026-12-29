/**
 * Minimal view — the server-side filter (owner 2026-10-16, see view-mode.ts). A 'minimal' viewer never
 * RECEIVES the machinery; it is not merely hidden by the client. Applied at every seam a transcript leaves
 * the server: the stored-row reads (chat + coding session), the coding SSE tail/replay (createFrameWriter),
 * the chat re-attach (attachRunToResponse) and the chat agent's foreground stream.
 *
 * What a minimal viewer gets (Grok-Bot style):
 *  - their own messages and the replies written FOR them (human-turn answers, owner briefings, owner-armed
 *    digests, answers to their asks, delivered results, status cards);
 *  - tool activity as LABELS only — the tool name plus one short field (the command, the path, the query,
 *    the url, the name) — never arguments, never results;
 *  - a one-line note for an inter-agent message ("Message from <session>");
 *  - task cards without steps / receipts / spend / ETA;
 *  - a successful note edit (CHAT-15 edit_note): the user's OWN note change — the header + the +/- lines the
 *    chat card renders with its Undo — is user content, not machinery, so its result is kept (every other
 *    result, a note refusal included, is still emptied).
 * What is withheld: machine wakes and the machine turns they open, system notices, harness chrome
 * (verification footers, claims manifests, evidence-guard notes, auto-verify lines), guard markers and
 * struck drafts, worker frames, plan cards, reasoning, model ids, token / cost figures, verify / loop /
 * process / context events — and, since 2026-11-24 (owner: "we never want the user to know the models being
 * used or endpoints or anything architecture wise"), every HARNESS-AUTHORED notice about models, seats,
 * endpoints, providers, quotas or fail-overs: the "⚠︎ SEAT FAILOVER: the model … is rate-limited — this run
 * starts on …" class inside answer text, operator status lines, raw error text and the model-naming keys of
 * any event (view/disclosure-scrub.ts holds the rules and the reason there are two kinds of them).
 *
 * A hidden stored row is replaced by a STUB (same id / role / createdAt, empty content,
 * metadata.minimal.hidden) — never dropped — so client-side indexes, cursors and counts stay aligned.
 * Pure — no I/O.
 */

import { splitHarnessChrome } from './harness-chrome-split';
import { scrubErrorMessage, scrubStatusLine, scrubUserFacingText, stripMachineryKeys } from './disclosure-scrub';
import { isNoteEditCardResult } from '../notes/note-tool-schemas';
import { parseInboundFrame, type ParsedInboundFrame } from '../inbound/frame';
import { parseMeetingQuestionFrame, type ParsedMeetingQuestion } from '../meetings/meeting-frame';

// ── Row classification (parity with frontend/lib/machine-wake.ts + machine-turn-grouping.ts) ─────────────

const WAKE_PREFIX = '[MACHINE-TRIGGERED RUN';
const AGENT_SEND_PREFIX = '[AGENT-SENT MESSAGE';
const WAKE_ORIGINS = ['schedule', 'hook', 'webhook'];
const SYSTEM_ORIGINS = ['machine', 'attention-watchdog', 'orphan-recovery', 'heartbeat'];
const MACHINE_STAMP_ORIGINS = ['schedule', 'hook', 'machine', 'agent', 'webhook', 'schedule_notice', 'background_tool', 'background_worker'];
const ASSISTANT_CHROME_PREFIXES = [
  '[ACTION VERIFIER',
  '[HARNESS EVIDENCE GUARD',
  '[Owner inbox]',
  '[BACKGROUND TOOL RESULT',
  '[BACKGROUND WORKER REPORT',
  '[BACKGROUND WORKER STARTED',
  '🛑 **Schedule ',
  '⏸️ **Schedule ',
];
const BACKGROUND_HARNESS_KINDS = new Set(['background_tool_result', 'background_worker_report']);
const BACKGROUND_HARNESS_ORIGINS = new Set(['background_tool', 'background_worker']);
/** Assistant rows written FOR the person — visible even inside a machine turn. */
const OWNER_FACING_KINDS = new Set([
  'owner_briefing', 'owner_digest', 'deliverable_handoff', 'continuation_result', 'project_status', 'session_status',
  // SUP-5 (named-agents/proactive/proactive-pass.ts): a named agent's counts-only pass note.
  'proactive_pass',
  // SUP-4 meetings (public 8d484ac): what an agent noted in a meeting is the owner's record — the
  // transcript checkpoints, the summary and the notices (meetings/meeting-ops.ts postChatNote).
  'meeting_transcript', 'meeting_summary', 'meeting_notice', 'meeting_answer',
  // Card-to-Chat: seeded briefing card opening a dedicated finding chat.
  'finding_context',
]);
const OWNER_FACING_ORIGINS = new Set(['deliverable_handoff', 'project_status', 'session_status']);

type Row = { role?: unknown; content?: unknown; metadata?: any; parts?: unknown; [k: string]: unknown };

/** Row metadata, with the flattened fields some readers use (fleet thread rows carry origin/kind top-level). */
function md(row: Row): any {
  const flat: any = {};
  for (const k of ['origin', 'kind', 'ownerAskReply', 'scheduleOwnerArmed', 'childResult']) if (row[k] !== undefined) flat[k] = row[k];
  return row.metadata && typeof row.metadata === 'object' ? { ...flat, ...row.metadata } : flat;
}

function contentOf(row: Row): string {
  return typeof row.content === 'string' ? row.content : '';
}

export type UserRowKind = 'human' | 'wake' | 'agent' | 'system';

export function classifyUserRow(row: Row): UserRowKind {
  const c = contentOf(row);
  const origin = md(row).origin;
  if (c.startsWith(WAKE_PREFIX) || WAKE_ORIGINS.includes(origin)) return 'wake';
  if (origin === 'agent' || c.startsWith(AGENT_SEND_PREFIX)) return 'agent';
  if (SYSTEM_ORIGINS.includes(origin)) return 'system';
  return 'human';
}

/** The sender title of an inter-agent message ('[AGENT-SENT MESSAGE — from chat "<title>" (<id8>), …]'). */
export function agentSenderTitle(content: string): string | undefined {
  const m = content.match(/^\[AGENT-SENT MESSAGE — ([^\]\n]*)\]/);
  if (!m) return undefined;
  const t = m[1].match(/from chat "([^"]*)"/);
  // Harness titles are "<name> · <step>" ("crossmodel Supervisor · idle since 17:39Z") — the step half is the
  // sender's state when it sent, stale by the time anyone reads it. The minimal note names the sender only.
  const title = t?.[1]?.split(' · ')[0]?.trim();
  return title || undefined;
}

function isOwnerFacingAssistant(row: Row): boolean {
  const m = md(row);
  if (OWNER_FACING_KINDS.has(m.kind) || OWNER_FACING_ORIGINS.has(m.origin)) return true;
  if (m.ownerAskReply) return true;
  return false;
}

function isBackgroundHarnessAssistant(row: Row): boolean {
  const m = md(row);
  if (BACKGROUND_HARNESS_KINDS.has(m.kind) || BACKGROUND_HARNESS_ORIGINS.has(m.origin)) return true;
  const c = contentOf(row).trimStart();
  return c.startsWith('[BACKGROUND TOOL RESULT') || c.startsWith('[BACKGROUND WORKER REPORT') || c.startsWith('[BACKGROUND WORKER STARTED');
}

function isMachineAssistant(row: Row): boolean {
  if (isBackgroundHarnessAssistant(row)) return true;
  const c = contentOf(row).trimStart();
  if (ASSISTANT_CHROME_PREFIXES.some(p => c.startsWith(p))) return true;
  const origin = md(row).origin;
  return typeof origin === 'string' && (MACHINE_STAMP_ORIGINS.includes(origin) || origin === 'owner-inbox');
}

/** A wake that opens a turn whose reply IS for the owner (owner-armed schedule, an owner ask). */
function wakeIsOwnerFacing(row: Row): boolean {
  const m = md(row);
  // Child-session result (ticket 739e8191, owner report 2026-11-02 in chat
  // 99e63f86: "you don't seem to communicate with the user/human after you get a
  // message from a sub session"). A sub-session reporting back — and the
  // parent's reply folding its result in — is delivered content the owner is
  // waiting on, exactly like an owner-armed digest or an owner-ask answer.
  // Before this, md() already flattened childResult (line 43) but NOTHING here
  // consumed it: the wake stub stayed `hidden` and its reply was hidden too, so
  // a minimal viewer never saw that the work had finished.
  return m.scheduleOwnerArmed === true || m.ownerAskReply === true || m.childResult === true;
}

/**
 * AGT-2 inbound channels (B1 port of public 769d2a7): a message that arrived
 * over Slack / Discord / WhatsApp / email / iMessage persists as a WEBHOOK-
 * origin user row (a machine wake: the freshness preamble, then the
 * [INBOUND ref=…] frame — the pre-preamble frame also rides as
 * metadata.machineMessage). It is the person's own message (or, for iMessage,
 * a contact they allowlisted), and the run's answer is the one they got back
 * on the channel — so a minimal viewer sees the SENDER'S WORDS as a plain
 * message and the answer, never the frame or the preamble. Null for any other
 * row.
 */
function inboundFrameOf(row: Row): ParsedInboundFrame | null {
  const m = md(row);
  if (m.origin !== 'webhook') return null;
  return parseInboundFrame(typeof m.machineMessage === 'string' ? m.machineMessage : contentOf(row));
}

/**
 * SUP-4 meetings (public 8d484ac): a question put to a named agent in a
 * meeting's chat persists as a WEBHOOK-origin user row carrying the
 * [MEETING ref=…] frame (the transcript so far + the question). The minimal
 * viewer sees "Asked in the meeting by <who>: <question>" and the agent's
 * answer — never the frame or the preamble. Null for any other row.
 */
function meetingQuestionOf(row: Row): ParsedMeetingQuestion | null {
  const m = md(row);
  if (m.origin !== 'webhook') return null;
  return parseMeetingQuestionFrame(typeof m.machineMessage === 'string' ? m.machineMessage : contentOf(row));
}

export function meetingQuestionLine(q: ParsedMeetingQuestion): string {
  return `Asked in the meeting${q.asker ? ` by ${q.asker}` : ''}: ${q.question || '(no text)'}`;
}

/** The visible text of an inbound row: "Via Slack: …" / "From Mom (+1555…) via iMessage: …". */
export function inboundMessageLine(f: ParsedInboundFrame): string {
  const channel = f.channelLabel === 'email' ? 'email' : f.channelLabel;
  const contact = f.channelLabel === 'iMessage' ? f.senderDescription.split(', a contact the owner allowlisted')[0].trim() : '';
  const lead = contact ? `From ${contact} via ${channel}` : `Via ${channel}`;
  return `${lead}: ${f.text || '(no text)'}`;
}

const CONTINUATION_MARKERS = ['[HARNESS CONTINUATION', '[RESUME AFTER PROVIDER LIMIT'];

function isContinuationWake(row: Row): boolean {
  const c = contentOf(row);
  return CONTINUATION_MARKERS.some(m => c.includes(m));
}

// ── Text ───────────────────────────────────────────────────────────────────────────────────────────────

const WITHHELD_LINE = 'This update was withdrawn.';
const HARNESS_NOTE_RE = /(?:^|\n\n)⏳ HARNESS NOTE:[\s\S]*?(?=\n\n|$)/g;

/** Strip harness chrome from an assistant text: footers, manifests, guard notes, auto-verify, backstop notes. */
export function minimalText(text: string): string {
  if (!text) return text;
  const lead = text.trimStart();
  if (lead.startsWith('[HARNESS EVIDENCE GUARD —') || lead.startsWith('[ACTION VERIFIER —')) return WITHHELD_LINE;
  let body = splitHarnessChrome(text).body;
  body = body.replace(HARNESS_NOTE_RE, '').trim();
  // 2026-11-24: harness notices about the machinery (seat fail-overs, provider outages, "seat X unusable …")
  // are dropped, a failure replaced by one plain sentence. Shape rules only — answer prose is never touched.
  return scrubUserFacingText(body);
}

// ── Tool labels ────────────────────────────────────────────────────────────────────────────────────────

/** The ONLY argument fields a minimal viewer receives — one short label per call. */
const LABEL_KEYS = ['command', 'cmd', 'path', 'file', 'filePath', 'file_path', 'query', 'q', 'url', 'title', 'name', 'label', 'pattern', 'task'];
const LABEL_MAX = 160;

function clip(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > LABEL_MAX ? `${one.slice(0, LABEL_MAX - 1)}…` : one;
}

/** Reduce tool-call arguments to at most one short label field. */
export function minimalToolArgs(args: unknown): Record<string, string> {
  let a: any = args;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { return {}; } }
  if (!a || typeof a !== 'object') return {};
  for (const k of LABEL_KEYS) {
    const v = a[k];
    if (typeof v === 'string' && v.trim()) return { [k]: clip(v) };
    if (Array.isArray(v) && typeof v[0] === 'string') return { [k]: clip(v.slice(0, 3).join(', ')) };
  }
  // apply_patch (ENG-14): { edits: [{ path, hunks }] } — the label is the file paths it edits (never a hunk's text).
  let edits: unknown = a.edits;
  if (typeof edits === 'string') { try { edits = JSON.parse(edits); } catch { edits = undefined; } }
  if (Array.isArray(edits)) {
    const paths = edits.map((e: any) => (e && typeof e.path === 'string' ? e.path.trim() : '')).filter(Boolean);
    if (paths.length) return { path: clip(`${paths.slice(0, 3).join(', ')}${paths.length > 3 ? ` (+${paths.length - 3} more)` : ''}`) };
  }
  // A schedule's prompt opens with its short name (offers doctrine: "Name: Flintstones counsel email watch") —
  // only that first line is the label, never the instruction body.
  if (typeof a.prompt === 'string' && a.prompt.trim()) {
    const first = a.prompt.trim().split('\n')[0].replace(/^\s*(?:name|title)\s*:\s*/i, '').replace(/[*_#`]/g, '').trim();
    if (first) return { name: first.length > 60 ? `${first.slice(0, 59)}…` : first };
  }
  return {};
}

/**
 * A tool result as a minimal viewer receives it: '' — except a successful note edit (CHAT-15), whose text is the
 * user's own note change and the chat card's contract (the card shows what changed and carries Undo).
 */
export function minimalToolResult(name: unknown, result: unknown): string {
  return isNoteEditCardResult(name, result) ? result : '';
}

/** Tool calls that never show as a row (internal bookkeeping). */
const SILENT_TOOLS = new Set(['update_plan', 'todo_write', 'think', 'load_tools', 'list_tool_groups', 'load_tool_group']);

// ── Task cards ─────────────────────────────────────────────────────────────────────────────────────────

export function minimalTask<T extends Record<string, unknown>>(task: T): T {
  if (!task || typeof task !== 'object') return task;
  const { etaText: _eta, updates, ...rest } = task as any;
  const cleanUpdates = Array.isArray(updates)
    ? updates
        .filter((u: any) => u && typeof u === 'object' && typeof u.summary === 'string' && u.summary.trim())
        .map((u: any) => ({ at: u.at, summary: scrubStatusLine(u.summary) }))
    : undefined;
  return {
    ...rest,
    steps: { done: 0, total: 0 },
    receipts: { ok: 0, total: 0 },
    spendUsd: 0,
    ...(cleanUpdates?.length ? { updates: cleanUpdates } : {}),
  } as T;
}

// ── Parts ──────────────────────────────────────────────────────────────────────────────────────────────

export function minimalParts(parts: unknown, opts: { collapseIntermediateText?: boolean } = {}): unknown {
  if (!Array.isArray(parts)) return parts;
  const out: any[] = [];
  for (const p of parts) {
    if (!p || typeof p !== 'object') continue;
    const type = (p as any).type;
    if (type === 'reasoning' || type === 'subagent') continue;
    if (type === 'text') {
      if ((p as any).marker || (p as any).struck) continue;
      const text = typeof (p as any).text === 'string' ? (p as any).text : '';
      if (text.startsWith('↳ steering:')) continue;
      const t = minimalText(text);
      if (t) out.push({ ...p, text: t });
      continue;
    }
    if (type === 'tool_call') {
      if (SILENT_TOOLS.has((p as any).name)) continue;
      out.push({ type: 'tool_call', name: (p as any).name, args: minimalToolArgs((p as any).args), ...((p as any).ts ? { ts: (p as any).ts } : {}) });
      continue;
    }
    if (type === 'tool_result') {
      if (SILENT_TOOLS.has((p as any).name)) continue;
      out.push({ type: 'tool_result', name: (p as any).name, result: minimalToolResult((p as any).name, (p as any).result), ...((p as any).ts ? { ts: (p as any).ts } : {}) });
      continue;
    }
    if (type === 'task') {
      out.push({ ...p, task: minimalTask((p as any).task) });
      continue;
    }
    // Media the user ASKED for — a generated image or (public c8f80ec / #57)
    // a generated VIDEO clip — is the answer itself: always shown, url-only.
    if (type === 'image' || type === 'video') { out.push(p); continue; }
    out.push(p); // future part types
  }
  if (opts.collapseIntermediateText) {
    let lastTextIdx = -1;
    let textCount = 0;
    for (let i = 0; i < out.length; i++) {
      if (out[i]?.type === 'text') { textCount++; lastTextIdx = i; }
    }
    if (textCount > 1 && lastTextIdx >= 0) {
      return out.filter((p, i) => p?.type !== 'text' || i === lastTextIdx);
    }
  }
  return out;
}

// ── Metadata ───────────────────────────────────────────────────────────────────────────────────────────

/** Metadata keys a minimal viewer never receives (models, spend, tokens, receipts, harness bookkeeping). */
const METADATA_DROP = [
  'model', 'modelUsed', 'modelSource', 'leadModel', 'usage', 'tokens', 'tokensIn', 'tokensOut',
  'spendUsd', 'costUsd', 'cost', 'receipts', 'receiptIds', 'guard', 'guardNotes', 'verify', 'claims',
  'evidence', 'runId', 'turnPlan', 'workers',
];

function minimalMetadata(md: any): any {
  if (!md || typeof md !== 'object') return md;
  const out: any = { ...md };
  for (const k of METADATA_DROP) delete out[k];
  // Per-model cards keep ONE fact a user surface reads (Digby Kids' "I looked it up on the web" line) — never the
  // model, the response or the timing.
  // 2026-11-24: the map's KEYS were the model names themselves ("kimi-k3", "qwen_kid") — they are now opaque
  // ("m1", "m2"; the Kids answer is "kid", the one entry a user surface looks up by name).
  if (out.models && typeof out.models === 'object') {
    const slim: Record<string, { webSearchUsed?: boolean }> = {};
    let n = 0;
    for (const [k, v] of Object.entries(out.models as Record<string, any>)) {
      const key = k === 'kid' || k === 'qwen_kid' ? 'kid' : /^m\d+$/.test(k) ? k : `m${++n}`;
      slim[key] = v && typeof v === 'object' && typeof v.webSearchUsed === 'boolean' ? { webSearchUsed: v.webSearchUsed } : {};
    }
    out.models = slim;
  }
  // Which model routed the turn, and why in harness words, is machinery; the client reads the level only.
  if (out.routing && typeof out.routing === 'object') out.routing = minimalRouting(out.routing);
  if (out.task && typeof out.task === 'object') out.task = minimalTask(out.task);
  if (out.depth && typeof out.depth === 'object') {
    // The client reads only depth.plan (lane / preset / spawnChecker — Dig deeper and the check pill); team names the
    // seats' models ("Standard · glm-5.3"), facts / budget are harness bookkeeping (prod check 2026-10-16).
    const { turnPlan: _tp, models: _m, team: _t, facts: _f, budget: _b, decision: _d, spentUsd: _su, ...depth } = out.depth;
    out.depth = depth;
  }
  // The check pill's decisions name the decision model and its endpoint.
  if (out.check && typeof out.check === 'object') {
    const check: any = { ...out.check };
    for (const k of ['draftsAgree', 'verdict', 'revisionMaterial']) {
      if (check[k] && typeof check[k] === 'object') { const { decision: _dec, ...rest } = check[k]; check[k] = rest; }
    }
    out.check = check;
  }
  // Every remaining model-naming key, at any depth (providerError, effortArm, routingSource, …).
  return stripMachineryKeys(out, KEEP_REDUCED);
}

/** Keys minimalMetadata has already reduced itself — stripMachineryKeys leaves them alone. */
const KEEP_REDUCED: ReadonlySet<string> = new Set(['models']);

/** A routing record for a minimal viewer: the level it chose, never the model that chose it or its reasoning. */
function minimalRouting(routing: any): any {
  if (!routing || typeof routing !== 'object') return routing;
  const out: any = {};
  // `clamped` says a level was capped ('quota', 'supervisor_no_research', 'channel_floor') — a user-facing fact, no model in it.
  for (const k of ['level', 'reasonKey', 'requestedMode', 'suggestCode', 'needsWorkspace', 'clamped']) if (routing[k] !== undefined) out[k] = routing[k];
  return out;
}

/**
 * To a user there is ONE assistant (owner 2026-11-24): the internal role names of the live narration
 * ("Double Checker", "Triple Checker", "Helper") and any vendor-named persona (the retired consultant
 * roster) all read as Digby. An admin's full view keeps the role names.
 */
const INTERNAL_PERSONAS = new Set(['double checker', 'triple checker', 'helper', 'assistant', 'reviewer', 'verifier', 'frontier council']);
function minimalPersona(label: unknown): unknown {
  if (typeof label !== 'string') return label;
  if (INTERNAL_PERSONAS.has(label.trim().toLowerCase())) return 'Digby';
  return /\b(?:gemini|chatgpt|gpt|grok|claude|kimi|glm|deepseek|qwen)\b/i.test(label) ? 'Digby' : label;
}

// ── Rows ───────────────────────────────────────────────────────────────────────────────────────────────

function stub<T extends Row>(row: T, minimal: Record<string, unknown>): T {
  const keep: Record<string, unknown> = {};
  for (const k of ['id', 'role', 'createdAt', 'timestamp', 'sessionId', 'chatId', 'seq']) {
    if (row[k] !== undefined) keep[k] = row[k];
  }
  return { ...keep, content: '', ...(Array.isArray(row.parts) ? { parts: [] } : {}), minimal, metadata: { minimal } } as unknown as T;
}

/**
 * A watch's quiet firing (offers doctrine QUIET_RUN_REPLY, chat-agent/capability-doctrine.ts — keep in step):
 * "Quiet days, you won't hear from me." A minimal viewer never sees it.
 */
const QUIET_RUN_REPLY_RE = /^\s*(?:nothing new\.?|(?:wake|sweep):\s*no-op\b[^\n]*)\s*$/i;

function isQuietReply(row: Row): boolean {
  const raw = contentOf(row);
  if (QUIET_RUN_REPLY_RE.test(raw)) return true;
  const cleaned = minimalText(raw).trim();
  if (!cleaned && raw.trim().length > 0) return true;
  return QUIET_RUN_REPLY_RE.test(cleaned);
}

function isProjectStatusRow(row: Row): boolean {
  const m = md(row);
  return m.kind === 'project_status' || m.origin === 'project_status';
}

/** An inbound row as a minimal viewer reads it: same id / role / createdAt, the sender's words, no frame. */
function inboundRow<T extends Row>(row: T, f: ParsedInboundFrame): T {
  const keep: Record<string, unknown> = {};
  for (const k of ['id', 'role', 'createdAt', 'timestamp', 'sessionId', 'chatId', 'seq']) {
    if (row[k] !== undefined) keep[k] = row[k];
  }
  const minimal = { inbound: f.channelLabel };
  return { ...keep, content: inboundMessageLine(f), ...(Array.isArray(row.parts) ? { parts: [] } : {}), minimal, metadata: { minimal } } as unknown as T;
}

function meetingQuestionRow<T extends Row>(row: T, q: ParsedMeetingQuestion): T {
  const keep: Record<string, unknown> = {};
  for (const k of ['id', 'role', 'createdAt', 'timestamp', 'sessionId', 'chatId', 'seq']) {
    if (row[k] !== undefined) keep[k] = row[k];
  }
  const minimal = { meeting: true };
  return { ...keep, content: meetingQuestionLine(q), ...(Array.isArray(row.parts) ? { parts: [] } : {}), minimal, metadata: { minimal } } as unknown as T;
}

function keepAssistant<T extends Row>(row: T, opts: { collapseIntermediateText?: boolean } = {}): T {
  const next: any = { ...row };
  if (typeof row.content === 'string') next.content = minimalText(row.content);
  if (Array.isArray(row.parts)) next.parts = minimalParts(row.parts, opts);
  if (row.metadata) next.metadata = minimalMetadata(row.metadata);
  return next;
}

export interface MinimalMessagesOpts {
  /**
   * True for Fleet Supervisor / Project Supervisor transcripts:
   *  - routine lane-monitoring hook wakes stamped childResult:true stay hidden
   *    (the supervisor's owner_briefing, latest project_status, and human turns
   *    are already the owner-facing layer);
   *  - bare "Message from <agent>" inter-agent relay stubs stay hidden;
   *  - only the LATEST project_status card stays visible (older superseded cards
   *    are hidden so scrollback isn't flooded by hourly repeats);
   *  - multi-step assistant turns collapse intermediate tool-narration text parts
   *    so the viewer reads one clean final answer.
   */
  isSupervisorChat?: boolean;
}

/**
 * Minimal transcript: same length, same order. Machine user rows and the machine turns they open become
 * hidden stubs; an inter-agent message becomes a one-line note (hidden in supervisor chats); kept assistant
 * rows lose their chrome.
 */
export function minimalMessages<T extends Row>(rows: T[], opts: MinimalMessagesOpts = {}): T[] {
  if (!Array.isArray(rows)) return rows;
  const isSup = opts.isSupervisorChat === true;
  let lastProjectStatusIdx = -1;
  if (isSup) {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i]?.role === 'assistant' && isProjectStatusRow(rows[i])) {
        lastProjectStatusIdx = i;
        break;
      }
    }
  }
  let inMachineTurn = false;
  let turnOwnerFacing = false;
  // The turn delivered a sub-session RESULT (ticket 739e8191): either the
  // result-hook wake or a child session's relay row. Tracked so the REPLY can
  // be kept even though it inherits the turn's machine origin stamp.
  // In supervisor chats, child lanes fire routine hook wakes continuously —
  // those are supervisor background wakes, NOT a plain-chat sub-session handoff.
  let turnDeliveredResult = false;
  // A background continuation of the person's OWN ask (the harness finishing it after the turn ended) is theirs:
  // it stays visible while the chain since their last message is unbroken by any other machine turn.
  let humanChain = false;
  return rows.map((row, idx) => {
    if (!row || typeof row !== 'object') return row;
    if (row.role === 'user') {
      // AGT-2 inbound (B1): the sender's words stay, and the turn's answer is
      // the one that went back on the channel — kept like a delivered result.
      const inbound = inboundFrameOf(row);
      if (inbound) {
        inMachineTurn = true;
        turnOwnerFacing = true;
        turnDeliveredResult = true;
        humanChain = false;
        return inboundRow(row, inbound);
      }
      // SUP-4: a question asked in a meeting — the asker's words stay, and the
      // turn's answer (what went back into the meeting chat) is kept.
      const meetingQ = meetingQuestionOf(row);
      if (meetingQ) {
        inMachineTurn = true;
        turnOwnerFacing = true;
        turnDeliveredResult = true;
        humanChain = false;
        return meetingQuestionRow(row, meetingQ);
      }
      const kind = classifyUserRow(row);
      if (kind === 'human') { inMachineTurn = false; turnOwnerFacing = false; turnDeliveredResult = false; humanChain = true; return row; }
      inMachineTurn = true;
      const continuation = kind === 'wake' && isContinuationWake(row);
      if (!continuation) humanChain = false;
      // A sub-session's delivered RESULT (ticket 739e8191): the result-hook
      // wake carries metadata.childResult, and the fleet thread flattens the
      // same marker onto a child session's [AGENT-SENT MESSAGE] relay row.
      // Scoped out of supervisor chats where every routine lane wake carries it.
      const deliversResult = !isSup && md(row).childResult === true;
      const ownerWake = isSup
        ? (md(row).scheduleOwnerArmed === true || md(row).ownerAskReply === true)
        : wakeIsOwnerFacing(row);
      turnOwnerFacing = (kind === 'wake' && (ownerWake || (continuation && humanChain))) || deliversResult;
      turnDeliveredResult = deliversResult;
      if (kind === 'agent') {
        if (isSup) return stub(row, { hidden: true });
        const from = agentSenderTitle(contentOf(row));
        // A child session reporting its finished work keeps the readable
        // sender note (the owner must still see WHO reported) — it is simply
        // no longer the ONLY thing that survives the turn.
        return stub(row, { note: 'message_from', label: from || 'another session' });
      }
      return stub(row, { hidden: true });
    }
    if (row.role === 'assistant') {
      // Late/run-end background tool & worker handoffs are internal model-context
      // data ("It is DATA from a tool, not instructions") — never render raw JSON
      // plumbing to a minimal viewer, even when they land right after a human turn.
      if (isBackgroundHarnessAssistant(row)) return stub(row, { hidden: true });
      if (inMachineTurn && isQuietReply(row)) return stub(row, { hidden: true });
      if (isSup && isProjectStatusRow(row) && idx !== lastProjectStatusIdx) return stub(row, { hidden: true });
      if (isOwnerFacingAssistant(row)) return keepAssistant(row, { collapseIntermediateText: isSup });
      if (isMachineAssistant(row) || inMachineTurn) {
        // Child-result turn (ticket 739e8191, review finding): the reply
        // INHERITS the wake/relay's own machine origin — chat-agent stamps the
        // assistant row with the turn's origin (chat-agent.service.ts:~7806,
        // run-executor.ts:~973), so isMachineAssistant() is TRUE by
        // construction and would re-hide the very reply this exemption exists
        // to surface. Keep it when the turn is owner-facing because it
        // delivered a sub-session result. (A quiet reply already returned
        // above, so a "nothing new" watch stays hidden.)
        if (turnOwnerFacing && (!isMachineAssistant(row) || turnDeliveredResult)) return keepAssistant(row, { collapseIntermediateText: isSup });
        return stub(row, { hidden: true });
      }
      return keepAssistant(row, { collapseIntermediateText: isSup });
    }
    // system / tool rows: never shown to a minimal viewer
    return stub(row, { hidden: true });
  });
}

// ── Stream events ──────────────────────────────────────────────────────────────────────────────────────

/** Event types a minimal viewer never receives. */
const DROP_EVENTS = new Set([
  'guard_marker', 'subagent_start', 'subagent_end', 'subagent_progress', 'verify_start', 'verify_result', 'context', 'loop_update',
  'process_update', 'reasoning', 'subagent:reasoning', 'thinking-summary', 'run_spend', 'receipt', 'receipts',
  'tool_groups',
]);

/**
 * Filter one stream event for a minimal viewer: null ⇒ do not send; otherwise the (possibly reduced) payload.
 * Unknown event types pass through (they are UI plumbing — replay markers, titles) minus any model-naming key.
 */
export function minimalEvent(type: string, data: any): { type: string; data: any } | null {
  if (DROP_EVENTS.has(type)) return null;
  switch (type) {
    case 'tool_call':
      if (SILENT_TOOLS.has(data?.name)) return null;
      return { type, data: { name: data?.name, args: minimalToolArgs(data?.args) } };
    case 'tool_result':
      if (SILENT_TOOLS.has(data?.name)) return null;
      return { type, data: { name: data?.name, result: minimalToolResult(data?.name, data?.result) } };
    case 'text':
      return { type, data };
    case 'init': {
      if (!data || typeof data !== 'object') return { type, data };
      const { model: _m, modelSource: _s, models: _ms, leadModel: _l, ...rest } = data;
      return { type, data: stripMachineryKeys(rest) };
    }
    case 'complete': {
      if (!data || typeof data !== 'object') return { type, data };
      const next: any = minimalMetadata(data);
      if (typeof data.finalText === 'string') next.finalText = minimalText(data.finalText);
      if (typeof data.summary === 'string') next.summary = minimalText(data.summary);
      if (Array.isArray(data.parts)) next.parts = minimalParts(data.parts);
      return { type, data: next };
    }
    case 'task':
      return { type, data: minimalTask(data) };
    case 'permission_request':
      // SUP-1: `note` (the approval rule that asked) is the person's own rule text — it stays.
      return { type, data: { ...data, args: minimalToolArgs(data?.args) } };
    case 'progress':
      // ENG-9: instance-plugin status lines ("Instance plugins on this run: …",
      // "Plugin "x" refused write_file — not run") are admin machinery — a
      // minimal viewer reads the model's own account of a refused call instead.
      if (data?.stage === 'plugins') return null;
      // Worker worktree isolation (coding/worker-isolation.ts): "Worker runs in an
      // ISOLATED worktree (digby/worker-…)" names a branch — machinery, like a worker's own frames.
      if (data?.stage === 'isolation') return null;
      // 2026-11-24: the loop's operator lines ("Coding seat X is rate-limited — starting on Y", "Tool list
      // trimmed to X's N-tool limit", "Provider hiccup (HTTP 429)") reached minimal viewers on the wire. A line
      // that names the machinery becomes the generic one; a plain line (Digby's own status voice, a Kids
      // status line) is untouched. `key` survives — the client's own lookup table renders those.
      if (data && typeof data === 'object') {
        const rest = stripMachineryKeys(data);
        return { type, data: typeof data.message === 'string' ? { ...rest, message: scrubStatusLine(data.message) } : rest };
      }
      return { type, data };
    case 'error': {
      // A raw failure string ("cannot run the lead seat … needs the MOONSHOT_API_KEY environment variable",
      // a provider's 4xx body) is replaced; an error written for the user (it carries a `code`) keeps its words.
      if (!data || typeof data !== 'object') return { type, data: { message: scrubErrorMessage(data) } };
      const rest = stripMachineryKeys(data);
      return { type, data: { ...rest, message: scrubErrorMessage(data.message, { coded: typeof data.code === 'string' && !!data.code }) } };
    }
    case 'routing':
      return { type, data: minimalRouting(data) };
    case 'agent-activity': {
      if (data?.kind === 'reasoning' || data?.kind === 'sub_start' || data?.kind === 'sub_end') return null;
      if (data?.kind === 'tool' || data?.kind === 'tool_done') {
        // `detail` is the chat adapter's short query / url / task snippet — the row's label, clipped.
        const { args: _a, result: _r, output: _o, detail: _d, model: _m, ...rest } = data;
        // "→ double_checker: <note>" is an inter-agent note (a seat name + its text), not a row label.
        const detail = typeof data.detail === 'string' && data.detail.trim() && !/^\s*→\s*[\w -]+:/.test(data.detail) ? clip(data.detail) : '';
        // Ticket 53c0b979 parity under minimal-view persona scrubbing: minimalPersona rewrites foreign
        // seat names ("Double Checker", "Triple Checker", …) to "Digby" so internal roles stay hidden.
        // Stamp an opaque boolean `concurrent: true` whenever the pre-scrub label was a non-lead seat
        // so the client's mergeDeltaIntoParts still walks back across concurrent tool events instead
        // of splitting live prose mid-word or severing an open [CANVAS]…[/CANVAS] block.
        const rawLabel = typeof rest.label === 'string' ? rest.label.trim() : '';
        const concurrent = !!rawLabel && rawLabel !== 'Digby';
        return {
          type,
          data: {
            ...stripMachineryKeys(rest),
            ...(rest.label !== undefined ? { label: minimalPersona(rest.label) } : {}),
            ...(concurrent ? { concurrent: true } : {}),
            ...(detail ? { detail } : {}),
            ...(data.args !== undefined ? { args: minimalToolArgs(data.args) } : {}),
          },
        };
      }
      const { model: _m, ...rest } = data || {};
      return { type, data: { ...stripMachineryKeys(rest), ...(rest.label !== undefined ? { label: minimalPersona(rest.label) } : {}) } };
    }
    case 'model-response':
      // The per-model drafts (Double Checker, council) never reach a minimal viewer.
      return null;
    case 'video':
      // A generated clip (generate_video, public c8f80ec / #57) is the
      // deliverable the user asked for — passed through like `image`.
      return { type, data };
    case 'canvas':
      // A created/updated canvas artifact is the user's deliverable — pass through intact.
      return { type, data };
    case 'browser_observation':
    case 'browser-observation':
    case 'computer-observation': {
      // AGT-4 (public 0954a18): the run's own cards ride these frames — the
      // private sign-in form (credentialRequest), the saved-login card
      // (savedLoginConfirm) and the takeover lifecycle (runId / takeover).
      // They are the user's controls, so they pass intact; only the model's
      // per-step reasoning is withheld.
      const { reasoning: _r, ...rest } = data || {};
      return { type, data: rest };
    }
    default:
      // An event type with no rule of its own still never carries a model-naming key (2026-11-24): a new
      // event must not be able to name a model to a user just because nobody listed it here.
      return { type, data: stripMachineryKeys(data) };
  }
}

// ── DTOs ───────────────────────────────────────────────────────────────────────────────────────────────

/** A chat DTO for a minimal viewer: minimal transcript; a supervisor's doctrine prompt and seat stay home. */
export function minimalChatDto<T extends Record<string, any>>(chat: T): T {
  const next: any = { ...chat };
  const isSupervisorChat = !!(chat.isSupervisor || chat.isProjectSupervisor);
  if (Array.isArray(chat.messages)) next.messages = minimalMessages(chat.messages, { isSupervisorChat });
  delete next.leadModel;
  if (isSupervisorChat) delete next.systemPrompt;
  return next;
}
