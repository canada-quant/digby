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
  driver: BrowserDriver;
  driverKind: 'cloud' | 'local' | 'hosted';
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
}

export type CredentialValues = Partial<Record<CredentialFieldKind, string>>;

const MAX_SELECTOR = 300;

/** Validate the model's arguments. Pure. */
export function parseCredentialArgs(args: any): { fields: CredentialFieldSpec[]; submitSelector?: string } | { error: string } {
  const raw = Array.isArray(args?.fields) ? args.fields : [];
  const fields: CredentialFieldSpec[] = [];
  const seen = new Set<string>();
  for (const f of raw) {
    const kind = String(f?.kind ?? '') as CredentialFieldKind;
    const selector = typeof f?.selector === 'string' ? f.selector.trim() : '';
    if (!CREDENTIAL_FIELD_KINDS.includes(kind)) return { error: `unknown field kind "${String(f?.kind ?? '').slice(0, 20)}" (use username, email, password or otp)` };
    if (!selector || selector.length > MAX_SELECTOR) return { error: `field "${kind}" needs a CSS selector on the current page` };
    if (seen.has(kind)) continue;
    seen.add(kind);
    fields.push({ kind, selector });
  }
  if (!fields.length) return { error: 'name at least one field to fill (kind + selector)' };
  if (fields.length > 4) return { error: 'at most four fields per request' };
  const submit = typeof args?.submit_selector === 'string' ? args.submit_selector.trim() : '';
  if (submit.length > MAX_SELECTOR) return { error: 'submit_selector is too long' };
  return { fields, ...(submit ? { submitSelector: submit } : {}) };
}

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
  const scrub = (s: string | undefined) => scrubCredentialText(String(s ?? ''), ctx.knownValues);
  const here = await ctx.driver.execute({ name: 'get_content', format: 'text' });
  const hereOrigin = canonicalOrigin(here.url || ctx.currentUrl());
  if (hereOrigin !== origin) {
    return {
      ok: false,
      url: here.url,
      message: `Nothing was typed: the page is no longer on ${host} (now ${hereOrigin ? originHost(hereOrigin) : 'an unknown page'}). Open the sign-in page again and call request_credentials again.`,
    };
  }
  let url = here.url;
  for (const f of fields) {
    const text = valueForField(f.kind, values);
    if (!text) return { ok: false, url, message: `No ${FIELD_LABEL[f.kind]} was provided for ${host}, so nothing more was typed.` };
    const action: BrowserAction = { name: 'type', selector: f.selector, text };
    const obs = await ctx.driver.execute(action);
    if (!obs.ok) {
      return { ok: false, url: obs.url || url, message: `Could not enter the ${FIELD_LABEL[f.kind]} for ${host}: ${scrub(obs.error) || 'the field was not found'}.` };
    }
    url = obs.url || url;
  }
  let submitted = false;
  if (submitSelector) {
    const obs = await ctx.driver.execute({ name: 'click', selector: submitSelector });
    if (!obs.ok) {
      return { ok: true, url: obs.url || url, message: `Credentials entered for ${host}, but the sign-in button could not be clicked: ${scrub(obs.error) || 'not found'}.` };
    }
    submitted = true;
    url = obs.url || url;
  }
  return { ok: true, url, message: `Credentials entered for ${host}${submitted ? ' and the sign-in button was clicked' : ''}.` };
}

function emitEntered(ctx: CredentialRunContext, origin: string, r: { ok: boolean; url?: string }): void {
  ctx.sendEvent('browser-observation', {
    action: 'credentials_entered',
    ok: r.ok,
    url: r.url ? scrubCredentialText(r.url, ctx.knownValues) : undefined,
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
  | { mode: 'use'; why: 'rule' | 'standing' }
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
  input: { userId: string; chatId: string; savedLoginId: string; origin: string; unattended: boolean },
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

/** Saved-login path. Returns null when there is no saved login to offer (or it was declined). */
async function trySavedLogin(
  ctx: CredentialRunContext,
  origin: string,
  fields: CredentialFieldSpec[],
  submitSelector: string | undefined,
): Promise<string | null> {
  const kinds = new Set(fields.map((f) => f.kind));
  // A saved login is an identifier + a password; a one-time code is never saved.
  if (!kinds.has('password') || kinds.has('otp') || !ctx.chatId) return null;
  const svc = await import('./saved-logins.service');
  const saved = await svc.findSavedLogin(ctx.userId, origin).catch(() => null);
  if (!saved) return null;
  const consent = await import('./saved-login-consent');
  const policy = await savedLoginReuseDecision(
    { userId: ctx.userId, chatId: ctx.chatId, savedLoginId: saved.id, origin, unattended: ctx.unattended === true },
    consent.hasStandingApproval,
  );
  if (policy.mode === 'handoff') return handOffSignIn(ctx, origin, policy.triggeredBy);
  let decision: 'once' | 'always' | 'rule' | 'deny' | 'timeout';
  if (policy.mode === 'use') {
    decision = policy.why === 'rule' ? 'rule' : 'always';
    ctx.sendEvent('progress', {
      message: policy.why === 'rule'
        ? `Signing in to ${originHost(origin)} with your saved login (your approval rules allow it).`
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
  const password = await svc.revealSavedLoginSecret(saved.secretEnc);
  if (!password) {
    ctx.sendEvent('progress', { message: `Your saved login for ${originHost(origin)} can no longer be read (the server key changed) — sign in with the form instead.`, stage: 'browsing' });
    return null;
  }
  const values: CredentialValues = { username: saved.username, email: saved.username, password };
  rememberValues(ctx, values);
  const r = await fillCredentials(ctx, origin, fields, values, submitSelector);
  emitEntered(ctx, origin, r);
  if (r.ok) await svc.touchSavedLogin(ctx.userId, saved.id);
  await ctx.emitLiveFrame(r.url);
  return toolLine(ctx, r.ok ? `${r.message} (Used the login the user saved for this site.)` : r.message, r.url);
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
          const { decryptValue } = await import('../../digby/coding/credentials.service');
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
