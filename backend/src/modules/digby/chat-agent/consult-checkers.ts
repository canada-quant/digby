/**
 * Autonomous `consult_checkers` tool — replaces hardcoded Double Checker /
 * Triple Checker parallel spawning and the narrow canary-only `call_in` tool.
 *
 * Main Digby decides autonomously during any eligible turn:
 *   - WHETHER to consult checker models at all (0 = answer fast on its own);
 *   - HOW MANY models to run in parallel (1 for a focused check, 2+ for
 *     contested, high-stakes, or multi-angle research);
 *   - WHICH model(s) from the admin's configured Checker models list;
 *   - HOW each model should work:
 *       · 'independent' — blind second opinion (receives full user question +
 *         full conversation context WITHOUT the lead's draft; harness enforces
 *         a DIFFERENT model family than the lead);
 *       · 'scoped'      — parallel research leg on a distinct mission brief.
 *
 * Every invoked checker runs via `runChatPeer` with FULL read/compute/web/
 * files/uploads/notes-read/work-files/connectors-read/memory/vision parity
 * (peer-tools.ts), metered into the turn's shared spend ledger, harvesting
 * sources into the answer's Sources pills, and writing honest transparency
 * cards under `checker_1`, `checker_2`, …
 *
 * Hard bounds are enforced here in code (never left to prompts): per-turn
 * model cap, round cap, wall-clock window with lead synthesis reserve (or
 * stall watchdog in unclocked deep research), distinct-family enforcement on
 * independent checks, servability pre-flight, and cancellation propagation.
 * Emergency ops kill switch: reuses the registered `CALL_IN_DISABLED=1`.
 */

import {
  checkerCardKey,
  checkerPersonaLabel,
  formatCheckerRosterForLead,
  resolveCheckerHandle,
  type CheckerModelCandidate,
} from '../../crossmodel/model-endpoints/checker-models.service';
import { webSearchMissingOnInstance } from '../platform/instance-setup';
import { callInDisabled } from './call-in';
import { stripCrossCheckActionClaims } from './cross-check-action-claims';
import {
  crossCheckArtifactGroundingRule,
  crossCheckLaneClockNote,
  crossCheckVerifySilenceRule,
} from './cross-check-scope';
import { STATUS } from './status-voice';

export const CONSULT_CHECKERS_TOOL = 'consult_checkers';
export type ConsultMode = 'independent' | 'scoped';
export const CONSULT_MODES: readonly ConsultMode[] = ['independent', 'scoped'];

export const CONSULT_CHECKERS_MAX_MODELS_PER_TURN = 4;
export const CONSULT_CHECKERS_MAX_ROUNDS = 2;
export const CONSULT_CHECKERS_GUEST_MAX_MODELS = 1;
export const CONSULT_CHECKERS_GUEST_MAX_ROUNDS = 1;
export const CONSULT_CHECKERS_MAX_MS_DEFAULT = 180_000;
export const CONSULT_CHECKERS_GUEST_MAX_MS = 110_000;
export const CONSULT_CHECKERS_MIN_MS = 30_000;
export const CONSULT_CHECKERS_RESERVE_MS = 35_000;
export const CONSULT_CHECKERS_HARD_GRACE_MS = 45_000;
export const CONSULT_CHECKERS_MAX_STEPS = 10;
export const CONSULT_CHECKERS_BRIEF_CHARS = 2_000;
export const CONSULT_CHECKERS_REPORT_CHARS = 12_000;

export interface ConsultCheckersOfferInput {
  userId: string | null | undefined;
  supervisor: boolean;
  machine: boolean;
  ghost: boolean;
  quick: boolean;
  council: boolean;
  candidates: readonly CheckerModelCandidate[];
}

export interface ConsultCheckersOffer {
  offered: boolean;
  why: string;
  guest: boolean;
  maxModelsPerTurn: number;
  maxRounds: number;
  candidates: readonly CheckerModelCandidate[];
}

/** Pure eligibility check for offering `consult_checkers` to the lead. */
export function consultCheckersOffer(
  i: ConsultCheckersOfferInput,
  env: Record<string, string | undefined> = process.env,
): ConsultCheckersOffer {
  const no = (why: string): ConsultCheckersOffer => ({
    offered: false,
    why,
    guest: !i.userId,
    maxModelsPerTurn: 0,
    maxRounds: 0,
    candidates: [],
  });
  if (callInDisabled(env)) return no('CALL_IN_DISABLED');
  if (i.ghost) return no('ghost mode');
  if (i.supervisor) return no('supervisor chat');
  if (i.machine) return no('machine turn');
  if (i.quick) return no('quick lane');
  if (!i.candidates.length) return no('no checker models configured');
  const guest = !i.userId;
  const maxModelsPerTurn = guest
    ? Math.min(CONSULT_CHECKERS_GUEST_MAX_MODELS, i.candidates.length)
    : Math.min(CONSULT_CHECKERS_MAX_MODELS_PER_TURN, Math.max(i.candidates.length, 1));
  const maxRounds = guest ? CONSULT_CHECKERS_GUEST_MAX_ROUNDS : CONSULT_CHECKERS_MAX_ROUNDS;
  return {
    offered: true,
    why: i.council ? 'council follow-up' : guest ? 'guest autonomous' : 'autonomous',
    guest,
    maxModelsPerTurn,
    maxRounds,
    candidates: i.candidates,
  };
}

/** Dynamic tool schema listing the live configured checker models and their traits. Pure. */
export function consultCheckersToolSchema(
  candidates: readonly CheckerModelCandidate[],
  opts: { maxModelsPerTurn: number; maxRounds: number; council?: boolean },
): { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } } {
  const handles = candidates.map((c) => c.handle);
  const roster = formatCheckerRosterForLead(candidates);
  const parallelHint = opts.maxModelsPerTurn > 1
    ? `Pass 1 to ${opts.maxModelsPerTurn} entries in \`checks\` to run them IN PARALLEL in one call.`
    : 'Pass 1 entry in `checks`.';
  return {
    type: 'function',
    function: {
      name: CONSULT_CHECKERS_TOOL,
      description: [
        `Consult one or more independent checker models from this instance's configured checker pool IN PARALLEL. ${parallelHint} Each checker gets full conversation context and full read/web/Python/files/connector-read tools, and returns its report as this tool's result.`,
        `Available checker models:\n${roster}`,
        'Modes:',
        '- "independent": blind second opinion from a DIFFERENT model family than yours. Receives the user question and full context WITHOUT your draft so it cannot anchor on your errors. Optional `brief` should name neutral points/claims to check (never paste your own answer).',
        '- "scoped": autonomous parallel research leg on a distinct sub-question you specify in `brief`.',
        opts.council
          ? `Use for targeted follow-up checks or gap-filling after the initial team reports (up to ${opts.maxRounds} follow-up rounds).`
          : `You decide whether to use checkers at all (0 = answer directly when simple/verified), how many, and which model(s) fit best (up to ${opts.maxModelsPerTurn} checker runs across ${opts.maxRounds} round(s) this turn).`,
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          checks: {
            type: 'array',
            minItems: 1,
            maxItems: Math.max(1, opts.maxModelsPerTurn),
            description: 'One or more checker runs to execute in parallel.',
            items: {
              type: 'object',
              properties: {
                model: {
                  type: 'string',
                  description: `Which checker model handle to run (${handles.map((h) => `'${h}'`).join(', ')}, or 'auto' for the best available different-family model).`,
                },
                mode: {
                  type: 'string',
                  enum: ['independent', 'scoped'],
                  description: "'independent' for a blind second opinion; 'scoped' for a focused parallel research leg.",
                },
                brief: {
                  type: 'string',
                  description: "For 'independent': optional neutral focus points/claims to verify (NEVER paste your own draft answer). For 'scoped': required mission brief (objective, angles, expected output).",
                },
              },
              required: ['mode'],
            },
          },
        },
        required: ['checks'],
      },
    },
  };
}

/** Lead doctrine block teaching autonomous checker judgment. Pure. */
export function consultCheckersDoctrineRow(
  candidates: readonly CheckerModelCandidate[],
  opts: { maxModelsPerTurn: number; guest?: boolean },
): string {
  const roster = formatCheckerRosterForLead(candidates);
  const multiLine = opts.maxModelsPerTurn > 1
    ? `- **Call 2+ checker models in parallel** in ONE \`${CONSULT_CHECKERS_TOOL}\` call (using \`scoped\` legs or multiple \`independent\` checks) when the question spans multiple domains, perspectives, comparisons, or deep verification.`
    : '';
  return [
    `## Independent Checker Models (\`${CONSULT_CHECKERS_TOOL}\`)`,
    `You have autonomous access to this instance's configured checker models:\n${roster}`,
    'You decide WHETHER to call checkers, HOW MANY to run, and WHICH model(s) best fit the question:',
    '- **Skip checkers (0 calls)** for straightforward lookups, simple edits, casual chat, or single-source facts you already verified directly.',
    `- **Call 1 \`independent\` checker** when stakes are meaningful (money, health, legal, irreversible choices), facts/numbers are easy to get wrong, sources conflict, or a blind second opinion will catch blind spots. Keep an \`independent\` brief neutral (topics/questions to check) — NEVER paste your draft answer into it so the check remains genuinely blind.`,
    multiLine,
    '- Pick models deliberately by capability (e.g. fast model for quick cross-checks, vision model when images matter, strong reasoning model for complex analysis). You may fire your own searches alongside `consult_checkers` in the same step so work overlaps.',
    '- **Never mention raw model IDs, handles, or vendor names to the user** in your prose — present one cohesive answer and note any genuine disagreements or uncertainties honestly.',
    '- Never claim a second model checked your answer unless `consult_checkers` actually returned its report in this turn.',
  ].filter(Boolean).join('\n');
}

/** Full-autonomy doctrine for an invoked checker peer (`runChatPeer`). Pure. */
export function consultCheckerPeerDoctrine(i: {
  persona: string;
  mode: ConsultMode;
  brief: string;
  windowMs?: number;
  maxSteps: number;
  systemContext?: string;
  imageBlock?: string;
  now?: Date;
  webSearchConfigured?: boolean;
}): string {
  const noWeb = i.webSearchConfigured === false;
  const webNote = noWeb
    ? 'This instance has NO live web search: work from your own knowledge, the user\'s files/uploads/work-files/notes/connected accounts, sandbox Python (`run_python` if available), and `search_memory` — and state plainly where you could not verify.'
    : 'You have FULL autonomous research & read/compute tools: live web (`search_engine`, `scrape_as_markdown`, `web_pipe`, `youtube_pipe`, `browser_task`), sandbox Python (`run_python` when available for real calculation/data analysis), uploaded & generated files (`list_files`, `read_document`, `list_chat_uploads`, `read_chat_upload`), synced work files (`search_work_files`), notes/canvases/KB/memory (`search_memory`, `list_notes`, `read_note`, `recall_past_chats`), and read-only connected accounts. Research and verify independently whenever facts are time-sensitive, quantitative, or disputable.';
  const budgetLine = typeof i.windowMs === 'number' && Number.isFinite(i.windowMs)
    ? `You have about ${Math.max(30, Math.round(i.windowMs / 1000))}s and up to ${i.maxSteps} tool rounds — finish cleanly inside them.`
    : `Take the steps you need (up to ${i.maxSteps} tool rounds) to deliver a thorough, verified report.`;
  const briefBlock = i.brief
    ? (i.mode === 'independent'
      ? `\n\nNeutral focus areas the lead flagged to double-check (form your own independent judgment):\n${i.brief}`
      : `\n\nYOUR MISSION BRIEF:\n${i.brief}`)
    : '';
  const head = i.mode === 'independent'
    ? `You are ${i.persona}, an independent AI model answering the SAME user question blindly (without seeing the lead's draft) so Digby can catch errors, blind spots, and disagreements.${briefBlock}\n\nYour deliverable is a COMPLETE, rigorous independent answer with concrete numbers, sources, and explicit confidence/uncertainty notes.`
    : `You are ${i.persona}, an autonomous AI research teammate working a scoped parallel leg on the user's question.${briefBlock}\n\nYour deliverable is a structured, source-cited report answering this mission with concrete evidence, calculations where useful, and what could not be verified.`;
  return [
    head,
    `${webNote} External writes/sends and talking directly to the user stay with the lead; your final message IS your report. ${budgetLine}`,
    crossCheckLaneClockNote(i.now ?? new Date()),
    crossCheckArtifactGroundingRule(),
    crossCheckVerifySilenceRule(),
    i.imageBlock || '',
    i.systemContext || '',
  ].filter(Boolean).join('\n\n');
}

export interface ConsultCheckerWorkerRequest {
  mode: ConsultMode;
  model: string;
  handle: string;
  persona: string;
  cardKey: string;
  doctrine: string;
  windowMs?: number;
  maxSteps: number;
  vision: boolean;
  isCancelled: () => boolean;
  emit: (type: string, data: any) => void;
}

export interface ConsultCheckerWorkerResult {
  finalText?: string;
  parts?: Array<{ type?: string; name?: string }>;
  modelErrored?: boolean;
}

export interface ConsultCheckerRecord {
  mode: ConsultMode;
  handle: string;
  model: string;
  family: string;
  persona: string;
  cardKey: string;
  ok: boolean;
  outcome: 'ok' | 'empty' | 'error' | 'timeout' | 'cancelled';
  ms: number;
  windowMs: number | null;
  chars: number;
  webToolCalls: number;
  pythonCalls: number;
  totalToolCalls: number;
}

export interface ConsultCheckersDeps {
  candidates: readonly CheckerModelCandidate[];
  maxModelsPerTurn: number;
  maxRounds: number;
  guest?: boolean;
  noWallClock?: boolean;
  /** Starting index for card keys (e.g. after pre-launched Dig deeper peers). */
  cardStartIndex?: number;
  leadModel: () => string;
  leadBudget: () => { startedAt: number; deadlineMs?: number };
  unservable: (spec: string) => Promise<string | null>;
  runPeer: (req: ConsultCheckerWorkerRequest) => Promise<ConsultCheckerWorkerResult>;
  imageBlock?: () => Promise<string>;
  systemContext?: string;
  send: (type: string, data: any) => void;
  onToolResult?: (toolName: string, result: unknown) => void;
  onCard?: (
    cardKey: string,
    card: { model: string; response: string; time: number; modelUsed: string; persona: string; webSearchUsed: boolean; error?: string },
  ) => void;
  record: (meta: Record<string, unknown>) => void;
  isCancelled?: () => boolean;
  now?: () => number;
  env?: Record<string, string | undefined>;
}

const countMatchingTools = (parts: ConsultCheckerWorkerResult['parts'], re: RegExp): number =>
  (parts ?? []).filter((p) => p?.type === 'tool_call' && re.test(String(p?.name ?? ''))).length;

const countAllTools = (parts: ConsultCheckerWorkerResult['parts']): number =>
  (parts ?? []).filter((p) => p?.type === 'tool_call').length;

interface RawCheckEntry {
  model?: unknown;
  mode?: unknown;
  brief?: unknown;
}

function normalizeCheckEntries(args: any): RawCheckEntry[] {
  if (Array.isArray(args?.checks)) return args.checks;
  // Forgiving fallback if a model passes a single object directly instead of `checks: [...]`.
  if (args && typeof args === 'object' && (args.mode || args.model || args.brief)) {
    return [{ model: args.model, mode: args.mode, brief: args.brief }];
  }
  return [];
}

/**
 * Create one turn's `consult_checkers` tool (`{ schema, execute }`) plus a
 * live getter `records()` of every checker run that executed. Never throws.
 */
export function createConsultCheckersTool(deps: ConsultCheckersDeps): {
  tool: { schema: any; execute: (args: any) => Promise<string> };
  records: () => ConsultCheckerRecord[];
} {
  const now = deps.now ?? (() => Date.now());
  let roundsUsed = 0;
  let modelsUsed = 0;
  let cardSeq = Math.max(0, deps.cardStartIndex ?? 0);
  const allRecords: ConsultCheckerRecord[] = [];
  const cachedByKey = new Map<string, string>();
  const lead0 = (): string => {
    try { return deps.leadModel(); } catch { return ''; }
  };
  const telemetry = (meta: Record<string, unknown>) => {
    try { deps.record({ phase: 'call', tool: CONSULT_CHECKERS_TOOL, leadModel: lead0(), ...meta }); } catch { /* telemetry never breaks the tool */ }
  };

  const execute = async (args: any): Promise<string> => {
    try {
      if (deps.isCancelled?.()) {
        telemetry({ outcome: 'cancelled' });
        return 'Run was cancelled — no checker models were started.';
      }
      if (roundsUsed >= deps.maxRounds) {
        telemetry({ outcome: 'refused', reason: 'round_limit', roundsUsed });
        return `Checker consultation round limit reached (${deps.maxRounds} round(s) per turn) — synthesize with the reports you already hold.`;
      }
      const remainingSlots = Math.max(0, deps.maxModelsPerTurn - modelsUsed);
      if (remainingSlots <= 0) {
        telemetry({ outcome: 'refused', reason: 'model_limit', modelsUsed });
        return `Checker model limit reached (${deps.maxModelsPerTurn} checker run(s) this turn) — synthesize with the reports you already hold.`;
      }

      const rawEntries = normalizeCheckEntries(args);
      if (!rawEntries.length) {
        telemetry({ outcome: 'refused', reason: 'no_checks' });
        return `${CONSULT_CHECKERS_TOOL} requires a non-empty \`checks\` array of { model, mode: 'independent' | 'scoped', brief? }. Nothing was started.`;
      }

      let windowMs: number | undefined;
      if (!deps.noWallClock) {
        const b = deps.leadBudget();
        const cap = deps.guest ? CONSULT_CHECKERS_GUEST_MAX_MS : CONSULT_CHECKERS_MAX_MS_DEFAULT;
        const left = typeof b.deadlineMs === 'number' && Number.isFinite(b.deadlineMs)
          ? b.deadlineMs - (now() - b.startedAt) - CONSULT_CHECKERS_RESERVE_MS - CONSULT_CHECKERS_HARD_GRACE_MS
          : cap;
        const computed = Math.min(cap, left);
        if (!Number.isFinite(computed) || computed < CONSULT_CHECKERS_MIN_MS) {
          telemetry({ outcome: 'refused', reason: 'no_window', leftMs: Math.round(left) });
          return 'Not enough time remains in this turn for a thorough checker run — answer directly from your own verified research.';
        }
        windowMs = Math.round(computed);
      }

      const resolvedBatch: Array<{
        candidate: CheckerModelCandidate;
        mode: ConsultMode;
        brief: string;
        cacheKey: string;
      }> = [];
      const batchSpecs = new Set<string>();
      const notes: string[] = [];

      for (const raw of rawEntries) {
        if (resolvedBatch.length >= remainingSlots) {
          notes.push(`(capped at ${remainingSlots} remaining checker slot(s) for this turn)`);
          break;
        }
        const rawMode = String(raw?.mode ?? 'independent').trim().toLowerCase();
        const mode: ConsultMode = rawMode === 'scoped' ? 'scoped' : 'independent';
        const brief = String(raw?.brief ?? '').replace(/\s+/g, ' ').trim().slice(0, CONSULT_CHECKERS_BRIEF_CHARS);
        if (mode === 'scoped' && !brief) {
          notes.push(`(skipped a scoped check with no brief — provide a specific mission brief for scoped runs)`);
          continue;
        }
        const reqModel = typeof raw?.model === 'string' ? raw.model : 'auto';
        let pick = resolveCheckerHandle(reqModel, deps.candidates, {
          excludeSpecs: batchSpecs,
          preferDistinctFamily: mode === 'independent',
        });
        if (!pick && mode === 'independent') {
          // If the lead explicitly named a same-family model for a blind
          // independent check, substitute the best remaining distinct-family
          // candidate so independent coverage is preserved rather than dropped.
          const sameFamilyMatch = resolveCheckerHandle(reqModel, deps.candidates, {
            excludeSpecs: batchSpecs,
            preferDistinctFamily: false,
          });
          if (sameFamilyMatch && !sameFamilyMatch.distinctFamilyFromLead) {
            pick = resolveCheckerHandle('auto', deps.candidates, {
              excludeSpecs: batchSpecs,
              preferDistinctFamily: true,
            });
            if (pick) {
              notes.push(`(substituted distinct-family ${pick.handle} for same-family ${sameFamilyMatch.handle} on independent check)`);
            }
          }
        }
        if (!pick) {
          notes.push(
            mode === 'independent'
              ? `(no remaining distinct-family checker model available for "${reqModel}")`
              : `(no remaining checker model matched "${reqModel}")`,
          );
          continue;
        }
        batchSpecs.add(pick.spec);
        resolvedBatch.push({
          candidate: pick,
          mode,
          brief,
          cacheKey: `${pick.spec}|${mode}|${brief}`,
        });
      }

      if (!resolvedBatch.length) {
        telemetry({ outcome: 'refused', reason: 'no_candidates', notes });
        return `No eligible checker models could be scheduled: ${notes.join(' ') || 'none configured'}. Answer from your own research.`;
      }

      // Replay-safety: if the exact same batch was already executed (e.g. a lead replay), return cached reports without paying twice.
      if (resolvedBatch.every((b) => cachedByKey.has(b.cacheKey))) {
        telemetry({ outcome: 'repeat', count: resolvedBatch.length });
        return resolvedBatch.map((b) => cachedByKey.get(b.cacheKey)!).join('\n\n');
      }

      // Servability pre-flight per candidate (fall back to another unused candidate if one is unservable).
      const servableBatch: typeof resolvedBatch = [];
      for (const item of resolvedBatch) {
        let chosen = item.candidate;
        let prob = await deps.unservable(chosen.spec).catch(() => 'servability probe failed');
        if (prob) {
          const alt = resolveCheckerHandle('auto', deps.candidates, {
            excludeSpecs: batchSpecs,
            preferDistinctFamily: item.mode === 'independent',
          });
          if (alt) {
            const altProb = await deps.unservable(alt.spec).catch(() => 'servability probe failed');
            if (!altProb) {
              batchSpecs.add(alt.spec);
              chosen = alt;
              prob = null;
            }
          }
        }
        if (prob) {
          notes.push(`(${chosen.handle} unavailable on this instance right now)`);
          continue;
        }
        servableBatch.push({ ...item, candidate: chosen });
      }

      if (!servableBatch.length) {
        telemetry({ outcome: 'refused', reason: 'unservable', notes });
        return `None of the selected checker models are currently servable (${notes.join(' ')}). Answer from your own research.`;
      }

      roundsUsed += 1;
      modelsUsed += servableBatch.length;
      const imageBlockPromise = deps.imageBlock ? deps.imageBlock().catch(() => '') : Promise.resolve('');
      const webSearchConfigured = !webSearchMissingOnInstance();

      const startMsg = servableBatch.length > 1
        ? STATUS.callIn.start(`${servableBatch.length} independent models`)
        : STATUS.callIn.start(checkerPersonaLabel(cardSeq, servableBatch[0].mode === 'scoped' ? 'researcher' : 'checker'), servableBatch[0].brief || undefined);
      deps.send('progress', { message: startMsg, stage: 'query' });

      const outputs = await Promise.all(servableBatch.map(async (item) => {
        const slotIndex = cardSeq;
        cardSeq += 1;
        const cardKey = checkerCardKey(slotIndex);
        const persona = checkerPersonaLabel(slotIndex, item.mode === 'scoped' ? 'researcher' : 'checker');
        const t0 = now();
        let timedOut = false;
        const isCancelled = () => !!(deps.isCancelled?.() || timedOut);
        const imageBlock = item.candidate.vision ? '' : await imageBlockPromise;
        const doctrine = consultCheckerPeerDoctrine({
          persona,
          mode: item.mode,
          brief: item.brief,
          windowMs,
          maxSteps: CONSULT_CHECKERS_MAX_STEPS,
          systemContext: deps.systemContext,
          imageBlock,
          now: new Date(t0),
          webSearchConfigured,
        });

        deps.send('agent-activity', { kind: 'sub_start', label: persona });
        let lastBeat = 0;
        const emit = (type: string, data: any) => {
          if (type === 'subagent:reasoning') {
            deps.send('agent-activity', { kind: 'reasoning', label: persona, delta: String(data?.delta ?? '') });
            const ts = now();
            if (ts - lastBeat >= 2500) {
              lastBeat = ts;
              const line = String(data?.delta ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
              if (line) deps.send('thinking-summary', { summary: `${persona}: ${line}` });
            }
          } else if (type === 'subagent:tool_call') {
            const name = String(data?.name ?? '');
            const queryArg = data?.args?.query || (Array.isArray(data?.args?.queries) ? data.args.queries[0] : '');
            const detail = String(queryArg || data?.args?.url || data?.args?.code || '').slice(0, 80);
            deps.send('agent-activity', { kind: 'tool', label: persona, name, detail });
            if (/search|web_pipe/i.test(name)) {
              deps.send('progress', { message: STATUS.checker.search(persona, queryArg), stage: 'model-searching' });
            } else if (name.startsWith('scrape')) {
              let host = '';
              try { host = new URL(String(data?.args?.url || '')).hostname.replace(/^www\./, ''); } catch { host = ''; }
              deps.send('progress', { message: STATUS.checker.read(persona, host), stage: 'model-searching' });
            } else if (name === 'run_python') {
              deps.send('progress', { message: `${persona} is running Python…`, stage: 'query' });
            }
          } else if (type === 'subagent:tool_result') {
            const name = String(data?.name ?? '');
            deps.send('agent-activity', { kind: 'tool_done', label: persona, name, size: String(data?.result ?? '').length });
            deps.send('progress', { message: STATUS.checker.afterResult(persona, name), stage: 'query' });
            deps.onToolResult?.(name, data?.result);
          }
        };

        const TIMED = Symbol('consult-checker-timeout');
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const runP = deps.runPeer({
            mode: item.mode,
            model: item.candidate.spec,
            handle: item.candidate.handle,
            persona,
            cardKey,
            doctrine,
            windowMs,
            maxSteps: CONSULT_CHECKERS_MAX_STEPS,
            vision: item.candidate.vision,
            isCancelled,
            emit,
          });
          const raced = typeof windowMs === 'number'
            ? await Promise.race([
              runP,
              new Promise<typeof TIMED>((res) => {
                timer = setTimeout(() => { timedOut = true; res(TIMED); }, windowMs! + CONSULT_CHECKERS_HARD_GRACE_MS);
                timer.unref?.();
              }),
            ])
            : await runP;
          if (timer) clearTimeout(timer);

          const ms = Math.max(0, now() - t0);
          if (raced === TIMED) {
            const rec: ConsultCheckerRecord = {
              mode: item.mode, handle: item.candidate.handle, model: item.candidate.spec, family: item.candidate.family,
              persona, cardKey, ok: false, outcome: 'timeout', ms, windowMs: windowMs ?? null, chars: 0,
              webToolCalls: 0, pythonCalls: 0, totalToolCalls: 0,
            };
            allRecords.push(rec);
            deps.send('agent-activity', { kind: 'sub_end', label: persona, time: ms });
            deps.onCard?.(cardKey, { model: cardKey, response: '', time: ms, modelUsed: item.candidate.spec, persona, webSearchUsed: false, error: 'timed out' });
            telemetry(rec as unknown as Record<string, unknown>);
            return `=== ${persona} (${item.candidate.handle}, ${item.mode}) ===\n(Timed out before finishing — proceed with the other findings.)`;
          }

          const rawText = String(raced?.finalText ?? '').trim();
          const text = rawText ? stripCrossCheckActionClaims(rawText).text.trim() : '';
          const webToolCalls = countMatchingTools(raced?.parts, /search|scrape|web_pipe|youtube_pipe|browser/i);
          const pythonCalls = countMatchingTools(raced?.parts, /^run_python$/i);
          const totalToolCalls = countAllTools(raced?.parts);
          const cancelled = deps.isCancelled?.() === true;
          const ok = !!text && !raced?.modelErrored && !cancelled;
          const outcome: ConsultCheckerRecord['outcome'] = cancelled ? 'cancelled' : raced?.modelErrored ? 'error' : text ? 'ok' : 'empty';
          const rec: ConsultCheckerRecord = {
            mode: item.mode, handle: item.candidate.handle, model: item.candidate.spec, family: item.candidate.family,
            persona, cardKey, ok, outcome, ms, windowMs: windowMs ?? null, chars: text.length,
            webToolCalls, pythonCalls, totalToolCalls,
          };
          allRecords.push(rec);
          telemetry(rec as unknown as Record<string, unknown>);
          if (!ok) {
            deps.send('agent-activity', { kind: 'sub_end', label: persona, time: ms });
            deps.onCard?.(cardKey, { model: cardKey, response: '', time: ms, modelUsed: item.candidate.spec, persona, webSearchUsed: webToolCalls > 0, error: outcome });
            return `=== ${persona} (${item.candidate.handle}, ${item.mode}) ===\n(Returned no usable report (${outcome}) — proceed with your own research.)`;
          }

          const clipped = text.length > CONSULT_CHECKERS_REPORT_CHARS
            ? `${text.slice(0, CONSULT_CHECKERS_REPORT_CHARS)}\n[…truncated]`
            : text;
          deps.onCard?.(cardKey, {
            model: cardKey,
            response: clipped,
            time: ms,
            modelUsed: item.candidate.spec,
            persona,
            webSearchUsed: webToolCalls > 0,
          });
          const header = `=== ${persona} (${item.candidate.handle}, ${item.mode}, ${Math.round(ms / 1000)}s) ===\n${clipped}`;
          cachedByKey.set(item.cacheKey, header);
          return header;
        } catch (err: any) {
          if (timer) clearTimeout(timer);
          const ms = Math.max(0, now() - t0);
          const rec: ConsultCheckerRecord = {
            mode: item.mode, handle: item.candidate.handle, model: item.candidate.spec, family: item.candidate.family,
            persona, cardKey, ok: false, outcome: 'error', ms, windowMs: windowMs ?? null, chars: 0,
            webToolCalls: 0, pythonCalls: 0, totalToolCalls: 0,
          };
          allRecords.push(rec);
          deps.send('agent-activity', { kind: 'sub_end', label: persona, time: ms });
          deps.onCard?.(cardKey, { model: cardKey, response: '', time: ms, modelUsed: item.candidate.spec, persona, webSearchUsed: false, error: String(err?.message ?? err).slice(0, 120) });
          telemetry({ ...(rec as unknown as Record<string, unknown>), error: String(err?.message ?? err).slice(0, 120) });
          return `=== ${persona} (${item.candidate.handle}, ${item.mode}) ===\n(Error running checker — proceed with your own research.)`;
        }
      }));

      const okCount = allRecords.filter((r) => r.ok).length;
      if (okCount > 0) {
        deps.send('progress', { message: STATUS.checker.comparing(okCount), stage: 'synthesis' });
      }
      const headerNotes = notes.length ? `${notes.join(' ')}\n\n` : '';
      return `${headerNotes}${outputs.join('\n\n')}`;
    } catch (err: any) {
      telemetry({ outcome: 'error', error: String(err?.message ?? err).slice(0, 120) });
      return `Checker consultation hit an error — proceed on your own verified research.`;
    }
  };

  return {
    tool: {
      schema: consultCheckersToolSchema(deps.candidates, {
        maxModelsPerTurn: deps.maxModelsPerTurn,
        maxRounds: deps.maxRounds,
        council: deps.noWallClock,
      }),
      execute,
    },
    records: () => [...allRecords],
  };
}
