/**
 * First-class confirmation UX — cross-surface PENDING-CONFIRMATION presence.
 *
 * ONE Redis key per chat — `confirm:pending:{chatId}` — written while ANY agent
 * surface is blocked on a human: an ask_user question (chat run or coding
 * session) or an ask-only approval (permission_request). Read by
 * GET /api/digby/confirmations/pending (the sidebar indicator poll & reload
 * rehydration).
 */

import redisClient from '../../config/redis';
import type { AskUserOptionDetail, AskUserQuestionItem } from './coding/ask-user-options';

const KEY = (chatId: string) => `confirm:pending:${chatId}`;
const CLAIM_KEY = (questionId: string) => `coding:question:claimed:${questionId}`;
/** Matches the question-registry window (60 min) + answer grace (2 min) + margin
 *  — a key must never expire while the run is still legitimately awaiting. */
const CONFIRM_PENDING_TTL_SEC = 3960;
/** Approvals wait up to 15 min + margin — keep stale approval badges bounded. */
const CONFIRM_APPROVAL_TTL_SEC = 960;
/** One-shot claim TTL for ask_user resolution arbitration (1 hour). */
const QUESTION_CLAIM_TTL_SEC = 3600;
const LOCAL_CLAIMED_MAX = 4096;
const localClaimedQuestions = new Map<string, number>();

function claimQuestionLocally(questionId: string): boolean {
  const now = Date.now();
  for (const [id, exp] of localClaimedQuestions) {
    if (exp <= now) localClaimedQuestions.delete(id);
  }
  if (localClaimedQuestions.has(questionId)) return false;
  localClaimedQuestions.set(questionId, now + QUESTION_CLAIM_TTL_SEC * 1000);
  while (localClaimedQuestions.size > LOCAL_CLAIMED_MAX) {
    const oldest = localClaimedQuestions.keys().next().value;
    if (oldest === undefined) break;
    localClaimedQuestions.delete(oldest);
  }
  return true;
}

/** Test seam: clear in-memory fallback question claims between cases. */
export function resetLocalQuestionClaimsForTests(): void {
  localClaimedQuestions.clear();
}

/**
 * Atomic one-shot claim for resolving an `ask_user` question across both
 * surfaces (UI card `POST /chats/:id/questions/:questionId` and chat-message
 * `resolveParkedQuestionWithOwnerText`). Uses Redis `SET NX EX 3600` when
 * available so cross-box races resolve cleanly to a single winner; falls back
 * to a bounded in-process Map when Redis is unavailable or unit-mocked.
 */
export async function claimQuestionResolution(questionId: string): Promise<boolean> {
  const id = String(questionId ?? '').trim();
  if (!id) return false;
  if (!isRedisUnavailable() && typeof (redisClient as any)?.set === 'function') {
    try {
      const r = await redisClient.set(CLAIM_KEY(id), '1', { NX: true, EX: QUESTION_CLAIM_TTL_SEC });
      if (r === 'OK') return true;
      if (r === null) return false;
    } catch {
      /* fall through to in-memory fallback */
    }
  }
  return claimQuestionLocally(id);
}

/**
 * Release a question resolution claim if the winner's durable/live resolution
 * failed before delivering the answer, so a retry or UI card click can succeed
 * instead of getting stuck returning `{ resolved: false }` for an hour.
 */
export async function releaseQuestionResolutionClaim(questionId: string): Promise<void> {
  const id = String(questionId ?? '').trim();
  if (!id) return;
  localClaimedQuestions.delete(id);
  if (!isRedisUnavailable() && typeof (redisClient as any)?.del === 'function') {
    try {
      await redisClient.del(CLAIM_KEY(id));
    } catch {
      /* best-effort */
    }
  }
}

const isRedisUnavailable = (): boolean => {
  const c = redisClient as unknown as { isReady?: boolean; isOpen?: boolean };
  return c.isReady === false || c.isOpen === false;
};

const isPublishableChatId = (chatId: string): boolean =>
  typeof chatId === 'string' && chatId.length > 0 && !chatId.startsWith('anon-');

const CLEAR_IF_ID_MATCHES_LUA =
  "local raw = redis.call('get', KEYS[1]); if not raw then return 0 end; local ok, obj = pcall(cjson.decode, raw); if ok and type(obj) == 'table' and obj.id == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

export interface ConfirmPendingEntry {
  kind: 'question' | 'approval';
  /** questionId / approvalId — the id the matching resolve endpoint takes. */
  id: string;
  /** Human-displayable prompt (the ask_user question, or "Allow <tool>…?" for approvals). */
  question: string;
  /** Quick-pick answers (ask_user options) or the approval decisions. */
  options: string[];
  /** Per-option descriptions and recommended flag (ask_user single question). */
  optionDetails?: AskUserOptionDetail[];
  /** Whether the user may pick multiple options (ask_user single question). */
  multiSelect?: boolean;
  /** Structured multi-question clarifying interview payload (1–5 questions). */
  questions?: AskUserQuestionItem[];
  /** The gated tool name — approvals only. */
  tool?: string;
  /** When the wait started (ms epoch). */
  ts: number;
  /** Soft answer deadline (ms epoch) — questions only. */
  expiresAt?: number;
}

const MAX_QUESTION_CHARS = 4000;
const MAX_OPTION_LABEL_CHARS = 500;
const MAX_OPTION_DESC_CHARS = 500;
const MAX_TOP_OPTIONS = 12;
const MAX_PENDING_QUESTIONS = 5;

function sanitizeOptionDetails(raw: unknown, maxItems: number = MAX_TOP_OPTIONS): AskUserOptionDetail[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: AskUserOptionDetail[] = [];
  for (const item of raw.slice(0, maxItems)) {
    if (!item || typeof item !== 'object') continue;
    const label = String((item as any).label ?? '').trim().slice(0, MAX_OPTION_LABEL_CHARS);
    if (!label) continue;
    const d: AskUserOptionDetail = { label };
    if (typeof (item as any).description === 'string' && (item as any).description.trim()) {
      d.description = (item as any).description.trim().slice(0, MAX_OPTION_DESC_CHARS);
    }
    if ((item as any).recommended === true) d.recommended = true;
    out.push(d);
  }
  return out.length > 0 ? out : undefined;
}

function sanitizePendingQuestions(raw: unknown): AskUserQuestionItem[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: AskUserQuestionItem[] = [];
  for (let i = 0; i < Math.min(raw.length, MAX_PENDING_QUESTIONS); i++) {
    const q = raw[i] as any;
    if (!q || typeof q !== 'object') continue;
    const question = String(q.question ?? '').trim().slice(0, MAX_QUESTION_CHARS);
    if (!question) continue;
    const id = typeof q.id === 'string' && q.id.trim() ? q.id.trim().slice(0, 64) : `q${i + 1}`;
    const details = sanitizeOptionDetails(q.details ?? q.optionDetails, MAX_TOP_OPTIONS) ?? [];
    const rawLabels = Array.isArray(q.labels) ? q.labels : Array.isArray(q.options) ? q.options : null;
    const labels = rawLabels
      ? rawLabels
          .slice(0, MAX_TOP_OPTIONS)
          .map((l: unknown) =>
            String(typeof l === 'string' ? l : (l as any)?.label ?? '')
              .trim()
              .slice(0, MAX_OPTION_LABEL_CHARS),
          )
          .filter(Boolean)
      : details.map((d) => d.label);
    const hasValidRecIdx =
      typeof q.recommendedIndex === 'number' &&
      Number.isInteger(q.recommendedIndex) &&
      q.recommendedIndex >= 0 &&
      q.recommendedIndex < labels.length;
    out.push({
      id,
      question,
      ...(typeof q.header === 'string' && q.header.trim() ? { header: q.header.trim().slice(0, 40) } : {}),
      labels,
      details: details.length ? details : labels.map((label: string) => ({ label })),
      multiSelect: q.multiSelect === true,
      ...(hasValidRecIdx ? { recommendedIndex: q.recommendedIndex } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

/** Mark a chat as blocked on a human decision (agent-side, on every wait start). */
export async function publishConfirmPending(chatId: string, entry: ConfirmPendingEntry): Promise<void> {
  if (!isPublishableChatId(chatId) || isRedisUnavailable()) return;
  try {
    const ttl = entry.kind === 'approval' ? CONFIRM_APPROVAL_TTL_SEC : CONFIRM_PENDING_TTL_SEC;
    await redisClient.set(KEY(chatId), JSON.stringify(entry), { EX: ttl });
  } catch { /* best-effort — never break an agent wait */ }
}

/** Clear the pending marker (agent-side, on resolve AND on timeout).
 *  When `expectedId` is provided, only deletes the key if it still carries that
 *  id so a late timeout cannot wipe a newer confirmation card. */
export async function clearConfirmPending(chatId: string, expectedId?: string): Promise<void> {
  if (!isPublishableChatId(chatId) || isRedisUnavailable()) return;
  try {
    const key = KEY(chatId);
    if (expectedId) {
      const evalFn = (redisClient as any).eval;
      if (typeof evalFn === 'function') {
        await evalFn.call(redisClient, CLEAR_IF_ID_MATCHES_LUA, { keys: [key], arguments: [expectedId] });
        return;
      }
      if (typeof (redisClient as any).get === 'function') {
        const raw = await redisClient.get(key);
        if (typeof raw === 'string' && raw) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed?.id && parsed.id !== expectedId) return;
          } catch { /* corrupt — allow delete */ }
        }
      }
    }
    await redisClient.del(key);
  } catch { /* best-effort */ }
}

/**
 * Read the pending entries for a batch of chats (web-side aggregation endpoint).
 * ONE MGET for the whole fleet; malformed/missing entries are skipped.
 */
export async function readConfirmPendingForChats(chatIds: string[]): Promise<Map<string, ConfirmPendingEntry>> {
  const out = new Map<string, ConfirmPendingEntry>();
  if (!chatIds.length || isRedisUnavailable()) return out;
  let values: unknown[];
  try {
    const res = await (redisClient as any).mGet(chatIds.map(KEY));
    values = Array.isArray(res) ? res : [];
  } catch {
    return out;
  }
  chatIds.forEach((chatId, i) => {
    const raw = values[i];
    if (typeof raw !== 'string' || !raw) return;
    try {
      const p = JSON.parse(raw);
      if ((p?.kind === 'question' || p?.kind === 'approval') && typeof p.id === 'string' && p.id.trim().length > 0 && typeof p.question === 'string') {
        const optionDetails = sanitizeOptionDetails(p.optionDetails);
        const questions = sanitizePendingQuestions(p.questions);
        out.set(chatId, {
          kind: p.kind,
          id: p.id.trim().slice(0, 128),
          question: p.question.slice(0, MAX_QUESTION_CHARS),
          options: Array.isArray(p.options)
            ? p.options.slice(0, MAX_TOP_OPTIONS).map((o: any) => String(o).slice(0, MAX_OPTION_LABEL_CHARS))
            : [],
          ...(optionDetails ? { optionDetails } : {}),
          ...(p.multiSelect === true ? { multiSelect: true } : {}),
          ...(questions ? { questions } : {}),
          ...(typeof p.tool === 'string' ? { tool: p.tool.slice(0, 128) } : {}),
          ts: typeof p.ts === 'number' && Number.isFinite(p.ts) ? p.ts : 0,
          ...(typeof p.expiresAt === 'number' && Number.isFinite(p.expiresAt) && p.expiresAt > 0 ? { expiresAt: p.expiresAt } : {}),
        });
      }
    } catch { /* skip a malformed entry rather than failing the whole poll */ }
  });
  return out;
}
