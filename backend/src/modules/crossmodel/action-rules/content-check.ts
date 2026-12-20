/**
 * SUP-1 — the CONTENT CHECK before Digby posts to a public place, and the
 * judge seat that checks the custom rules the keyword parser cannot read.
 *
 * Content check = two halves, each producing FINDINGS (short phrases a person
 * reads on the confirm card). Any finding forces the call to ask
 * (action-policy.ts step 6):
 *
 *   1. DETERMINISTIC (always, zero latency): the shared secret scanner
 *      (platform/secret-scan.ts — the same pattern set as the commit-time scan
 *      and the outbound scrub) plus a small PII set: payment card numbers
 *      (Luhn-valid), US social security numbers, IBANs (mod-97 valid) and
 *      phone numbers.
 *   2. JUDGE (best-effort): one short structured call on the Utility seat —
 *      "is this appropriate to publish?". Skipped on a ghost run (its content
 *      never goes to a second model) and FAIL-OPEN: an unavailable judge adds
 *      no finding (the deterministic half still stands), so a utility outage
 *      never blocks a clean post.
 *
 * The custom-rule judge is the opposite: FAIL-CLOSED. A custom rule the
 * parser cannot read is the user asking for MORE care, so when the judge
 * cannot answer (outage, ghost run) the rule is treated as applying.
 *
 * The Utility client is dynamic-imported (utils/utility-llm pulls axios +
 * logger; keep it out of the dispatch seams' static graphs) and injectable for
 * tests.
 */

import { redactSecrets } from '../../digby/platform/secret-scan';
import { parseModelJson } from '../memory/model-json';
import type { ActionDescriptor } from './custom-rules';
import { categoryDef } from './action-categories';

export type UtilityChatFn = (
  messages: Array<{ role: string; content: string }>,
  options: { maxTokens?: number; temperature?: number; timeout?: number; contentOnly?: boolean; jsonSchema?: { name: string; schema: Record<string, unknown> } },
) => Promise<string>;

async function defaultUtilityChat(): Promise<UtilityChatFn> {
  const mod = await import('../../../utils/utility-llm');
  return mod.utilityChat as unknown as UtilityChatFn;
}

const CONTENT_JUDGE_TIMEOUT_MS = 12_000;
const RULE_JUDGE_TIMEOUT_MS = 12_000;

// ── Deterministic half ───────────────────────────────────────────────────────

function luhnOk(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function ibanOk(raw: string): boolean {
  const s = raw.replace(/\s+/g, '').toUpperCase();
  if (s.length < 15 || s.length > 34) return false;
  const moved = s.slice(4) + s.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const v = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch;
    for (const c of v) rem = (rem * 10 + (c.charCodeAt(0) - 48)) % 97;
  }
  return rem === 1;
}

/** Deterministic findings for text about to be published. Pure. */
export function scanPublicContent(text: string): string[] {
  const t = String(text ?? '');
  if (!t.trim()) return [];
  const findings: string[] = [];
  let secretHits: string[] = [];
  try { secretHits = redactSecrets(t).hits; } catch { secretHits = []; }
  for (const name of [...new Set(secretHits)].slice(0, 3)) findings.push(`looks like a credential (${name})`);
  for (const m of t.matchAll(/\b(?:\d[ -]?){12,18}\d\b/g)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length >= 13 && digits.length <= 19 && luhnOk(digits)) { findings.push('a payment card number'); break; }
  }
  if (/\b(?!000|666|9\d\d)\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/.test(t)) findings.push('a social security number');
  for (const m of t.matchAll(/\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]{4}){2,7}(?:[ ]?[A-Z0-9]{1,4})?\b/g)) {
    if (ibanOk(m[0])) { findings.push('a bank account number (IBAN)'); break; }
  }
  for (const m of t.matchAll(/(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?|\d{2,4}[\s.-])\d{3,4}[\s.-]\d{3,4}\b/g)) {
    const digits = m[0].replace(/\D/g, '');
    if (digits.length >= 10 && digits.length <= 15) { findings.push('a phone number'); break; }
  }
  return findings;
}

// ── Judge: is this appropriate to publish? ───────────────────────────────────

const CONTENT_JUDGE_SYSTEM = [
  'You review a post a personal assistant is about to publish PUBLICLY on its user\'s behalf (a public Slack or Discord channel, or X).',
  'Flag only real problems: private personal data about a person (home address, health, finances), credentials or confidential business information, harassment, hate, threats, sexual content, or claims likely to be defamatory.',
  'Ordinary opinions, announcements, marketing, jokes and news are fine.',
  'Answer only JSON: {"appropriate": true|false, "concerns": ["short phrase", …]} with at most 3 concerns, each under 12 words.',
].join(' ');

const CONTENT_JUDGE_SCHEMA = {
  name: 'publish_check',
  schema: {
    type: 'object',
    properties: {
      appropriate: { type: 'boolean' },
      concerns: { type: 'array', items: { type: 'string' }, maxItems: 3 },
    },
    required: ['appropriate', 'concerns'],
    additionalProperties: false,
  },
};

export interface ContentCheckResult {
  findings: string[];
  /** The judge answered (false on a ghost run, an outage or a parse failure). */
  judged: boolean;
}

export async function checkPublicContent(
  text: string,
  opts: { ghost?: boolean; utilityChat?: UtilityChatFn } = {},
): Promise<ContentCheckResult> {
  const findings = scanPublicContent(text);
  if (opts.ghost || !String(text ?? '').trim()) return { findings, judged: false };
  try {
    const chat = opts.utilityChat ?? await defaultUtilityChat();
    const raw = await chat(
      [
        { role: 'system', content: CONTENT_JUDGE_SYSTEM },
        { role: 'user', content: `POST:\n${String(text).slice(0, 4000)}` },
      ],
      { maxTokens: 300, temperature: 0, timeout: CONTENT_JUDGE_TIMEOUT_MS, contentOnly: true, jsonSchema: CONTENT_JUDGE_SCHEMA },
    );
    const parsed = parseModelJson<{ appropriate?: unknown; concerns?: unknown }>(raw);
    if (!parsed || typeof parsed.appropriate !== 'boolean') return { findings, judged: false };
    if (parsed.appropriate === false) {
      const concerns = Array.isArray(parsed.concerns)
        ? parsed.concerns.map((c) => String(c ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)).filter(Boolean).slice(0, 3)
        : [];
      findings.push(...(concerns.length ? concerns.map((c) => `review: ${c}`) : ['review: may not be appropriate to publish']));
    }
    return { findings, judged: true };
  } catch {
    return { findings, judged: false }; // fail-open: the deterministic findings stand
  }
}

// ── Judge: which unparsed custom rules apply to this call? ───────────────────

const RULE_JUDGE_SYSTEM = [
  'A user wrote rules for when their assistant must ask before acting.',
  'For each rule, decide whether it APPLIES to the action described. A rule applies only when it is about this kind of action and its conditions hold.',
  'Answer only JSON: {"rules": [{"id": "<rule id>", "applies": true|false}, …]} — one entry per rule.',
].join(' ');

const RULE_JUDGE_SCHEMA = {
  name: 'rule_check',
  schema: {
    type: 'object',
    properties: {
      rules: {
        type: 'array',
        items: {
          type: 'object',
          properties: { id: { type: 'string' }, applies: { type: 'boolean' } },
          required: ['id', 'applies'],
          additionalProperties: false,
        },
      },
    },
    required: ['rules'],
    additionalProperties: false,
  },
};

/** One-line action description for the judge (no full bodies — a preview). Pure. */
export function actionForJudge(action: ActionDescriptor): string {
  const lines = [`Action: ${categoryDef(action.category).label} (tool ${action.tool})`];
  if (action.targets.length) lines.push(`Targets: ${action.targets.slice(0, 10).join(', ')}`);
  if (action.subject) lines.push(`Subject/title: ${action.subject.slice(0, 200)}`);
  if (action.text) lines.push(`Text preview: ${action.text.replace(/\s+/g, ' ').slice(0, 400)}`);
  return lines.join('\n');
}

/**
 * Which of these rules apply? Returns id → applies, or null when the judge is
 * unavailable / skipped (ghost run) — the caller then treats every one as
 * applying (fail-closed).
 */
export async function judgeCustomRules(
  rules: ReadonlyArray<{ id: string; text: string }>,
  action: ActionDescriptor,
  opts: { ghost?: boolean; utilityChat?: UtilityChatFn } = {},
): Promise<Map<string, boolean> | null> {
  if (!rules.length) return new Map();
  if (opts.ghost) return null;
  try {
    const chat = opts.utilityChat ?? await defaultUtilityChat();
    const raw = await chat(
      [
        { role: 'system', content: RULE_JUDGE_SYSTEM },
        { role: 'user', content: `${actionForJudge(action)}\n\nRules:\n${rules.map((r) => `- id ${r.id}: ${r.text.slice(0, 500)}`).join('\n')}` },
      ],
      { maxTokens: 400, temperature: 0, timeout: RULE_JUDGE_TIMEOUT_MS, contentOnly: true, jsonSchema: RULE_JUDGE_SCHEMA },
    );
    const parsed = parseModelJson<{ rules?: Array<{ id?: unknown; applies?: unknown }> }>(raw);
    if (!parsed || !Array.isArray(parsed.rules)) return null;
    const out = new Map<string, boolean>();
    for (const r of parsed.rules) {
      if (typeof r?.id === 'string' && typeof r.applies === 'boolean') out.set(r.id, r.applies);
    }
    // A rule the judge skipped is unanswered → the caller fails it closed.
    return out;
  } catch {
    return null;
  }
}
