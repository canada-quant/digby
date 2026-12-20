'use client';

/**
 * Admin → Phone (SUP-7): whether a phone provider is set up (never a
 * secret — names of missing settings only) and the webhook URLs to paste
 * into its console; the instance's numbers (added by E.164, checked against
 * the provider account) and their assignment to an agent or a person's own
 * Digby; the monthly caps, the countries beyond +1 and the cost estimates;
 * the call and text log, metadata only. Every string comes from the
 * `telephony` catalog.
 */

import { useCallback, useEffect, useId, useState } from 'react';
import { Copy, Loader2, Phone, PhoneOff, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { useFormat, useT } from '@/lib/i18n/client';
import type { Translator } from '@/lib/i18n/translate';
import {
  formatCost, telephonyApi, telephonyErrorMessage,
  type LogCall, type LogText, type TelephonyAdmin, type TelephonyNumber, type TelephonySettings,
} from '@/lib/api/telephony';
import { statusKey, usd } from '../phone/PhoneActivityList';

type T = Translator<'telephony'>;

const CARD = 'rounded-xl border border-line bg-card p-4 sm:p-5';
const FIELD = 'w-full rounded-md border border-line bg-transparent px-2.5 py-1.5 text-sm text-ink outline-none placeholder:text-ink-3 focus:border-brand-ring';
const BTN = 'inline-flex items-center justify-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50 [@media(pointer:coarse)]:min-h-11';
const GHOST = 'inline-flex items-center justify-center gap-1.5 rounded-md border border-line px-2.5 py-1 text-xs text-ink-2 hover:bg-hover disabled:opacity-50 [@media(pointer:coarse)]:min-h-11';

function ProviderCard({ view, t }: { view: TelephonyAdmin; t: T }) {
  const copy = (url: string) => { void navigator.clipboard?.writeText(url).catch(() => undefined); };
  return (
    <section className={CARD} data-tel-provider={view.state}>
      <h3 className="flex items-center gap-1.5 text-sm font-semibold text-ink">
        {view.available ? <Phone className="size-4" aria-hidden="true" /> : <PhoneOff className="size-4 text-ink-3" aria-hidden="true" />}
        {t('adminProviderTitle')}
      </h3>
      <p className="mt-1 text-[12.5px] text-ink-2" data-tel-state>
        {view.state === 'ready' ? t('adminStateReady', { provider: view.providerLabel ?? '' })
          : view.state === 'misconfigured' ? t('adminStateMisconfigured', { missing: view.missing.join(', ') })
            : t('adminStateOff')}
      </p>
      <p className="mt-1 text-[11.5px] text-ink-3">{t('adminSecretsNote')}</p>
      {view.available && !view.voiceReady && <p className="mt-1 text-[11.5px] text-warn-ink">{t('adminVoiceNotReady')}</p>}
      {view.webhooks && (
        <div className="mt-3" data-tel-webhooks>
          <p className="mb-1 text-[12px] font-medium text-ink">{t('adminWebhooksTitle')}</p>
          <dl className="space-y-1 text-[12px]">
            {([['webhookMessaging', view.webhooks.messaging], ['webhookVoice', view.webhooks.voice], ...(view.webhooks.status ? [['webhookStatus', view.webhooks.status]] : [])] as Array<[Parameters<T>[0], string]>).map(([k, url]) => (
              <div key={k} className="flex min-w-0 flex-wrap items-center gap-2">
                <dt className="w-24 flex-shrink-0 text-ink-3">{t(k)}</dt>
                <dd className="min-w-0 flex-1 truncate font-mono text-ink-2" title={url}>{url}</dd>
                <button type="button" onClick={() => copy(url)} className="text-ink-3 hover:text-ink" aria-label={`${t(k)}: ${url}`}><Copy className="size-3.5" aria-hidden="true" /></button>
              </div>
            ))}
          </dl>
        </div>
      )}
    </section>
  );
}

function NumberRow({ n, t, onChange }: { n: TelephonyNumber; t: T; onChange: (next: TelephonyNumber | null) => void }) {
  const id = useId();
  const [kind, setKind] = useState<'agent' | 'user'>(n.assignment?.kind ?? 'agent');
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); } catch (err) { toast.error(telephonyErrorMessage(err, t('actionFailed'))); } finally { setBusy(false); }
  };
  return (
    <li className="rounded-lg border border-line p-3" data-tel-number={n.e164}>
      <div className="flex flex-wrap items-baseline gap-2">
        <span className="font-mono text-[14px] text-ink">{n.display}</span>
        {n.label && <span className="text-[12px] text-ink-3">{n.label}</span>}
        <span className="ml-auto flex flex-col items-end text-[11.5px] text-ink-2" data-tel-assignment>
          <span className="text-[10.5px] uppercase tracking-wide text-ink-3">{t('assignedTo')}</span>
          {n.assignment === null ? t('unassigned')
            : n.assignment.kind === 'agent' ? t('assignedAgent', { agent: n.assignment.agentName, email: n.assignment.ownerEmail })
              : t('assignedPerson', { email: n.assignment.email })}
        </span>
      </div>
      <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end">
        <div>
          <label htmlFor={`${id}-k`} className="mb-1 block text-[11.5px] text-ink-3">{t('assignKind')}</label>
          <select id={`${id}-k`} value={kind} onChange={(e) => setKind(e.target.value as 'agent' | 'user')} className={`${FIELD} sm:w-36`} disabled={busy}>
            <option value="agent">{t('assignAgent')}</option>
            <option value="user">{t('assignPerson')}</option>
          </select>
        </div>
        <div className="min-w-0 flex-1">
          <label htmlFor={`${id}-v`} className="mb-1 block text-[11.5px] text-ink-3">{t(kind === 'agent' ? 'assignAgentId' : 'assignEmail')}</label>
          <input id={`${id}-v`} value={target} onChange={(e) => setTarget(e.target.value)} className={FIELD} disabled={busy} type={kind === 'user' ? 'email' : 'text'} data-assign-target />
        </div>
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            className={BTN}
            disabled={busy || !target.trim()}
            data-assign
            onClick={() => void act(async () => {
              const next = await telephonyApi.updateNumber(n.id, { assign: kind === 'agent' ? { kind: 'agent', agentId: target.trim() } : { kind: 'user', email: target.trim() } });
              onChange(next);
              setTarget('');
              toast.success(t('assignedToast'));
            })}
          >
            {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('assign')}
          </button>
          {n.assignment && (
            <button type="button" className={GHOST} disabled={busy} data-unassign onClick={() => void act(async () => { onChange(await telephonyApi.updateNumber(n.id, { assign: null })); toast.message(t('unassignedToast')); })}>
              {t('unassign')}
            </button>
          )}
          <button
            type="button"
            className={GHOST}
            disabled={busy}
            data-remove-number
            onClick={() => {
              if (!confirmRemove) { setConfirmRemove(true); return; }
              void act(async () => { await telephonyApi.removeNumber(n.id); onChange(null); toast.message(t('removedNumberToast')); });
            }}
          >
            <Trash2 className="size-3.5" aria-hidden="true" /> {confirmRemove ? t('removeConfirm') : t('removeNumber')}
          </button>
        </div>
      </div>
    </li>
  );
}

function NumbersCard({ view, t, setNumbers }: { view: TelephonyAdmin; t: T; setNumbers: (fn: (n: TelephonyNumber[]) => TelephonyNumber[]) => void }) {
  const id = useId();
  const [e164, setE164] = useState('');
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!e164.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const n = await telephonyApi.addNumber({ e164: e164.trim(), ...(label.trim() ? { label: label.trim() } : {}) });
      setNumbers((list) => [...list, n]);
      setE164('');
      setLabel('');
      toast.success(t('addedToast'));
    } catch (err) {
      setError(telephonyErrorMessage(err, t('actionFailed')));
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className={CARD} data-tel-numbers>
      <h3 className="text-sm font-semibold text-ink">{t('adminNumbersTitle')}</h3>
      <p className="mt-1 text-[12px] text-ink-3">{t('adminNumbersIntro')}</p>
      <form onSubmit={add} className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-end" data-add-number>
        <div className="min-w-0 flex-1">
          <label htmlFor={`${id}-n`} className="mb-1 block text-[11.5px] text-ink-3">{t('addNumberLabel')}</label>
          <input id={`${id}-n`} type="tel" value={e164} onChange={(e) => setE164(e.target.value)} placeholder={t('addNumberPlaceholder')} className={`${FIELD} font-mono`} disabled={busy || !view.available} />
        </div>
        <div className="min-w-0 flex-1">
          <label htmlFor={`${id}-l`} className="mb-1 block text-[11.5px] text-ink-3">{t('labelLabel')}</label>
          <input id={`${id}-l`} value={label} maxLength={60} onChange={(e) => setLabel(e.target.value)} className={FIELD} disabled={busy || !view.available} />
        </div>
        <button type="submit" className={BTN} disabled={busy || !view.available || !e164.trim()}>
          {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('addNumber')}
        </button>
      </form>
      {error && <p role="alert" className="mt-2 text-[12px] text-destructive" data-add-number-error>{error}</p>}
      {view.numbers.length === 0 ? (
        <p className="mt-3 text-[12.5px] text-ink-3" data-no-numbers>{t('adminNumbersEmpty')}</p>
      ) : (
        <ul className="mt-3 space-y-2">
          {view.numbers.map((n) => (
            <NumberRow key={n.id} n={n} t={t} onChange={(next) => setNumbers((list) => (next ? list.map((x) => (x.id === n.id ? next : x)) : list.filter((x) => x.id !== n.id)))} />
          ))}
        </ul>
      )}
    </section>
  );
}

const toInt = (s: string): number | null => (s.trim() === '' ? null : Math.max(0, Math.floor(Number(s) || 0)));
const microsToUsd = (m: number) => String(Math.round(m) / 1_000_000);
const usdToMicros = (s: string): number | null => (s.trim() === '' ? null : Math.max(0, Math.round(Number(s.replace(',', '.')) * 1_000_000) || 0));

function LimitsCard({ settings, t, onSaved }: { settings: TelephonySettings; t: T; onSaved: (s: TelephonySettings) => void }) {
  const id = useId();
  const [f, setF] = useState({
    userMonthlyMinutes: String(settings.userMonthlyMinutes),
    userMonthlySms: String(settings.userMonthlySms),
    orgMonthlyMinutes: settings.orgMonthlyMinutes == null ? '' : String(settings.orgMonthlyMinutes),
    orgMonthlySms: settings.orgMonthlySms == null ? '' : String(settings.orgMonthlySms),
    countries: settings.countryAllowlist.join(', '),
    perMinute: microsToUsd(settings.pricePerMinuteMicros),
    perSms: microsToUsd(settings.pricePerSmsMicros),
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = (key: keyof typeof f, label: string, hint?: string, mode: 'numeric' | 'decimal' | 'text' = 'numeric') => (
    <div>
      <label htmlFor={`${id}-${key}`} className="mb-1 block text-[11.5px] text-ink-3">{label}</label>
      <input id={`${id}-${key}`} inputMode={mode} value={f[key]} onChange={(e) => setF((x) => ({ ...x, [key]: e.target.value }))} className={FIELD} disabled={busy} data-limit={key} />
      {hint && <p className="mt-0.5 text-[11px] text-ink-3">{hint}</p>}
    </div>
  );
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const s = await telephonyApi.updateSettings({
        userMonthlyMinutes: toInt(f.userMonthlyMinutes) ?? 0,
        userMonthlySms: toInt(f.userMonthlySms) ?? 0,
        orgMonthlyMinutes: toInt(f.orgMonthlyMinutes),
        orgMonthlySms: toInt(f.orgMonthlySms),
        countryAllowlist: f.countries.split(/[\s,;]+/).map((c) => c.trim()).filter(Boolean),
        pricePerMinuteMicros: usdToMicros(f.perMinute),
        pricePerSmsMicros: usdToMicros(f.perSms),
      });
      onSaved(s);
      toast.success(t('limitsSavedToast'));
    } catch (err) {
      setError(telephonyErrorMessage(err, t('actionFailed')));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={save} className={CARD} data-tel-limits>
      <h3 className="text-sm font-semibold text-ink">{t('adminLimitsTitle')}</h3>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        {field('userMonthlyMinutes', t('capUserMinutes'))}
        {field('userMonthlySms', t('capUserSms'))}
        {field('orgMonthlyMinutes', t('capOrgMinutes'), t('capOrgHint'))}
        {field('orgMonthlySms', t('capOrgSms'), t('capOrgHint'))}
        {field('perMinute', t('priceMinute'), undefined, 'decimal')}
        {field('perSms', t('priceSms'), undefined, 'decimal')}
      </div>
      <div className="mt-3">{field('countries', t('countriesLabel'), t('countriesHint'), 'text')}</div>
      {error && <p role="alert" className="mt-2 text-[12px] text-destructive" data-limits-error>{error}</p>}
      <button type="submit" className={`${BTN} mt-3`} disabled={busy}>
        {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('saveLimits')}
      </button>
    </form>
  );
}

function LogCard({ t }: { t: T }) {
  const fmt = useFormat();
  const [kind, setKind] = useState<'calls' | 'texts'>('calls');
  const [items, setItems] = useState<Array<LogCall | LogText> | null>(null);
  const [error, setError] = useState(false);
  const load = useCallback(async (k: 'calls' | 'texts', before?: string) => {
    setError(false);
    try {
      const r = await telephonyApi.log(k, before);
      setItems((prev) => (before && prev ? [...prev, ...r.items] : r.items));
    } catch {
      setError(true);
    }
  }, []);
  useEffect(() => { setItems(null); void load(kind); }, [kind, load]);
  return (
    <section className={CARD} data-tel-log={kind}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-semibold text-ink">{t('adminLogTitle')}</h3>
        <div className="ml-auto flex gap-1" role="group" aria-label={t('adminLogTitle')}>
          {(['calls', 'texts'] as const).map((k) => (
            <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)} className={`${GHOST} ${kind === k ? 'bg-hover text-ink' : ''}`} data-log-kind={k}>
              {t(k === 'calls' ? 'logCalls' : 'logTexts')}
            </button>
          ))}
        </div>
      </div>
      <p className="mt-1 text-[11.5px] text-ink-3">{t('logMetadataNote')}</p>
      {error ? <LoadErrorState message={t('loadError')} onRetry={() => void load(kind)} /> : items === null ? (
        <span className="mt-3 block h-20 animate-pulse rounded-lg bg-hover" aria-busy="true" aria-label={t('loading')} />
      ) : items.length === 0 ? (
        <p className="mt-3 text-[12.5px] text-ink-3" data-log-empty>{t('logEmpty')}</p>
      ) : (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[520px] text-left text-[12px]">
            <thead className="text-ink-3">
              <tr>
                <th className="py-1 pr-3 font-medium">{t('colWhen')}</th>
                <th className="py-1 pr-3 font-medium">{t('colDirection')}</th>
                <th className="py-1 pr-3 font-medium">{t('colNumber')}</th>
                <th className="py-1 pr-3 font-medium">{t('colStatus')}</th>
                <th className="py-1 pr-3 font-medium">{t(kind === 'calls' ? 'colDuration' : 'colSegments')}</th>
                <th className="py-1 font-medium">{t('colCost')}</th>
              </tr>
            </thead>
            <tbody className="text-ink-2">
              {items.map((r) => (
                <tr key={r.id} className="border-t border-line" data-log-row={r.id}>
                  <td className="py-1 pr-3 whitespace-nowrap">{fmt.relative(r.at)}</td>
                  <td className="py-1 pr-3">{t(r.direction === 'outbound' ? 'dirOut' : 'dirIn')}</td>
                  <td className="py-1 pr-3 font-mono">{r.remote}</td>
                  <td className="py-1 pr-3">{(() => { const k = statusKey(r.status); return k ? t(k) : r.status; })()}</td>
                  <td className="py-1 pr-3">{'durationSec' in r ? `${Math.floor(r.durationSec / 60)}:${String(r.durationSec % 60).padStart(2, '0')}` : (r as LogText).segments}</td>
                  <td className="py-1">{formatCost(r.costEstimateMicros, usd(fmt))}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {items.length >= 50 && items.length % 50 === 0 && (
            <button type="button" className={`${GHOST} mt-2`} onClick={() => void load(kind, items[items.length - 1].at)}>{t('loadMore')}</button>
          )}
        </div>
      )}
    </section>
  );
}

export function TelephonyAdminSection() {
  const t = useT('telephony');
  const [view, setView] = useState<TelephonyAdmin | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      setView(await telephonyApi.admin());
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (loading && !view) {
    return <div aria-busy="true" aria-label={t('loading')} className="space-y-3"><span className="block h-24 animate-pulse rounded-xl bg-hover" /><span className="block h-48 animate-pulse rounded-xl bg-hover" /></div>;
  }
  if (error || !view) return <LoadErrorState message={t('loadError')} onRetry={() => void load()} retrying={loading} />;
  return (
    <div className="space-y-4" data-telephony-admin>
      <ProviderCard view={view} t={t} />
      <NumbersCard view={view} t={t} setNumbers={(fn) => setView((v) => (v ? { ...v, numbers: fn(v.numbers) } : v))} />
      <LimitsCard settings={view.settings} t={t} onSaved={(s) => setView((v) => (v ? { ...v, settings: s } : v))} />
      <LogCard t={t} />
    </div>
  );
}
