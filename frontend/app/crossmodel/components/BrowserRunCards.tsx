'use client';

/**
 * AGT-4 — the chat cards a live browser run waits on:
 *
 *   - BrowserCredentialCard — the PRIVATE sign-in form. The run asked for the
 *     fields a login wall needs (username / email, password, one-time code);
 *     the values go from these inputs straight to the backend (bound to the run
 *     and a one-time token), which has the browser type them. Digby never sees
 *     them, nothing echoes them, and they are cleared from this component the
 *     moment they are sent. "Save this login" appears only where saving is
 *     allowed (never in a ghost chat).
 *   - BrowserSavedLoginCard — "Sign in to example.com as j•••@…?" before a saved
 *     login is reused: Allow once / Always for this site / Don't use. When one
 *     of the person's approval rules made Digby ask (SUP-1), the card says so
 *     and drops "Always for this site", which that rule outranks.
 *
 * Both are driven by the run's frames (lib/browser-activity.ts) and disappear
 * when the run reports the request resolved (or it expires).
 */

import { useEffect, useId, useRef, useState } from 'react';
import { Check, KeyRound, Loader2, LockKeyhole, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { browserAgentApi, browserAgentErrorMessage, httpStatus, type CredentialField, type SavedLoginDecision } from '@/lib/api/browser-agent';
import type { BrowserActivityState, BrowserCredentialRequest, BrowserSavedLoginConfirm } from '@/lib/browser-activity';
import { ConfirmRuleNote } from './ConfirmRuleNote';

const CARD = 'dg-pop mt-3 overflow-hidden rounded-[20px] border border-line bg-raised font-sans shadow-(--shadow)';
const INPUT = 'w-full rounded-md border border-border bg-background px-2.5 py-2 text-[14px] outline-none focus:border-brand-ring aria-[invalid=true]:border-destructive';
const BTN_PRIMARY = 'inline-flex items-center gap-1.5 rounded-full bg-send px-3.5 py-1.5 text-[13px] font-medium text-send-ink transition active:scale-[0.97] disabled:opacity-50';
const BTN_GHOST = 'inline-flex items-center gap-1.5 rounded-full border border-line px-3.5 py-1.5 text-[13px] text-ink-2 transition-colors hover:border-line-2 hover:bg-hover disabled:opacity-50';

/** Per-field input attributes — the password manager / OS autofill contract. */
export const CREDENTIAL_FIELD_INPUT: Record<CredentialField, { label: string; type: string; autoComplete: string; inputMode?: 'email' | 'numeric' }> = {
  username: { label: 'Username', type: 'text', autoComplete: 'username' },
  email: { label: 'Email', type: 'email', autoComplete: 'username', inputMode: 'email' },
  password: { label: 'Password', type: 'password', autoComplete: 'current-password' },
  otp: { label: 'One-time code', type: 'text', autoComplete: 'one-time-code', inputMode: 'numeric' },
};

function useNotExpired(expiresAt: number): boolean {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!expiresAt) return;
    const ms = expiresAt - Date.now();
    if (ms <= 0) return;
    const t = setTimeout(() => setNow(Date.now()), Math.min(ms + 50, 2_147_000_000));
    return () => clearTimeout(t);
  }, [expiresAt]);
  return !expiresAt || now < expiresAt;
}

export function BrowserCredentialCard({ request }: { request: BrowserCredentialRequest }) {
  const ids = useId();
  const notExpired = useNotExpired(request.expiresAt);
  const [values, setValues] = useState<Partial<Record<CredentialField, string>>>({});
  const [save, setSave] = useState(false);
  const [busy, setBusy] = useState<'none' | 'sending' | 'sent' | 'cancelling' | 'cancelled'>('none');
  const [error, setError] = useState<string | null>(null);
  const firstRef = useRef<HTMLInputElement>(null);

  useEffect(() => { firstRef.current?.focus(); }, [request.requestId]);
  // A new request (or the card unmounting) drops anything typed.
  useEffect(() => () => setValues({}), [request.requestId]);

  if (!notExpired || busy === 'cancelled') return null;
  const canSave = request.allowSave && request.fields.includes('password');
  const missing = request.fields.filter((f) => !values[f]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (missing.length) { setError(`Fill in: ${missing.map((f) => CREDENTIAL_FIELD_INPUT[f].label.toLowerCase()).join(', ')}.`); return; }
    const payload = { ...values };
    setValues({}); // cleared before the request even resolves — nothing lingers in the page
    setBusy('sending');
    setError(null);
    try {
      await browserAgentApi.submitCredentials(request.runId, { requestId: request.requestId, token: request.token, values: payload, save: canSave && save });
      setBusy('sent');
    } catch (err) {
      setBusy('none');
      setError(httpStatus(err) === 410
        ? 'This sign-in form has expired. Ask Digby to try again.'
        : browserAgentErrorMessage(err, 'Could not send your sign-in details. Try again.'));
    }
  };
  const cancel = async () => {
    setValues({});
    setBusy('cancelling');
    try {
      await browserAgentApi.cancelCredentials(request.runId, { requestId: request.requestId, token: request.token });
    } catch { /* the run times the form out anyway */ }
    setBusy('cancelled');
  };

  return (
    <form
      data-credential-card={request.requestId}
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-labelledby={`${ids}-title`}
      aria-describedby={`${ids}-desc`}
      className={CARD}
    >
      <div className="flex items-center gap-2 px-4 pt-3.5">
        <LockKeyhole className="size-4 shrink-0 text-ink-3" aria-hidden="true" />
        <h3 id={`${ids}-title`} className="text-[13.5px] font-medium text-ink">Sign in to {request.host}</h3>
      </div>
      <p id={`${ids}-desc`} className="px-4 pt-1 text-[12.5px] leading-snug text-ink-3">
        Private: what you type here goes straight to the browser. Digby never sees it, and it is not kept in this chat.
      </p>
      {busy === 'sent' ? (
        <p role="status" className="flex items-center gap-2 px-4 py-3 text-[13px] text-ink-2">
          <Loader2 className="size-3.5 animate-spin" /> Signing you in to {request.host}…
        </p>
      ) : (
        <div className="space-y-2.5 px-4 pt-3">
          {request.fields.map((f, i) => {
            const spec = CREDENTIAL_FIELD_INPUT[f];
            return (
              <div key={f}>
                <label htmlFor={`${ids}-${f}`} className="mb-1 block text-[12px] font-medium text-ink-2">{spec.label}</label>
                <input
                  ref={i === 0 ? firstRef : undefined}
                  id={`${ids}-${f}`}
                  name={f === 'email' ? 'email' : f}
                  type={spec.type}
                  autoComplete={spec.autoComplete}
                  {...(spec.inputMode ? { inputMode: spec.inputMode } : {})}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  required
                  maxLength={512}
                  value={values[f] ?? ''}
                  aria-invalid={!!error && !values[f]}
                  onChange={(e) => setValues((v) => ({ ...v, [f]: e.target.value }))}
                  className={INPUT}
                />
              </div>
            );
          })}
          {canSave ? (
            <label className="flex items-start gap-2 text-[12.5px] text-ink-2">
              <input type="checkbox" checked={save} onChange={(e) => setSave(e.target.checked)} className="mt-0.5 accent-brand-accent" />
              <span>Save this login <span className="text-ink-3">— encrypted, and Digby asks before using it again.</span></span>
            </label>
          ) : request.fields.includes('password') ? (
            <p className="text-[11.5px] text-ink-3">This login won&apos;t be saved from this chat.</p>
          ) : null}
          {error && <p role="alert" className="text-[12px] text-destructive">{error}</p>}
        </div>
      )}
      <div className="flex flex-wrap gap-2 px-4 pb-3.5 pt-3">
        {busy !== 'sent' && (
          <button type="submit" disabled={busy !== 'none'} className={BTN_PRIMARY}>
            {busy === 'sending' ? <Loader2 className="size-3.5 animate-spin" /> : <KeyRound className="size-3.5" />} Sign in
          </button>
        )}
        <button type="button" onClick={() => void cancel()} disabled={busy === 'sending' || busy === 'cancelling'} className={BTN_GHOST}>
          <X className="size-3.5" /> {busy === 'sent' ? 'Dismiss' : 'Not now'}
        </button>
      </div>
    </form>
  );
}

export function BrowserSavedLoginCard({ confirm }: { confirm: BrowserSavedLoginConfirm }) {
  const ids = useId();
  const [busy, setBusy] = useState<SavedLoginDecision | null>(null);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (done) return null;
  const answer = async (decision: SavedLoginDecision) => {
    setBusy(decision);
    setError(null);
    try {
      await browserAgentApi.answerSavedLogin(confirm.confirmationId, decision);
      setDone(true);
    } catch (err) {
      if (httpStatus(err) === 409 || httpStatus(err) === 404) { setDone(true); return; }
      setError(browserAgentErrorMessage(err, 'Could not send your answer. Try again.'));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div data-saved-login-card={confirm.confirmationId} role="group" aria-labelledby={`${ids}-q`} className={cn(CARD, 'p-4')}>
      <div className="flex items-center gap-2">
        <KeyRound className="size-4 shrink-0 text-ink-3" aria-hidden="true" />
        <p id={`${ids}-q`} className="text-[13.5px] font-medium text-ink">{confirm.summary}</p>
      </div>
      <p className="mt-1 text-[12.5px] text-ink-3">Digby wants to use the login you saved for this site.</p>
      <ConfirmRuleNote triggeredBy={confirm.rule} />
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" onClick={() => void answer('once')} disabled={!!busy} className={BTN_PRIMARY}>
          {busy === 'once' ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />} Allow once
        </button>
        {/* SUP-1: a rule that makes Digby ask outranks "Always for this site", so the card does not offer it. */}
        {!confirm.rule && (
          <button type="button" onClick={() => void answer('always')} disabled={!!busy} className={BTN_GHOST}>
            {busy === 'always' && <Loader2 className="size-3.5 animate-spin" />} Always for this site
          </button>
        )}
        <button type="button" onClick={() => void answer('deny')} disabled={!!busy} className={cn(BTN_GHOST, 'hover:text-destructive')}>
          {busy === 'deny' ? <Loader2 className="size-3.5 animate-spin" /> : <X className="size-3.5" />} Don&apos;t use
        </button>
      </div>
      {error && <p role="alert" className="mt-2 text-[12px] text-destructive">{error}</p>}
    </div>
  );
}

/** Both cards for the current run (rendered in the live run block). */
export function BrowserRunCards({ activity }: { activity: BrowserActivityState }) {
  return (
    <>
      {activity.savedLoginConfirm && <BrowserSavedLoginCard key={activity.savedLoginConfirm.confirmationId} confirm={activity.savedLoginConfirm} />}
      {activity.credentialRequest && <BrowserCredentialCard key={activity.credentialRequest.requestId} request={activity.credentialRequest} />}
    </>
  );
}
