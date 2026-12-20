'use client';

/**
 * Account → Phone (SUP-7): verify your mobile number with a texted code (so
 * your texts and calls count as you on your Digby numbers), and — when an
 * admin gave your own Digby a number — its settings, this month's usage and
 * its recent calls and texts. Says plainly when phone calls and texts are
 * not set up here. Every string comes from the `telephony` catalog.
 */

import { useCallback, useEffect, useId, useState } from 'react';
import { CheckCircle2, Loader2, PhoneOff, Smartphone } from 'lucide-react';
import { toast } from 'sonner';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { useT } from '@/lib/i18n/client';
import { telephonyApi, telephonyErrorMessage, type MyPhone, type PhoneActivityItem } from '@/lib/api/telephony';
import { LineSettingsForm } from '../phone/LineSettingsForm';
import { PhoneActivityList } from '../phone/PhoneActivityList';

const CARD = 'rounded-xl border border-line bg-bg-2/40 p-4';
const FIELD = 'w-full rounded-md border border-line bg-transparent px-2.5 py-1.5 text-sm text-ink outline-none placeholder:text-ink-3 focus:border-brand-ring aria-[invalid=true]:border-destructive';
const BTN = 'inline-flex items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 [@media(pointer:coarse)]:min-h-11';
const GHOST = 'inline-flex items-center justify-center gap-1.5 rounded-md border border-line px-3 py-1.5 text-xs text-ink-2 hover:bg-hover disabled:opacity-50 [@media(pointer:coarse)]:min-h-11';

function VerifyCard({ me, onChange }: { me: MyPhone; onChange: () => void }) {
  const t = useT('telephony');
  const id = useId();
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [sentTo, setSentTo] = useState<string | null>(me.pending?.phone ?? null);
  const [busy, setBusy] = useState<'send' | 'confirm' | 'remove' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(!me.verifiedPhone);

  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!phone.trim()) { setError(t('phoneRequired')); return; }
    setBusy('send');
    setError(null);
    try {
      const r = await telephonyApi.startVerify(phone.trim());
      setSentTo(r.phone);
      setCode('');
    } catch (err) {
      setError(telephonyErrorMessage(err, t('verifyFailed')));
    } finally {
      setBusy(null);
    }
  };

  const confirm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^\d{6}$/.test(code.trim())) { setError(t('codeInvalid')); return; }
    setBusy('confirm');
    setError(null);
    try {
      await telephonyApi.confirmVerify(code.trim());
      toast.success(t('verifiedToast'));
      setSentTo(null);
      setEditing(false);
      onChange();
    } catch (err) {
      setError(telephonyErrorMessage(err, t('verifyFailed')));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    setBusy('remove');
    try {
      await telephonyApi.removePhone();
      toast.message(t('removedToast'));
      setEditing(true);
      onChange();
    } catch (err) {
      toast.error(telephonyErrorMessage(err, t('verifyFailed')));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className={CARD} data-verify-phone aria-labelledby={`${id}-t`}>
      <h3 id={`${id}-t`} className="flex items-center gap-1.5 text-[13px] font-semibold text-ink"><Smartphone className="size-3.5" aria-hidden="true" /> {t('verifyTitle')}</h3>
      <p className="mt-1 text-[12px] text-ink-3">{t('verifyIntro')}</p>
      {me.verifiedPhone && !editing ? (
        <div className="mt-3 flex flex-wrap items-center gap-2" data-verified>
          <CheckCircle2 className="size-4 text-success" aria-hidden="true" />
          <span className="text-[13px] text-ink">{t('verifiedAs', { phone: me.verifiedPhone })}</span>
          <button type="button" onClick={() => setEditing(true)} className={GHOST}>{t('changeNumber')}</button>
          <button type="button" onClick={() => void remove()} disabled={busy === 'remove'} className={GHOST} data-remove-phone>
            {busy === 'remove' && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('removePhone')}
          </button>
        </div>
      ) : (
        <div className="mt-3 space-y-3">
          <form onSubmit={send} className="flex flex-col gap-2 sm:flex-row sm:items-end" data-send-code>
            <div className="min-w-0 flex-1">
              <label htmlFor={`${id}-phone`} className="mb-1 block text-[12.5px] font-medium text-ink">{t('phoneLabel')}</label>
              <input id={`${id}-phone`} type="tel" inputMode="tel" autoComplete="tel" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder={t('phonePlaceholder')} className={FIELD} disabled={!me.available || busy !== null} />
            </div>
            <button type="submit" className={BTN} disabled={!me.available || busy !== null}>
              {busy === 'send' && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {busy === 'send' ? t('sending') : t('sendCode')}
            </button>
          </form>
          {sentTo && (
            <form onSubmit={confirm} className="flex flex-col gap-2 sm:flex-row sm:items-end" data-confirm-code>
              <div className="min-w-0 flex-1">
                <p className="mb-1 text-[12px] text-ink-2" data-code-sent>{t('codeSentTo', { phone: sentTo })}</p>
                <label htmlFor={`${id}-code`} className="mb-1 block text-[12.5px] font-medium text-ink">{t('codeLabel')}</label>
                <input id={`${id}-code`} type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} className={`${FIELD} font-mono tracking-widest sm:max-w-40`} disabled={busy !== null} />
              </div>
              <button type="submit" className={BTN} disabled={busy !== null}>
                {busy === 'confirm' && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {busy === 'confirm' ? t('verifying') : t('confirmCode')}
              </button>
            </form>
          )}
        </div>
      )}
      {error && <p role="alert" className="mt-2 text-[12px] text-destructive" data-verify-error>{error}</p>}
    </section>
  );
}

export function PhoneTab() {
  const t = useT('telephony');
  const [me, setMe] = useState<MyPhone | null>(null);
  const [activity, setActivity] = useState<PhoneActivityItem[]>([]);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const m = await telephonyApi.me();
      setMe(m);
      if (m.available && m.line) setActivity((await telephonyApi.myActivity()).items);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (loading && !me) {
    return (
      <div aria-busy="true" aria-label={t('loading')} className="space-y-3" data-phone-tab-loading>
        <span className="block h-24 w-full animate-pulse rounded-xl bg-hover" />
        <span className="block h-40 w-full animate-pulse rounded-xl bg-hover" />
      </div>
    );
  }
  if (error || !me) return <LoadErrorState message={t('loadError')} onRetry={() => void load()} retrying={loading} />;

  return (
    <div className="space-y-5" data-phone-tab data-phone-state={me.state}>
      <div>
        <h2 className="text-sm font-semibold text-ink">{t('accountTitle')}</h2>
        <p className="text-[12.5px] text-ink-3">{t('accountIntro')}</p>
      </div>
      {!me.available && (
        <div className={`${CARD} flex items-start gap-3`} data-phone-unavailable>
          <PhoneOff className="mt-0.5 size-4 flex-shrink-0 text-ink-3" aria-hidden="true" />
          <div>
            <p className="text-[13px] font-semibold text-ink">{t('offTitle')}</p>
            <p className="mt-0.5 text-[12.5px] text-ink-3">{t(me.state === 'misconfigured' ? 'misconfiguredBody' : me.state === 'airgap' ? 'airgapBody' : 'offBody')}</p>
          </div>
        </div>
      )}
      {me.state !== 'airgap' && <VerifyCard me={me} onChange={() => void load()} />}
      {me.available && (
        <section className={CARD} data-own-line>
          <h3 className="text-[13px] font-semibold text-ink">{t('lineTitle')}</h3>
          {me.line ? (
            <div className="mt-2 space-y-4">
              <p className="flex flex-wrap items-baseline gap-2">
                <span className="font-mono text-[15px] text-ink" data-phone-number>{me.line.number}</span>
                {me.line.label && <span className="text-[12px] text-ink-3">{me.line.label}</span>}
              </p>
              <p className="text-[11.5px] text-ink-3">{t('disclosureNote')}</p>
              {!me.voiceReady && <p className="text-[11.5px] text-warn-ink">{t('voiceNotReady')}</p>}
              <LineSettingsForm
                initial={me.line.settings}
                onSave={async (patch) => {
                  const r = await telephonyApi.updateMyLine(patch);
                  setMe((m) => (m && m.line ? { ...m, line: { ...m.line, settings: r.settings } } : m));
                  return r.settings;
                }}
              />
            </div>
          ) : (
            <p className="mt-1 text-[12.5px] text-ink-3" data-no-line>{t('lineNone')}</p>
          )}
        </section>
      )}
      {me.available && me.usage && (
        <section className={CARD} data-phone-usage>
          <h3 className="text-[13px] font-semibold text-ink">{t('usageTitle')}</h3>
          <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[12.5px] text-ink-2">
            <li>{t('usageMinutes', { used: me.usage.minutes, cap: me.usage.minutesCap })}</li>
            <li>{t('usageTexts', { used: me.usage.sms, cap: me.usage.smsCap })}</li>
          </ul>
        </section>
      )}
      {me.available && me.line && <PhoneActivityList items={activity} />}
    </div>
  );
}
