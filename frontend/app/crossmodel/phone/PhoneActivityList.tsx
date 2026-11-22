'use client';

/**
 * SUP-7 — recent calls and texts on a line, as transcript cards: who, when,
 * how long, the status and the cost estimate; a call's transcript opens in
 * place (the caller's words are theirs — shown as text, never as markup);
 * a link to the conversation the call or text belongs to. Every string comes
 * from the `telephony` catalog; dates through useFormat.
 */

import { useState } from 'react';
import Link from 'next/link';
import { MessageSquareText, PhoneCall, PhoneIncoming, PhoneOutgoing, Voicemail } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useFormat, useT } from '@/lib/i18n/client';
import type { Translator } from '@/lib/i18n/translate';
import { formatCost, type CallItem, type PhoneActivityItem, type TextItem } from '@/lib/api/telephony';
import { chatHref } from '@/lib/named-agents';

type T = Translator<'telephony'>;

const KIND_KEY = { owner: 'kindOwner', allowed: 'kindAllowed', unknown: 'kindUnknown', recipient: 'kindRecipient' } as const;

export function statusKey(status: string): Parameters<T>[0] | null {
  switch (status) {
    case 'sent': case 'delivered': return 'stSent';
    case 'replied': return 'stAnswered';
    case 'held': return 'stHeld';
    case 'ignored': case 'unrouted': return 'stIgnored';
    case 'noted': return 'stNoted';
    case 'opt_out': return 'stOptOut';
    case 'opt_in': return 'stOptIn';
    case 'blocked': case 'handoff': case 'no_reply': return 'stBlocked';
    case 'failed': case 'refused': case 'undelivered': return 'stFailed';
    case 'queued': case 'replying': case 'received': return 'stQueued';
    case 'completed': case 'in_progress': return 'stCompleted';
    case 'no_answer': case 'busy': case 'canceled': return 'stNoAnswer';
    default: return null;
  }
}

/** USD through Intl, so the estimate reads naturally in English and in French. */
export const usd = (fmt: ReturnType<typeof useFormat>) => (n: number) => fmt.number(n, { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** "≈ $0.03"; an amount under a cent already reads "< $0.01". */
const costLabel = (t: T, cost: string) => (cost.startsWith('<') ? cost : t('costEstimate', { cost }));

function duration(sec: number): string {
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
}

function CallCard({ c, t }: { c: CallItem; t: T }) {
  const fmt = useFormat();
  const [open, setOpen] = useState(false);
  const who = c.callerKind === 'owner' ? t('whoYou') : c.remote;
  const Icon = c.mode === 'voicemail' ? Voicemail : c.direction === 'outbound' ? PhoneOutgoing : PhoneIncoming;
  const st = statusKey(c.status);
  const lines = c.transcript ?? [];
  return (
    <li className="rounded-lg border border-line bg-bg-2/40 p-3" data-phone-call={c.id}>
      <div className="flex flex-wrap items-center gap-2">
        <Icon className="size-4 text-ink-2" aria-hidden="true" />
        <span className="text-[13px] font-medium text-ink">{t(c.direction === 'outbound' ? 'callTo' : 'callFrom', { who })}</span>
        <span className="rounded-full border border-line px-1.5 py-0.5 text-[10.5px] text-ink-3">{t(KIND_KEY[c.callerKind] ?? 'kindUnknown')}</span>
        <span className="ml-auto text-[11px] text-ink-3">{fmt.relative(c.at)}</span>
      </div>
      <p className="mt-1 flex flex-wrap gap-x-2 text-[11.5px] text-ink-3">
        <span>{duration(c.durationSec)}</span>
        {c.mode === 'voicemail' ? <span>{t('modeVoicemail')}</span> : c.mode === 'declined' ? <span>{t('modeDeclined')}</span> : <span>{t('turns', { count: c.turns })}</span>}
        {st && <span>{t(st)}</span>}
        {c.costEstimateMicros > 0 && <span>{costLabel(t, formatCost(c.costEstimateMicros, usd(fmt)))}</span>}
      </p>
      <div className="mt-2 flex flex-wrap gap-3 text-[12px]">
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="font-medium text-brand-text hover:underline" data-toggle-transcript>
          {open ? t('hideTranscript') : t('showTranscript')}
        </button>
        {c.chatId && (
          <Link href={chatHref(c.chatId)} className="inline-flex items-center gap-1 text-ink-2 hover:underline">
            <MessageSquareText className="size-3" aria-hidden="true" /> {t('openConversation')}
          </Link>
        )}
      </div>
      {open && (
        <ol className="mt-2 space-y-1.5 border-l-2 border-line pl-3 text-[12.5px]" data-transcript>
          {lines.length === 0 && <li className="italic text-ink-3">{t('noTranscript')}</li>}
          {lines.map((l, i) => (
            <li key={i} className="break-words">
              <span className={cn('font-medium', l.speaker === 'caller' ? 'text-ink' : 'text-brand-text')}>
                {t(l.speaker === 'caller' ? 'speakerCaller' : l.speaker === 'agent' ? 'speakerAgent' : 'speakerSystem')}
              </span>
              <span className="text-ink-3"> · </span>
              <span className="whitespace-pre-wrap text-ink-2">{l.text}</span>
            </li>
          ))}
        </ol>
      )}
    </li>
  );
}

function TextCard({ m, t }: { m: TextItem; t: T }) {
  const fmt = useFormat();
  const st = statusKey(m.status);
  const who = m.senderKind === 'owner' ? t('whoYou') : m.remote;
  return (
    <li className="rounded-lg border border-line bg-bg-2/40 p-3" data-phone-text={m.id}>
      <div className="flex flex-wrap items-center gap-2">
        <MessageSquareText className="size-4 text-ink-2" aria-hidden="true" />
        <span className="text-[13px] font-medium text-ink">{t(m.direction === 'outbound' ? 'textTo' : 'textFrom', { who })}</span>
        {st && <span className="rounded-full border border-line px-1.5 py-0.5 text-[10.5px] text-ink-3">{t(st)}</span>}
        <span className="ml-auto text-[11px] text-ink-3">{fmt.relative(m.at)}</span>
      </div>
      {m.body ? <p className="mt-1.5 whitespace-pre-wrap break-words text-[12.5px] text-ink-2">{m.body}</p> : <p className="mt-1.5 text-[12px] italic text-ink-3">{t('bodyCleared')}</p>}
      <p className="mt-1 flex flex-wrap gap-x-2 text-[11px] text-ink-3">
        <span>{t('segments', { count: m.segments })}</span>
        {m.costEstimateMicros > 0 && <span>{costLabel(t, formatCost(m.costEstimateMicros, usd(fmt)))}</span>}
      </p>
    </li>
  );
}

export function PhoneActivityList({ items }: { items: PhoneActivityItem[] }) {
  const t = useT('telephony');
  return (
    <section className="space-y-2" data-phone-activity>
      <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-ink"><PhoneCall className="size-3.5" aria-hidden="true" /> {t('activityTitle')}</h3>
      {items.length === 0 ? (
        <p className="rounded-lg border border-dashed border-line px-4 py-6 text-center text-[12.5px] text-ink-3" data-phone-activity-empty>{t('activityEmpty')}</p>
      ) : (
        <ul className="space-y-2">
          {items.map((it) => (it.kind === 'call' ? <CallCard key={`c-${it.id}`} c={it} t={t} /> : <TextCard key={`t-${it.id}`} m={it} t={t} />))}
        </ul>
      )}
    </section>
  );
}
