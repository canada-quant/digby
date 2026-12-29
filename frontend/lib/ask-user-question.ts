/**
 * Structured ask_user clarifying Q&A data & helpers.
 *
 * The run emits `ask_user` (coding stream) / `ask-user` (chat stream, normalized to `ask_user` by plain-session.ts)
 * with `{ questionId, question, options: string[], expiresAt?, optionDetails?, multiSelect?, questions? }`.
 * `options` stays the label list every older surface reads; `optionDetails` adds a one-line description and/or
 * `recommended` marker per label, `multiSelect` lets the user pick several, and `questions` carries a batched
 * multi-question interview (1–5 structured questions) answered in a single submit. Pure.
 */

export interface PendingQuestionOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface PendingQuestionItem {
  id: string;
  header?: string;
  question: string;
  options: string[];
  optionDetails?: PendingQuestionOption[];
  multiSelect?: boolean;
  /** Wire-alias fields emitted by backend `parseAskUserQuestions` (`AskUserQuestionItem`). */
  labels?: string[];
  details?: PendingQuestionOption[];
  recommendedIndex?: number;
}

export interface PendingQuestion {
  questionId: string;
  question: string;
  options: string[];
  /** One entry per label, same order — present when any option carries a description or `recommended` flag. */
  optionDetails?: PendingQuestionOption[];
  /** The user may pick several options (the answer is the picks joined by ", "). */
  multiSelect?: boolean;
  /** Structured multi-question clarifying interview (1–5 questions). */
  questions?: PendingQuestionItem[];
  /** Soft answer deadline (ms epoch) — the card shows a countdown and clears at zero; the server grace window beyond
   *  it still absorbs in-flight answers. */
  expiresAt?: number;
}

export interface StructuredQuestionSubmit {
  /** Model-readable formatted answer string (always populated). */
  answer: string;
  /** Structured per-question answer map when answering a batched `questions[]` card. */
  answers?: Record<string, string | string[]>;
}

const MAX_QUESTIONS = 5;

function parseOptionDetails(
  options: readonly string[],
  rawDetails: unknown,
  recommendedIndex?: unknown,
): PendingQuestionOption[] | undefined {
  const byLabel = new Map<string, { description?: string; recommended?: boolean }>();
  if (Array.isArray(rawDetails)) {
    for (const d of rawDetails) {
      if (!d || typeof d !== 'object') continue;
      const obj = d as Record<string, unknown>;
      const label = String(obj.label ?? '');
      if (!label) continue;
      const description = typeof obj.description === 'string' ? obj.description.trim() : '';
      const recommended = obj.recommended === true;
      if (description || recommended) {
        byLabel.set(label, {
          ...(description ? { description } : {}),
          ...(recommended ? { recommended: true } : {}),
        });
      }
    }
  }
  const recIdx = typeof recommendedIndex === 'number' && Number.isInteger(recommendedIndex)
    ? recommendedIndex
    : -1;
  if (recIdx >= 0 && recIdx < options.length) {
    const label = options[recIdx];
    const existing = byLabel.get(label);
    byLabel.set(label, { ...(existing ?? {}), recommended: true });
  }
  if (!byLabel.size) return undefined;
  return options.map((label) => {
    const entry = byLabel.get(label);
    if (!entry) return { label };
    return {
      label,
      ...(entry.description ? { description: entry.description } : {}),
      ...(entry.recommended ? { recommended: true } : {}),
    };
  });
}

function parseQuestionItems(raw: unknown): PendingQuestionItem[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const items: PendingQuestionItem[] = [];
  const seenIds = new Set<string>();
  for (let i = 0; i < raw.length && items.length < MAX_QUESTIONS; i++) {
    const entry = raw[i];
    if (!entry || typeof entry !== 'object') continue;
    const obj = entry as Record<string, unknown>;
    const question = typeof obj.question === 'string' ? obj.question.trim() : '';
    if (!question) continue;
    const rawId = typeof obj.id === 'string' ? obj.id.trim() : '';
    const baseId = rawId || `q${items.length + 1}`;
    let id = baseId;
    let suffix = 2;
    while (seenIds.has(id)) {
      id = `${baseId}_${suffix++}`;
    }
    seenIds.add(id);
    const header = typeof obj.header === 'string' && obj.header.trim()
      ? obj.header.trim().slice(0, 40)
      : undefined;
    const rawOpts = Array.isArray(obj.options)
      ? obj.options
      : Array.isArray(obj.labels)
        ? obj.labels
        : [];
    const options: string[] = rawOpts
      .map((o) => (typeof o === 'string' ? o.trim() : o && typeof o === 'object' ? String((o as Record<string, unknown>).label ?? '').trim() : ''))
      .filter(Boolean);
    // If options themselves were passed as detail objects, harvest descriptions/recommended from them too.
    const inlineDetails = rawOpts.some((o) => o && typeof o === 'object')
      ? rawOpts
      : undefined;
    const rawDetails = Array.isArray(obj.optionDetails)
      ? obj.optionDetails
      : Array.isArray(obj.details)
        ? obj.details
        : inlineDetails;
    const optionDetails = parseOptionDetails(
      options,
      rawDetails,
      obj.recommendedIndex,
    );
    const multiSelect = obj.multiSelect === true && options.length > 1;
    items.push({
      id,
      ...(header ? { header } : {}),
      question,
      options,
      ...(optionDetails ? { optionDetails } : {}),
      ...(multiSelect ? { multiSelect: true } : {}),
    });
  }
  return items.length > 0 ? items : undefined;
}

/** An `ask_user` event payload → the card's PendingQuestion. `now` is injectable for tests. */
export function pendingQuestionFromEvent(data: any, now: number = Date.now()): PendingQuestion {
  const questions = parseQuestionItems(data?.questions);
  const first = questions?.[0];
  const rawOptions: string[] = Array.isArray(data?.options)
    ? data.options.map((o: unknown) => String(o))
    : [];
  const options: string[] = rawOptions.length > 0
    ? rawOptions
    : (first ? [...first.options] : []);
  const optionDetails = parseOptionDetails(options, data?.optionDetails, data?.recommendedIndex)
    ?? (questions && questions.length === 1 ? first?.optionDetails : undefined);
  const question = typeof data?.question === 'string' && data.question.trim()
    ? String(data.question)
    : (first?.question ?? '');
  const multiSelect = (data?.multiSelect === true || (questions?.length === 1 && first?.multiSelect === true)) && options.length > 1;
  return {
    questionId: String(data?.questionId ?? data?.id ?? ''),
    question,
    options,
    ...(optionDetails ? { optionDetails } : {}),
    ...(multiSelect ? { multiSelect: true } : {}),
    ...(questions ? { questions } : {}),
    expiresAt: Number(data?.expiresAt) > 0 ? Number(data.expiresAt) : now + 3_600_000,
  };
}

/** Rehydrate a PendingQuestion from a `GET /confirmations/pending` row (`kind === 'question'`). */
export function pendingQuestionFromConfirmation(
  entry: {
    id: string;
    question: string;
    options?: string[];
    optionDetails?: PendingQuestionOption[];
    multiSelect?: boolean;
    questions?: PendingQuestionItem[];
    expiresAt?: number;
  },
  now: number = Date.now(),
): PendingQuestion {
  return pendingQuestionFromEvent(
    {
      questionId: entry.id,
      question: entry.question,
      options: Array.isArray(entry.options) && entry.options.length > 0 ? entry.options : undefined,
      optionDetails: entry.optionDetails,
      multiSelect: entry.multiSelect,
      questions: entry.questions,
      expiresAt: entry.expiresAt,
    },
    now,
  );
}

/**
 * The answer a multi-select card sends: the picked labels in option order, plus the typed note when there is one
 * ("Playful, Minimal — and keep it teal"). '' when nothing was picked or typed.
 */
export function composeMultiSelectAnswer(options: readonly string[], picked: ReadonlySet<string>, note: string): string {
  const picks = options.filter(o => picked.has(o)).join(', ');
  const extra = note.trim();
  if (picks && extra) return `${picks} — ${extra}`;
  return picks || extra;
}

/**
 * Deterministically format structured batch answers into a single model-readable string
 * (mirrors backend `formatAskUserBatchAnswers` so both single-field and structured endpoints stay aligned).
 */
export function formatStructuredAnswers(
  questions: readonly PendingQuestionItem[],
  answers: Record<string, string | string[]>,
): string {
  const lines: string[] = [];
  for (const q of questions) {
    const raw = answers && Object.prototype.hasOwnProperty.call(answers, q.id)
      ? answers[q.id]
      : undefined;
    const val = Array.isArray(raw)
      ? raw.map((s) => String(s).trim()).filter(Boolean).join(', ')
      : typeof raw === 'string'
        ? raw.trim()
        : '';
    if (!val) continue;
    const label = q.header || q.question;
    lines.push(`${label}: ${val}`);
  }
  return lines.join('\n');
}

/**
 * Return the 1-click "Use recommended defaults" payload when EVERY question in the card
 * has a recommended option; otherwise `null`.
 */
export function recommendedDefaultsForQuestion(q: PendingQuestion): StructuredQuestionSubmit | null {
  if (q.questions && q.questions.length > 1) {
    const answers: Record<string, string> = {};
    for (const item of q.questions) {
      const rec = item.optionDetails?.find((o) => o.recommended)?.label;
      if (!rec) return null;
      answers[item.id] = rec;
    }
    const answer = formatStructuredAnswers(q.questions, answers);
    return answer ? { answer, answers } : null;
  }
  const details = q.questions?.length === 1 ? q.questions[0].optionDetails : q.optionDetails;
  const rec = details?.find((o) => o.recommended)?.label;
  if (!rec) return null;
  if (q.questions?.length === 1) {
    return { answer: rec, answers: { [q.questions[0].id]: rec } };
  }
  return { answer: rec };
}
