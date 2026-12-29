/**
 * AGT-4 — the `request_credentials` tool: sign in at a login wall without the
 * model (or the transcript, or the logs) ever seeing the values.
 *
 * The model names the fields on the page that is open now (kind + CSS
 * selector). Then:
 *
 *   1. SAVED LOGIN? When the user saved a login for this page's origin, the
 *      owner's SUP-1 approval rules decide first (savedLoginReuseDecision,
 *      category `saved_logins`): Allow signs in without a card, Hand off never
 *      uses the saved login (the person signs in through the takeover), Ask
 *      always shows the card. With no rule the run asks — a confirm card
 *      through pending-confirmations (saved-login-consent.ts): Allow once /
 *      Always for this site / Don't use — unless a person's turn is behind the
 *      run and they chose "Always for this site". Allowed → the saved values
 *      are typed. "Don't use" → nothing from the saved login is typed; the
 *      private form below is offered instead.
 *   2. PRIVATE FORM: the run mints a one-time token bound to this run and user
 *      (run-control.ts) and emits a `credential_request` frame; the chat renders
 *      a form. The user's browser posts the values to the backend, which
 *      encrypts them into this run's inbox; the run decrypts them, types them
 *      into the named fields through the driver, and forgets them when it ends.
 *   3. SAVE: only when the user ticked "Save this login", the chat is not a
 *      ghost chat (checked when the form is offered AND again before writing),
 *      and the fill succeeded. Encrypted at rest (saved-logins.service.ts).
 *
 * What the model gets back is one line: "Credentials entered for example.com."
 * (or why not). Every string that leaves the run afterwards — tool results,
 * SSE previews, the final answer, log lines — passes through the run's
 * known-value scrubber (credential-scrub.ts), so a page echoing a username
 * does not leak it either.
 *
 * Only drivers that report credentialFillCapable() get this tool — today the
 * hosted browser Digby runs itself.
 */

import { randomBytes } from 'crypto';
import logger from '../../../utils/logger';
import { BrowserAction, BrowserDriver } from './types';
import {
  CREDENTIAL_FIELD_KINDS,
  CredentialFieldKind,
  dropCredentialRequest,
  mintCredentialRequest,
  takeRunControl,
} from './run-control';
import { scrubCredentialText } from './credential-scrub';
import { canonicalOrigin, originHost } from './saved-logins.service';
import { reduceErrorText, reduceObsUrl, reduceObsUrls } from './report-guard';

export const REQUEST_CREDENTIALS_TOOL = {
  type: 'function',
  function: {
    name: 'request_credentials',
    description:
      'Ask the user to sign in on the page that is open NOW (a login wall, or a one-time-code step). Use it instead of ask_user ' +
      'for any sign-in. The user fills a private form in the chat; you never see what they type — the browser types it into ' +
      'the fields you name. Give the CSS selector of each field on the CURRENT page (read it first), and the sign-in button ' +
      'to click after filling. If the user saved a login for this site they are asked to confirm reusing it. Afterwards read ' +
      'the page to check whether the sign-in worked. Never ask the user to paste a password in the chat.',
    parameters: {
      type: 'object',
      properties: {
        fields: {
          type: 'array',
          description: 'The inputs to fill, in order.',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['username', 'email', 'password', 'otp'] },
              selector: { type: 'string', description: 'CSS selector of the input on the current page.' },
            },
            required: ['kind', 'selector'],
          },
        },
        submit_selector: { type: 'string', description: 'CSS selector of the sign-in / continue button to click after filling (optional).' },
        reasoning: { type: 'string' },
      },
      required: ['fields'],
    },
  },
};

export interface CredentialRunContext {
  runId: string;
  userId: string;
  chatId: string | null;
  driver: Pick<BrowserDriver, 'isAvailable' | 'close' | 'credentialFillCapable'> & {
    readonly kind: 'cloud' | 'local' | 'hosted' | 'desktop';
    execute(action: BrowserAction): Promise<Omit<import('./types').BrowserObservation, 'driver'> & { driver: 'cloud' | 'local' | 'hosted' | 'desktop' }>;
  };
  driverKind: 'cloud' | 'local' | 'hosted' | 'desktop';
  /** Optional tab pinning so multi-tab pages never drift mid-fill. */
  pinnedTabId?: string;
  pinnedTabIndex?: number;
  sendEvent: (type: string, data: any) => void;
  /** The run's known-value scrub set — every value typed this run is added. */
  knownValues: Set<string>;
  /** The last page URL the loop observed. */
  currentUrl: () => string | undefined;
  /** Write the run record (the HTTP endpoints check it) before any frame. */
  ensureRegistered: () => Promise<void>;
  /** Milliseconds spent waiting on the user — the loop extends its deadline by them. */
  onUserWait: (ms: number) => void;
  /** Emit a fresh live-view frame after the fill. */
  emitLiveFrame: (url?: string) => Promise<void>;
  /**
   * SUP-1: no real person's turn is behind this run (a schedule, a hook, an
   * agent wake). A saved login is then used without its card only when an
   * Allow rule says so; "Always for this site" does not reach such a run.
   */
  unattended?: boolean;
  /**
   * SUP-1 hand-off: offer the in-app takeover so the person signs in
   * themselves, and wait for it (null = nobody took over in time). Absent
   * when this browser cannot be taken over.
   */
  offerSignInTakeover?: () => Promise<{ note: string; url?: string } | null>;
  /** Test seams. */
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
  confirmTimeoutMs?: number;
}

export interface CredentialFieldSpec {
  kind: CredentialFieldKind;
  selector: string;
  /** True when the caller omitted `selector` and wants in-page login classification. */
  autoDetect?: boolean;
}

export type CredentialValues = Partial<Record<CredentialFieldKind, string>>;

const MAX_SELECTOR = 300;
const CREDENTIAL_CAPABLE_KINDS: ReadonlySet<string> = new Set(['hosted', 'desktop', 'local']);

/**
 * True when a browser driver supports model-blind vault credential fills:
 * `hosted`, `desktop`, and `local` (Playwright) drivers qualify; third-party
 * `cloud` scraping proxies do not.
 */
export function credentialFillCapable(
  driver:
    | { readonly kind: string; credentialFillCapable?: () => boolean }
    | 'cloud'
    | 'local'
    | 'hosted'
    | 'desktop'
    | null
    | undefined,
): boolean {
  if (!driver) return false;
  if (typeof driver === 'string') return CREDENTIAL_CAPABLE_KINDS.has(driver);
  if (typeof driver.credentialFillCapable === 'function') return driver.credentialFillCapable() === true;
  return CREDENTIAL_CAPABLE_KINDS.has(driver.kind);
}

// ── In-Page Login / OTP Control Classifier (null-prototype JS + per-op nonce) ─

export const VAULT_SLOT_ATTR_PREFIX = 'data-digby-vault-slot';

export interface InPageControlDescriptor {
  index: number;
  type: string;
  name: string;
  label: string;
  autocomplete: string;
  formIndex: number | null;
  maxLength: number | null;
}

export type LoginAutofillToken = 'username' | 'email' | 'tel' | 'current-password' | 'one-time-code';

export interface ClassifiedLoginControl {
  control: InPageControlDescriptor;
  token: LoginAutofillToken;
  score: number;
}

export interface PlannedVaultFill {
  index: number;
  token: LoginAutofillToken;
  value: string;
  kind?: CredentialFieldKind;
}

const EXCLUDED_PASSWORD_AUTOCOMPLETE = new Set(['new-password', 'one-time-code']);
const RE_EXCLUDED_PASSWORD_LABEL = /\b(?:new|confirm|create|repeat|retype)\s*password\b/;
const RE_EMAIL_LABEL = /\b(?:e[\s-]?mail|email address)\b/;
const RE_TEL_LABEL = /\b(?:phone|telephone|mobile)\b/;
const RE_USERNAME_LABEL = /\b(?:user\s*name|username|login|account|member|handle)\b/;
const RE_OTP_LABEL = /\b(?:one[\s-]?time|verification|security|auth(?:entication|enticator)?|2fa|two[\s-]?factor|mfa|totp|otp|passcode|sms)\b.*\b(?:code|pin|token)\b|\b(?:otp|totp|2fa|mfa|verification\s*code|passcode)\b/;

function normalizeControlText(raw: string): string {
  return String(raw || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Mint a fresh per-operation nonce (16 hex chars) so concurrent fills never collide on DOM stamps. */
export function mintVaultOpNonce(): string {
  return randomBytes(8).toString('hex');
}

/** Classify visible DOM input descriptors into login & OTP autofill targets. Pure. */
export function classifyLoginControls(controls: readonly InPageControlDescriptor[]): ClassifiedLoginControl[] {
  const out: ClassifiedLoginControl[] = [];
  for (const c of controls) {
    const tokens = String(c.autocomplete || '').toLowerCase().split(/\s+/).filter(Boolean);
    const searchable = normalizeControlText(`${c.name} ${c.label}`);
    const type = String(c.type || '').toLowerCase();

    if (tokens.includes('one-time-code')) {
      out.push({ control: c, token: 'one-time-code', score: 100 });
      continue;
    }

    const declaredLogin = (['username', 'email', 'tel', 'current-password'] as const).find((t) => tokens.includes(t));
    if (declaredLogin && !tokens.includes('new-password')) {
      out.push({ control: c, token: declaredLogin, score: 100 });
      continue;
    }

    if (tokens.some((t) => EXCLUDED_PASSWORD_AUTOCOMPLETE.has(t))) continue;

    if (type === 'password') {
      if (!RE_EXCLUDED_PASSWORD_LABEL.test(searchable)) {
        out.push({ control: c, token: 'current-password', score: 90 });
      }
      continue;
    }

    if (RE_OTP_LABEL.test(searchable) && (type === '' || type === 'text' || type === 'tel' || type === 'number')) {
      out.push({ control: c, token: 'one-time-code', score: 75 });
      continue;
    }

    if (type === 'email') {
      out.push({ control: c, token: 'email', score: 85 });
      continue;
    }
    if (type === 'tel') {
      out.push({ control: c, token: 'tel', score: 85 });
      continue;
    }
    if (RE_EMAIL_LABEL.test(searchable)) {
      out.push({ control: c, token: 'email', score: 75 });
      continue;
    }
    if (RE_TEL_LABEL.test(searchable)) {
      out.push({ control: c, token: 'tel', score: 75 });
      continue;
    }
    if (RE_USERNAME_LABEL.test(searchable)) {
      out.push({ control: c, token: 'username', score: 70 });
    }
  }
  return out;
}

/**
 * Plan fills for requested credential fields from classified in-page controls.
 * Supports single-box OTP inputs as well as N-box single-digit (`maxLength === 1`)
 * adjacent OTP inputs inside the same form. Pure.
 */
export function selectClassifiedFills(
  classified: readonly ClassifiedLoginControl[],
  fields: readonly CredentialFieldSpec[],
  values: CredentialValues,
): PlannedVaultFill[] {
  const fills: PlannedVaultFill[] = [];
  const pickBest = (tokens: readonly LoginAutofillToken[]): ClassifiedLoginControl | undefined => {
    const cands = classified.filter((c) => tokens.includes(c.token));
    if (!cands.length) return undefined;
    return cands.sort((a, b) => b.score - a.score || a.control.index - b.control.index)[0];
  };

  for (const f of fields) {
    const val = valueForField(f.kind, values);
    if (!val) continue;
    if (f.kind === 'password') {
      const best = pickBest(['current-password']);
      if (best) fills.push({ index: best.control.index, token: 'current-password', value: val, kind: 'password' });
    } else if (f.kind === 'email') {
      const best = pickBest(['email', 'username']);
      if (best) fills.push({ index: best.control.index, token: best.token, value: val, kind: 'email' });
    } else if (f.kind === 'username') {
      const best = pickBest(['username', 'email', 'tel']);
      if (best) fills.push({ index: best.control.index, token: best.token, value: val, kind: 'username' });
    } else if (f.kind === 'otp') {
      const otpControls = classified.filter((c) => c.token === 'one-time-code');
      if (!otpControls.length) continue;
      // Detect N-box per-digit OTP widget: exact length match, maxlength=1, same form, adjacent DOM indices.
      const boxes = otpControls
        .filter((c) => c.control.maxLength === 1)
        .sort((a, b) => a.control.index - b.control.index);
      const sameForm = boxes.length === val.length && new Set(boxes.map((b) => b.control.formIndex)).size === 1;
      const adjacent = sameForm && boxes.every((b, i) => i === 0 || b.control.index - boxes[i - 1].control.index === 1);
      if (adjacent) {
        boxes.forEach((b, i) => {
          fills.push({ index: b.control.index, token: 'one-time-code', value: val[i], kind: 'otp' });
        });
      } else {
        const best = [...otpControls].sort((a, b) => b.score - a.score || a.control.index - b.control.index)[0];
        fills.push({ index: best.control.index, token: 'one-time-code', value: val, kind: 'otp' });
      }
    }
  }
  return fills;
}

/**
 * Build a strict-mode, null-prototype in-page JS script that pierces open
 * shadow roots, stamps visible candidate inputs with a per-op nonce attribute
 * (`data-digby-vault-slot-<nonce>`), and returns normalized descriptors for
 * email/username, password, and OTP classification.
 *
 * Always pair with `buildUnstampScript(nonce)` in a `finally` block so stamps
 * never linger on the page after the fill finishes or aborts.
 */
export function buildInPageLoginClassifierScript(nonce: string = mintVaultOpNonce()): string {
  const safeNonce = JSON.stringify(String(nonce));
  const attrPrefix = JSON.stringify(`${VAULT_SLOT_ATTR_PREFIX}-`);
  return `(() => {
  "use strict";
  const nonce = ${safeNonce};
  const slot = ${attrPrefix} + nonce;
  const elements = [];
  const forms = [];
  (function walk(root) {
    for (const e of root.querySelectorAll("*")) {
      if (e.tagName === "INPUT") elements.push(e);
      else if (e.tagName === "FORM") forms.push(e);
      if (e.shadowRoot) walk(e.shadowRoot);
    }
  })(document);
  elements.forEach((el, idx) => el.setAttribute(slot, String(idx)));
  const controls = [];
  for (let index = 0; index < elements.length; index++) {
    const el = elements[index];
    if (el.disabled || el.readOnly) continue;
    const t = String(el.type || "").toLowerCase();
    if (["hidden", "submit", "button", "reset", "file", "image", "checkbox", "radio"].includes(t)) continue;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || el.getClientRects().length === 0) continue;
    const labels = el.labels ? Array.from(el.labels, (l) => l.textContent || "") : [];
    const ariaIds = (el.getAttribute("aria-labelledby") || "").split(/\\s+/).filter(Boolean);
    const ariaText = ariaIds.map((id) => {
      const rootNode = el.getRootNode();
      const hit = (rootNode && rootNode.getElementById ? rootNode.getElementById(id) : null) || document.getElementById(id);
      return hit ? (hit.textContent || "") : "";
    }).join(" ");
    const formIdx = el.form ? forms.indexOf(el.form) : -1;
    controls.push({
      __proto__: null,
      index,
      type: t,
      name: [el.name || "", el.id || ""].join(" ").trim(),
      label: [...labels, el.getAttribute("aria-label") || "", ariaText, el.getAttribute("placeholder") || "", el.getAttribute("title") || ""].join(" ").trim(),
      autocomplete: el.getAttribute("autocomplete") || "",
      formIndex: formIdx >= 0 ? formIdx : null,
      maxLength: el.maxLength > 0 ? el.maxLength : null,
    });
  }
  return { __proto__: null, origin: window.location.origin, nonce, controls };
})()`;
}

/** Build a strict-mode null-prototype JS script that removes ONLY `nonce`'s vault stamps. */
export function buildUnstampScript(nonce: string): string {
  const slot = JSON.stringify(`${VAULT_SLOT_ATTR_PREFIX}-${nonce}`);
  return `(() => {
  "use strict";
  const slot = ${slot};
  const roots = [];
  (function walk(root) {
    roots.push(root);
    for (const e of root.querySelectorAll("*")) if (e.shadowRoot) walk(e.shadowRoot);
  })(document);
  let removed = 0;
  for (const r of roots) {
    for (const n of r.querySelectorAll("[" + slot + "]")) {
      n.removeAttribute(slot);
      removed += 1;
    }
  }
  return { __proto__: null, unstamped: true, removed };
})()`;
}

/** Build a strict-mode null-prototype JS script asserting `window.location.origin === expectedOrigin`. */
export function buildAtomicOriginCheckScript(expectedOrigin: string): string {
  const expected = JSON.stringify(expectedOrigin);
  return `(() => {
  "use strict";
  if (window.location.origin !== ${expected}) {
    return { __proto__: null, ok: false, refused: "origin_changed", found: window.location.origin };
  }
  return { __proto__: null, ok: true, origin: window.location.origin };
})()`;
}

/**
 * Build a strict-mode null-prototype JS fill script that synchronously re-asserts
 * `window.location.origin === expectedOrigin` BEFORE touching any DOM control,
 * writes via native `HTMLInputElement.prototype` value setter + `InputEvent(data)`,
 * and never echoes values back.
 */
export function buildAtomicFillScript(
  fills: readonly PlannedVaultFill[],
  expectedOrigin: string,
  nonce: string,
): string {
  const expected = JSON.stringify(expectedOrigin);
  const slot = JSON.stringify(`${VAULT_SLOT_ATTR_PREFIX}-${nonce}`);
  const payload = JSON.stringify(fills.map((f) => ({ index: f.index, token: f.token, value: f.value })));
  return `(() => {
  "use strict";
  if (window.location.origin !== ${expected}) {
    return { __proto__: null, refused: "origin_changed", found: window.location.origin };
  }
  const slot = ${slot};
  const fills = ${payload};
  const roots = [];
  (function walk(root) {
    roots.push(root);
    for (const e of root.querySelectorAll("*")) if (e.shadowRoot) walk(e.shadowRoot);
  })(document);
  const find = (sel) => roots.flatMap((r) => Array.from(r.querySelectorAll(sel)));
  const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  let filled = 0;
  for (const f of fills) {
    const el = find("[" + slot + '="' + f.index + '"]')[0];
    if (!el || (f.token === "current-password" && String(el.type || "").toLowerCase() !== "password")) continue;
    try {
      el.focus();
      if (desc && desc.set) desc.set.call(el, f.value);
      else el.value = f.value;
      el.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, data: f.value, inputType: "insertText" }));
      el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
      if (String(el.value).length > 0) filled += 1;
    } catch (_) { /* skip */ }
  }
  return { __proto__: null, filled };
})()`;
}

/**
 * Build a strict-mode null-prototype JS readback script verifying whether filled
 * values held after framework re-renders, returning counts ONLY (never values).
 */
export function buildFillReadbackScript(
  fills: readonly PlannedVaultFill[],
  expectedOrigin: string,
  nonce: string,
  opts: { unstamp?: boolean } = {},
): string {
  const expected = JSON.stringify(expectedOrigin);
  const slot = JSON.stringify(`${VAULT_SLOT_ATTR_PREFIX}-${nonce}`);
  const payload = JSON.stringify(fills.map((f) => ({ index: f.index, value: f.value })));
  const unstamp = opts.unstamp === true ? 'true' : 'false';
  return `(() => {
  "use strict";
  if (window.location.origin !== ${expected}) {
    return { __proto__: null, refused: "origin_changed", found: window.location.origin };
  }
  const slot = ${slot};
  const fills = ${payload};
  const roots = [];
  (function walk(root) {
    roots.push(root);
    for (const e of root.querySelectorAll("*")) if (e.shadowRoot) walk(e.shadowRoot);
  })(document);
  const find = (sel) => roots.flatMap((r) => Array.from(r.querySelectorAll(sel)));
  let landed = 0;
  let reverted = 0;
  const missing = [];
  for (const f of fills) {
    const el = find("[" + slot + '="' + f.index + '"]')[0];
    if (!el) { missing.push(f.index); continue; }
    if (String(el.value) === String(f.value)) landed += 1;
    else reverted += 1;
  }
  if (${unstamp}) {
    for (const n of find("[" + slot + "]")) n.removeAttribute(slot);
  }
  return { __proto__: null, landed, reverted, missing };
})()`;
}

/** Run an async operation bound to a vault nonce, always running `cleanup(nonce)` in `finally`. */
export async function withVaultNonceCleanup<T>(
  nonce: string,
  run: (nonce: string) => Promise<T>,
  cleanup: (unstampScript: string, nonce: string) => Promise<void>,
): Promise<T> {
  try {
    return await run(nonce);
  } finally {
    await cleanup(buildUnstampScript(nonce), nonce).catch(() => undefined);
  }
}

export interface FillReadbackSnapshot {
  refused?: 'origin_changed';
  found?: string;
  landed: number;
  reverted: number;
  missing: number[];
}

export interface PerKeyTypingFallbackDescriptor {
  strategy: 'clear_and_type_per_key';
  reason: 'value_reverted' | 'element_rerendered' | 'stability_timeout';
  clearFirst: true;
  interKeyDelayMs: number;
  targetIndices: number[];
}

export interface FillStabilityResult {
  stable: boolean;
  originChanged: boolean;
  reverted: number;
  missing: number[];
  attempts: number;
  fallback: PerKeyTypingFallbackDescriptor | null;
}

/**
 * Poll fill retention up to `pollTimeoutMs` (default 500ms), requiring values to
 * remain completely landed across `stableMs` (default 200ms) consecutive time.
 * If a controlled SPA input reverts the value or re-renders the node, returns a
 * structured `PerKeyTypingFallbackDescriptor` instructing the caller to clear
 * and re-type character-by-character.
 */
export async function verifyFillStability(opts: {
  expectedCount: number;
  targetIndices?: number[];
  probeOnce: () => Promise<FillReadbackSnapshot>;
  pollTimeoutMs?: number;
  stableMs?: number;
  pollIntervalMs?: number;
  nowMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<FillStabilityResult> {
  const pollTimeoutMs = opts.pollTimeoutMs ?? 500;
  const stableMs = opts.stableMs ?? 200;
  const pollIntervalMs = opts.pollIntervalMs ?? 50;
  const now = opts.nowMs ?? Date.now;
  const wait = opts.sleep ?? defaultSleep;
  const start = now();
  let stableSince: number | null = null;
  let attempts = 0;
  let last: FillReadbackSnapshot = { landed: 0, reverted: 0, missing: [] };

  for (;;) {
    attempts++;
    last = await opts.probeOnce();
    if (last.refused === 'origin_changed') {
      return { stable: false, originChanged: true, reverted: last.reverted, missing: last.missing, attempts, fallback: null };
    }
    const cleanNow = last.landed >= opts.expectedCount && last.reverted === 0 && last.missing.length === 0;
    const t = now();
    if (cleanNow) {
      if (stableSince === null) stableSince = t;
      if (t - stableSince >= stableMs) {
        return { stable: true, originChanged: false, reverted: 0, missing: [], attempts, fallback: null };
      }
    } else {
      stableSince = null;
    }
    if (t - start >= pollTimeoutMs) break;
    await wait(Math.min(pollIntervalMs, Math.max(1, pollTimeoutMs - (t - start))));
  }

  const reason: PerKeyTypingFallbackDescriptor['reason'] =
    last.reverted > 0 ? 'value_reverted' : last.missing.length > 0 ? 'element_rerendered' : 'stability_timeout';
  return {
    stable: false,
    originChanged: false,
    reverted: last.reverted,
    missing: last.missing,
    attempts,
    fallback: {
      strategy: 'clear_and_type_per_key',
      reason,
      clearFirst: true,
      interKeyDelayMs: 25,
      targetIndices: opts.targetIndices ?? [],
    },
  };
}

/** Validate the model's arguments. Selector is optional (auto-detect when omitted). Pure. */
export function parseCredentialArgs(args: any): { fields: CredentialFieldSpec[]; submitSelector?: string } | { error: string } {
  const raw = Array.isArray(args?.fields) ? args.fields : [];
  const fields: CredentialFieldSpec[] = [];
  const seen = new Set<string>();
  for (const f of raw) {
    const kind = String(f?.kind ?? '') as CredentialFieldKind;
    const hasSelectorProp = typeof f?.selector === 'string';
    const selector = hasSelectorProp ? f.selector.trim() : '';
    if (!CREDENTIAL_FIELD_KINDS.includes(kind)) return { error: `unknown field kind "${String(f?.kind ?? '').slice(0, 20)}" (use username, email, password or otp)` };
    if (selector.length > MAX_SELECTOR) return { error: `field "${kind}" selector is too long` };
    if (seen.has(kind)) continue;
    seen.add(kind);
    fields.push(selector ? { kind, selector } : { kind, selector: '', autoDetect: true });
  }
  if (!fields.length) return { error: 'name at least one field to fill (kind + optional selector)' };
  if (fields.length > 4) return { error: 'at most four fields per request' };
  const submit = typeof args?.submit_selector === 'string' ? args.submit_selector.trim() : '';
  if (submit.length > MAX_SELECTOR) return { error: 'submit_selector is too long' };
  return { fields, ...(submit ? { submitSelector: submit } : {}) };
}

/** Default fallback CSS selectors used when a driver has no JS eval seam and `selector` was omitted. */
const AUTO_FALLBACK_SELECTOR: Record<CredentialFieldKind, string> = {
  email: 'input[autocomplete="email"], input[type="email"], input[name*="email" i]',
  username: 'input[autocomplete="username"], input[name*="user" i], input[type="email"], input[type="text"]',
  password: 'input[autocomplete="current-password"], input[type="password"]',
  otp: 'input[autocomplete="one-time-code"], input[name*="otp" i], input[name*="code" i]',
};

/** The value a field takes (an email field accepts a saved username and vice versa). Pure. */
export function valueForField(kind: CredentialFieldKind, values: CredentialValues): string | undefined {
  if (kind === 'username') return values.username || values.email;
  if (kind === 'email') return values.email || values.username;
  return values[kind];
}

const FIELD_LABEL: Record<CredentialFieldKind, string> = {
  username: 'username', email: 'email address', password: 'password', otp: 'one-time code',
};

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Type the values into the page. The page must still be on `origin` — a
 * redirect between the request and the answer means nothing is typed.
 */
async function fillCredentials(
  ctx: CredentialRunContext,
  origin: string,
  fields: CredentialFieldSpec[],
  values: CredentialValues,
  submitSelector: string | undefined,
): Promise<{ ok: boolean; url?: string; message: string }> {
  const host = originHost(origin);
  const scrub = (s: string | undefined) => scrubCredentialText(reduceErrorText(s), ctx.knownValues);
  const tabPin = {
    ...(ctx.pinnedTabId ? { tabId: ctx.pinnedTabId } : {}),
    ...(typeof ctx.pinnedTabIndex === 'number' ? { tabIndex: ctx.pinnedTabIndex } : {}),
  };
  const here = reduceObsUrls(await ctx.driver.execute({ name: 'get_content', format: 'text', ...tabPin }));
  const hereOrigin = canonicalOrigin(here.url || ctx.currentUrl());
  if (hereOrigin !== origin) {
    return {
      ok: false,
      url: reduceObsUrl(here.url),
      message: `Nothing was typed: the page is no longer on ${host} (now ${hereOrigin ? originHost(hereOrigin) : 'an unknown page'}). Open the sign-in page again and call request_credentials again.`,
    };
  }
  let url = reduceObsUrl(here.url);
  for (const f of fields) {
    const text = valueForField(f.kind, values);
    if (!text) return { ok: false, url, message: `No ${FIELD_LABEL[f.kind]} was provided for ${host}, so nothing more was typed.` };
    const selector = f.selector || AUTO_FALLBACK_SELECTOR[f.kind];
    const action: BrowserAction = { name: 'type', selector, text, ...tabPin };
    const obs = reduceObsUrls(await ctx.driver.execute(action));
    if (!obs.ok) {
      return { ok: false, url: obs.url || url, message: `Could not enter the ${FIELD_LABEL[f.kind]} for ${host}: ${scrub(obs.error) || 'the field was not found'}.` };
    }
    const postOrigin = canonicalOrigin(obs.url);
    if (postOrigin && postOrigin !== origin) {
      return {
        ok: false,
        url: obs.url || url,
        message: `Stopped entering credentials for ${host}: the page navigated to ${originHost(postOrigin)} mid-fill.`,
      };
    }
    url = obs.url || url;
  }
  let submitted = false;
  if (submitSelector) {
    const obs = reduceObsUrls(await ctx.driver.execute({ name: 'click', selector: submitSelector, ...tabPin }));
    if (!obs.ok) {
      return { ok: true, url: obs.url || url, message: `Credentials entered for ${host}, but the sign-in button could not be clicked: ${scrub(obs.error) || 'not found'}.` };
    }
    submitted = true;
    url = obs.url || url;
  }
  return { ok: true, url: reduceObsUrl(url), message: `Credentials entered for ${host}${submitted ? ' and the sign-in button was clicked' : ''}.` };
}

function emitEntered(ctx: CredentialRunContext, origin: string, r: { ok: boolean; url?: string }): void {
  ctx.sendEvent('browser-observation', {
    action: 'credentials_entered',
    ok: r.ok,
    url: r.url ? scrubCredentialText(reduceObsUrl(r.url) ?? r.url, ctx.knownValues) : undefined,
    driver: ctx.driverKind,
    runId: ctx.runId,
    preview: r.ok ? `Entered your sign-in details for ${originHost(origin)}` : `Could not finish entering your sign-in details for ${originHost(origin)}`,
  });
}

function rememberValues(ctx: CredentialRunContext, values: CredentialValues): void {
  for (const v of Object.values(values)) if (typeof v === 'string' && v) ctx.knownValues.add(v);
}

/** The model-facing outcome line, with the page URL (scrubbed). */
function toolLine(ctx: CredentialRunContext, message: string, url?: string): string {
  return scrubCredentialText(`${message}${url ? `\nurl=${url}` : ''}\nRead the page to see whether you are signed in.`, ctx.knownValues);
}

export type SavedLoginReuse =
  | { mode: 'use'; why: 'rule' | 'standing' | 'unattended' }
  | { mode: 'ask'; triggeredBy?: string }
  | { mode: 'handoff'; triggeredBy?: string };

/**
 * SUP-1 — may this run sign in with the saved login, must it ask, or is the
 * sign-in handed to the person? The owner's approval rules come FIRST (category
 * `saved_logins`, built-in `ask`: a user rule, an admin floor, an agent rule, a
 * custom rule); only when none of them speaks does the per-site "Always for
 * this site" count, and then only on a person's turn. Never throws: an
 * unreadable rule store is the built-in decision, and hasStandingApproval
 * fails closed (ask). The resolver lets an Allow rule cover unattended runs
 * for this category only (allowOnMachineRuns); a kid account's rules never
 * apply, so it keeps today's behaviour.
 */
export async function savedLoginReuseDecision(
  input: { userId: string; chatId: string; savedLoginId: string; origin: string; unattended: boolean; allowUnattended?: boolean },
  hasStandingApproval: (userId: string, savedLoginId: string) => Promise<boolean>,
): Promise<SavedLoginReuse> {
  let ev: { decision: string; source: string; triggeredBy?: string } | null = null;
  try {
    const [{ evaluateActionRules }, { SAVED_LOGIN_REUSE_TOOL }] = await Promise.all([
      import('../action-rules/action-gate'),
      import('../action-rules/action-categories'),
    ]);
    ev = await evaluateActionRules(
      // Only "is a person's turn behind this run" is read on this path, so the
      // anchor is the moment of the decision, not the turn's own timestamp.
      { userId: input.userId, sessionId: input.chatId, ...(input.unattended ? { machineTriggered: true } : { userTurnAt: new Date() }) },
      SAVED_LOGIN_REUSE_TOOL,
      { origin: input.origin, host: originHost(input.origin) },
      'ask',
    );
  } catch {
    ev = null;
  }
  const why = ev?.triggeredBy ? { triggeredBy: ev.triggeredBy } : {};
  if (ev?.decision === 'handoff') return { mode: 'handoff', ...why };
  if (ev?.decision === 'allow') return { mode: 'use', why: 'rule' };
  if (ev && ev.source !== 'builtin') return { mode: 'ask', ...why };
  if (input.unattended && input.allowUnattended === true) return { mode: 'use', why: 'unattended' };
  if (!input.unattended && await hasStandingApproval(input.userId, input.savedLoginId).catch(() => false)) {
    return { mode: 'use', why: 'standing' };
  }
  return { mode: 'ask' };
}

/**
 * SUP-1 hand-off: the saved login is never typed; the person signs in
 * themselves. On a takeover-capable browser the run offers the takeover and
 * waits for it. Without one, null: the private form below is the way.
 */
async function handOffSignIn(ctx: CredentialRunContext, origin: string, triggeredBy: string | undefined): Promise<string | null> {
  const host = originHost(origin);
  logger.info(`browser agent: saved-login reuse for ${host} → handoff`);
  if (!ctx.offerSignInTakeover) {
    ctx.sendEvent('progress', { message: `Your approval rules hand sign-ins with a saved login to you. Sign in to ${host} with the private form in the chat.`, stage: 'browsing' });
    return null;
  }
  ctx.sendEvent('progress', { message: `Your approval rules hand sign-ins with a saved login to you. Take over the browser in the live view and sign in to ${host} yourself. Digby is waiting.`, stage: 'browsing' });
  const t = await ctx.offerSignInTakeover();
  if (t) return scrubCredentialText(t.note, ctx.knownValues);
  return `The user's approval rules hand sign-ins with a saved login to them${triggeredBy ? ` (${triggeredBy})` : ''}, and nobody took over the browser to sign in to ${host}, so nothing was typed. ` +
    'Do not call request_credentials again in this task; finish with what you can do without signing in, and say they can take over the browser and sign in themselves.';
}

/** Saved-login (and saved TOTP 2FA) path. Returns null when there is no saved login/TOTP to offer (or it was declined). */
async function trySavedLogin(
  ctx: CredentialRunContext,
  origin: string,
  fields: CredentialFieldSpec[],
  submitSelector: string | undefined,
): Promise<string | null> {
  const kinds = new Set(fields.map((f) => f.kind));
  const needsPassword = kinds.has('password');
  const needsOtp = kinds.has('otp');
  if ((!needsPassword && !needsOtp) || !ctx.chatId) return null;
  const svc = await import('./saved-logins.service');
  const saved = await svc.findSavedLogin(ctx.userId, origin).catch(() => null);
  if (!saved) return null;
  // If the page asks for OTP, only proceed via saved login when a TOTP secret is actually saved.
  if (needsOtp) {
    const hasTotp = typeof svc.generateSavedLoginTotp === 'function'
      ? await svc.generateSavedLoginTotp(saved).then((r) => Boolean(r)).catch(() => false)
      : false;
    if (!hasTotp) return null;
  }
  const consent = await import('./saved-login-consent');
  const policy = await savedLoginReuseDecision(
    { userId: ctx.userId, chatId: ctx.chatId, savedLoginId: saved.id, origin, unattended: ctx.unattended === true, allowUnattended: saved.allowUnattended === true },
    consent.hasStandingApproval,
  );
  if (policy.mode === 'handoff') return handOffSignIn(ctx, origin, policy.triggeredBy);
  let decision: 'once' | 'always' | 'rule' | 'deny' | 'timeout';
  if (policy.mode === 'use') {
    decision = policy.why === 'rule' ? 'rule' : 'always';
    ctx.sendEvent('progress', {
      message: policy.why === 'rule'
        ? `Signing in to ${originHost(origin)} with your saved login (your approval rules allow it).`
        : policy.why === 'unattended'
          ? `Signing in to ${originHost(origin)} with your saved login (allowed for unattended runs).`
          : `Signing in to ${originHost(origin)} with your saved login (you chose "Always for this site").`,
      stage: 'browsing',
    });
  } else {
    await ctx.ensureRegistered();
    const staged = await consent.stageSavedLoginConfirmation({
      userId: ctx.userId, chatId: ctx.chatId, runId: ctx.runId, savedLoginId: saved.id, origin, username: saved.username,
      ...(policy.triggeredBy ? { triggeredBy: policy.triggeredBy } : {}),
      ...(ctx.unattended === true ? { machine: true } : {}),
    });
    ctx.sendEvent('browser-observation', {
      action: 'saved_login_confirm',
      ok: true,
      url: origin,
      driver: ctx.driverKind,
      runId: ctx.runId,
      // `rule`: a SUP-1 rule made it ask, so "Always for this site" would not apply (the card hides it).
      savedLoginConfirm: { confirmationId: staged.confirmationId, origin, host: originHost(origin), summary: staged.summary, ...(policy.triggeredBy ? { rule: policy.triggeredBy } : {}) },
    });
    ctx.sendEvent('progress', { message: `${staged.summary} Answer the card in the chat.`, stage: 'browsing' });
    const waitStart = Date.now();
    decision = await consent.awaitSavedLoginDecision(staged.confirmationId, {
      timeoutMs: ctx.confirmTimeoutMs, ...(ctx.sleep ? { sleep: ctx.sleep } : {}), ...(ctx.pollMs ? { pollMs: ctx.pollMs } : {}),
    });
    ctx.onUserWait(Date.now() - waitStart);
    ctx.sendEvent('browser-observation', {
      action: 'saved_login_confirm_resolved', ok: true, driver: ctx.driverKind, runId: ctx.runId,
      confirmationId: staged.confirmationId, decision,
    });
  }
  logger.info(`browser agent: saved-login reuse for ${originHost(origin)} → ${decision}`);
  if (decision !== 'once' && decision !== 'always' && decision !== 'rule') return null;
  const values: CredentialValues = { username: saved.username, email: saved.username };
  if (needsPassword) {
    const password = await svc.revealSavedLoginSecret(saved.secretEnc);
    if (!password) {
      ctx.sendEvent('progress', { message: `Your saved login for ${originHost(origin)} can no longer be read (the server key changed) — sign in with the form instead.`, stage: 'browsing' });
      return null;
    }
    values.password = password;
  }
  if (needsOtp) {
    const minted = await svc.generateSavedLoginTotp(saved);
    if (!minted) return null;
    values.otp = minted.code;
  }
  rememberValues(ctx, values);
  const r = await fillCredentials(ctx, origin, fields, values, submitSelector);
  emitEntered(ctx, origin, r);
  if (r.ok) await svc.touchSavedLogin(ctx.userId, saved.id);
  await ctx.emitLiveFrame(r.url);
  const note = needsOtp && !needsPassword
    ? ' (Minted a live 2FA code from the TOTP secret saved for this site.)'
    : ' (Used the login the user saved for this site.)';
  return toolLine(ctx, r.ok ? `${r.message}${note}` : r.message, r.url);
}

/**
 * Convenience handler for a model-blind `enter_code` (2FA/OTP) step: delegates
 * through `handleRequestCredentials` with `kind: 'otp'` so saved TOTP secrets
 * mint live codes automatically and non-TOTP sites fall back to the private form.
 */
export async function handleEnterCode(
  ctx: CredentialRunContext,
  args: { selector?: string; submit_selector?: string } = {},
): Promise<string> {
  return handleRequestCredentials(ctx, {
    fields: [{ kind: 'otp', ...(args.selector ? { selector: args.selector } : {}) }],
    ...(args.submit_selector ? { submit_selector: args.submit_selector } : {}),
  });
}

/**
 * Handle one `request_credentials` call. Returns the tool result the model
 * sees — never a value.
 */
export async function handleRequestCredentials(ctx: CredentialRunContext, args: any): Promise<string> {
  const parsed = parseCredentialArgs(args);
  if ('error' in parsed) return `request_credentials refused: ${parsed.error}.`;
  const origin = canonicalOrigin(ctx.currentUrl());
  if (!origin) return 'request_credentials needs the sign-in page open first: navigate to it, read it, then call request_credentials with the fields on that page.';
  const host = originHost(origin);
  const { fields, submitSelector } = parsed;

  const viaSaved = await trySavedLogin(ctx, origin, fields, submitSelector);
  if (viaSaved) return viaSaved;

  // Private form.
  await ctx.ensureRegistered();
  const svc = await import('./saved-logins.service');
  const allowSave = await svc.chatAllowsSave(ctx.userId, ctx.chatId);
  const { request, token } = await mintCredentialRequest({
    runId: ctx.runId, userId: ctx.userId, chatId: ctx.chatId, origin, fields: fields.map((f) => f.kind), allowSave,
  });
  ctx.sendEvent('browser-observation', {
    action: 'credential_request',
    ok: true,
    url: origin,
    driver: ctx.driverKind,
    runId: ctx.runId,
    credentialRequest: {
      requestId: request.requestId,
      token,
      origin,
      host,
      fields: request.fields,
      allowSave,
      expiresAt: request.expiresAt,
    },
  });
  ctx.sendEvent('progress', { message: `Waiting for you to sign in to ${host} — use the private form in the chat. Digby never sees what you type.`, stage: 'browsing' });
  logger.info(`browser agent: credential request ${request.requestId} for ${host} (fields: ${request.fields.join(',')}, save ${allowSave ? 'offered' : 'not offered'})`);

  const sleep = ctx.sleep ?? defaultSleep;
  const pollMs = ctx.pollMs ?? 400;
  const waitStart = Date.now();
  let outcome: 'entered' | 'failed' | 'cancelled' | 'expired' = 'expired';
  let result = `The sign-in form for ${host} expired without an answer, so nothing was typed. Finish with what you have and say the user can sign in and ask again.`;
  try {
    while (Date.now() < request.expiresAt) {
      const msg = await takeRunControl(ctx.runId);
      if (msg && msg.requestId === request.requestId) {
        if (msg.kind === 'credentials_cancel') {
          outcome = 'cancelled';
          result = `The user chose not to sign in to ${host}, so nothing was typed. Do not ask again in this task; finish with what you can do without signing in.`;
          break;
        }
        let values: CredentialValues = {};
        try {
          const { decryptValue } = await import('../coding/credentials.service');
          const payload = JSON.parse(decryptValue(msg.payloadEnc));
          for (const k of CREDENTIAL_FIELD_KINDS) {
            if (typeof payload?.values?.[k] === 'string' && payload.values[k]) values[k] = payload.values[k];
          }
        } catch {
          values = {};
        }
        if (!Object.keys(values).length) {
          outcome = 'failed';
          result = `The sign-in details for ${host} could not be read, so nothing was typed. Finish and suggest the user try again.`;
          break;
        }
        rememberValues(ctx, values);
        const r = await fillCredentials(ctx, origin, fields, values, submitSelector);
        emitEntered(ctx, origin, r);
        outcome = r.ok ? 'entered' : 'failed';
        let saveNote = '';
        if (r.ok && msg.save && allowSave && values.password && (values.username || values.email)) {
          // Re-check at write time: the chat may have been switched to ghost meanwhile.
          if (await svc.chatAllowsSave(ctx.userId, ctx.chatId)) {
            try {
              await svc.saveLogin({ userId: ctx.userId, origin, username: (values.username || values.email)!, password: values.password });
              ctx.sendEvent('progress', { message: `Saved your login for ${host}. Digby will ask before using it again.`, stage: 'browsing' });
              saveNote = ' The user saved this login for next time.';
            } catch (e: any) {
              logger.warn(`browser agent: saving the login for ${host} failed: ${scrubCredentialText(String(e?.message || e), ctx.knownValues)}`);
            }
          }
        }
        await ctx.emitLiveFrame(r.url);
        result = toolLine(ctx, r.message + saveNote, r.url);
        break;
      }
      await sleep(pollMs);
    }
  } finally {
    ctx.onUserWait(Date.now() - waitStart);
    await dropCredentialRequest(request.requestId).catch(() => {});
    ctx.sendEvent('browser-observation', {
      action: 'credential_request_resolved', ok: outcome === 'entered', driver: ctx.driverKind, runId: ctx.runId,
      requestId: request.requestId, outcome,
    });
  }
  logger.info(`browser agent: credential request ${request.requestId} for ${host} → ${outcome}`);
  return result;
}
