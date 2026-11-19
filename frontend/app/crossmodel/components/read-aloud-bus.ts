/**
 * read-aloud-bus — the ONE shared state of Read aloud (CHAT-7).
 *
 * Read aloud itself still lives in PlainMessageActions (code-transcript.tsx,
 * ticket 2774d2b7's progressive player over voiceApi.ttsStream). That player
 * reports here what it is doing, so hands-free voice can:
 *   - see when Digby is speaking (raise the voice-activity threshold, offer
 *     barge-in),
 *   - stop it the moment the user starts talking (stopReadAloud),
 *   - ask the newest reply's row to read itself (the auto-read token).
 *
 * Module-level on purpose: exactly one clip plays at a time across every
 * action row (the player's own `stopPlainReadAloud` contract), so one state is
 * the truth. No React, no DOM — the hook subscribes via useSyncExternalStore.
 */

/** The words Read aloud speaks for an answer: markdown stripped (code
 *  blocks and inline code dropped, emphasis / headings / link syntax
 *  removed), one line, capped at the server's 4096-char limit. '' means the
 *  answer has nothing speakable. */
export function readAloudText(content: string): string {
  return content
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`]+`/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/#+\s/g, '')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/[#*`>]/g, '')
    .replace(/\n+/g, ' ')
    .trim()
    .slice(0, 4096);
}

export type ReadAloudPhase = 'idle' | 'loading' | 'speaking';
/** How the last read-aloud ended: played (`done`), stopped on request
 *  (`stopped`), or ended while still loading without any audio (`failed` —
 *  e.g. no Text-to-speech seat on this instance). */
export type ReadAloudOutcome = 'done' | 'stopped' | 'failed';

let phase: ReadAloudPhase = 'idle';
let outcome: ReadAloudOutcome | null = null;
let owner: object | null = null;
let stopper: (() => void) | null = null;
let stopRequested = false;
const listeners = new Set<() => void>();

const emit = () => { for (const l of [...listeners]) l(); };

/** A read-aloud session started (synthesizing — no audio yet). `token`
 *  identifies the session; `stop` ends it (the player's stopAll). */
export function readAloudBegan(token: object, stop: () => void): void {
  owner = token;
  stopper = stop;
  stopRequested = false;
  phase = 'loading';
  emit();
}

/** The session's audio is actually playing now. */
export function readAloudPlaying(token: object): void {
  if (owner !== token || phase === 'speaking') return;
  phase = 'speaking';
  emit();
}

/** The session ended (finished, stopped, or failed). Stale tokens are ignored
 *  — a superseded session can never clear a newer one. */
export function readAloudEnded(token: object): void {
  if (owner !== token) return;
  outcome = stopRequested ? 'stopped' : phase === 'loading' ? 'failed' : 'done';
  owner = null;
  stopper = null;
  stopRequested = false;
  phase = 'idle';
  emit();
}

/** Stop whatever is reading aloud (barge-in, hands-free off). True when
 *  something was stopped. */
export function stopReadAloud(): boolean {
  if (!stopper) return false;
  stopRequested = true;
  const stop = stopper;
  try { stop(); } catch { /* the player's stop is best-effort */ }
  return true;
}

export function getReadAloudPhase(): ReadAloudPhase { return phase; }
export function getReadAloudOutcome(): ReadAloudOutcome | null { return outcome; }

export function subscribeReadAloud(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/* ── Auto-read tokens ────────────────────────────────────────────────────────
 * Hands-free asks the newest reply's row to read itself by handing it a fresh
 * token. Rows remount (a reload swaps message ids, the transcript re-renders),
 * so "already handled" cannot live in the row: a token is claimed here exactly
 * once, by whichever row instance sees it first. */
let autoReadSeq = 0;
let lastClaimed = 0;

export function nextAutoReadToken(): number { return ++autoReadSeq; }

/** True exactly once per token. */
export function claimAutoRead(token: number): boolean {
  if (!(token > lastClaimed)) return false;
  lastClaimed = token;
  return true;
}

/** Test-only: forget every session and token. */
export function __resetReadAloudBusForTests(): void {
  phase = 'idle';
  outcome = null;
  owner = null;
  stopper = null;
  stopRequested = false;
  listeners.clear();
}
