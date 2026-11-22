'use client';

/**
 * An agent's PHONE tab (SUP-7): its number (assigned by an admin), who may
 * call and text it, the greeting, voicemail and what happens to anyone else,
 * and its recent calls and texts as transcript cards. Says plainly when phone
 * calls and texts are not set up on this Digby. Every string comes from the
 * `telephony` catalog (en-CA / fr-CA).
 */

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { Phone, PhoneOff, ShieldCheck } from 'lucide-react';
import { LoadErrorState } from '@/components/ui/load-error-state';
import type { ScrollableTab } from '@/components/ui/scrollable-tab-bar';
import { useT } from '@/lib/i18n/client';
import { telephonyApi, type AgentPhone as AgentPhoneView } from '@/lib/api/telephony';
import { APPROVALS_HREF } from '@/lib/named-agents';
import { LineSettingsForm } from '../phone/LineSettingsForm';
import { PhoneActivityList } from '../phone/PhoneActivityList';

const CARD = 'rounded-xl border border-line bg-bg-2/40 p-4';

/** The agent page's tabs with Phone inserted before Settings (or at the end). Pure. */
export function withPhoneTab<Id extends string>(tabs: ScrollableTab<Id>[], label: string): ScrollableTab<Id | 'phone'>[] {
  const out: ScrollableTab<Id | 'phone'>[] = [...tabs];
  const at = out.findIndex((x) => x.id === 'settings');
  out.splice(at < 0 ? out.length : at, 0, { id: 'phone', label, icon: Phone });
  return out;
}

export function AgentPhone({ agent }: { agent: { id: string; name: string } }) {
  const t = useT('telephony');
  const [view, setView] = useState<AgentPhoneView | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      setView(await telephonyApi.agentPhone(agent.id));
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [agent.id]);
  useEffect(() => { void load(); }, [load]);

  if (loading && !view) {
    return (
      <div aria-busy="true" aria-label={t('loading')} className="space-y-3" data-agent-phone-loading>
        <span className="block h-16 w-full animate-pulse rounded-xl bg-hover" />
        <span className="block h-40 w-full animate-pulse rounded-xl bg-hover" />
      </div>
    );
  }
  if (error || !view) return <LoadErrorState message={t('loadError')} onRetry={() => void load()} retrying={loading} />;

  if (!view.available) {
    return (
      <div className={`${CARD} flex items-start gap-3`} data-agent-phone data-phone-unavailable={view.state}>
        <PhoneOff className="mt-0.5 size-4 flex-shrink-0 text-ink-3" aria-hidden="true" />
        <div>
          <p className="text-[13px] font-semibold text-ink">{t('offTitle')}</p>
          <p className="mt-0.5 text-[12.5px] text-ink-3">{t(view.state === 'misconfigured' ? 'misconfiguredBody' : view.state === 'airgap' ? 'airgapBody' : 'offBody')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5" data-agent-phone>
      <p className="text-[12.5px] text-ink-2">{t('agentIntro', { name: agent.name })} {t('disclosureNote')}</p>

      <section className={CARD} data-agent-number>
        <h3 className="mb-1 text-[13px] font-semibold text-ink">{t('agentNumberTitle')}</h3>
        {view.number ? (
          <p className="flex flex-wrap items-baseline gap-2">
            <span className="font-mono text-[15px] text-ink" data-phone-number>{view.number.number}</span>
            {view.number.label && <span className="text-[12px] text-ink-3">{view.number.label}</span>}
          </p>
        ) : (
          <p className="text-[12.5px] text-ink-3" data-no-number>{t('agentNoNumber', { name: agent.name })}</p>
        )}
        {!view.voiceReady && <p className="mt-2 text-[11.5px] text-warn-ink">{t('voiceNotReady')}</p>}
        {!view.verifiedPhone && (
          <p className="mt-2 text-[11.5px] text-ink-3" data-verify-nudge>
            {t('verifyNudge')}{' '}
            <Link href="/account?tab=phone" className="font-medium text-brand-text hover:underline">{t('verifyLink')}</Link>
          </p>
        )}
      </section>

      <section className={CARD}>
        <LineSettingsForm
          initial={view.settings}
          onSave={async (patch) => {
            const r = await telephonyApi.updateAgentPhone(agent.id, patch);
            setView((v) => (v ? { ...v, settings: r.settings } : v));
            return r.settings;
          }}
        />
      </section>

      <p className="flex items-start gap-1.5 text-[11.5px] text-ink-3" data-outbound-note>
        <ShieldCheck className="mt-0.5 size-3.5 flex-shrink-0" aria-hidden="true" />
        <span>
          {t('outboundNote', { name: agent.name })}{' '}
          <Link href={APPROVALS_HREF} className="font-medium text-brand-text hover:underline">{t('approvalsLink')}</Link>
        </span>
      </p>

      <PhoneActivityList items={view.activity} />
    </div>
  );
}
