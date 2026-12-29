/**
 * SUP-5 proactive agents (ported from public 1af965b / PR #127) — ONE PASS:
 * an unattended run of the agent, in its home conversation, that turns a
 * bounded window of the owner's mail, calendar and documents into findings.
 *
 *   gates      the agent is live and ACTIVE (a paused or stopped agent never
 *              scans; the NAMED_AGENTS_DISABLED ops lever reads as paused),
 *              its owner is an adult (Digby Kids accounts have no agents),
 *              proactive work is on, its home conversation exists and is not
 *              a ghost chat; a lease (passStartedAt) keeps one pass at a time
 *              per agent.
 *   read       proactive-sources.ts — the enabled sources that are connected
 *              and that the agent's tools keep, capped and time-windowed.
 *   think      ONE tool-less model turn through the agent's lens
 *              (proactive-prompt.ts), the retrieved content framed untrusted.
 *              The model is the agent's own ADMIN-set model only while
 *              production's assistant model gate still accepts it
 *              (validateAssistantModel: offered by the Digby seat, NEVER
 *              frontier-class — frontier models are reflection-council only)
 *              and it is servable; else the Digby lead seat's chain. Its
 *              prompt carries third-party content, so the call runs in a
 *              content-withheld trace scope (the Digby Kids rule: OTel /
 *              Langfuse export never carries it). Its cost is recorded as one
 *              run_spend row (profile 'proactive', estimated tokens) on the
 *              home conversation, so Account → Admin → API costs and a
 *              project's spend cap see it.
 *   dedupe     each finding's key (source + item id + kind) is looked up: a
 *              finding already open or snoozed is only refreshed, a done or
 *              DISMISSED one is left exactly as it is — never re-reported.
 *   act        new findings, at most PROACTIVE_LIMITS.newPerPassMax a pass:
 *              prepare (stored), follow up (draft only, through the owner's
 *              approval rules, at most draftsPerPassMax a pass), escalate
 *              (owner inbox, at most escalationsPerDayMax a local day per
 *              agent AND escalationsPerOwnerDayMax across the owner's agents,
 *              never in quiet hours — a held decision waits for the next pass
 *              that may send it).
 *   record     the pass's status and COUNTS on named_agent_proactive; a short
 *              counts-only note in the home conversation (metadata.kind
 *              'proactive_pass' — an owner-facing row the minimal view keeps)
 *              when something new was found. No mail or document content is
 *              logged, and the stored findings hold short summaries and source
 *              ids only.
 *
 * NOTHING ELSE FIRES. A pass is not a chat run: no agent loop, no tools, no
 * run hooks (so no supervisor wake), no decision-gate ask, no notify_user —
 * the owner hears through the inbox's own delivery rules.
 */

import { randomUUID } from 'crypto';
import prisma from '../../../../config/database';
import logger from '../../../../utils/logger';
import { isAdminViewer } from '../../view/view-mode';
import { auditNamedAgent } from '../named-agent-ops';
import { loadAgentMemoryForPrompt } from '../named-agent-memory';
import { namedAgentsDisabled, normalizeNamedAgentStatus } from '../named-agent-limits';
import {
  ACCOUNT_WATCH_DESCRIPTION,
  PROACTIVE_LIMITS, PROACTIVE_SOURCES, findingKey, normalizeProactiveSettings,
  type FindingKind, type ProactiveSettings,
} from './proactive-limits';
import { isMorningSlot, isQuietTime, localDayStart, safeTimeZone } from './proactive-clock';
import { isPlatformSystemMailbox } from '../../email/system-mailbox';
import { defaultScanReaders, gatherScanItems, sourceAvailability, type ScanItem, type ScanReaders, type SourceAvailability } from './proactive-sources';
import { buildScanMessages, parseScanAnswer, type ScanCandidate } from './proactive-prompt';
import { decisionIsUrgent, defaultActionDeps, draftFollowUp, escalateDecision, type DraftOutcome, type ProactiveActionDeps } from './proactive-actions';
import {
  formatSurfacedCommitmentsSection,
  reconcileOpenMeetingCommitments,
  type SurfacedMeetingCommitment,
} from './commitment-closure';
import { notifyMobilePushLazy } from '../../push/mobile-push';
import { coveredByStandingRules, emailsIn, ownerRepliedThreadKeys, standingRulesFromPrompt, type StandingRule } from './proactive-thread-gate';
import { invalidateCommitmentsCacheForUser } from '../../memory/commitments-cache';

export type PassTrigger = 'schedule' | 'manual';

export type ScanMessages = Array<{ role: 'system' | 'user'; content: string }>;
/** One model turn: the messages → the model's text. Throws when no model answered. */
export type ScanModel = (messages: ScanMessages, ctx: { ownerId: string; agentModel: string | null; chatId: string; trigger: PassTrigger }) => Promise<string>;

export interface PassDeps {
  readers?: ScanReaders;
  model?: ScanModel;
  actions?: ProactiveActionDeps;
  now?: () => Date;
}

export interface PassStats {
  trigger: PassTrigger;
  read: { mail: number; events: number; docs: number; bodies: number };
  readErrors: number;
  found: number;
  new: number;
  seen: number;
  drafted: number;
  approvals: number;
  escalated: number;
  held: number;
  suppressedReplied: number;
  suppressedRule: number;
  autoResolved: number;
  quiet: boolean;
  commitmentsClosed: number;
  commitmentsSurfaced: number;
}

export interface PassResult {
  status: 'ok' | 'skipped' | 'error';
  reason?: string;
  stats?: PassStats;
  created: string[];
}

/** metadata.kind of the counts-only note a pass posts in the home conversation (view/minimal-view.ts keeps it). */
export const PROACTIVE_PASS_NOTE_KIND = 'proactive_pass';

const emptyStats = (trigger: PassTrigger): PassStats => ({
  trigger, read: { mail: 0, events: 0, docs: 0, bodies: 0 }, readErrors: 0, found: 0, new: 0, seen: 0, drafted: 0, approvals: 0, escalated: 0, held: 0, suppressedReplied: 0, suppressedRule: 0, autoResolved: 0, quiet: false, commitmentsClosed: 0, commitmentsSurfaced: 0,
});

// ── Small reads ──────────────────────────────────────────────────────────────

/** The owner's timezone — the one the daily briefing reads (user_memory.facts.timezone), else UTC. */
export async function ownerTimeZone(ownerId: string): Promise<{ tz: string; known: boolean }> {
  try {
    const row = await prisma.userMemory.findUnique({ where: { userId: ownerId }, select: { facts: true } }) as { facts: unknown } | null;
    const raw = row?.facts && typeof row.facts === 'object' ? (row.facts as Record<string, unknown>).timezone : undefined;
    const tz = safeTimeZone(raw);
    return { tz, known: typeof raw === 'string' && tz === raw.trim() };
  } catch {
    return { tz: 'UTC', known: false };
  }
}

/** The owner's own addresses: the account email plus their connected Google and Microsoft accounts'. */
async function ownerAddresses(ownerId: string, accountEmail: string | null): Promise<string[]> {
  const out = new Set<string>();
  if (accountEmail) out.add(accountEmail.toLowerCase());
  try {
    const [g, m] = await Promise.all([
      (prisma as any).googleOAuthToken?.findMany?.({ where: { userId: ownerId }, select: { email: true }, take: 10 }) ?? [],
      (prisma as any).microsoftOAuthToken?.findUnique?.({ where: { userId: ownerId }, select: { email: true } }) ?? null,
    ]);
    for (const r of (g ?? []) as Array<{ email: string | null }>) if (r?.email) out.add(r.email.toLowerCase());
    if (m?.email) out.add(String(m.email).toLowerCase());
    // Include Gmail Send-As aliases (e.g. a group alias receiving while the owner replies from their primary address).
    if (((g ?? []) as unknown[]).length > 0) {
      try {
        const { getGmailSettings } = await import('../../google/google-mcp');
        const settingsText = await getGmailSettings(ownerId, 'send_as');
        const section = /\[Send Mail As Aliases[^\]]*\]([\s\S]*?)(?:\n\[|$)/.exec(settingsText)?.[1] ?? '';
        for (const a of emailsIn(section)) out.add(a.toLowerCase());
      } catch { /* account email alone */ }
    }
  } catch { /* the account email alone */ }
  return [...out];
}

// ── The model ────────────────────────────────────────────────────────────────

/** Run `fn` in a trace scope whose CONTENT is never exported (the Digby Kids rule), when a scope exists. */
async function withContentWithheld<T>(fn: () => Promise<T>): Promise<T> {
  try {
    const { currentTraceScope, runWithTraceScope } = await import('../../../../utils/run-telemetry-context');
    const parent = currentTraceScope();
    if (!parent) return fn();
    return runWithTraceScope({ traceId: parent.traceId, spanId: parent.spanId, sampled: parent.sampled, parent, kid: true }, fn);
  } catch {
    return fn();
  }
}

/**
 * The agent's admin-set model when PRODUCTION's assistant model gate still
 * accepts it (offered by the Digby seat, never frontier-class) and it is
 * servable here — else null (the seat).
 */
async function allowedAgentModel(spec: string | null, ownerId: string): Promise<string | null> {
  if (!spec) return null;
  try {
    const { validateChatLeadPick, chatLeadRunRefusal } = await import('../../chat-agent/chat-lead-model');
    const v = await validateChatLeadPick(spec, ownerId);
    if (!v.ok) return null;
    return (await chatLeadRunRefusal(v.spec, ownerId)) ? null : v.spec;
  } catch {
    return null;
  }
}

/** One run_spend row for the pass's model call (estimated tokens — a seat call returns no usage). Never throws. */
async function recordPassSpend(chatId: string, p: { model: string; spec?: string }, promptChars: number, answerChars: number, trigger: PassTrigger): Promise<void> {
  try {
    const [{ estimateTurnUsage, turnCostUsd }, { recordRunSpend }, { spendModelKey }] = await Promise.all([
      import('../../coding/cost'),
      import('../../platform/loop-metrics.service'),
      import('../../coding/coding-model'),
    ]);
    const usage = estimateTurnUsage(promptChars, answerChars);
    const costUsd = turnCostUsd(p.model, usage);
    recordRunSpend(`proactive-${randomUUID()}`, chatId, {
      totalInTokens: usage.promptTokens,
      totalOutTokens: usage.completionTokens,
      totalCostUsd: costUsd,
      turns: 1,
      estimated: true,
      agents: [{ model: p.model, spec: spendModelKey(p as any), inTokens: usage.promptTokens, outTokens: usage.completionTokens, costUsd, estimated: true, agent: 'Proactive pass', role: 'proactive' }],
    }, { model: p.model, profile: 'proactive', triggerKind: trigger === 'manual' ? 'user' : 'schedule' });
  } catch { /* telemetry never breaks a pass */ }
}

/** Production model: the agent's model, else the Digby lead seat's chain, first answer wins. */
export const defaultScanModel: ScanModel = async (messages, ctx) => {
  const seat = await import('../../seat-call');
  const { resolveProviderForRun } = await import('../../coding/coding-model');
  const chain: any[] = [];
  const agentSpec = await allowedAgentModel(ctx.agentModel, ctx.ownerId);
  if (agentSpec) {
    try { chain.push(await resolveProviderForRun(agentSpec, ctx.ownerId)); } catch { /* fall back to the seat */ }
  }
  chain.push(...await seat.seatProviderChain('chat_orchestrator', 'kimi-k3', { userId: ctx.ownerId }));
  const promptChars = messages.reduce((n, m) => n + m.content.length, 0);
  const seen = new Set<string>();
  for (const p of chain) {
    const k = `${p.url}::${p.model}`;
    if (seen.has(k) || seat.providerKeyMissing(p)) continue;
    seen.add(k);
    try {
      // No temperature (Kimi K3's sampling is fixed server-side and rejects one);
      // 'low' reasoning effort keeps a bounded background pass inside its
      // timeout on an always-reasoning seat (the PDF reader's rule).
      const r = await withContentWithheld(() => seat.seatCompletion(p, messages, {
        maxTokens: PROACTIVE_LIMITS.modelMaxTokens, timeoutMs: PROACTIVE_LIMITS.modelTimeoutMs, reasoningEffort: 'low',
      }));
      await recordPassSpend(ctx.chatId, p, promptChars, (r.text?.length ?? 0) + (r.reasoning?.length ?? 0), ctx.trigger);
      if (r.text) return r.text;
    } catch (err: any) {
      // Status only — a provider's error body could echo the prompt.
      logger.warn(`proactive: model ${p.model} (${p.label}) failed${err?.response?.status ? ` (HTTP ${err.response.status})` : ''}`);
    }
  }
  throw new Error('no model answered');
};

// ── Findings ─────────────────────────────────────────────────────────────────

const PRIORITY: Record<FindingKind, number> = { decision: 0, meeting: 1, deadline: 2, open_loop: 3 };

function byPriority(a: ScanCandidate, b: ScanCandidate): number {
  if (PRIORITY[a.kind] !== PRIORITY[b.kind]) return PRIORITY[a.kind] - PRIORITY[b.kind];
  return (a.dueAt?.getTime() ?? Infinity) - (b.dueAt?.getTime() ?? Infinity);
}

/** The finding's stored `action` before anything is done (what the agent prepared). */
function preparedAction(c: ScanCandidate): Record<string, unknown> {
  const link = (c.item as { link?: string }).link;
  return {
    ...(link && /^https:\/\//.test(link) ? { link } : {}),
    ...(c.checklist?.length ? { checklist: c.checklist } : {}),
    ...(c.prep ? { prep: c.prep } : {}),
    ...(c.loop ? { loop: c.loop } : {}),
    ...(c.decision ? { escalation: { state: 'pending', question: c.decision.question, options: c.decision.options, recommendation: c.decision.recommendation } } : {}),
  };
}

function draftForStorage(d: DraftOutcome): Record<string, unknown> {
  return {
    state: d.state, provider: d.provider, to: d.to, subject: d.subject, body: d.body,
    ...(d.confirmationId ? { confirmationId: d.confirmationId } : {}),
    ...(d.draftId ? { draftId: d.draftId } : {}),
    ...(d.link ? { link: d.link } : {}),
    ...(d.links ? { links: d.links } : {}),
    ...(d.reason ? { reason: d.reason } : {}),
    ...(d.rule ? { rule: d.rule } : {}),
  };
}

const KIND_NOUN: Record<FindingKind, [string, string]> = {
  deadline: ['deadline', 'deadlines'],
  meeting: ['meeting to prepare', 'meetings to prepare'],
  open_loop: ['open loop', 'open loops'],
  decision: ['decision for you', 'decisions for you'],
};

/** The counts-only note the home conversation gets (plus any surfaced overdue/Friday meeting open loops). Pure. */
export function passNote(
  agentName: string,
  kinds: FindingKind[],
  stats: Pick<PassStats, 'drafted' | 'approvals' | 'escalated' | 'held'>,
  commitments?: { surfaced: readonly SurfacedMeetingCommitment[]; fridayCheck: boolean },
): string {
  const commitmentSection = commitments?.surfaced.length
    ? formatSurfacedCommitmentsSection(commitments.surfaced, { fridayCheck: commitments.fridayCheck })
    : '';
  if (!kinds.length && commitmentSection) {
    return `**Proactive pass**\n\n${commitmentSection}\n\nNothing was sent. Review or close them in ${agentName}’s Proactive tab.`;
  }
  const counts = new Map<FindingKind, number>();
  for (const k of kinds) counts.set(k, (counts.get(k) ?? 0) + 1);
  const parts = [...counts].map(([k, n]) => `${n} ${KIND_NOUN[k][n === 1 ? 0 : 1]}`);
  const did = [
    stats.drafted ? `${stats.drafted} follow-up draft${stats.drafted === 1 ? '' : 's'} saved` : '',
    stats.approvals ? `${stats.approvals} waiting for your approval` : '',
    stats.escalated ? `${stats.escalated} sent to your inbox` : '',
    stats.held ? `${stats.held} held until outside quiet hours or tomorrow` : '',
  ].filter(Boolean);
  const base = `**Proactive pass** — ${kinds.length} new: ${parts.join(', ')}.${did.length ? ` ${did.join('; ')}.` : ''} Nothing was sent. Review them in ${agentName}’s Proactive tab.`;
  return commitmentSection ? `${base}\n\n${commitmentSection}` : base;
}

// ── The pass ─────────────────────────────────────────────────────────────────

const LEASE_FREE = (now: Date) => ({ OR: [{ passStartedAt: null }, { passStartedAt: { lt: new Date(now.getTime() - PROACTIVE_LIMITS.passLeaseMs) } }] });

/** Take the one-pass-at-a-time lease. true = taken. */
export async function takePassLease(agentId: string, ownerId: string, now: Date): Promise<boolean> {
  const { count } = await prisma.namedAgentProactive.updateMany({ where: { agentId, ownerId, enabled: true, ...LEASE_FREE(now) }, data: { passStartedAt: now } });
  return count === 1;
}

/** Is a pass running now (a fresh lease)? Pure. */
export function passRunning(passStartedAt: Date | null | undefined, now: Date = new Date()): boolean {
  return !!passStartedAt && now.getTime() - new Date(passStartedAt).getTime() < PROACTIVE_LIMITS.passLeaseMs;
}

/**
 * Run one pass for an agent. `leased`: the caller already took the lease (run
 * now). Never throws: a failure is recorded as the pass's status.
 */
export async function runProactivePass(
  agentId: string,
  ownerId: string,
  opts: { trigger: PassTrigger; leased?: boolean },
  deps: PassDeps = {},
): Promise<PassResult> {
  const now = deps.now?.() ?? new Date();
  const stats = emptyStats(opts.trigger);
  const skip = (reason: string): PassResult => ({ status: 'skipped', reason, created: [] });

  const agent = await prisma.namedAgent.findFirst({
    where: { id: agentId, ownerId, archivedAt: null },
    select: {
      id: true, name: true, description: true, status: true, homeChatId: true, toolGroups: true, instructions: true, model: true, modelSetById: true,
      owner: { select: { isChild: true, isActive: true, deletedAt: true, email: true, name: true } },
    },
  }) as any;
  const isAccountWatch = agent?.description === ACCOUNT_WATCH_DESCRIPTION;
  const row = await prisma.namedAgentProactive.findFirst({ where: { agentId, ownerId } }) as any;
  let leaseHeld = opts.leased === true;
  const release = async (data: Record<string, unknown> = {}) => {
    if (!leaseHeld && !Object.keys(data).length) return;
    await prisma.namedAgentProactive.updateMany({ where: { agentId, ownerId }, data: { ...(leaseHeld ? { passStartedAt: null } : {}), ...data } }).catch(() => undefined);
    leaseHeld = false;
  };
  const gate = (): string | null => {
    if (!agent) return 'no_agent';
    if (agent.owner?.isChild) return 'kid';
    if (agent.owner?.isActive === false || agent.owner?.deletedAt) return 'no_owner';
    if (isPlatformSystemMailbox(agent.owner?.email)) return 'system_mailbox';
    if (normalizeNamedAgentStatus(agent.status) !== 'active' || namedAgentsDisabled()) return 'paused';
    if (!row?.enabled) return 'off';
    if (!agent.homeChatId && !isAccountWatch) return 'no_home';
    return null;
  };
  const refused = gate();
  if (refused) { await release(); return skip(refused); }
  if (agent.homeChatId) {
    const chat = await prisma.crossModelChat.findFirst({ where: { id: agent.homeChatId, userId: ownerId }, select: { ghostMode: true, archivedAt: true } }) as any;
    if (!chat || chat.archivedAt) { await release(); return skip('no_home'); }
    if (chat.ghostMode === true) { await release({ lastPassStatus: 'skipped:ghost' }); return skip('ghost'); }
  }
  if (!leaseHeld) {
    if (!(await takePassLease(agentId, ownerId, now))) return skip('running');
    leaseHeld = true;
  }

  const chatId: string = agent.homeChatId || `chatless-ambient-${agentId}`;
  try {
    const settings: ProactiveSettings = normalizeProactiveSettings(row.settings);
    const { tz } = await ownerTimeZone(ownerId);
    stats.quiet = isQuietTime(now, settings, tz);
    const available = await sourceAvailability(ownerId, agent.toolGroups);
    const providers: SourceAvailability = { mail: [], calendar: [], documents: [] };
    for (const s of PROACTIVE_SOURCES) if (settings.sources[s]) providers[s] = available[s];
    const actions = deps.actions ?? defaultActionDeps;
    const addresses = await ownerAddresses(ownerId, agent.owner?.email ?? null);
    const standingRules = await loadStandingRules(agent.homeChatId ?? null, ownerId);
    const created: string[] = [];
    const createdKinds: FindingKind[] = [];
    const createdCandidates: ScanCandidate[] = [];
    let firstTitle: string | null = null;
    let gatheredItems: ScanItem[] = [];

    if (PROACTIVE_SOURCES.some((s) => providers[s].length)) {
      const L = PROACTIVE_LIMITS;
      const lastPassAt: Date | null = row.lastPassAt ? new Date(row.lastPassAt) : null;
      const lookback = new Date(now.getTime() - L.inboxLookbackHours * 3_600_000);
      const inboxSince = lastPassAt && lastPassAt.getTime() - 3_600_000 > lookback.getTime() ? new Date(lastPassAt.getTime() - 3_600_000) : lookback;
      const gathered = await gatherScanItems(ownerId, {
        providers,
        window: {
          inboxSince,
          sentSince: new Date(now.getTime() - L.sentLookbackDays * 86_400_000),
          eventsFrom: now,
          eventsTo: new Date(now.getTime() + L.eventsAheadHours * 3_600_000),
          docsSince: new Date(now.getTime() - L.docsLookbackDays * 86_400_000),
          ownerAddresses: addresses,
        },
      }, deps.readers ?? defaultScanReaders);
      gatheredItems = gathered.items;
      stats.read = gathered.read;
      stats.readErrors = gathered.errors.length;

      if (gathered.items.length) {
        const memory = await loadAgentMemoryForPrompt(agentId, ownerId);
        const agentModel = agent.model && agent.modelSetById ? await adminSetModel(agent.model, agent.modelSetById) : null;
        const messages = buildScanMessages({
          agentName: agent.name,
          responsibilities: String(agent.instructions ?? ''),
          memory,
          owner: { name: agent.owner?.name ?? null, addresses },
          now,
          timeZone: tz,
          items: gathered.items,
          morning: opts.trigger === 'schedule' && isMorningSlot(now, settings, tz),
          autoDraftFollowUps: settings.autoDraftFollowUps === true,
        });
        const answer = await (deps.model ?? defaultScanModel)(messages, { ownerId, agentModel, chatId, trigger: opts.trigger });
        const parsedCandidates = parseScanAnswer(answer, gathered.items, now);
        stats.found = parsedCandidates.length;

        // (1) Thread direction gate: drop mail candidates whose thread the owner already replied to
        // (across connected addresses / Send-As aliases) and auto-resolve stale open findings.
        const ownerAll = [...new Set([
          ...addresses,
          ...gathered.items.filter((i): i is any => i.type === 'mail' && i.folder === 'sent' && !!i.fromAddress).map((i) => String(i.fromAddress).toLowerCase()),
        ])];
        const repliedKeys = ownerRepliedThreadKeys(gathered.items, ownerAll);
        if (repliedKeys.size) {
          const replyIds = [...repliedKeys].map((k) => k.slice(0, 300));
          const staleOpen = await prisma.namedAgentFinding.findMany({
            where: { ownerId, status: { in: ['open', 'snoozed'] }, sourceId: { in: replyIds } },
            select: { id: true, agentId: true, action: true },
          }).catch(() => []) as Array<{ id: string; agentId: string; action?: any }>;
          const linkedQuestionIds = new Set<string>();
          for (const st of staleOpen) {
            const qid = st.action?.escalation?.questionId;
            if (typeof qid === 'string' && qid.trim()) linkedQuestionIds.add(qid.trim());
            await prisma.namedAgentFinding.updateMany({
              where: { id: st.id, ownerId, status: { in: ['open', 'snoozed'] } },
              data: { status: 'done', resolvedAt: now, snoozedUntil: null },
            }).catch(() => undefined);
          }
          stats.autoResolved = staleOpen.length;
          if (staleOpen.length > 0) invalidateCommitmentsCacheForUser(ownerId);
          for (const qid of linkedQuestionIds) {
            await prisma.ownerQuestion.updateMany({
              where: { id: qid, userId: ownerId, status: 'open' },
              data: { status: 'dismissed', resolvedAt: now, dismissedBy: 'system' },
            }).catch(() => undefined);
          }
        }
        const afterThread = parsedCandidates.filter((c) => {
          if (c.item.type !== 'mail') return true;
          if (repliedKeys.has(c.sourceId) || repliedKeys.has(c.item.threadKey)) {
            stats.suppressedReplied += 1;
            return false;
          }
          return true;
        });
        // (2) Standing instructions & owner rulings: drop any candidate a hold rule already forbids raising.
        const candidates = afterThread.filter((c) => {
          const text = [c.title, c.summary, c.decision?.question ?? '', ...(c.decision?.options ?? [])].join(' ');
          const verdict = coveredByStandingRules(text, standingRules);
          if (verdict.suppressed) {
            stats.suppressedRule += 1;
            return false;
          }
          return true;
        });

        // Dedupe on the stable key.
        const keyed = candidates.map((c) => ({ c, key: findingKey(c.source, c.sourceId, c.kind) }));
        const existing = keyed.length
          ? await prisma.namedAgentFinding.findMany({ where: { agentId, ownerId, key: { in: keyed.map((k) => k.key) } }, select: { id: true, key: true, status: true, snoozedUntil: true } }) as any[]
          : [];
        const byKey = new Map(existing.map((e) => [e.key, e]));
        const fresh: Array<{ c: ScanCandidate; key: string }> = [];
        for (const k of keyed) {
          const ex = byKey.get(k.key);
          if (!ex) { fresh.push(k); continue; }
          // Done and DISMISSED findings stay exactly as the owner left them.
          if (ex.status === 'done' || ex.status === 'dismissed') continue;
          const wake = ex.status === 'snoozed' && ex.snoozedUntil && new Date(ex.snoozedUntil).getTime() <= now.getTime();
          await prisma.namedAgentFinding.updateMany({
            where: { id: ex.id, agentId, status: ex.status },
            data: { lastSeenAt: now, seenCount: { increment: 1 }, ...(wake ? { status: 'open', snoozedUntil: null } : {}) },
          });
          stats.seen += 1;
        }

        // The per-pass cap: the most important new findings first.
        fresh.sort((a, b) => byPriority(a.c, b.c));
        let drafts = 0;
        for (const { c, key } of fresh.slice(0, L.newPerPassMax)) {
          let rowId: string;
          try {
            const createdRow = await prisma.namedAgentFinding.create({
              data: {
                agentId, ownerId, key, kind: c.kind, status: 'open', source: c.source, sourceId: c.sourceId.slice(0, 300),
                title: c.title, summary: c.summary, dueAt: c.dueAt, action: preparedAction(c) as any, lastSeenAt: now,
              },
              select: { id: true },
            });
            rowId = createdRow.id;
          } catch (err: any) {
            if (err?.code === 'P2002') continue; // a racing pass created it
            throw err;
          }
          created.push(rowId);
          createdKinds.push(c.kind);
          createdCandidates.push(c);
          firstTitle ??= c.title;
          stats.new += 1;
          if (settings.autoDraftFollowUps === true && c.kind === 'open_loop' && c.item.type === 'mail' && c.draft && c.loop) {
            let draft: DraftOutcome;
            if (drafts >= L.draftsPerPassMax) {
              draft = { state: 'skipped', provider: c.item.provider, to: [], subject: c.draft.subject, body: c.draft.body, reason: 'pass_cap' };
            } else {
              drafts += 1;
              draft = await draftFollowUp({ ownerId, chatId, item: c.item, loop: c.loop, draft: c.draft, ownerAddresses: addresses }, actions);
            }
            if (draft.state === 'saved') stats.drafted += 1;
            if (draft.state === 'approval') stats.approvals += 1;
            await prisma.namedAgentFinding.updateMany({ where: { id: rowId, agentId }, data: { action: { ...preparedAction(c), draft: draftForStorage(draft) } as any } });
          }
        }
      }
    }

    if (created.length > 0) invalidateCommitmentsCacheForUser(ownerId);

    // Escalate decisions that wait (new or held): outside quiet hours, within the daily caps.
    const esc = await escalatePending({ agentId, ownerId, chatId, agentName: agent.name, now, tz, quiet: stats.quiet, standingRules }, actions);
    stats.escalated = esc.escalated;
    stats.held = esc.held;
    stats.suppressedRule += esc.suppressed;

    // Reconcile open meeting commitments: silent auto-closure on sent-email/doc evidence,
    // plus overdue / Friday open-loop check strictly within daily caps & quiet hours.
    const commitments = await reconcileOpenMeetingCommitments({
      agentId,
      ownerId,
      now,
      tz,
      quiet: stats.quiet,
      items: gatheredItems,
      ownerAddresses: addresses,
    });
    stats.commitmentsClosed = commitments.closed.length;
    stats.commitmentsSurfaced = commitments.surfaced.length;
    stats.held += commitments.heldForQuiet + commitments.heldForCap;

    const available0 = PROACTIVE_SOURCES.some((s) => providers[s].length);
    if (gatheredItems.length) {
      await import('../../proactive/ambient-context-enricher')
        .then((m) => m.enrichPersonalContextFromProactivePass({
          ownerId,
          items: gatheredItems,
          candidates: createdCandidates,
          ownerAddresses: addresses,
        }))
        .catch(() => undefined);
    }
    await release({ lastPassAt: now, lastPassStatus: available0 ? 'ok' : 'skipped:no_sources', lastPassStats: stats as any });
    if (created.length || commitments.surfaced.length) {
      if (agent.homeChatId) {
        await postPassNote(
          agent.homeChatId,
          passNote(agent.name, createdKinds, stats, { surfaced: commitments.surfaced, fridayCheck: commitments.fridayCheck }),
          now,
        );
      }
      // SUP-8: wake the phone — a count (and, only with previews on, the first title); never in the agent's quiet hours.
      const notifyCount = created.length + commitments.surfaced.length;
      const notifyPreview = firstTitle ?? commitments.surfaced[0]?.title ?? null;
      if (!stats.quiet) notifyMobilePushLazy(ownerId, { kind: 'finding', agentId, chatId: agent.homeChatId ?? '', count: notifyCount, preview: notifyPreview });
      logger.info(
        `proactive: agent ${agentId} pass (${opts.trigger}) — ${stats.new} new, ${stats.seen} seen, ${stats.drafted} drafted, ${stats.escalated} escalated, ${commitments.closed.length} commitments closed, ${commitments.surfaced.length} surfaced`,
      );
    } else if (commitments.closed.length) {
      logger.info(`proactive: agent ${agentId} pass (${opts.trigger}) — ${commitments.closed.length} meeting commitments silently closed`);
    }
    return { status: available0 ? 'ok' : 'skipped', ...(available0 ? {} : { reason: 'no_sources' }), stats, created };
  } catch (err: any) {
    const reason = /no model answered/.test(String(err?.message)) ? 'model_unavailable' : 'failed';
    // The error's class and code only — its message could carry retrieved content.
    logger.warn(`proactive: agent ${agentId} pass failed (${reason}; ${err?.name ?? 'Error'}${typeof err?.code === 'string' ? ` ${err.code}` : ''})`);
    await release({ lastPassAt: now, lastPassStatus: `error:${reason}`, lastPassStats: stats as any });
    await auditNamedAgent(ownerId, 'agent.proactive_failed', { agentId, reason });
    return { status: 'error', reason, stats, created: [] };
  }
}

/** The agent's model, only while its setter is still an admin (the SUP-2 rule). */
async function adminSetModel(model: string, setterId: string): Promise<string | null> {
  try {
    const setter = await prisma.user.findUnique({ where: { id: setterId }, select: { role: true, email: true, isChild: true, deletedAt: true } });
    return setter && !setter.isChild && !setter.deletedAt && isAdminViewer(setter as any) ? model : null;
  } catch {
    return null;
  }
}

/**
 * Send waiting decisions to the owner's inbox: never in quiet hours, at most
 * escalationsPerDayMax a local day per agent and escalationsPerOwnerDayMax
 * across the owner's agents (oldest first). What cannot go now stays pending,
 * for the next pass that may send it.
 */
export async function escalatePending(
  input: { agentId: string; ownerId: string; chatId: string; agentName: string; now: Date; tz: string; quiet: boolean; standingRules?: StandingRule[] },
  actions: ProactiveActionDeps = defaultActionDeps,
): Promise<{ escalated: number; held: number; suppressed: number }> {
  const waiting = await prisma.namedAgentFinding.findMany({
    where: { agentId: input.agentId, ownerId: input.ownerId, kind: 'decision', status: 'open', escalatedAt: null },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: 20,
    select: { id: true, title: true, summary: true, source: true, action: true, dueAt: true },
  }) as any[];
  let suppressed = 0;
  const pending: any[] = [];
  for (const w of waiting.filter((x) => (x.action?.escalation?.state ?? 'pending') === 'pending')) {
    const verdict = coveredByStandingRules(
      `${w.title ?? ''} ${w.summary ?? ''} ${w.action?.escalation?.question ?? ''} ${(Array.isArray(w.action?.escalation?.options) ? w.action.escalation.options.join(' ') : '')}`,
      input.standingRules ?? [],
    );
    if (verdict.suppressed) {
      suppressed += 1;
      await prisma.namedAgentFinding.updateMany({
        where: { id: w.id, agentId: input.agentId },
        data: { action: { ...(w.action ?? {}), escalation: { ...(w.action?.escalation ?? {}), state: 'refused', reason: 'standing_rule' } } },
      });
      continue;
    }
    pending.push(w);
  }
  if (!pending.length) return { escalated: 0, held: 0, suppressed };
  const hold = async (w: any, reason: string) => {
    await prisma.namedAgentFinding.updateMany({ where: { id: w.id, agentId: input.agentId }, data: { action: { ...(w.action ?? {}), escalation: { ...(w.action?.escalation ?? {}), state: 'pending', reason } } } });
  };
  if (input.quiet) {
    for (const w of pending) await hold(w, 'quiet_hours');
    return { escalated: 0, held: pending.length, suppressed };
  }
  const dayStart = localDayStart(input.now, input.tz);
  const [usedByAgent, usedByOwner] = await Promise.all([
    prisma.namedAgentFinding.count({ where: { agentId: input.agentId, ownerId: input.ownerId, escalatedAt: { gte: dayStart } } }),
    prisma.namedAgentFinding.count({ where: { ownerId: input.ownerId, escalatedAt: { gte: dayStart } } }),
  ]);
  let room = Math.max(0, Math.min(PROACTIVE_LIMITS.escalationsPerDayMax - usedByAgent, PROACTIVE_LIMITS.escalationsPerOwnerDayMax - usedByOwner));
  let escalated = 0;
  let held = 0;
  for (const w of pending) {
    if (room <= 0) { await hold(w, 'daily_cap'); held += 1; continue; }
    const e = w.action?.escalation ?? {};
    const out = await escalateDecision({
      ownerId: input.ownerId, chatId: input.chatId, agentName: input.agentName, source: w.source, title: w.title, summary: w.summary,
      decision: { question: String(e.question ?? w.title), options: Array.isArray(e.options) ? e.options : [], recommendation: String(e.recommendation ?? '') },
      urgent: decisionIsUrgent(w.dueAt ? new Date(w.dueAt) : null, input.now),
    }, actions);
    const escalation = { ...e, state: out.state, ...(out.questionId ? { questionId: out.questionId } : {}), ...(out.reason ? { reason: out.reason } : {}) };
    await prisma.namedAgentFinding.updateMany({
      where: { id: w.id, agentId: input.agentId },
      data: { action: { ...(w.action ?? {}), escalation }, ...(out.state === 'filed' ? { escalatedAt: input.now } : {}) },
    });
    if (out.state === 'filed') { escalated += 1; room -= 1; } else if (out.state === 'pending') held += 1;
  }
  return { escalated, held, suppressed };
}

/** Standing rules binding a proactive pass: home-chat instructions + open owner-origin rulings. */
async function loadStandingRules(homeChatId: string | null, ownerId: string): Promise<StandingRule[]> {
  const rules: StandingRule[] = [];
  try {
    if (homeChatId) {
      const chat = await prisma.crossModelChat.findFirst({ where: { id: homeChatId, userId: ownerId }, select: { systemPrompt: true } }) as { systemPrompt?: string | null } | null;
      const prompt = chat?.systemPrompt ?? '';
      if (prompt.trim()) {
        rules.push(...standingRulesFromPrompt(prompt));
        rules.push({ source: 'chat_instructions', text: prompt.slice(0, 2000) });
      }
    }
  } catch { /* none */ }
  try {
    const { listOpenDirectivesForUser } = await import('../../platform/supervisor-state.service');
    const directives = await listOpenDirectivesForUser(ownerId, Date.now() - 180 * 86_400_000);
    for (const d of directives ?? []) {
      if (d?.text) rules.push({ source: `directive:${d.id}`, text: String(d.text).slice(0, 600) });
    }
  } catch { /* none */ }
  return rules;
}

/** The counts-only note in the home conversation (an owner-facing assistant row, like a delivered result). */
async function postPassNote(chatId: string, content: string, now: Date): Promise<void> {
  try {
    await prisma.crossModelMessage.create({ data: { chatId, role: 'assistant', content, metadata: { kind: PROACTIVE_PASS_NOTE_KIND, proactivePass: true } as any }, select: { id: true } });
    await prisma.crossModelChat.updateMany({ where: { id: chatId }, data: { updatedAt: now } });
  } catch (err: any) {
    logger.warn(`proactive: pass note not posted to chat ${chatId}: ${err?.name ?? 'error'}`);
  }
}
