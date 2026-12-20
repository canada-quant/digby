/**
 * G18 — "Watch Me Once" Sidebar Browser Demo Compiler (pure, fail-closed leaf).
 *
 * Compiles a recorded sequence of sidebar browser interactions (navigate, click,
 * fill, select, wait) into an inert, shareable `SKILL.md` workflow ready to save
 * as a Digby Skill or schedule via `SaveRoutineModal`.
 *
 * SECURITY INVARIANTS (fail-closed):
 *   1. ZERO plaintext secrets or credentials can ever appear in the compiled
 *      `SKILL.md`: any step targeting password, passcode, OTP/2FA, payment card,
 *      CVV/CVC, SSN/SIN, token, secret, or auth inputs — detected by `isSecret`,
 *      `fieldType`, `selector`, `label`, URL userinfo/query params, OR value
 *      matching secret/card/JWT/SSN patterns — is scrubbed and replaced with
 *      `{{saved_login:<host>}}`. A final defense-in-depth pass scrubs every
 *      recorded secret value and runs `redactSecrets` across the whole document.
 *   2. STOP-AT-CONFIRM GUARDRAILS: every click targeting checkout, payment,
 *      purchase, submit, confirm, approve, send, publish, or delete/cancel
 *      actions is automatically annotated with
 *      `[STOP-AT-CONFIRM: pause for user approval]`.
 *   3. VALID SKILL.md OUTPUT: front-matter is strictly escaped and bounded so
 *      `parseSkillMd(result.skillMarkdown)` always succeeds and `scanSkill`
 *      reports a clean verdict.
 *
 * LEAF MODULE: imports only pure leaves (`secret-scan`, `skill-md`) — safe in
 * keyless Jest suites with zero DB/Redis/env dependencies.
 */

import { redactSecrets, SECRET_PATTERNS } from '../../digby/platform/secret-scan';
import { SKILL_LIMITS, utf8Bytes } from '../skills/skill-md';

// ── Public types ─────────────────────────────────────────────────────────────

export type BrowserDemoStepType = 'navigate' | 'click' | 'fill' | 'select' | 'wait';

export interface BrowserDemoStep {
  type: BrowserDemoStepType;
  url?: string;
  selector?: string;
  label?: string;
  value?: string;
  fieldType?: string;
  isSecret?: boolean;
}

export interface CompileBrowserDemoInput {
  name: string;
  startUrl: string;
  steps: BrowserDemoStep[];
  description?: string;
}

export interface CompiledBrowserDemoSkill {
  slug: string;
  title: string;
  skillMarkdown: string;
  scrubbedFieldsCount: number;
  stopAtConfirmCount: number;
  suggestedPrompt: string;
  domain: string;
}

export class DemoCompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DemoCompileError';
    Object.setPrototypeOf(this, DemoCompileError.prototype);
  }
}

export const DEMO_COMPILER_LIMITS = Object.freeze({
  maxNameLen: 120,
  maxDescriptionLen: 500,
  maxSteps: 100,
  maxSelectorLen: 240,
  maxLabelLen: 160,
  maxValueLen: 320,
  maxUrlLen: 2048,
});

export const STOP_AT_CONFIRM_MARKER = '[STOP-AT-CONFIRM: pause for user approval]';

const VALID_STEP_TYPES: ReadonlySet<string> = new Set<BrowserDemoStepType>([
  'navigate',
  'click',
  'fill',
  'select',
  'wait',
]);

// ── Control / hidden Unicode sanitization ────────────────────────────────────

// Bidi override, Unicode tag block, zero-width, and NUL chars (skill-scan blocks these).
const HIDDEN_UNICODE_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]|\uDB40[\uDC00-\uDC7F]/g;

function cleanInline(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(HIDDEN_UNICODE_RE, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, maxLen).trimEnd();
}

function escapeYamlDoubleQuoted(raw: string): string {
  return raw
    .replace(HIDDEN_UNICODE_RE, '')
    .replace(/\r?\n+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .trim();
}

function escapeMarkdownInlineCode(raw: string): string {
  return raw.replace(/`/g, "'").replace(/\r?\n+/g, ' ').trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ── Secret & credential detection ────────────────────────────────────────────

const SECRET_FIELD_TYPE_RE =
  /^(?:password|passcode|pin|otp|totp|mfa|2fa|one[-_ ]?time[-_ ]?code|cvv|cvc|csc|card|cc[-_ ]?(?:number|csc|cvv|cvc|exp)|ssn|sin|secret|token|auth|credential|api[-_ ]?key|hidden)$/i;

const SECRET_HINT_RE = new RegExp(
  [
    // Passwords / passcodes / PINs
    '\\bpass(?:word|wd|code|phrase)\\b',
    '(?:^|[_\\-.#\\s])pwd(?:$|[_\\-.\\s])',
    '(?:^|[_\\-.#\\s])pin(?:$|[_\\-.\\s\\[])',
    '\\bpin[-_ ]?code\\b',
    // OTP / MFA / 2FA / verification / recovery codes
    '\\botp\\b',
    '\\btotp\\b',
    '\\bmfa\\b',
    '\\b2fa\\b',
    'one[-_ ]?time[-_ ]?(?:code|pass(?:word|code)?)',
    '(?:verification|security|auth(?:entication)?|sms|recovery|backup|two[-_ ]?factor)[-_ ]?code',
    '\\bpasskey\\b',
    // Payment cards & banking
    '\\bcv[vc]\\d?\\b',
    '\\bcsc\\b',
    '(?:credit|debit|payment)?[-_ ]?card[-_ ]?(?:num(?:ber)?|no|code|sec(?:urity)?)',
    '\\bcc[-_ ]?(?:num(?:ber)?|csc|cvv|cvc|exp(?:iry|iration)?)\\b',
    '\\b(?:cardholder|pan|iban|routing[-_ ]?number|bank[-_ ]?account|account[-_ ]?number)\\b',
    // Government IDs
    '\\bssn\\b',
    'social[-_ ]?security',
    '\\bsin\\b',
    'social[-_ ]?insurance',
    '\\btax[-_ ]?id\\b',
    '\\bpassport[-_ ]?(?:num(?:ber)?|no)\\b',
    // Tokens / API keys / secrets / auth headers
    'api[-_ ]?key',
    'access[-_ ]?token',
    'refresh[-_ ]?token',
    'auth(?:orization)?[-_ ]?(?:token|key|secret|header|code)',
    '\\bbearer\\b',
    '\\b(?:id|session|csrf|xsrf|oauth)[-_ ]?token\\b',
    '\\btoken\\b',
    '\\bsecret\\b',
    'private[-_ ]?key',
    'client[-_ ]?secret',
    '\\bcredential\\b',
  ].join('|'),
  'i',
);

const SENSITIVE_QUERY_PARAM_RE =
  /^(?:token|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey|key|secret|client[_-]?secret|password|passwd|pwd|passcode|otp|totp|code|auth|authorization|session|session[_-]?id|sig|signature|jwt|bearer|ssn|sin|cvv|cvc|card|pin)$/i;

const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/i;
const STRIPE_KEY_RE = /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/;
const AWS_TEMP_KEY_RE = /\b(?:ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/;
const SSN_RE = /^\s*\d{3}[-\s]\d{2}[-\s]\d{4}\s*$/;
const SIN_RE = /^\s*\d{3}[-\s]\d{3}[-\s]\d{3}\s*$/;
const FORMATTED_CARD_RE = /^\s*(?:\d{4}[-\s]){3}\d{3,4}\s*$/;
const AMEX_CARD_RE = /^\s*3[47]\d{2}[-\s]?\d{6}[-\s]?\d{5}\s*$/;

/** Luhn check for 13-19 digit payment card PAN candidates. Pure. */
function passesLuhn(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19 || !/^\d+$/.test(digits)) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = digits.charCodeAt(i) - 48;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

/** True when a raw value matches a credential, card, SSN/SIN, JWT, or provider token shape. */
export function valueLooksLikeSecret(raw: string): boolean {
  const val = raw.trim();
  if (!val) return false;
  if (JWT_RE.test(val) || BEARER_RE.test(val) || STRIPE_KEY_RE.test(val) || AWS_TEMP_KEY_RE.test(val)) {
    return true;
  }
  if (SSN_RE.test(val) || SIN_RE.test(val) || FORMATTED_CARD_RE.test(val) || AMEX_CARD_RE.test(val)) {
    return true;
  }
  // Contiguous or spaced/dashed payment card digits (13-19 digits passing Luhn)
  if (/^[\d\s-]+$/.test(val)) {
    const digits = val.replace(/[\s-]/g, '');
    if (digits.length >= 13 && digits.length <= 19 && passesLuhn(digits)) {
      return true;
    }
  }
  for (const p of SECRET_PATTERNS) {
    if (p.re.test(val)) return true;
  }
  try {
    if (redactSecrets(val).hits.length > 0) return true;
  } catch {
    // fail-closed only on matched shapes above
  }
  return false;
}

/** True when a fill/select step targets a secret or credential input. */
export function isSecretStep(step: BrowserDemoStep): boolean {
  if (step.isSecret === true) return true;
  if (typeof step.fieldType === 'string' && SECRET_FIELD_TYPE_RE.test(step.fieldType.trim())) {
    return true;
  }
  const selector = typeof step.selector === 'string' ? step.selector : '';
  const label = typeof step.label === 'string' ? step.label : '';
  // Explicit input[type="password"] or type='password' in CSS selector
  if (/type\s*=\s*['"]?password['"]?/i.test(selector)) return true;
  if (SECRET_HINT_RE.test(selector) || SECRET_HINT_RE.test(label)) return true;
  if (typeof step.value === 'string' && step.value.trim() && valueLooksLikeSecret(step.value)) {
    return true;
  }
  return false;
}

// ── Stop-at-Confirm guardrail detection ──────────────────────────────────────

const STOP_AT_CONFIRM_RE = new RegExp(
  [
    // Checkout / payment / purchase / billing
    '\\bcheck[-_ ]?out\\b',
    '\\bpay(?:\\s+now|\\s+bill|\\s+invoice|\\s+order)?\\b',
    '\\bpayment\\b',
    '\\bplace\\s+order\\b',
    '\\bcomplete\\s+(?:order|purchase|payment|booking|transfer)\\b',
    '\\bpurchase\\b',
    '\\bbuy\\s+now\\b',
    '\\bcharge\\b',
    '\\b(?:wire|send|transfer)\\s+(?:money|funds|payment)\\b',
    '\\bauthorize\\s+payment\\b',
    // Submit / confirm / approve / send / publish / deploy / finalize
    '\\bsubmit\\b',
    '\\bconfirm\\b',
    '\\bapprove\\b',
    '\\bfinalize\\b',
    '\\bpublish\\b',
    '\\bdeploy\\b',
    '\\bbook\\s+now\\b',
    '\\bsend\\s+(?:email|message|reply|invoice|request|invite)\\b',
    '^\\s*send\\s*$',
    // Destructive / delete / remove / cancel / revoke
    '\\bdelete\\b',
    '\\bdestroy\\b',
    '\\bremove\\s+(?:account|card|payment|member|user|project|all)\\b',
    '\\bcancel\\s+(?:order|subscription|plan|membership|booking|reservation|account)\\b',
    '\\bclose\\s+account\\b',
    '\\brevoke\\b',
    '\\bdeactivate\\b',
    '\\bterminate\\b',
    '\\bpurge\\b',
    '\\bwipe\\b',
  ].join('|'),
  'i',
);

/** True when a click step triggers a checkout/pay/submit/confirm/delete action. */
export function isStopAtConfirmStep(step: BrowserDemoStep): boolean {
  if (step.type !== 'click') return false;
  const label = typeof step.label === 'string' ? step.label.trim() : '';
  const selector = typeof step.selector === 'string' ? step.selector.trim() : '';
  if (label && STOP_AT_CONFIRM_RE.test(label)) return true;
  if (selector && STOP_AT_CONFIRM_RE.test(selector)) return true;
  return false;
}

// ── URL validation & credential scrubbing ────────────────────────────────────

function parseAndScrubUrl(
  rawUrl: string,
  fallbackHost: string,
  scrubbedRawValues: Set<string>,
): { safeUrl: string; host: string; scrubbedCount: number } {
  const trimmed = cleanInline(rawUrl, DEMO_COMPILER_LIMITS.maxUrlLen);
  if (!trimmed) {
    throw new DemoCompileError('URL must be a non-empty http(s) address');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new DemoCompileError('URL must be a valid http(s) address');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DemoCompileError('Only http(s) URLs are supported in browser demos');
  }
  const host = parsed.hostname.toLowerCase();
  if (!host) {
    throw new DemoCompileError('URL must include a hostname');
  }

  let scrubbedCount = 0;
  if (parsed.username || parsed.password) {
    if (parsed.username.length >= 4) scrubbedRawValues.add(decodeURIComponentSafe(parsed.username));
    if (parsed.password.length >= 4) scrubbedRawValues.add(decodeURIComponentSafe(parsed.password));
    parsed.username = '';
    parsed.password = '';
    scrubbedCount += 1;
  }

  const refHost = host || fallbackHost;
  const placeholder = `{{saved_login:${refHost}}}`;
  const scrubbedParams: string[] = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    if (SENSITIVE_QUERY_PARAM_RE.test(k) || valueLooksLikeSecret(v)) {
      if (v.length >= 4) scrubbedRawValues.add(v);
      scrubbedParams.push(`${encodeURIComponent(k)}=${placeholder}`);
      scrubbedCount += 1;
    } else {
      scrubbedParams.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
    }
  }

  // Also check hash fragment for embedded access_token / secret fragments (OAuth implicit flows)
  let safeHash = parsed.hash;
  if (safeHash && (SECRET_HINT_RE.test(safeHash) || valueLooksLikeSecret(safeHash))) {
    if (safeHash.length >= 5) scrubbedRawValues.add(safeHash.slice(1));
    safeHash = '';
    scrubbedCount += 1;
  }

  const queryPart = scrubbedParams.length > 0 ? `?${scrubbedParams.join('&')}` : '';
  const safeUrl = `${parsed.origin}${parsed.pathname}${queryPart}${safeHash}`;
  return { safeUrl, host, scrubbedCount };
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// ── Slug & saved-login reference helpers ─────────────────────────────────────

export function slugifyDemoName(name: string): string {
  const base = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/, '');
  return base && /^[a-z0-9]/.test(base) ? base : 'browser-demo';
}

export function savedLoginPlaceholder(host: string): string {
  const safeHost = host.toLowerCase().replace(/[^a-z0-9.-]/g, '') || 'site';
  return `{{saved_login:${safeHost}}}`;
}

function scrubRemainingSecrets(text: string, rawValues: Set<string>, fallbackPlaceholder: string): string {
  let out = text;
  const sorted = [...rawValues]
    .filter((v) => v.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    if (out.includes(secret)) {
      out = out.replace(new RegExp(escapeRegExp(secret), 'g'), fallbackPlaceholder);
    }
  }
  // Catch any standalone secret shapes (JWT, Stripe, Bearer, SSN, card PAN)
  out = out
    .replace(new RegExp(JWT_RE.source, 'g'), fallbackPlaceholder)
    .replace(new RegExp(STRIPE_KEY_RE.source, 'g'), fallbackPlaceholder)
    .replace(new RegExp(AWS_TEMP_KEY_RE.source, 'g'), fallbackPlaceholder)
    .replace(new RegExp(BEARER_RE.source, 'gi'), `Bearer ${fallbackPlaceholder}`);

  // Run shared secret-scan redactor as final pass
  try {
    const redacted = redactSecrets(out);
    if (redacted.hits.length > 0) {
      out = redacted.text.replace(/\[REDACTED:[^\]]+\]/g, fallbackPlaceholder);
    }
  } catch {
    // Keep already-scrubbed output
  }
  return out;
}

// ── Main compiler ────────────────────────────────────────────────────────────

/**
 * Compile a recorded sidebar browser interaction sequence into a scrubbed,
 * stop-at-confirm `SKILL.md` artifact. Pure and fail-closed.
 */
export function compileBrowserDemoToSkill(input: CompileBrowserDemoInput): CompiledBrowserDemoSkill {
  if (!input || typeof input !== 'object') {
    throw new DemoCompileError('Demo input is required');
  }

  const rawTitle = cleanInline(input.name, DEMO_COMPILER_LIMITS.maxNameLen);
  if (!rawTitle) {
    throw new DemoCompileError('Demo name is required');
  }

  if (!Array.isArray(input.steps) || input.steps.length === 0) {
    throw new DemoCompileError('At least one recorded step is required');
  }
  if (input.steps.length > DEMO_COMPILER_LIMITS.maxSteps) {
    throw new DemoCompileError(`Demo exceeds maximum of ${DEMO_COMPILER_LIMITS.maxSteps} steps`);
  }

  const scrubbedRawValues = new Set<string>();
  const startParsed = parseAndScrubUrl(input.startUrl, '', scrubbedRawValues);
  const domain = startParsed.host;
  let currentHost = domain;
  let scrubbedFieldsCount = startParsed.scrubbedCount;
  let stopAtConfirmCount = 0;

  const renderedSteps: string[] = [];

  for (let i = 0; i < input.steps.length; i++) {
    const step = input.steps[i];
    if (!step || typeof step !== 'object' || !VALID_STEP_TYPES.has(step.type)) {
      throw new DemoCompileError(`Step ${i + 1} has an unsupported interaction type`);
    }

    const stepNum = i + 1;
    const label = cleanInline(step.label, DEMO_COMPILER_LIMITS.maxLabelLen);
    const selector = cleanInline(step.selector, DEMO_COMPILER_LIMITS.maxSelectorLen);
    const targetDesc = label && selector
      ? `**${label}** (\`${escapeMarkdownInlineCode(selector)}\`)`
      : label
        ? `**${label}**`
        : selector
          ? `\`${escapeMarkdownInlineCode(selector)}\``
          : 'the target element';

    switch (step.type) {
      case 'navigate': {
        const navUrl = typeof step.url === 'string' && step.url.trim() ? step.url : startParsed.safeUrl;
        const navParsed = parseAndScrubUrl(navUrl, currentHost, scrubbedRawValues);
        currentHost = navParsed.host;
        scrubbedFieldsCount += navParsed.scrubbedCount;
        renderedSteps.push(`${stepNum}. Navigate to \`${escapeMarkdownInlineCode(navParsed.safeUrl)}\``);
        break;
      }

      case 'click': {
        const stop = isStopAtConfirmStep(step);
        if (stop) {
          stopAtConfirmCount += 1;
          renderedSteps.push(`${stepNum}. Click ${targetDesc} — ${STOP_AT_CONFIRM_MARKER}`);
        } else {
          renderedSteps.push(`${stepNum}. Click ${targetDesc}`);
        }
        break;
      }

      case 'fill': {
        const secret = isSecretStep(step);
        if (secret) {
          scrubbedFieldsCount += 1;
          if (typeof step.value === 'string' && step.value.trim().length >= 4) {
            scrubbedRawValues.add(step.value.trim());
          }
          const placeholder = savedLoginPlaceholder(currentHost);
          renderedSteps.push(
            `${stepNum}. Fill ${targetDesc} with \`${placeholder}\` _(credential scrubbed — resolve via Saved Logins at runtime)_`,
          );
        } else {
          const safeVal = cleanInline(step.value, DEMO_COMPILER_LIMITS.maxValueLen);
          renderedSteps.push(
            safeVal
              ? `${stepNum}. Fill ${targetDesc} with \`${escapeMarkdownInlineCode(safeVal)}\``
              : `${stepNum}. Fill ${targetDesc}`,
          );
        }
        break;
      }

      case 'select': {
        const secret = isSecretStep(step);
        if (secret) {
          scrubbedFieldsCount += 1;
          if (typeof step.value === 'string' && step.value.trim().length >= 4) {
            scrubbedRawValues.add(step.value.trim());
          }
          const placeholder = savedLoginPlaceholder(currentHost);
          renderedSteps.push(
            `${stepNum}. Select \`${placeholder}\` in ${targetDesc} _(sensitive value scrubbed)_`,
          );
        } else {
          const safeVal = cleanInline(step.value, DEMO_COMPILER_LIMITS.maxValueLen);
          renderedSteps.push(
            safeVal
              ? `${stepNum}. Select \`${escapeMarkdownInlineCode(safeVal)}\` in ${targetDesc}`
              : `${stepNum}. Select an option in ${targetDesc}`,
          );
        }
        break;
      }

      case 'wait': {
        const waitDesc = label
          ? `Wait for **${label}**`
          : selector
            ? `Wait for \`${escapeMarkdownInlineCode(selector)}\``
            : 'Wait for page update';
        renderedSteps.push(`${stepNum}. ${waitDesc}`);
        break;
      }
    }
  }

  const defaultPlaceholder = savedLoginPlaceholder(domain);
  const title = scrubRemainingSecrets(rawTitle, scrubbedRawValues, defaultPlaceholder);
  const slug = slugifyDemoName(title);

  const rawDescription = cleanInline(input.description, DEMO_COMPILER_LIMITS.maxDescriptionLen)
    || `Replay the recorded "${title}" browser workflow on ${domain}.`;
  const description = scrubRemainingSecrets(rawDescription, scrubbedRawValues, defaultPlaceholder);
  const whenToUse = `When the user asks to run "${title}" on ${domain}.`;

  const guardrailLines = [
    `- Never store plaintext passwords, OTP codes, payment cards, or tokens in this skill; resolve every \`{{saved_login:<host>}}\` placeholder through Digby Saved Logins at runtime.`,
    `- Pause and request explicit user approval before executing any step marked \`${STOP_AT_CONFIRM_MARKER}\`.`,
  ];

  const rawMarkdown = [
    '---',
    `name: ${slug}`,
    `description: "${escapeYamlDoubleQuoted(description)}"`,
    `when_to_use: "${escapeYamlDoubleQuoted(whenToUse)}"`,
    '---',
    '',
    `# ${title}`,
    '',
    `- **Start URL:** \`${escapeMarkdownInlineCode(startParsed.safeUrl)}\``,
    `- **Site:** \`${domain}\``,
    '',
    '## Recorded steps',
    '',
    ...renderedSteps,
    '',
    '## Safety guardrails',
    '',
    ...guardrailLines,
    '',
  ].join('\n');

  const skillMarkdown = scrubRemainingSecrets(rawMarkdown, scrubbedRawValues, defaultPlaceholder);

  if (utf8Bytes(skillMarkdown) > SKILL_LIMITS.fileMaxBytes) {
    throw new DemoCompileError('Compiled SKILL.md exceeds the 64 KB skill size limit');
  }

  const suggestedPrompt = stopAtConfirmCount > 0
    ? `Run the "${title}" workflow on ${domain} using the ${slug} skill, pausing for my approval before any confirm or submit action.`
    : `Run the "${title}" workflow on ${domain} using the ${slug} skill.`;

  return {
    slug,
    title,
    skillMarkdown,
    scrubbedFieldsCount,
    stopAtConfirmCount,
    suggestedPrompt,
    domain,
  };
}
