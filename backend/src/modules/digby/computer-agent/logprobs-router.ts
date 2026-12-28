/**
 * 1-Token Logprobs Calibrated Intent Router for Digby Computer Use.
 *
 * Uses a single forward pass (`max_tokens: 1, logprobs: true, top_logprobs: 20`)
 * constrained to legal single-letter route symbols `A..F` and computes normalized
 * softmax probabilities exclusively over the legal symbol set:
 *   A = dictate       (pure text dictation at active cursor)
 *   B = rewrite       (transform selected text / generate at cursor)
 *   C = instant_local (zero-LLM scroll / window layout / OCR label click)
 *   D = drive_action  (interactive macOS desktop automation)
 *   E = guide         (read-only visual arrows, circles & checklists)
 *   F = chat          (conversational question / research / assistant turn)
 *
 * Fails open cleanly to a calibrated fallback when confidence < `minConfidence`
 * or when a provider does not expose `top_logprobs`.
 */

export type CalibratedIntentRoute =
  | 'dictate'
  | 'rewrite'
  | 'instant_local'
  | 'drive_action'
  | 'guide'
  | 'chat';

export const ROUTE_SYMBOLS: Readonly<Record<string, CalibratedIntentRoute>> = Object.freeze({
  A: 'dictate',
  B: 'rewrite',
  C: 'instant_local',
  D: 'drive_action',
  E: 'guide',
  F: 'chat',
});

export interface TopLogprobEntry {
  token: string;
  logprob: number;
}

export interface CalibratedRouteDecision {
  route: CalibratedIntentRoute;
  symbol: string | null;
  confidence: number;
  calibrated: boolean;
  probabilities: Record<CalibratedIntentRoute, number>;
}

/** Build the compact 1-token routing request payload for any OpenAI-compatible
 *  seat supporting `logprobs` + `top_logprobs`. */
export function buildLogprobsRouterRequest(opts: {
  utterance: string;
  hasSelectedText?: boolean;
  frontmostApp?: string;
}): {
  max_tokens: 1;
  temperature: 0;
  logprobs: true;
  top_logprobs: 20;
  messages: Array<{ role: 'system' | 'user'; content: string }>;
} {
  const ctxParts = [
    opts.frontmostApp ? `Frontmost app: ${opts.frontmostApp}` : null,
    opts.hasSelectedText ? 'User has text selected.' : 'No text selected.',
  ].filter(Boolean);

  return {
    max_tokens: 1,
    temperature: 0,
    logprobs: true,
    top_logprobs: 20,
    messages: [
      {
        role: 'system',
        content:
          'Classify the user utterance into ONE letter only (A-F):\n' +
          'A = dictate plain text at cursor\n' +
          'B = rewrite/transform selected text\n' +
          'C = instant local UI command (scroll, click named button, tile window, tab shortcut)\n' +
          'D = multi-step desktop control action\n' +
          'E = read-only visual guide ("where do I...", "show me how...", "circle...")\n' +
          'F = conversational question or chat\n' +
          'Reply with ONLY a single capital letter A, B, C, D, E, or F.',
      },
      {
        role: 'user',
        content: `${ctxParts.join(' ')}\nUtterance: ${opts.utterance.trim().slice(0, 400)}`,
      },
    ],
  };
}

/** Normalize `top_logprobs` strictly over the legal route symbols `A..F` using
 *  log-sum-exp numerical stability and enforce the minimum confidence floor. */
export function decodeLogprobsRoute(
  topLogprobs: readonly TopLogprobEntry[],
  opts: { minConfidence?: number; fallback?: CalibratedIntentRoute } = {},
): CalibratedRouteDecision {
  const minConfidence = opts.minConfidence ?? 0.55;
  const fallback = opts.fallback ?? 'chat';

  const bestBySymbol = new Map<string, number>();
  for (const entry of topLogprobs) {
    if (!entry || typeof entry.token !== 'string' || typeof entry.logprob !== 'number' || !Number.isFinite(entry.logprob)) {
      continue;
    }
    const sym = entry.token.trim().toUpperCase();
    if (!(sym in ROUTE_SYMBOLS)) continue;
    const prev = bestBySymbol.get(sym);
    if (prev === undefined || entry.logprob > prev) {
      bestBySymbol.set(sym, entry.logprob);
    }
  }

  const zeroProbs: Record<CalibratedIntentRoute, number> = {
    dictate: 0,
    rewrite: 0,
    instant_local: 0,
    drive_action: 0,
    guide: 0,
    chat: 0,
  };

  if (bestBySymbol.size === 0) {
    return {
      route: fallback,
      symbol: null,
      confidence: 0,
      calibrated: false,
      probabilities: zeroProbs,
    };
  }

  let maxLp = -Infinity;
  for (const lp of bestBySymbol.values()) {
    if (lp > maxLp) maxLp = lp;
  }

  let denom = 0;
  const weights = new Map<string, number>();
  for (const [sym, lp] of bestBySymbol.entries()) {
    const w = Math.exp(lp - maxLp);
    weights.set(sym, w);
    denom += w;
  }

  const probs: Record<CalibratedIntentRoute, number> = { ...zeroProbs };
  let winnerSym: string | null = null;
  let winnerProb = -1;
  for (const [sym, w] of weights.entries()) {
    const p = denom > 0 ? w / denom : 0;
    const route = ROUTE_SYMBOLS[sym];
    probs[route] = p;
    if (p > winnerProb) {
      winnerProb = p;
      winnerSym = sym;
    }
  }

  if (!winnerSym || winnerProb < minConfidence) {
    return {
      route: fallback,
      symbol: winnerSym,
      confidence: Math.max(0, winnerProb),
      calibrated: false,
      probabilities: probs,
    };
  }

  return {
    route: ROUTE_SYMBOLS[winnerSym],
    symbol: winnerSym,
    confidence: winnerProb,
    calibrated: true,
    probabilities: probs,
  };
}
