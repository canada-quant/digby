/**
 * Pure browser-task budget & final-confirmation guard helpers (Phase 4A / G18).
 *
 * Kept as a zero-runtime-import pure leaf (type-only import from ./types) so
 * tool-executor.ts, glm-loop.ts, and keyless unit tests can import it directly
 * without touching partial mocks on ./browser-agent or pulling DB/Redis/env.
 */

import type { BrowserAction } from './types';

/** Attended (human-interactive) browser_task defaults & ceiling (G18). */
export const BROWSER_TASK_ATTENDED_DEFAULT_MAX_STEPS = 16;
export const BROWSER_TASK_ATTENDED_MAX_STEPS = 16;
export const BROWSER_TASK_ATTENDED_DEADLINE_MS = 240_000;

/** Unattended (machine-triggered / schedule / hook / agent wake) hard ceiling.
 *  Ticket b887f84b: 6 → 8 — a standard multi-page web form (navigate, read,
 *  fill, attach, review, submit, confirm-read) needs 7-8 steps and could never
 *  reach its last step. The deadline is unchanged. */
export const BROWSER_TASK_UNATTENDED_MAX_STEPS = 8;
export const BROWSER_TASK_UNATTENDED_DEADLINE_MS = 120_000;

export interface BrowserTaskBudgetInput {
  /** True when triggered by a schedule, hook, or autonomous wake (no human watching). */
  machineTriggered?: boolean;
  /** Optional caller/schema requested step limit. Clamped to [1, cap]. */
  requestedMaxSteps?: number | null;
}

export interface BrowserTaskBudget {
  maxSteps: number;
  deadlineMs: number;
  attended: boolean;
}

/**
 * Resolve the step limit and wall-clock deadline for a browser_task / browser-agent run.
 *
 *   - Unattended / machine-triggered (`machineTriggered: true`):
 *       strictly capped at maxSteps ∈ [1, 8] (default 8), deadlineMs = 120_000.
 *   - Human-attended interactive (`machineTriggered: false` / omitted):
 *       defaults to maxSteps = 16, deadlineMs = 240_000; caller requests clamp to [1, 16].
 */
export function resolveBrowserTaskBudget(input: BrowserTaskBudgetInput = {}): BrowserTaskBudget {
  const unattended = input.machineTriggered === true;
  const capSteps = unattended ? BROWSER_TASK_UNATTENDED_MAX_STEPS : BROWSER_TASK_ATTENDED_MAX_STEPS;
  const deadlineMs = unattended ? BROWSER_TASK_UNATTENDED_DEADLINE_MS : BROWSER_TASK_ATTENDED_DEADLINE_MS;

  const raw = input.requestedMaxSteps;
  let maxSteps = capSteps;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    maxSteps = Math.max(1, Math.min(Math.floor(raw), capSteps));
  }

  return {
    maxSteps,
    deadlineMs,
    attended: !unattended,
  };
}

export type FinalConfirmCategory = 'payment' | 'booking_confirm' | 'irreversible_account';

export interface FinalConfirmMatch {
  blocked: true;
  category: FinalConfirmCategory;
  label: string;
}

interface ConfirmRule {
  category: FinalConfirmCategory;
  pattern: RegExp;
}

const FINAL_CONFIRM_RULES: readonly ConfirmRule[] = [
  // Payment / purchase / order placement
  { category: 'payment', pattern: /\bplace\s+(?:your\s+|my\s+|the\s+)?order\b/i },
  { category: 'payment', pattern: /\bsubmit\s+(?:your\s+|my\s+|the\s+)?(?:order|payment|purchase|checkout)\b/i },
  { category: 'payment', pattern: /\bcomplete\s+(?:your\s+|my\s+|the\s+)?(?:order|purchase|payment|checkout)\b/i },
  { category: 'payment', pattern: /\bconfirm\s+(?:and|&)\s+pay\b/i },
  { category: 'payment', pattern: /\bconfirm\s+(?:your\s+|my\s+|the\s+)?(?:order|purchase|payment)\b/i },
  { category: 'payment', pattern: /\bpay\s+now\b/i },
  { category: 'payment', pattern: /\bpay\s+(?:[$€£¥]|cad|usd|eur|gbp)\s*\d/i },
  { category: 'payment', pattern: /\bpay\s+\d+(?:[.,]\d{2})?\b/i },
  { category: 'payment', pattern: /\b(?:buy|purchase)\s+now\b/i },
  { category: 'payment', pattern: /\b(?:authorize|confirm)\s+(?:the\s+)?(?:charge|payment)\b/i },
  { category: 'payment', pattern: /\bpay\s+(?:and|&)\s+(?:place|confirm|submit|complete)\b/i },
  { category: 'payment', pattern: /\bcharge\s+(?:my\s+|the\s+)?card\b/i },

  // Booking / reservation confirmation
  { category: 'booking_confirm', pattern: /\bconfirm\s+(?:your\s+|my\s+|the\s+)?(?:booking|reservation|appointment|flight|hotel|trip|tickets?)\b/i },
  { category: 'booking_confirm', pattern: /\bcomplete\s+(?:your\s+|my\s+|the\s+)?(?:booking|reservation|appointment)\b/i },
  { category: 'booking_confirm', pattern: /\b(?:submit|finalize|finalise)\s+(?:your\s+|my\s+|the\s+)?(?:booking|reservation|order)\b/i },
  { category: 'booking_confirm', pattern: /\bconfirm\s+(?:and|&)\s+(?:book|reserve)\b/i },
  { category: 'booking_confirm', pattern: /\b(?:book|reserve)\s+now\b/i },

  // Irreversible account / subscription / money transfer actions
  { category: 'irreversible_account', pattern: /\b(?:delete|close|deactivate|terminate)\s+(?:my\s+|your\s+|this\s+|the\s+)?account\b/i },
  { category: 'irreversible_account', pattern: /\bpermanently\s+delete\b/i },
  { category: 'irreversible_account', pattern: /\bcancel\s+(?:my\s+|your\s+|this\s+|the\s+)?(?:subscription|membership|plan)\b/i },
  { category: 'irreversible_account', pattern: /\bconfirm\s+(?:account\s+)?(?:deletion|cancellation)\b/i },
  { category: 'irreversible_account', pattern: /\b(?:send\s+money|wire\s+transfer|confirm\s+transfer)\b/i },
];

/** Exact standalone "Pay" button text (never matches "Payment method" or "Continue to payment"). */
const STANDALONE_PAY_RE = /^pay(?:\s*[!.]*)?$/i;

/** Phrasing in reasoning that indicates an intermediate navigation step rather than clicking the final button. */
const PRE_CONFIRM_REASONING_RE = /\b(?:before|without|not\s+clicking|avoid|stop\s+before|proceed\s+to\s+checkout|continue\s+to|go\s+to\s+checkout|review\s+(?:screen|page|order))\b/i;

function normalizeTargetText(raw: string): string {
  return raw.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Pull all readable button labels out of common Playwright/CSS selectors
 * (text=, :has-text("..."), aria-label="...", value="...", title="...", name="...").
 * Uses a strict attribute-name boundary so `[data-name="pay"]` is never misread
 * as `name="pay"`, and inspects every attribute so `input[name="btn"][value="Pay"]`
 * still catches `Pay`.
 */
function extractSelectorLabels(selector: string): string[] {
  const s = selector.trim();
  const labels: string[] = [];
  const hasText = s.match(/:has-text\(\s*["']([^"']+)["']\s*\)/i);
  if (hasText) labels.push(hasText[1].trim());
  const textEq = s.match(/^text\s*=\s*["']?([^"']+)["']?$/i);
  if (textEq) labels.push(textEq[1].trim());
  const attrRe = /(?:^|[\s\[,])(?:aria-label|value|title|name)\s*=\s*["']([^"']+)["']/gi;
  for (const m of s.matchAll(attrRe)) {
    const val = m[1].trim();
    if (val) labels.push(val);
  }
  return labels.length > 0 ? labels : [s];
}

function matchConfirmRules(text: string, allowStandalonePay: boolean): FinalConfirmMatch | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const normalized = normalizeTargetText(trimmed);
  for (const rule of FINAL_CONFIRM_RULES) {
    const m = normalized.match(rule.pattern);
    if (m) {
      return { blocked: true, category: rule.category, label: m[0].trim() };
    }
  }
  if (allowStandalonePay && STANDALONE_PAY_RE.test(trimmed)) {
    return { blocked: true, category: 'payment', label: trimmed };
  }
  return null;
}

/**
 * Deterministic pre-flight guard for browser clicks: returns a match when the
 * click targets a final payment, order placement, booking confirmation, or
 * irreversible account-change button so the browser loop can STOP before
 * clicking and hand off cleanly to the user.
 *
 * Intermediate steps ("Add to cart", "Proceed to checkout", "Continue to
 * payment", "Review order", "Find a table", "Select time", generic login/search
 * submits) intentionally return null.
 */
export function detectFinalConfirmAction(action: BrowserAction): FinalConfirmMatch | null {
  if (action.name !== 'click') return null;

  const element = typeof action.element === 'string' ? action.element.trim() : '';
  if (element) {
    const hit = matchConfirmRules(element, true);
    if (hit) return hit;
  }

  const selector = typeof action.selector === 'string' ? action.selector.trim() : '';
  if (selector) {
    for (const extracted of extractSelectorLabels(selector)) {
      const hitExtracted = matchConfirmRules(extracted, true);
      if (hitExtracted) return hitExtracted;
    }
    const hitRaw = matchConfirmRules(selector, false);
    if (hitRaw) return hitRaw;
  }

  // Pure ref-based click (no selector or element label): inspect reasoning
  // conservatively so pre-checkout narration ("go to checkout before placing order")
  // never false-positives.
  if (!element && !selector && typeof action.reasoning === 'string') {
    const reasoning = action.reasoning.trim();
    if (reasoning && !PRE_CONFIRM_REASONING_RE.test(reasoning)) {
      const hit = matchConfirmRules(reasoning, false);
      if (hit) return hit;
    }
  }

  return null;
}

/**
 * Deterministic fallback handoff message if the browser agent stops at a final
 * confirmation screen without producing its own summary.
 */
export function buildStopAtConfirmHandoff(opts: {
  label: string;
  category: FinalConfirmCategory;
  url?: string;
}): string {
  const actionKind =
    opts.category === 'payment'
      ? 'final payment / order placement'
      : opts.category === 'booking_confirm'
        ? 'final booking confirmation'
        : 'an irreversible account change';
  const urlLine = opts.url ? `\nLive page: ${opts.url}` : '';
  return (
    `Paused before ${actionKind} ("${opts.label}") so you can review and confirm it yourself.` +
    `${urlLine}\n` +
    'The browser is parked on this confirmation screen — review the selected items, timing, and total, then complete the final step directly in the browser.'
  );
}
