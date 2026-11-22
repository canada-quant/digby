'use client';

/**
 * An agent's PROACTIVE tab (SUP-5): the opt-in, what it may look through
 * (only connected sources are offered), when it looks (every 2 / 4 / 8 hours
 * in working hours, a morning pass, quiet hours — in the owner's timezone),
 * the next and the last pass, "Run a pass now", and what it found: deadlines
 * with a checklist, meetings with a prep brief, open loops with a follow-up
 * draft (never sent) and decisions waiting in the inbox. Each finding can be
 * marked done, dismissed (it stays dismissed), snoozed or reopened.
 *
 * Every string comes from the `agents` catalog (en-CA / fr-CA); dates go
 * through useFormat.
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import {
  AlarmClock, CalendarClock, CalendarDays, Check, ExternalLink, FileText, Inbox, ListChecks, Loader2, Mail, Moon, Play, Radar, Reply, RotateCcw,
  Scale, Users, X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { Switch } from '@/components/ui/switch';
import { LoadErrorState } from '@/components/ui/load-error-state';
import type { ScrollableTab } from '@/components/ui/scrollable-tab-bar';
import { useFormat, useT } from '@/lib/i18n/client';
import type { Translator } from '@/lib/i18n/translate';
import {
  namedAgentErrorMessage, namedAgentsApi,
  type Finding, type FindingKind, type FindingStatus, type FindingsPage, type NamedAgent, type ProactiveSource, type ProactiveUpdate, type ProactiveView,
} from '@/lib/api/named-agents';
import { APPROVALS_HREF } from '@/lib/named-agents';
import { BTN_GHOST, BTN_PRIMARY, EmptyState } from './AgentBits';

type T = Translator<'agents'>;

const FILTERS: FindingStatus[] = ['open', 'snoozed', 'done', 'dismissed'];
const SOURCES: ProactiveSource[] = ['mail', 'calendar', 'documents'];
const HOURS = Array.from({ length: 24 }, (_, h) => h);
const PAGE = 30;
const POLL_MS = 4_000;
const SNOOZES = [{ hours: 4, key: 'snooze4h' }, { hours: 24, key: 'snoozeTomorrow' }, { hours: 24 * 7, key: 'snoozeWeek' }] as const;

const KIND_ICON: Record<FindingKind, React.ElementType> = { deadline: CalendarClock, meeting: Users, open_loop: Reply, decision: Scale };
const KIND_KEY = { deadline: 'kindDeadline', meeting: 'kindMeeting', open_loop: 'kindOpenLoop', decision: 'kindDecision' } as const;
const FILTER_KEY = { open: 'filterOpen', snoozed: 'filterSnoozed', done: 'filterDone', dismissed: 'filterDismissed' } as const;
const SOURCE_KEY: Record<string, 'sourceGmail' | 'sourceOutlook' | 'sourceGoogleCalendar' | 'sourceOutlookCalendar' | 'sourceGoogleDrive' | 'sourceOneDrive'> = {
  gmail: 'sourceGmail', outlook: 'sourceOutlook', google_calendar: 'sourceGoogleCalendar', outlook_calendar: 'sourceOutlookCalendar', google_drive: 'sourceGoogleDrive', onedrive: 'sourceOneDrive',
};
const SOURCE_UI = {
  mail: { icon: Mail, label: 'sourceMail', hint: 'sourceMailHint' },
  calendar: { icon: CalendarDays, label: 'sourceCalendar', hint: 'sourceCalendarHint' },
  documents: { icon: FileText, label: 'sourceDocuments', hint: 'sourceDocumentsHint' },
} as const;

const SELECT = 'rounded-md border border-line bg-background px-2 py-1.5 text-xs text-ink outline-none focus:border-brand-ring disabled:opacity-50';
const CARD = 'rounded-xl border border-line bg-bg-2/40 p-4';

/** Only links the browser can open safely (the server's own draft / source links). */
const safeHref = (href: unknown): string | null => (typeof href === 'string' && /^(https:\/\/|mailto:)/i.test(href) ? href : null);

/** The agent page's tabs with Proactive inserted before Settings. Pure. */
export function withProactiveTab<Id extends string>(tabs: ScrollableTab<Id>[], label: string): ScrollableTab<Id | 'proactive'>[] {
  const out: ScrollableTab<Id | 'proactive'>[] = [...tabs];
  const at = out.findIndex((x) => x.id === 'settings');
  out.splice(at < 0 ? out.length : at, 0, { id: 'proactive', label, icon: Radar });
  return out;
}

function hourOptions(t: T, max = 23) {
  return HOURS.concat(max === 24 ? [24] : []).map((h) => <option key={h} value={h}>{t('hourLabel', { hour: h })}</option>);
}

// ── One finding ──────────────────────────────────────────────────────────────

function DraftBlock({ f, t }: { f: Finding; t: T }) {
  const d = f.action?.draft;
  const loop = f.action?.loop;
  if (!d) return loop ? <p className="text-[12px] text-ink-3">{t(loop === 'waiting' ? 'loopWaiting' : 'loopPromised')}</p> : null;
  const link = safeHref(d.link);
  const links = Object.values(d.links ?? {}).map(safeHref).filter((x): x is string => !!x);
  const line = d.state === 'saved' ? t('draftSaved')
    : d.state === 'approval' ? t('draftApproval')
      : d.state === 'handoff' ? t('draftHandoff')
        : d.reason === 'pass_cap' ? t('draftCapped')
          : d.reason === 'no_recipient' ? t('draftNoRecipient')
            : t('draftFailed');
  return (
    <div className="space-y-1.5" data-finding-draft={d.state}>
      {loop && <p className="text-[12px] text-ink-3">{t(loop === 'waiting' ? 'loopWaiting' : 'loopPromised')}</p>}
      <p className={cn('text-[12px]', d.state === 'failed' ? 'text-destructive' : 'text-ink-2')}>{line}</p>
      <div className="flex flex-wrap gap-x-3 gap-y-1 text-[12px]">
        {d.state === 'saved' && link && (
          <a href={link} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-brand-text hover:underline" data-open-draft>
            <ExternalLink className="size-3" aria-hidden="true" /> {t('openDraft')}
          </a>
        )}
        {d.state === 'approval' && (
          <Link href={APPROVALS_HREF} className="inline-flex items-center gap-1 font-medium text-warn-ink hover:underline" data-approval-link>
            <Inbox className="size-3" aria-hidden="true" /> {t('reviewInInbox')}
          </Link>
        )}
        {d.state === 'handoff' && links[0] && (
          <a href={links[0]} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 font-medium text-brand-text hover:underline">
            <ExternalLink className="size-3" aria-hidden="true" /> {t('openInMailApp')}
          </a>
        )}
      </div>
      <details className="rounded-md border border-line bg-background/60 px-2.5 py-1.5 text-[12px]">
        <summary className="cursor-pointer select-none text-ink-2">{t('showDraft')}</summary>
        {d.to.length > 0 && <p className="mt-1.5 break-words text-ink-3">{t('draftTo', { to: d.to.join(', ') })}</p>}
        <p className="mt-1 font-medium text-ink">{d.subject}</p>
        <p className="mt-1 whitespace-pre-wrap break-words text-ink-2">{d.body}</p>
      </details>
    </div>
  );
}

function DecisionBlock({ f, t }: { f: Finding; t: T }) {
  const e = f.action?.escalation;
  if (!e) return null;
  const state = e.state === 'filed' ? t('decisionFiled')
    : e.state === 'refused' ? t('decisionRefused')
      : e.reason === 'quiet_hours' ? t('decisionHeldQuiet')
        : e.reason === 'daily_cap' ? t('decisionHeldCap')
          : t('decisionPending');
  return (
    <div className="space-y-1.5" data-finding-escalation={e.state}>
      {e.options && e.options.length > 0 && (
        <div>
          <p className="sr-only">{t('options')}</p>
          <ul className="flex flex-wrap gap-1.5">
            {e.options.map((o) => <li key={o} className="rounded-full border border-line px-2 py-0.5 text-[11.5px] text-ink-2">{o}</li>)}
          </ul>
        </div>
      )}
      {e.recommendation && <p className="text-[12px] text-ink-2">{t('recommendation', { text: e.recommendation })}</p>}
      <p className={cn('text-[12px]', e.state === 'refused' ? 'text-destructive' : 'text-ink-3')}>{state}</p>
      {e.state === 'filed' && (
        <Link href={APPROVALS_HREF} className="inline-flex items-center gap-1 text-[12px] font-medium text-warn-ink hover:underline" data-answer-link>
          <Inbox className="size-3" aria-hidden="true" /> {t('answerInInbox')}
        </Link>
      )}
    </div>
  );
}

function PrepBlock({ f, t }: { f: Finding; t: T }) {
  const p = f.action?.prep;
  if (!p) return null;
  return (
    <div className="space-y-2 rounded-md border border-line bg-background/60 p-2.5 text-[12px]" data-finding-prep>
      <p className="font-medium text-ink">{t('prepBrief')}</p>
      {p.attendees.length > 0 && <p className="text-ink-2"><span className="text-ink-3">{t('attendees')} · </span>{p.attendees.join(', ')}</p>}
      {p.related.length > 0 && (
        <div>
          <p className="text-ink-3">{t('related')}</p>
          <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-ink-2">
            {p.related.map((r) => {
              const href = safeHref(r.link);
              return <li key={`${r.source}:${r.id}`} className="break-words">{href ? <a href={href} target="_blank" rel="noopener noreferrer" className="hover:underline">{r.title}</a> : r.title}</li>;
            })}
          </ul>
        </div>
      )}
      {p.openQuestions.length > 0 && (
        <div>
          <p className="text-ink-3">{t('openQuestions')}</p>
          <ul className="mt-0.5 list-disc space-y-0.5 pl-4 text-ink-2">{p.openQuestions.map((q) => <li key={q} className="break-words">{q}</li>)}</ul>
        </div>
      )}
    </div>
  );
}

function FindingCard({ f, t, busy, onAct }: { f: Finding; t: T; busy: boolean; onAct: (f: Finding, status: FindingStatus, snoozeHours?: number) => void }) {
  const fmt = useFormat();
  const [snoozing, setSnoozing] = useState(false);
  const Icon = KIND_ICON[f.kind] ?? ListChecks;
  const source = SOURCE_KEY[f.source] ? t(SOURCE_KEY[f.source]) : null;
  const sourceLink = safeHref(f.action?.link);
  const resolved = f.status !== 'open';
  return (
    <li className={cn(CARD, 'space-y-2.5', resolved && 'opacity-80')} data-finding={f.id} data-finding-kind={f.kind} data-finding-status={f.status}>
      <div className="flex items-start gap-3">
        <span className="mt-0.5 flex size-7 flex-shrink-0 items-center justify-center rounded-full border border-line text-ink-3" aria-hidden="true">
          <Icon className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="rounded-full border border-line px-1.5 py-px text-[10.5px] font-medium text-ink-3">{t(KIND_KEY[f.kind])}</span>
            {f.dueAt && <span className="text-[11px] text-ink-3" title={new Date(f.dueAt).toLocaleString()}>{t('due', { when: fmt.relativeLong(f.dueAt) })}</span>}
            {f.status === 'snoozed' && f.snoozedUntil && <span className="text-[11px] text-ink-3">{t('snoozedUntil', { when: fmt.relativeLong(f.snoozedUntil) })}</span>}
          </div>
          <p className="break-words text-[13px] font-medium text-ink" data-finding-title>{f.title}</p>
          {f.summary && <p className="break-words text-[12px] leading-[1.45] text-ink-2">{f.summary}</p>}
          {source && (sourceLink
            ? <a href={sourceLink} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[11.5px] text-ink-3 hover:text-ink hover:underline"><ExternalLink className="size-3" aria-hidden="true" /> {t('openSource', { source })}</a>
            : <p className="text-[11.5px] text-ink-3">{source}</p>)}
        </div>
      </div>

      {f.kind === 'deadline' && f.action?.checklist?.length ? (
        <div className="text-[12px]" data-finding-checklist>
          <p className="font-medium text-ink">{t('checklist')}</p>
          <ul className="mt-1 space-y-0.5 text-ink-2">
            {f.action.checklist.map((c) => <li key={c} className="flex gap-1.5 break-words"><Check className="mt-0.5 size-3 flex-shrink-0 text-ink-3" aria-hidden="true" />{c}</li>)}
          </ul>
        </div>
      ) : null}
      {f.kind === 'meeting' && <PrepBlock f={f} t={t} />}
      {f.kind === 'open_loop' && <DraftBlock f={f} t={t} />}
      {f.kind === 'decision' && <DecisionBlock f={f} t={t} />}

      <div className="flex flex-wrap items-center gap-2 border-t border-line/60 pt-2.5">
        {resolved ? (
          <button type="button" className={BTN_GHOST} disabled={busy} onClick={() => onAct(f, 'open')} data-finding-action="open">
            <RotateCcw className="size-3.5" aria-hidden="true" /> {t('reopen')}
          </button>
        ) : (
          <>
            <button type="button" className={BTN_GHOST} disabled={busy} onClick={() => onAct(f, 'done')} data-finding-action="done">
              <Check className="size-3.5" aria-hidden="true" /> {t('markDone')}
            </button>
            <button type="button" className={BTN_GHOST} disabled={busy} onClick={() => setSnoozing((s) => !s)} aria-expanded={snoozing} data-finding-action="snooze">
              <AlarmClock className="size-3.5" aria-hidden="true" /> {t('snooze')}
            </button>
            <button type="button" className={BTN_GHOST} disabled={busy} onClick={() => onAct(f, 'dismissed')} data-finding-action="dismissed">
              <X className="size-3.5" aria-hidden="true" /> {t('dismiss')}
            </button>
          </>
        )}
        {busy && <Loader2 className="size-3.5 animate-spin text-ink-3" aria-hidden="true" />}
      </div>
      {snoozing && !resolved && (
        <div className="flex flex-wrap gap-1.5" data-snooze-options>
          {SNOOZES.map((s) => (
            <button key={s.hours} type="button" disabled={busy} className="rounded-full border border-line px-2.5 py-1 text-[11.5px] text-ink-2 hover:bg-hover disabled:opacity-40 [@media(pointer:coarse)]:min-h-11"
              onClick={() => { setSnoozing(false); onAct(f, 'snoozed', s.hours); }} data-snooze-hours={s.hours}>
              {t(s.key)}
            </button>
          ))}
        </div>
      )}
    </li>
  );
}

// ── The tab ──────────────────────────────────────────────────────────────────

export function AgentProactive({ agent }: { agent: Pick<NamedAgent, 'id' | 'name' | 'status'> }) {
  const t = useT('agents');
  const fmt = useFormat();
  const ids = useId();
  const [view, setView] = useState<ProactiveView | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [starting, setStarting] = useState(false);
  const [filter, setFilter] = useState<FindingStatus>('open');
  const [page, setPage] = useState<FindingsPage | null>(null);
  const [findingsLoading, setFindingsLoading] = useState(true);
  const [findingsError, setFindingsError] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const reqF = useRef(0);

  const loadView = useCallback(async () => {
    setLoading(true);
    setLoadError(false);
    try {
      setView(await namedAgentsApi.proactive(agent.id));
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, [agent.id]);

  const loadFindings = useCallback(async (status: FindingStatus) => {
    const n = ++reqF.current;
    setFindingsLoading(true);
    setFindingsError(false);
    try {
      const p = await namedAgentsApi.findings(agent.id, { status, limit: PAGE });
      if (n === reqF.current) setPage(p);
    } catch {
      if (n === reqF.current) setFindingsError(true);
    } finally {
      if (n === reqF.current) setFindingsLoading(false);
    }
  }, [agent.id]);

  useEffect(() => { void loadView(); }, [loadView]);
  useEffect(() => { void loadFindings(filter); }, [loadFindings, filter]);

  // While a pass runs, check back until it is done, then show what it found.
  const running = view?.running === true;
  useEffect(() => {
    if (!running) return;
    const timer = setTimeout(() => {
      namedAgentsApi.proactive(agent.id).then((v) => {
        setView(v);
        if (!v.running) void loadFindings(filter);
      }).catch(() => undefined);
    }, POLL_MS);
    return () => clearTimeout(timer);
  }, [running, view, agent.id, filter, loadFindings]);

  const save = async (patch: ProactiveUpdate) => {
    setSaving(true);
    try {
      const v = await namedAgentsApi.updateProactive(agent.id, patch);
      setView(v);
      if (patch.enabled !== undefined) toast.success(v.enabled ? t('turnedOn') : t('turnedOff'));
    } catch (err) {
      toast.error(namedAgentErrorMessage(err, t('saveFailed')));
    } finally {
      setSaving(false);
    }
  };

  const runNow = async () => {
    setStarting(true);
    try {
      await namedAgentsApi.runProactive(agent.id);
      setView((v) => (v ? { ...v, running: true } : v));
      toast.success(t('runStarted'));
    } catch (err) {
      toast.error(namedAgentErrorMessage(err, t('runFailed')));
    } finally {
      setStarting(false);
    }
  };

  const act = async (f: Finding, status: FindingStatus, snoozeHours?: number) => {
    setBusyId(f.id);
    try {
      const updated = await namedAgentsApi.updateFinding(agent.id, f.id, { status, ...(snoozeHours ? { snoozeHours } : {}) });
      setPage((p) => {
        if (!p) return p;
        const counts = { ...p.counts, [f.status]: Math.max(0, p.counts[f.status] - 1), [updated.status]: p.counts[updated.status] + 1 };
        const findings = updated.status === filter ? p.findings.map((x) => (x.id === f.id ? updated : x)) : p.findings.filter((x) => x.id !== f.id);
        return { ...p, findings, counts };
      });
    } catch (err) {
      toast.error(namedAgentErrorMessage(err, t('actionFailed')));
    } finally {
      setBusyId(null);
    }
  };

  const more = async () => {
    if (!page?.nextCursor) return;
    setLoadingMore(true);
    try {
      const next = await namedAgentsApi.findings(agent.id, { status: filter, before: page.nextCursor, limit: PAGE });
      setPage((p) => (p ? { ...next, findings: [...p.findings, ...next.findings] } : next));
    } catch {
      toast.error(t('findingsLoadFailed'));
    } finally {
      setLoadingMore(false);
    }
  };

  if (loading && !view) {
    return (
      <div aria-busy="true" aria-label={t('loadingProactive')} className="space-y-3" data-agent-proactive="loading">
        <span className="block h-24 w-full animate-pulse rounded-xl bg-hover" />
        <span className="block h-32 w-full animate-pulse rounded-xl bg-hover" />
        <span className="block h-40 w-full animate-pulse rounded-xl bg-hover" />
      </div>
    );
  }
  if (loadError || !view) return <LoadErrorState message={t('loadFailed')} onRetry={() => void loadView()} retrying={loading} />;

  const s = view.settings;
  const active = view.agentStatus === 'active';
  const lastStats = view.lastPass?.stats;
  const lastWhen = view.lastPass?.at ? fmt.relativeLong(view.lastPass.at) : '';
  const lastLine = !view.lastPass?.at ? null
    : view.lastPass.status?.startsWith('error') ? t('lastPassFailed', { when: lastWhen })
      : view.lastPass.status === 'skipped:no_sources' ? t('lastPassNoSources', { when: lastWhen })
        : lastStats && lastStats.new > 0 ? t('lastPassNew', { when: lastWhen, count: lastStats.new })
          : t('lastPassNothing', { when: lastWhen });
  const providerName = (p: string) => (p === 'google' ? t('providerGoogle') : t('providerMicrosoft'));

  return (
    <div className="space-y-5" data-agent-proactive>
      {/* The switch, the status and "run now" */}
      <section className={CARD} aria-labelledby={`${ids}-title`}>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-1">
            <h3 id={`${ids}-title`} className="flex items-center gap-1.5 text-[14px] font-semibold text-ink">
              <Radar className="size-4 text-brand-text" aria-hidden="true" /> {t('title')}
            </h3>
            <p className="max-w-prose text-[12.5px] leading-relaxed text-ink-2">{t('intro', { name: agent.name })}</p>
            <p className="text-[12px] font-medium text-ink-2">{t('neverSends')}</p>
          </div>
          <div className="flex flex-shrink-0 items-center gap-2">
            <Switch id={`${ids}-on`} checked={view.enabled} disabled={saving} onCheckedChange={(on) => void save({ enabled: on })} data-proactive-toggle />
            <label htmlFor={`${ids}-on`} className="text-[12.5px] font-medium text-ink">{t('toggleLabel')}</label>
          </div>
        </div>
        {view.enabled && (
          <div className="mt-3 flex flex-col gap-2 border-t border-line/60 pt-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-0.5 text-[12px] text-ink-2" data-proactive-status>
              {!active ? (
                <p className="text-warn-ink">{t(view.agentStatus === 'stopped' ? 'stoppedNote' : 'pausedNote', { name: agent.name })}</p>
              ) : view.nextPassAt ? (
                <p data-next-pass><span title={new Date(view.nextPassAt).toLocaleString()}>{t('nextPass', { when: fmt.relativeLong(view.nextPassAt) })}</span></p>
              ) : (
                <p>{t('noNextPass')}</p>
              )}
              {lastLine && <p className="text-ink-3">{lastLine}</p>}
            </div>
            <button type="button" className={BTN_PRIMARY} disabled={!active || running || starting} onClick={() => void runNow()} data-run-now>
              {running || starting ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Play className="size-3.5" aria-hidden="true" />}
              {running ? t('running') : t('runNow')}
            </button>
          </div>
        )}
      </section>

      {/* What it looks through */}
      <section className={CARD} aria-labelledby={`${ids}-sources`}>
        <h3 id={`${ids}-sources`} className="mb-2.5 text-[13px] font-semibold text-ink">{t('sourcesHeading')}</h3>
        <ul className="grid gap-2 sm:grid-cols-3">
          {SOURCES.map((src) => {
            const ui = SOURCE_UI[src];
            const Icon = ui.icon;
            const providers = view.available[src];
            const connected = providers.length > 0;
            return (
              <li key={src} className={cn('rounded-lg border border-line p-2.5', !connected && 'opacity-70')} data-source={src} data-source-connected={connected}>
                <div className="flex items-center gap-2">
                  <input
                    id={`${ids}-src-${src}`}
                    type="checkbox"
                    className="size-4 accent-(--color-brand)"
                    checked={connected && s.sources[src]}
                    disabled={!connected || saving}
                    onChange={(e) => void save({ sources: { [src]: e.target.checked } })}
                  />
                  <label htmlFor={`${ids}-src-${src}`} className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-ink">
                    <Icon className="size-3.5 text-ink-3" aria-hidden="true" /> {t(ui.label)}
                  </label>
                </div>
                <p className="mt-1 text-[11.5px] leading-snug text-ink-3">{t(ui.hint)}</p>
                <p className="mt-1 text-[11.5px] text-ink-2">
                  {connected ? t('connectedVia', { providers: providers.map(providerName).join(', ') }) : (
                    <>{t('notConnected')} <Link href="/account?tab=integrations" className="font-medium text-brand-text hover:underline">{t('connectLink')}</Link></>
                  )}
                </p>
              </li>
            );
          })}
        </ul>
      </section>

      {/* When */}
      <section className={CARD} aria-labelledby={`${ids}-when`}>
        <h3 id={`${ids}-when`} className="mb-2.5 text-[13px] font-semibold text-ink">{t('whenHeading')}</h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-2">
            <label htmlFor={`${ids}-cadence`} className="block text-[12px] text-ink-3">{t('cadenceLabel')}</label>
            <select id={`${ids}-cadence`} className={cn(SELECT, 'w-full')} value={s.cadenceHours} disabled={saving} onChange={(e) => void save({ cadenceHours: Number(e.target.value) })}>
              {view.limits.cadenceHours.map((h) => <option key={h} value={h}>{t('cadenceOption', { hours: h })}</option>)}
            </select>
            <label className="flex items-center gap-2 text-[12.5px] text-ink">
              <input type="checkbox" className="size-4 accent-(--color-brand)" checked={s.morningPass} disabled={saving} onChange={(e) => void save({ morningPass: e.target.checked })} />
              {t('morningPass')}
            </label>
            <label className="flex items-center gap-2 text-[12.5px] text-ink">
              <input type="checkbox" className="size-4 accent-(--color-brand)" checked={s.weekdaysOnly} disabled={saving} onChange={(e) => void save({ weekdaysOnly: e.target.checked })} />
              {t('weekdaysOnly')}
            </label>
          </div>
          <div className="space-y-2">
            <p className="flex items-center gap-1.5 text-[12px] text-ink-3"><CalendarClock className="size-3.5" aria-hidden="true" /> {t('workHours')}</p>
            <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink-2">
              <select aria-label={t('workStartLabel')} className={SELECT} value={s.workStartHour} disabled={saving} onChange={(e) => void save({ workStartHour: Number(e.target.value) })}>{hourOptions(t)}</select>
              <span>{t('rangeTo')}</span>
              <select aria-label={t('workEndLabel')} className={SELECT} value={s.workEndHour} disabled={saving} onChange={(e) => void save({ workEndHour: Number(e.target.value) })}>{hourOptions(t, 24).slice(1)}</select>
            </div>
            <p className="flex items-center gap-1.5 text-[12px] text-ink-3"><Moon className="size-3.5" aria-hidden="true" /> {t('quietHours')}</p>
            <div className="flex flex-wrap items-center gap-2 text-[12px] text-ink-2">
              <select aria-label={t('quietStartLabel')} className={SELECT} value={s.quietStartHour} disabled={saving} onChange={(e) => void save({ quietStartHour: Number(e.target.value) })}>{hourOptions(t)}</select>
              <span>{t('rangeTo')}</span>
              <select aria-label={t('quietEndLabel')} className={SELECT} value={s.quietEndHour} disabled={saving} onChange={(e) => void save({ quietEndHour: Number(e.target.value) })}>{hourOptions(t)}</select>
            </div>
            <p className="text-[11.5px] text-ink-3">{t('quietHint')}</p>
          </div>
        </div>
        <div className="mt-3 space-y-1 border-t border-line/60 pt-2.5 text-[11.5px] text-ink-3">
          <p data-timezone-note>{view.timezoneKnown ? t('timezoneNote', { tz: view.timezone }) : t('timezoneUnknown')}</p>
          <p>{t('limitsNote', { perPass: view.limits.newPerPassMax, perDay: view.limits.escalationsPerDayMax })}</p>
        </div>
      </section>

      {/* Findings */}
      <section aria-labelledby={`${ids}-findings`} data-findings>
        <div className="mb-2.5 flex flex-wrap items-center gap-2">
          <h3 id={`${ids}-findings`} className="text-[13px] font-semibold text-ink">{t('findingsHeading')}</h3>
          <span className="flex-1" />
          <div role="group" aria-label={t('filterLabel')} className="flex flex-wrap gap-1">
            {FILTERS.map((f) => (
              <button
                key={f}
                type="button"
                aria-pressed={filter === f}
                onClick={() => setFilter(f)}
                className={cn('inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11.5px] [@media(pointer:coarse)]:min-h-11',
                  filter === f ? 'border-brand-ring bg-brand-soft font-medium text-brand-text' : 'border-line text-ink-2 hover:bg-hover')}
                data-filter={f}
              >
                {t(FILTER_KEY[f])}
                {page && page.counts[f] > 0 && <span className="tabular-nums text-ink-3">{page.counts[f]}</span>}
              </button>
            ))}
          </div>
        </div>
        {findingsError && !page ? (
          <LoadErrorState message={t('findingsLoadFailed')} onRetry={() => void loadFindings(filter)} retrying={findingsLoading} />
        ) : findingsLoading && !page ? (
          <div aria-busy="true" className="space-y-2">
            <span className="block h-20 w-full animate-pulse rounded-xl bg-hover" />
            <span className="block h-20 w-full animate-pulse rounded-xl bg-hover" />
          </div>
        ) : !page || page.findings.length === 0 ? (
          <EmptyState
            icon={Radar}
            title={filter !== 'open' ? t('emptyOtherTitle') : view.enabled ? t('emptyOpenTitle') : t('emptyOffTitle')}
            body={filter !== 'open' ? t('emptyOther') : view.enabled ? t('emptyOpen', { name: agent.name }) : t('emptyOff', { name: agent.name })}
          />
        ) : (
          <>
            <ul className="space-y-2.5">
              {page.findings.map((f) => <FindingCard key={f.id} f={f} t={t} busy={busyId === f.id} onAct={(x, st, h) => void act(x, st, h)} />)}
            </ul>
            {page.nextCursor && (
              <div className="mt-3 flex justify-center">
                <button type="button" onClick={() => void more()} disabled={loadingMore} className={BTN_GHOST}>
                  {loadingMore && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('showMore')}
                </button>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
