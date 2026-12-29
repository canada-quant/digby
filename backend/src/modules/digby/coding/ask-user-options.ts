/**
 * ask_user quick picks & multi-question batched clarification parser — a pure
 * leaf (no imports) so the tool executor and its tests share one parser.
 */

/** One ask_user quick pick as the card renders it: the label is what the answer returns. */
export interface AskUserOptionDetail { label: string; description?: string; recommended?: boolean }

/** ask_user extras beyond the question + option labels. */
export interface AskUserOpts {
  /** Per-option one-line descriptions, aligned with the labels — present only when at least one option has one. */
  optionDetails?: AskUserOptionDetail[];
  /** The user may pick several options; the answer comes back as the picks joined by ", ". */
  multiSelect?: boolean;
  /** Optional batched structured questions (1–5) when the model asks multiple clarifications at once. */
  questions?: AskUserQuestionItem[];
}

export const ASK_USER_MAX_QUESTIONS = 5;
export const RECOMMENDED_SUFFIX = ' (Recommended)';
const RECOMMENDED_SUFFIX_RE = /\s*\(recommended\)\s*$/i;

/**
 * ask_user's `options` → labels + per-option descriptions. A string option may carry its description after an EM or
 * EN dash ("Playful — cartoon pup", the shape the doctrine asks for); a plain " - " is part of the label ("9 am - 5 pm",
 * "Toronto - Ottawa" are labels, not label + description). An object {label, description} is accepted too (a model
 * that ignores the string schema). The LABEL is what the user's pick returns to the model, so it is never cut; exact
 * duplicates and blanks are dropped; at most 6 options; descriptions ≤ 160 chars. Pure.
 */
export function parseAskUserOptions(raw: unknown): { labels: string[]; details: AskUserOptionDetail[] } {
  const details: AskUserOptionDetail[] = [];
  const seen = new Set<string>();
  for (const o of Array.isArray(raw) ? raw : []) {
    let label = '';
    let description = '';
    let recommended = false;
    if (o && typeof o === 'object') {
      label = String((o as any).label ?? (o as any).title ?? '').trim();
      description = String((o as any).description ?? '').trim();
      recommended = (o as any).recommended === true;
    } else if (o != null) {
      const text = String(o).trim();
      const m = /^(.+?)\s+[—–]\s+(.+)$/.exec(text);
      if (m) { label = m[1].trim(); description = m[2].trim(); } else label = text;
    }
    if (!label || seen.has(label)) continue;
    seen.add(label);
    const entry: AskUserOptionDetail = { label };
    if (description) entry.description = description.slice(0, 160);
    if (recommended) entry.recommended = true;
    details.push(entry);
    if (details.length >= 6) break;
  }
  return { labels: details.map(d => d.label), details };
}

export interface AskUserQuestionItem {
  id: string;
  question: string;
  header?: string;
  labels: string[];
  details: AskUserOptionDetail[];
  multiSelect: boolean;
  recommendedIndex?: number;
}

export interface ParsedAskUserBatch {
  mode: 'single' | 'batch';
  questions: AskUserQuestionItem[];
}

function applyRecommendedAndDisambiguate(
  rawOptions: unknown,
  explicitRecommendedIndex?: number,
): { labels: string[]; details: AskUserOptionDetail[]; recommendedIndex?: number } {
  // Parse preserving distinct-description entries so we can disambiguate collisions safely.
  const rawEntries: Array<{ label: string; description?: string; recommended: boolean }> = [];
  const exactSeen = new Set<string>();
  for (const o of Array.isArray(rawOptions) ? rawOptions : []) {
    let label = '';
    let description = '';
    let recommended = false;
    if (o && typeof o === 'object') {
      label = String((o as any).label ?? (o as any).title ?? '').trim();
      description = String((o as any).description ?? '').trim().slice(0, 160);
      recommended = (o as any).recommended === true;
    } else if (o != null) {
      const text = String(o).trim();
      const m = /^(.+?)\s+[—–]\s+(.+)$/.exec(text);
      if (m) { label = m[1].trim(); description = m[2].trim().slice(0, 160); } else label = text;
    }
    if (!label) continue;
    if (RECOMMENDED_SUFFIX_RE.test(label)) {
      recommended = true;
      label = label.replace(RECOMMENDED_SUFFIX_RE, '').trim();
      if (!label) continue;
    }
    const exactKey = `${label}\0${description}`;
    if (exactSeen.has(exactKey)) continue;
    exactSeen.add(exactKey);
    rawEntries.push({ label, ...(description ? { description } : {}), recommended });
    if (rawEntries.length >= 6) break;
  }

  // Determine recommended index (explicit index > first option marked recommended).
  let recIdx: number | undefined;
  if (typeof explicitRecommendedIndex === 'number' && Number.isInteger(explicitRecommendedIndex) && explicitRecommendedIndex >= 0 && explicitRecommendedIndex < rawEntries.length) {
    recIdx = explicitRecommendedIndex;
  } else {
    const found = rawEntries.findIndex((e) => e.recommended);
    if (found >= 0) recIdx = found;
  }

  // Collision-safe label assignment (case-insensitive collision check + "(Recommended)" suffix without double-tagging).
  const usedLower = new Set<string>();
  const details: AskUserOptionDetail[] = [];
  rawEntries.forEach((entry, i) => {
    const isRec = recIdx === i;
    const base = entry.label;
    let candidate = isRec ? `${base}${RECOMMENDED_SUFFIX}` : base;
    if (usedLower.has(candidate.toLowerCase())) {
      let n = 2;
      while (usedLower.has((isRec ? `${base} (${n})${RECOMMENDED_SUFFIX}` : `${base} (${n})`).toLowerCase())) n++;
      candidate = isRec ? `${base} (${n})${RECOMMENDED_SUFFIX}` : `${base} (${n})`;
    }
    usedLower.add(candidate.toLowerCase());
    details.push({
      label: candidate,
      ...(entry.description ? { description: entry.description } : {}),
      ...(isRec ? { recommended: true } : {}),
    });
  });

  return {
    labels: details.map((d) => d.label),
    details,
    ...(recIdx !== undefined ? { recommendedIndex: recIdx } : {}),
  };
}

/**
 * Parse either a legacy single-question `ask_user` payload (`{ question, options, multiSelect }`)
 * or a structured multi-question batch (`{ questions: [...] }`, 1–5 questions) with
 * automatic `(Recommended)` tagging and collision-safe option labels. Pure.
 */
export function parseAskUserQuestions(raw: {
  question?: unknown;
  options?: unknown;
  multiSelect?: unknown;
  recommendedIndex?: unknown;
  questions?: unknown;
}): ParsedAskUserBatch | { error: string } {
  if (Array.isArray(raw?.questions)) {
    if (raw.questions.length === 0) return { error: 'questions[] must contain between 1 and 5 questions' };
    if (raw.questions.length > ASK_USER_MAX_QUESTIONS) {
      return { error: `at most ${ASK_USER_MAX_QUESTIONS} questions per ask_user batch (got ${raw.questions.length})` };
    }
    const questions: AskUserQuestionItem[] = [];
    const seenIds = new Set<string>();
    for (let i = 0; i < raw.questions.length; i++) {
      const item = raw.questions[i] as any;
      if (!item || typeof item !== 'object') return { error: `questions[${i}] must be an object` };
      const qText = String(item.question ?? '').trim();
      if (!qText) return { error: `questions[${i}] needs a non-empty question` };
      const rawId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `q${i + 1}`;
      let id = rawId;
      let suffix = 2;
      while (seenIds.has(id)) { id = `${rawId}_${suffix++}`; }
      seenIds.add(id);
      const header = typeof item.header === 'string' && item.header.trim() ? item.header.trim().slice(0, 40) : undefined;
      const explicitRec = typeof item.recommendedIndex === 'number' ? item.recommendedIndex : undefined;
      const parsedOpts = applyRecommendedAndDisambiguate(item.options, explicitRec);
      questions.push({
        id,
        question: qText,
        ...(header ? { header } : {}),
        labels: parsedOpts.labels,
        details: parsedOpts.details,
        multiSelect: item.multiSelect === true,
        ...(parsedOpts.recommendedIndex !== undefined ? { recommendedIndex: parsedOpts.recommendedIndex } : {}),
      });
    }
    return { mode: 'batch', questions };
  }

  // Legacy single-question call — 100% backward-compatible.
  const qText = String(raw?.question ?? '').trim();
  if (!qText) return { error: 'question is required' };
  const explicitRec = typeof raw?.recommendedIndex === 'number' ? raw.recommendedIndex : undefined;
  const hasAnyRecFlag =
    explicitRec !== undefined ||
    (Array.isArray(raw?.options) && raw.options.some((o: any) => o && typeof o === 'object' && o.recommended === true));
  const parsedOpts: { labels: string[]; details: AskUserOptionDetail[]; recommendedIndex?: number } = hasAnyRecFlag
    ? applyRecommendedAndDisambiguate(raw?.options, explicitRec)
    : parseAskUserOptions(raw?.options);
  return {
    mode: 'single',
    questions: [
      {
        id: 'q1',
        question: qText,
        labels: parsedOpts.labels,
        details: parsedOpts.details,
        multiSelect: raw?.multiSelect === true,
        ...(typeof parsedOpts.recommendedIndex === 'number'
          ? { recommendedIndex: parsedOpts.recommendedIndex }
          : {}),
      },
    ],
  };
}

/** Format user answers to a batched multi-question `ask_user` prompt into deterministic text for the model. Pure. */
export function formatAskUserBatchAnswers(
  questions: readonly AskUserQuestionItem[],
  answers: Record<string, string | string[] | undefined>,
): string {
  return questions
    .map((q) => {
      const a = answers && Object.prototype.hasOwnProperty.call(answers, q.id)
        ? answers[q.id]
        : undefined;
      const rendered = Array.isArray(a)
        ? a.map((item) => String(item ?? '').trim()).filter(Boolean).join(', ')
        : String(a ?? '').trim();
      const title = q.header ? `${q.header} (${q.question})` : q.question;
      return `- ${title}: ${rendered || '(no answer)'}`;
    })
    .join('\n');
}
