/**
 * SUP-2 named agents — ONE ACTIVITY VIEW across all of a user's agents.
 *
 * DERIVED, not logged: every row comes from a record the platform already
 * keeps, read over the agents' chats (their home conversations):
 *
 *   crossmodel_messages     a USER row = a run started — a hand-off (origin
 *                           'user') or a scheduled / event / agent-sent run;
 *                           an ASSISTANT row = the run finished, with its
 *                           output ("(Stopped.)" = stopped). A user row whose
 *                           next row in the chat is another user row (or,
 *                           newest, unanswered for 30 min with nothing
 *                           running) is flagged: no reply was recorded.
 *   run_tool_receipts       an action taken (a consequential tool executed —
 *                           ok, or failed).
 *   pending_confirmations   an approval: waiting (deep-linked into the
 *                           existing inbox / the chat's card), approved,
 *                           declined, expired or failed.
 *   owner_questions         a question waiting on the owner (the inbox).
 *   activities              the agent's own lifecycle (created, paused,
 *                           resumed, stopped, edited, archived, schedule
 *                           added, memory shared) — the platform's existing
 *                           audit table, resource 'named_agents'.
 *   named_agent_findings    SUP-5: what a proactive pass found (a deadline, a
 *                           meeting to prepare, an open loop, a decision) —
 *                           its short title and status, never source content.
 *
 * BOUNDED + PAGINATED: each source is read newest-first with `take: limit+1`
 * strictly after the cursor (sourceWindow — the window is in the query, so
 * rows sharing the cursor's timestamp never eat the take), the six lists are
 * merged on (time desc, key desc) and cut to `limit`; the cursor is the last
 * row's (time, key). Because every source fetched one more row than the page
 * holds, the merged page can never skip a row of a truncated source. At most
 * 6 × (limit+1) rows are read per page; nothing new is written to build the
 * feed.
 */

import prisma from '../../../config/database';
import { NAMED_AGENT_LIMITS, type NamedAgentColor } from './named-agent-limits';
import { framedBody } from '../channel-agents/channel-frame';
import { phoneFramedBody } from '../telephony/phone-frame';

export type ActivityKind =
  | 'handoff'
  | 'run_started'
  | 'output'
  | 'stopped'
  | 'action'
  | 'approval'
  | 'question'
  | 'lifecycle'
  /** SUP-3: in a Slack / Teams channel — answered, offered, offer accepted / declined, held for review. */
  | 'channel'
  /** SUP-3: handed work to another of the owner's agents. */
  | 'coordination'
  /** SUP-5: a proactive pass found something (a deadline, a meeting to prepare, an open loop, a decision). */
  | 'proactive';

export type ActivityStatus = 'ok' | 'error' | 'waiting' | 'approved' | 'declined' | 'expired' | 'failed' | 'answered' | 'dismissed';

export interface ActivityAgentRef {
  id: string;
  name: string;
  emoji: string | null;
  color: NamedAgentColor | null;
}

export interface ActivityItem {
  /** `${source}:${rowId}` — stable, and the cursor's tie-break key. */
  id: string;
  kind: ActivityKind;
  at: string;
  agent: ActivityAgentRef;
  /** The chat it happened in (open it to see the run). */
  chatId: string | null;
  /** One line. */
  title: string;
  /** A bounded preview (output, task, the action, the approval summary). */
  detail?: string;
  status?: ActivityStatus;
  /** Who started a run: the owner's hand-off, a schedule, an event, another chat. */
  origin?: 'user' | 'schedule' | 'hook' | 'agent' | 'webhook';
  /** A pending confirmation's id — the inbox card to act on. */
  approvalId?: string;
  /** The tool behind an action / approval. */
  tool?: string;
  /** SUP-5: the finding behind a 'proactive' row, and its kind. */
  findingId?: string;
  findingKind?: string;
}

export interface ActivityPage {
  items: ActivityItem[];
  nextCursor: string | null;
  agents: ActivityAgentRef[];
}

export interface ActivityScope {
  ownerId: string;
  agents: ActivityAgentRef[];
  chatToAgent: Map<string, string>;
}

/** How long a newest, unanswered run may sit before the feed calls it "no reply" (nothing running). */
export const NO_REPLY_AFTER_MS = 30 * 60_000;

const STOPPED_RE = /\(Stopped\.\)\s*$/;

// ── Cursor ───────────────────────────────────────────────────────────────────

interface Cursor { t: string; k: string }

export function encodeActivityCursor(c: Cursor): string {
  return Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');
}

/** A cursor read defensively: anything malformed is "from the top". */
export function decodeActivityCursor(raw: unknown): Cursor | null {
  if (typeof raw !== 'string' || !raw || raw.length > 400) return null;
  try {
    const v = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (typeof v?.t !== 'string' || typeof v?.k !== 'string') return null;
    if (Number.isNaN(new Date(v.t).getTime())) return null;
    return { t: v.t, k: v.k };
  } catch {
    return null;
  }
}

/**
 * One source's window strictly AFTER the cursor in the merged order (time
 * desc, key desc), expressed in its own query so `take` is never spent on
 * rows the cursor excludes (rows sharing the cursor's timestamp). The six
 * key prefixes (act, conf, find, msg, oq, rcpt) are none a prefix of another, so a
 * key's order against the cursor's is decided by the prefix alone unless the
 * prefixes match — then by the row id.
 */
export function sourceWindow(prefix: string, cursor: Cursor | null): Record<string, unknown> {
  if (!cursor) return {};
  const t = new Date(cursor.t);
  const sep = cursor.k.indexOf(':');
  const kp = sep > 0 ? cursor.k.slice(0, sep) : cursor.k;
  const kid = sep > 0 ? cursor.k.slice(sep + 1) : '';
  if (prefix < kp) return { createdAt: { lte: t } };
  if (prefix > kp) return { createdAt: { lt: t } };
  return { OR: [{ createdAt: { lt: t } }, { createdAt: t, id: { lt: kid } }] };
}

// ── Text helpers (pure) ──────────────────────────────────────────────────────

/** One line, bounded. */
export function previewText(text: unknown, max: number = NAMED_AGENT_LIMITS.activityPreviewChars): string {
  const t = String(text ?? '')
    .replace(/\[FOLLOWUPS\][\s\S]*?\[\/FOLLOWUPS\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max - 1).trimEnd()}…` : t;
}

const TOOL_PHRASES: Record<string, string> = {
  gmail_send_email: 'Sent an email',
  gmail_create_draft: 'Drafted an email',
  send_email_as_digby: 'Sent an email as Digby',
  outlook_send_mail: 'Sent an Outlook email',
  outlook_create_draft: 'Drafted an Outlook email',
  outlook_reply: 'Replied in Outlook',
  slack_post_message: 'Posted to Slack',
  discord_send_message: 'Posted to Discord',
  discord_send_dm: 'Sent a Discord message',
  imessage_send: 'Sent an iMessage',
  x_post: 'Posted on X',
  calendar_create_event: 'Created a calendar event',
  outlook_create_event: 'Created an Outlook event',
  outlook_update_event: 'Changed an Outlook event',
  teams_post_channel_message: 'Posted to Teams',
  teams_send_chat_message: 'Sent a Teams message',
  onedrive_upload_file: 'Uploaded to OneDrive',
  send_chat_message: 'Messaged another chat',
  schedule_message: 'Scheduled a run',
  start_coding_session: 'Started a coding session',
  create_document: 'Created a document',
  update_canvas: 'Updated a canvas',
  patch_canvas: 'Patched a canvas',
};

/** A plain-English phrase for an action. Pure. */
export function actionPhrase(tool: string): string {
  if (TOOL_PHRASES[tool]) return TOOL_PHRASES[tool];
  if (tool.startsWith('docs_')) return 'Edited a Google Doc';
  if (tool.startsWith('sheets_')) return 'Edited a Google Sheet';
  if (tool.startsWith('slides_')) return 'Edited Google Slides';
  if (tool.startsWith('drive_')) return 'Changed a Drive file';
  if (tool.startsWith('asana_')) return 'Updated Asana';
  if (tool.startsWith('mcp_')) return 'Used one of your MCP servers';
  return `Ran ${tool.replace(/_/g, ' ')}`;
}

const ORIGIN_TITLE: Record<string, string> = {
  user: 'Task handed off',
  schedule: 'Scheduled run started',
  hook: 'Woken by an event',
  agent: 'Message from another chat',
  webhook: 'Woken by a webhook',
};

const LIFECYCLE_TITLE: Record<string, string> = {
  'agent.created': 'Agent created',
  'agent.updated': 'Settings changed',
  'agent.paused': 'Paused',
  'agent.resumed': 'Resumed',
  'agent.stopped': 'Stopped',
  'agent.archived': 'Deleted (archived)',
  'agent.handoff': 'Task handed off',
  'agent.schedule_added': 'Schedule added',
  'agent.memory_shared': 'Memory shared with you',
  // SUP-3 — channels (bindings are settings; what happened in a channel is kind 'channel')
  'agent.channel_bound': 'Added to a channel',
  'agent.channel_unbound': 'Removed from a channel',
  'agent.channel_binding_changed': 'Channel settings changed',
  'agent.memory_channel_shareable': 'Channel memory sharing changed',
  // SUP-4 meetings
  'agent.meeting_started': 'Sent to a meeting',
  'agent.meeting_joined': 'Joined a meeting',
  'agent.meeting_left': 'Left a meeting',
  'agent.meeting_leave_requested': 'Asked to leave a meeting',
  'agent.meeting_settings': 'Meeting settings changed',
  // SUP-7 telephony (calls and texts themselves are transcript notes in the agent's chats)
  'agent.phone_settings': 'Phone settings changed',
  // SUP-5 — proactive work (what a pass found is kind 'proactive')
  'agent.proactive_enabled': 'Proactive work turned on',
  'agent.proactive_disabled': 'Proactive work turned off',
  'agent.proactive_changed': 'Proactive settings changed',
  'agent.proactive_failed': 'Proactive pass failed',
};

/** SUP-5: a finding's feed title, by kind (the finding's own short title is the detail). */
const FINDING_TITLE: Record<string, string> = {
  deadline: 'Found a deadline',
  meeting: 'Prepared for a meeting',
  open_loop: 'Found an open loop',
  decision: 'Found a decision for you',
};

/** SUP-3: what happened in a channel (activities rows, ids and labels only — never message text). */
const CHANNEL_TITLE: Record<string, (meta: Record<string, any>) => string> = {
  'agent.channel_replied': (m) => {
    const where = typeof m.place === 'string' && m.place ? ` in ${m.place}` : '';
    if (m.approved) return `Posted after your approval${where}`;
    switch (m.kind) {
      case 'mention': return `Answered a mention${where}`;
      case 'follow': return `Followed up in a thread${where}`;
      case 'watch': return `Spoke up${where}`;
      case 'offer': return `Replied on accepted work${where}`;
      case 'handoff': return `Answered handed-over work${where}`;
      default: return `Answered${where}`;
    }
  },
  'agent.channel_reply_held': () => 'Channel reply held for your review',
  'agent.offer_posted': (m) => `Offered to take work${typeof m.place === 'string' && m.place ? ` in ${m.place}` : ''}`,
  'agent.offer_held': () => 'Offer held by your rules (not posted)',
  'agent.offer_accepted': (m) => `Offer accepted${m.byOwner ? ' by you' : ''}${typeof m.place === 'string' && m.place ? ` in ${m.place}` : ''}`,
  'agent.offer_declined': (m) => `Offer declined${typeof m.place === 'string' && m.place ? ` in ${m.place}` : ''}`,
};

/** SUP-3: the run-start row of a framed channel / hand-off message (title + the sender's words). Pure. */
export function framedRunStart(content: string): { title: string; detail: string } | null {
  const c = String(content ?? '');
  // SUP-7: a text to the agent's phone number (its sender's words, never the frame).
  const phone = phoneFramedBody(c);
  if (phone !== null) return { title: 'Text message', detail: previewText(phone) };
  const body = framedBody(c);
  if (body === null) return null;
  let title: string | null = null;
  if (c.startsWith('[INBOUND ref=') && / thread — the answer to this turn is posted in that thread\]/.test(c.split('\n', 1)[0])) {
    title = /\nYou were mentioned in /.test(c) || /^You were mentioned in /m.test(c) ? 'Mentioned in a channel'
      : /A new reply in a thread you joined/.test(c) ? 'Follow-up in a channel thread'
        : /a channel you watch\./.test(c) ? 'Spotted in a watched channel'
          : /Your offer to take this on in /.test(c) ? 'Accepted offer — work started'
            : /handed you this, from a thread in /.test(c) ? 'Handed over by another agent'
              : 'Message in a channel';
  } else if (/BEGIN TASK HANDED OVER BY ANOTHER AGENT/.test(c)) {
    title = 'Handed over by another agent';
  }
  return title ? { title, detail: previewText(body) } : null;
}

// ── The feed ─────────────────────────────────────────────────────────────────

/**
 * One page of the feed. `scope` is the caller's live agents and their chats
 * (named-agents.service feedScope — owner-scoped there); `busyChatIds` are
 * chats with a run in progress (they are never flagged "no reply").
 */
export async function buildActivityPage(
  scope: ActivityScope,
  opts: { limit?: number; before?: string | null; now?: Date; busyChatIds?: ReadonlySet<string> },
): Promise<ActivityPage> {
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? NAMED_AGENT_LIMITS.activityPageDefault)), NAMED_AGENT_LIMITS.activityPageMax);
  const cursor = decodeActivityCursor(opts.before);
  const now = opts.now ?? new Date();
  const agentById = new Map(scope.agents.map((a) => [a.id, a]));
  const chatIds = [...scope.chatToAgent.keys()];
  if (!scope.agents.length) return { items: [], nextCursor: null, agents: [] };

  const take = limit + 1;
  const order = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];
  const noChats = chatIds.length === 0;

  const [messages, receipts, confirmations, questions, audits, findings] = await Promise.all([
    noChats ? [] : prisma.crossModelMessage.findMany({
      where: { chatId: { in: chatIds }, role: { in: ['user', 'assistant'] }, ...sourceWindow('msg', cursor) },
      orderBy: order, take,
      select: { id: true, chatId: true, role: true, content: true, metadata: true, createdAt: true },
    }),
    noChats ? [] : prisma.runToolReceipt.findMany({
      where: { chatId: { in: chatIds }, ...sourceWindow('rcpt', cursor) },
      orderBy: order, take,
      select: { id: true, chatId: true, tool: true, ok: true, createdAt: true },
    }),
    noChats ? [] : prisma.pendingConfirmation.findMany({
      where: { userId: scope.ownerId, chatId: { in: chatIds }, ...sourceWindow('conf', cursor) },
      orderBy: order, take,
      select: { id: true, chatId: true, tool: true, summary: true, status: true, triggeredBy: true, createdAt: true, expiresAt: true },
    }),
    noChats ? [] : prisma.ownerQuestion.findMany({
      where: { userId: scope.ownerId, chatId: { in: chatIds }, ...sourceWindow('oq', cursor) },
      orderBy: order, take,
      select: { id: true, chatId: true, question: true, status: true, createdAt: true },
    }),
    prisma.activity.findMany({
      where: {
        userId: scope.ownerId,
        resource: 'named_agents',
        AND: [
          { OR: scope.agents.map((a) => ({ metadata: { path: ['agentId'], equals: a.id } })) },
          sourceWindow('act', cursor),
        ],
      },
      orderBy: order, take,
      select: { id: true, action: true, metadata: true, createdAt: true },
    }),
    // SUP-5: proactive findings (owner- and agent-scoped; title and status only).
    prisma.namedAgentFinding.findMany({
      where: { ownerId: scope.ownerId, agentId: { in: scope.agents.map((a) => a.id) }, ...sourceWindow('find', cursor) },
      orderBy: order, take,
      select: { id: true, agentId: true, kind: true, status: true, title: true, createdAt: true },
    }),
  ]);

  const items: ActivityItem[] = [];
  const agentOf = (chatId: string | null | undefined) => (chatId ? agentById.get(scope.chatToAgent.get(chatId) ?? '') : undefined);

  // Messages: runs started / finished. "No reply" needs each user row's NEXT row in its chat.
  const msgs = (messages as any[]).slice().sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || String(a.id).localeCompare(String(b.id)));
  const nextInChat = new Map<string, any>();
  const lastSeen = new Map<string, any>();
  for (const m of msgs) {
    const prev = lastSeen.get(m.chatId);
    if (prev) nextInChat.set(prev.id, m);
    lastSeen.set(m.chatId, m);
  }
  const newestOverall = cursor ? null : (msgs.length ? msgs[msgs.length - 1] : null);
  for (const m of messages as any[]) {
    const agent = agentOf(m.chatId);
    if (!agent) continue;
    const meta = (m.metadata && typeof m.metadata === 'object' ? m.metadata : {}) as Record<string, any>;
    // SUP-4: a meeting's transcript checkpoints are a record, not a run's output.
    if (meta.kind === 'meeting_transcript') continue;
    const base = { id: `msg:${m.id}`, at: new Date(m.createdAt).toISOString(), agent, chatId: m.chatId as string };
    if (m.role === 'user') {
      const origin = (['user', 'schedule', 'hook', 'agent', 'webhook'].includes(meta.origin) ? meta.origin : 'user') as ActivityItem['origin'];
      const text = typeof meta.machineMessage === 'string' && meta.machineMessage ? meta.machineMessage : m.content;
      const framed = origin === 'webhook' || origin === 'agent' ? framedRunStart(String(m.content ?? '')) : null;
      const next = nextInChat.get(m.id);
      const unanswered = next
        ? next.role === 'user'
        : newestOverall?.id === m.id && now.getTime() - new Date(m.createdAt).getTime() > NO_REPLY_AFTER_MS && !opts.busyChatIds?.has(m.chatId);
      items.push({
        ...base,
        kind: origin === 'user' ? 'handoff' : 'run_started',
        title: framed?.title ?? ORIGIN_TITLE[origin ?? 'user'],
        detail: framed ? framed.detail : previewText(text),
        origin,
        ...(unanswered ? { status: 'error' as const } : {}),
      });
    } else {
      const content = String(m.content ?? '');
      const stopped = STOPPED_RE.test(content.trim());
      const failed = meta.failed === true;
      items.push({
        ...base,
        kind: stopped ? 'stopped' : 'output',
        title: stopped ? 'Run stopped' : failed ? 'Run failed' : 'Finished',
        detail: previewText(stopped ? content.replace(STOPPED_RE, '') : content) || undefined,
        status: failed ? 'error' : 'ok',
      });
    }
  }

  for (const r of receipts as any[]) {
    const agent = agentOf(r.chatId);
    if (!agent) continue;
    items.push({
      id: `rcpt:${r.id}`, kind: 'action', at: new Date(r.createdAt).toISOString(), agent, chatId: r.chatId,
      title: r.ok ? actionPhrase(String(r.tool)) : `Failed: ${actionPhrase(String(r.tool)).replace(/^[A-Z]/, (c) => c.toLowerCase())}`,
      status: r.ok ? 'ok' : 'failed', tool: String(r.tool),
    });
  }

  for (const c of confirmations as any[]) {
    const agent = agentOf(c.chatId);
    if (!agent) continue;
    const expired = c.status === 'expired' || (c.status === 'pending' && c.expiresAt && new Date(c.expiresAt).getTime() <= now.getTime());
    const status: ActivityStatus = expired ? 'expired'
      : c.status === 'pending' ? 'waiting'
        : c.status === 'consumed' ? 'approved'
          : c.status === 'cancelled' ? 'declined'
            : 'failed';
    const title = status === 'waiting' ? 'Approval waiting' : status === 'approved' ? 'Approved' : status === 'declined' ? 'Declined' : status === 'expired' ? 'Approval expired' : 'Approved action failed';
    items.push({
      id: `conf:${c.id}`, kind: 'approval', at: new Date(c.createdAt).toISOString(), agent, chatId: c.chatId,
      title, detail: previewText(c.summary), status, approvalId: c.id, tool: String(c.tool),
    });
  }

  for (const q of questions as any[]) {
    const agent = agentOf(q.chatId);
    if (!agent) continue;
    const status: ActivityStatus = q.status === 'answered' ? 'answered' : q.status === 'dismissed' ? 'dismissed' : 'waiting';
    items.push({
      id: `oq:${q.id}`, kind: 'question', at: new Date(q.createdAt).toISOString(), agent, chatId: q.chatId,
      title: status === 'waiting' ? 'Question waiting for you' : status === 'answered' ? 'Question answered' : 'Question dismissed',
      detail: previewText(q.question), status,
    });
  }

  for (const a of audits as any[]) {
    const meta = (a.metadata && typeof a.metadata === 'object' ? a.metadata : {}) as Record<string, any>;
    const agent = agentById.get(String(meta.agentId ?? ''));
    if (!agent) continue;
    // A hand-off already shows as its message row; its audit row is not repeated.
    if (a.action === 'agent.handoff') continue;
    if (CHANNEL_TITLE[a.action]) {
      items.push({
        id: `act:${a.id}`, kind: 'channel', at: new Date(a.createdAt).toISOString(), agent,
        chatId: typeof meta.chatId === 'string' ? meta.chatId : null,
        title: CHANNEL_TITLE[a.action](meta),
        ...(a.action === 'agent.channel_reply_held' ? { status: 'waiting' as const } : {}),
        ...(a.action === 'agent.offer_declined' ? { status: 'declined' as const } : {}),
        ...(a.action === 'agent.offer_accepted' ? { status: 'approved' as const } : {}),
      });
      continue;
    }
    if (a.action === 'agent.handed_to_agent') {
      const to = agentById.get(String(meta.toAgentId ?? ''));
      items.push({
        id: `act:${a.id}`, kind: 'coordination', at: new Date(a.createdAt).toISOString(), agent,
        chatId: typeof meta.chatId === 'string' ? meta.chatId : null,
        title: `Handed work to ${to ? to.name : 'another agent'}`,
        detail: meta.where === 'channel' ? 'In the same channel thread.' : 'In its own conversation.',
      });
      continue;
    }
    const detail = a.action === 'agent.stopped' && (meta.runsCancelled || meta.queuedDropped)
      ? `${meta.runsCancelled ? 'Cancelled the run in progress' : 'Nothing was running'}${meta.queuedDropped ? `; dropped ${meta.queuedDropped} waiting task${meta.queuedDropped === 1 ? '' : 's'}` : ''}.`
      : undefined;
    items.push({
      id: `act:${a.id}`, kind: 'lifecycle', at: new Date(a.createdAt).toISOString(), agent, chatId: null,
      title: LIFECYCLE_TITLE[a.action] ?? 'Changed', ...(detail ? { detail } : {}),
    });
  }

  for (const f of findings as any[]) {
    const agent = agentById.get(String(f.agentId ?? ''));
    if (!agent) continue;
    const status: ActivityStatus | undefined = f.status === 'done' ? 'ok' : f.status === 'dismissed' ? 'dismissed' : undefined;
    items.push({
      id: `find:${f.id}`, kind: 'proactive', at: new Date(f.createdAt).toISOString(), agent, chatId: null,
      title: FINDING_TITLE[String(f.kind)] ?? 'Found something', detail: previewText(f.title), findingId: f.id, findingKind: String(f.kind),
      ...(status ? { status } : {}),
    });
  }

  // Merge on (time desc, key desc); drop what is at or above the cursor.
  const ordered = items
    .filter((i) => !cursor || i.at < cursor.t || (i.at === cursor.t && i.id < cursor.k))
    .sort((x, y) => (x.at === y.at ? (x.id < y.id ? 1 : x.id > y.id ? -1 : 0) : x.at < y.at ? 1 : -1));
  const page = ordered.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: page,
    nextCursor: ordered.length > limit && last ? encodeActivityCursor({ t: last.at, k: last.id }) : null,
    agents: scope.agents,
  };
}
