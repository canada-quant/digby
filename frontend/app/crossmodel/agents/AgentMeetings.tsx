'use client';

/**
 * An agent's Meetings tab (SUP-4): send it to a Google Meet, Zoom or Teams
 * meeting now, watch the meeting it is in (live view), see what it will join
 * from your calendar, open past meetings (summary + transcript) and change its
 * meeting settings — the calendar opt-in and filters, how it behaves in the
 * meeting, and what it may use there.
 *
 * It never joins anything on its own: only a link sent here, or calendar
 * events after you switch auto-join on. Copy: the `meetings` i18n namespace.
 */

import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { CalendarClock, ChevronRight, Loader2, Send, Settings2, ShieldCheck, Video } from 'lucide-react';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { useFormat, useT } from '@/lib/i18n/client';
import { namedAgentErrorMessage, type NamedAgent } from '@/lib/api/named-agents';
import { meetingsApi, type MeetingSettings, type MeetingSummary, type MeetingsMeta, type UpcomingAutoJoin } from '@/lib/api/meetings';
import { MEETING_PLATFORM_LABEL, detectMeetingLink, skipReasonKey, validateSendDraft, whenLabel, type SendDraft, type SendDraftErrors } from '@/lib/meetings';
import { BTN_GHOST, BTN_PRIMARY, EmptyState, INPUT } from './AgentBits';
import { MeetingStatePill, MeetingView, useDuration } from './MeetingView';

const CARD = 'rounded-xl border border-line p-4';

// ── Send to a meeting ───────────────────────────────────────────────────────

export function SendToMeetingForm({ agent, meta, disabledReason, onStarted }: {
  agent: Pick<NamedAgent, 'id' | 'name'>;
  meta: MeetingsMeta;
  disabledReason: string | null;
  onStarted: (m: MeetingSummary) => void;
}) {
  const t = useT('meetings');
  const ids = useId();
  const [draft, setDraft] = useState<SendDraft>({ url: '', title: '' });
  const [errors, setErrors] = useState<SendDraftErrors>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const platform = useMemo(() => detectMeetingLink(draft.url), [draft.url]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const v = validateSendDraft(draft, meta.limits);
    setErrors(v);
    setServerError(null);
    if (Object.keys(v).length) return;
    setSaving(true);
    try {
      const m = await meetingsApi.start(agent.id, { url: draft.url.trim(), ...(draft.title.trim() ? { title: draft.title.trim() } : {}) });
      setDraft({ url: '', title: '' });
      toast.success(t('joiningToast', { name: agent.name }));
      onStarted(m);
    } catch (err) {
      setServerError(namedAgentErrorMessage(err, t('startFailed')));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate className={cn(CARD, 'space-y-2')} data-send-to-meeting aria-label={t('sendTitle')}>
      <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-ink"><Send className="size-3.5" aria-hidden="true" /> {t('sendTitle')}</h3>
      <p className="text-[12px] text-ink-3">{t(meta.announceOnJoin ? 'sendIntroAnnounce' : 'sendIntroQuiet', { name: agent.name })}</p>
      <div className="flex flex-col gap-2 sm:flex-row">
        <div className="min-w-0 flex-1">
          <label htmlFor={`${ids}-url`} className="sr-only">{t('meetingLink')}</label>
          <input
            id={`${ids}-url`}
            type="url"
            inputMode="url"
            autoComplete="off"
            value={draft.url}
            onChange={(e) => { setDraft((d) => ({ ...d, url: e.target.value })); setErrors((x) => ({ ...x, url: undefined })); }}
            placeholder={t('linkPlaceholder')}
            aria-invalid={!!errors.url}
            aria-describedby={errors.url ? `${ids}-url-err` : undefined}
            disabled={!!disabledReason || saving}
            className={INPUT}
            maxLength={meta.limits.urlMax}
          />
          {platform && !errors.url && <p className="mt-1 text-[11px] text-ink-3" data-detected-platform={platform}>{t('detectedLink', { platform: MEETING_PLATFORM_LABEL[platform] })}</p>}
          {errors.url && <p id={`${ids}-url-err`} role="alert" className="mt-1 text-[11.5px] text-destructive">{t(errors.url)}</p>}
        </div>
        <div className="sm:w-56">
          <label htmlFor={`${ids}-title`} className="sr-only">{t('titleLabel')}</label>
          <input
            id={`${ids}-title`}
            value={draft.title}
            onChange={(e) => { setDraft((d) => ({ ...d, title: e.target.value })); setErrors((x) => ({ ...x, title: undefined })); }}
            placeholder={t('titleLabel')}
            aria-invalid={!!errors.title}
            disabled={!!disabledReason || saving}
            className={INPUT}
            maxLength={meta.limits.titleMax + 1}
          />
          {errors.title && <p role="alert" className="mt-1 text-[11.5px] text-destructive">{t(errors.title, { max: meta.limits.titleMax })}</p>}
        </div>
        <button type="submit" disabled={!!disabledReason || saving} className={cn(BTN_PRIMARY, 'w-full sm:w-auto')}>
          {saving ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <Video className="size-3.5" aria-hidden="true" />} {t('joinNow')}
        </button>
      </div>
      {disabledReason && <p className="text-[11.5px] text-ink-3" data-send-disabled>{disabledReason}</p>}
      {serverError && <p role="alert" className="text-[11.5px] text-destructive">{serverError}</p>}
    </form>
  );
}

// ── Upcoming auto-joins ─────────────────────────────────────────────────────

function UpcomingAutoJoins({ agentId, autoJoin }: { agentId: string; autoJoin: boolean }) {
  const t = useT('meetings');
  const { intl } = useFormat();
  const [events, setEvents] = useState<UpcomingAutoJoin[] | null>(null);
  const [sources, setSources] = useState<string[]>([]);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const r = await meetingsApi.upcoming(agentId);
      setEvents(r.events);
      setSources(r.sources);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [agentId]);

  useEffect(() => { if (autoJoin) void load(); }, [autoJoin, load]);

  const verdict = (e: UpcomingAutoJoin) => {
    if (e.willJoin) return e.joinAt ? t('joinsAt', { time: new Date(e.joinAt).toLocaleTimeString(intl, { hour: '2-digit', minute: '2-digit' }) }) : t('joinsAtStart');
    const key = skipReasonKey(e.reason);
    return key ? t(key) : t('skipped');
  };

  return (
    <section className={CARD} aria-label={t('upcomingAria')} data-upcoming>
      <h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-semibold text-ink"><CalendarClock className="size-3.5" aria-hidden="true" /> {t('upcomingTitle')}</h3>
      {!autoJoin ? (
        <p className="text-[12px] text-ink-3">{t('autoJoinOff')}</p>
      ) : loading && !events ? (
        <div className="flex items-center gap-2 text-[12px] text-ink-3"><Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> {t('readingCalendar')}</div>
      ) : error ? (
        <LoadErrorState message={t('calendarError')} onRetry={() => void load()} retrying={loading} />
      ) : !events?.length ? (
        <p className="text-[12px] text-ink-3" data-upcoming-empty>{sources.length ? t('noUpcoming') : t('noCalendar')}</p>
      ) : (
        <ul className="divide-y divide-line">
          {events.map((e, i) => (
            <li key={`${e.start}-${i}`} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 py-2 text-[12.5px]" data-upcoming-row={e.willJoin ? 'join' : 'skip'}>
              <span className="min-w-0 flex-1 truncate font-medium text-ink">{e.title || t('untitledEvent')}</span>
              <span className="text-ink-3">{[whenLabel(e.start, intl), e.platform ? MEETING_PLATFORM_LABEL[e.platform] : null].filter(Boolean).join(' · ')}</span>
              <span className={cn('w-full text-[11px] sm:w-auto', e.willJoin ? 'text-success-strong' : 'text-ink-3')}>{verdict(e)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ── Settings ────────────────────────────────────────────────────────────────

function ToggleRow({ label, hint, checked, onChange, disabled, name }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; name: string }) {
  return (
    <label className={cn('flex items-start justify-between gap-3 py-2', disabled && 'opacity-60')} data-setting={name}>
      <span className="min-w-0 text-[12.5px] text-ink">
        {label}
        {hint && <span className="block text-[11px] text-ink-3">{hint}</span>}
      </span>
      <Switch checked={checked} onCheckedChange={onChange} disabled={disabled} aria-label={label} className="mt-0.5 flex-shrink-0" />
    </label>
  );
}

export function MeetingSettingsForm({ agentId, meta, initial, onSaved }: { agentId: string; meta: MeetingsMeta; initial: MeetingSettings; onSaved: (s: MeetingSettings) => void }) {
  const t = useT('meetings');
  const ids = useId();
  const [s, setS] = useState<MeetingSettings>(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [announce, setAnnounce] = useState(meta.announceOnJoin);
  useEffect(() => setS(initial), [initial]);
  const dirty = JSON.stringify(s) !== JSON.stringify(initial);
  const set = <K extends keyof MeetingSettings>(k: K, v: MeetingSettings[K]) => setS((x) => ({ ...x, [k]: v }));

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (s.keyword.length > meta.limits.keywordMax) { setError(t('keywordTooLong', { max: meta.limits.keywordMax })); return; }
    setSaving(true);
    setError(null);
    try {
      const patch: Partial<MeetingSettings> = {};
      for (const k of Object.keys(s) as Array<keyof MeetingSettings>) {
        if (s[k] !== initial[k]) (patch as Record<string, unknown>)[k] = s[k];
      }
      const saved = await meetingsApi.updateSettings(agentId, patch);
      onSaved(saved);
      toast.success(t('settingsSaved'));
    } catch (err) {
      setError(namedAgentErrorMessage(err, t('settingsSaveFailed')));
    } finally {
      setSaving(false);
    }
  };

  const setAdminAnnounce = async (v: boolean) => {
    setAnnounce(v);
    try {
      await meetingsApi.setAdmin({ announceOnJoin: v });
      toast.message(v ? t('announceOnToast') : t('announceOffToast'));
    } catch (err) {
      setAnnounce(!v);
      toast.error(namedAgentErrorMessage(err, t('changeFailed')));
    }
  };

  const leadInput = (
    <input id={`${ids}-lead`} type="number" min={meta.limits.leadMinutesMin} max={meta.limits.leadMinutesMax} value={s.leadMinutes} disabled={!s.autoJoin}
      aria-label={t('leadAria')}
      onChange={(e) => set('leadMinutes', Math.max(meta.limits.leadMinutesMin, Math.min(meta.limits.leadMinutesMax, Math.floor(Number(e.target.value) || 0))))}
      className={cn(INPUT, 'mx-1 inline-block w-16')} />
  );
  const legend = 'mb-1 text-[11px] font-semibold uppercase tracking-wide text-ink-3';

  return (
    <form onSubmit={save} noValidate className={cn(CARD, 'space-y-1')} aria-label={t('settingsTitle')} data-meeting-settings>
      <h3 className="mb-1 flex items-center gap-1.5 text-[13px] font-semibold text-ink"><Settings2 className="size-3.5" aria-hidden="true" /> {t('settingsTitle')}</h3>

      <fieldset className="divide-y divide-line">
        <legend className={legend}>{t('legendCalendar')}</legend>
        <ToggleRow name="autoJoin" label={t('autoJoinLabel')} hint={t('autoJoinHint')} checked={s.autoJoin} onChange={(v) => set('autoJoin', v)} />
        <p className={cn('py-2 text-[12.5px] text-ink', !s.autoJoin && 'opacity-60')}>{t.rich('leadTime', { input: leadInput })}</p>
        <ToggleRow name="onlyIfOrganizer" label={t('onlyOrganizer')} checked={s.onlyIfOrganizer} onChange={(v) => set('onlyIfOrganizer', v)} disabled={!s.autoJoin} />
        <ToggleRow name="onlyWithExternal" label={t('onlyExternal')} checked={s.onlyWithExternal} onChange={(v) => set('onlyWithExternal', v)} disabled={!s.autoJoin} />
        <div className={cn('py-2', !s.autoJoin && 'opacity-60')}>
          <label htmlFor={`${ids}-kw`} className="block text-[12.5px] text-ink">{t('keywordLabel')}</label>
          <input id={`${ids}-kw`} value={s.keyword} disabled={!s.autoJoin} maxLength={meta.limits.keywordMax + 1} onChange={(e) => set('keyword', e.target.value)} placeholder={t('keywordPlaceholder')} className={cn(INPUT, 'mt-1')} />
        </div>
      </fieldset>

      <fieldset className="divide-y divide-line pt-2">
        <legend className={legend}>{t('legendInMeeting')}</legend>
        <ToggleRow name="answerQuestions" label={t('answerLabel')} hint={t('answerHint')} checked={s.answerQuestions} onChange={(v) => set('answerQuestions', v)} />
        <ToggleRow name="postSummaryInMeeting" label={t('postSummaryLabel')} checked={s.postSummaryInMeeting} onChange={(v) => set('postSummaryInMeeting', v)} />
        <ToggleRow name="emailSummary" label={t('emailLabel')} hint={t('emailHint')} checked={s.emailSummary} onChange={(v) => set('emailSummary', v)} />
        <ToggleRow name="audioFallback" label={t('audioLabel')}
          hint={meta.audioFallbackAvailable ? (meta.sovereign ? t('audioHintSovereign') : t('audioHint')) : t('audioHintOff')}
          checked={s.audioFallback} onChange={(v) => set('audioFallback', v)} disabled={!meta.audioFallbackAvailable && !s.audioFallback} />
      </fieldset>

      <fieldset className="divide-y divide-line pt-2">
        <legend className={cn(legend, 'flex items-center gap-1')}><ShieldCheck className="size-3" aria-hidden="true" /> {t('legendTools')}</legend>
        <p className="py-1 text-[11.5px] text-ink-3">{t('toolsIntro')}</p>
        <ToggleRow name="allowConnectors" label={t('connectorsLabel')} hint={t('connectorsHint')} checked={s.allowConnectors} onChange={(v) => set('allowConnectors', v)} />
        <ToggleRow name="allowOwnerMemory" label={t('ownerMemoryLabel')} hint={t('ownerMemoryHint')} checked={s.allowOwnerMemory} onChange={(v) => set('allowOwnerMemory', v)} />
      </fieldset>

      {meta.isAdmin && (
        <fieldset className="divide-y divide-line pt-2" data-admin-announce>
          <legend className={legend}>{t('legendAdmin')}</legend>
          <ToggleRow name="announceOnJoin" label={t('announceLabel')} hint={t('announceHint')} checked={announce} onChange={(v) => void setAdminAnnounce(v)} />
        </fieldset>
      )}

      {error && <p role="alert" className="text-[11.5px] text-destructive">{error}</p>}
      <div className="flex flex-wrap items-center gap-2 pt-2">
        <button type="submit" disabled={!dirty || saving} className={BTN_PRIMARY}>{saving && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('saveSettings')}</button>
        {dirty && <button type="button" onClick={() => { setS(initial); setError(null); }} disabled={saving} className={BTN_GHOST}>{t('discard')}</button>}
      </div>
    </form>
  );
}

// ── Past meetings ───────────────────────────────────────────────────────────

function MeetingRow({ m, onOpen }: { m: MeetingSummary; onOpen: () => void }) {
  const t = useT('meetings');
  const { intl } = useFormat();
  const duration = useDuration();
  const facts = [
    whenLabel(m.joinedAt ?? m.createdAt, intl),
    duration(m.joinedAt, m.endedAt),
    m.actionItemCount ? t('actionItemCount', { count: m.actionItemCount }) : null,
    m.state === 'failed' ? m.endSentence : null,
  ].filter(Boolean).join(' · ');
  return (
    <li>
      <button type="button" onClick={onOpen} className="flex w-full items-center gap-3 rounded-lg px-2 py-2.5 text-left hover:bg-hover focus-visible:bg-hover" data-meeting-row={m.id}>
        <Video className="size-4 flex-shrink-0 text-ink-3" aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="truncate text-[12.5px] font-medium text-ink">{m.title || t('meetingFallbackTitle', { platform: m.platformLabel })}</span>
            <MeetingStatePill state={m.state} />
          </span>
          <span className="mt-0.5 block text-[11px] text-ink-3">{facts}</span>
        </span>
        <ChevronRight className="size-4 flex-shrink-0 text-ink-3" aria-hidden="true" />
      </button>
    </li>
  );
}

// ── The tab ─────────────────────────────────────────────────────────────────

export function AgentMeetings({ agent }: { agent: NamedAgent }) {
  const t = useT('meetings');
  const [meta, setMeta] = useState<MeetingsMeta | null>(null);
  const [meetings, setMeetings] = useState<MeetingSummary[] | null>(null);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [settings, setSettings] = useState<MeetingSettings | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(false);
    try {
      const [m, l, s] = await Promise.all([meetingsApi.meta(), meetingsApi.list(agent.id), meetingsApi.settings(agent.id)]);
      setMeta(m);
      setMeetings(l.meetings);
      setNextBefore(l.nextBefore);
      setSettings(s);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [agent.id]);

  useEffect(() => { void load(); }, [load]);

  const upsert = useCallback((m: MeetingSummary) => setMeetings((list) => {
    const rest = (list ?? []).filter((x) => x.id !== m.id);
    return [m, ...rest].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }), []);

  const more = async () => {
    if (!nextBefore) return;
    setLoadingMore(true);
    try {
      const r = await meetingsApi.list(agent.id, { before: nextBefore });
      setMeetings((list) => [...(list ?? []), ...r.meetings.filter((x) => !(list ?? []).some((y) => y.id === x.id))]);
      setNextBefore(r.nextBefore);
    } catch {
      toast.error(t('loadMoreFailed'));
    } finally {
      setLoadingMore(false);
    }
  };

  if (loading && !meetings) {
    return (
      <div aria-busy="true" aria-label={t('loadingMeetings')} className="space-y-3">
        <span className="block h-24 w-full animate-pulse rounded-xl bg-hover" />
        <span className="block h-16 w-full animate-pulse rounded-xl bg-hover" />
        <span className="block h-40 w-full animate-pulse rounded-xl bg-hover" />
      </div>
    );
  }
  if (error || !meta || !meetings || !settings) return <LoadErrorState message={t('loadError')} onRetry={() => void load()} retrying={loading} />;

  if (open) {
    return (
      <section aria-label={t('meetingAria')} data-agent-meetings>
        <MeetingView meetingId={open} onBack={() => { setOpen(null); void load(); }} onChanged={upsert} />
      </section>
    );
  }

  const liveMeeting = meetings.find((m) => m.live) ?? null;
  const past = meetings.filter((m) => !m.live);
  const disabledReason = !meta.available
    ? meta.unavailableReason ?? t('unavailableFallback')
    : agent.status === 'paused'
      ? t('agentPaused', { name: agent.name })
      : agent.status === 'stopped'
        ? t('agentStopped', { name: agent.name })
        : liveMeeting
          ? t('alreadyInMeeting', { name: agent.name })
          : null;

  return (
    <section aria-label={t('meetingsAria')} className="space-y-4" data-agent-meetings>
      {!meta.available && (
        <p className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[12px] text-warn-ink" role="status" data-meetings-unavailable>
          {meta.unavailableReason ?? t('unavailableFallback')}
        </p>
      )}

      {liveMeeting && (
        <div className={cn(CARD, 'border-success-border')} data-live-meeting={liveMeeting.id}>
          <MeetingView meetingId={liveMeeting.id} onChanged={upsert} />
        </div>
      )}

      <SendToMeetingForm agent={agent} meta={meta} disabledReason={disabledReason} onStarted={upsert} />

      <UpcomingAutoJoins agentId={agent.id} autoJoin={settings.autoJoin} />

      <section className={CARD} aria-label={t('pastTitle')} data-past-meetings>
        <h3 className="mb-1 flex items-center gap-1.5 text-[13px] font-semibold text-ink"><Video className="size-3.5" aria-hidden="true" /> {t('pastTitle')}</h3>
        {past.length === 0 ? (
          <EmptyState icon={Video} title={t('noMeetingsTitle')} body={t('noMeetingsBody', { name: agent.name })} />
        ) : (
          <ul className="-mx-2">
            {past.map((m) => <MeetingRow key={m.id} m={m} onOpen={() => setOpen(m.id)} />)}
          </ul>
        )}
        {nextBefore && (
          <button type="button" onClick={() => void more()} disabled={loadingMore} className={cn(BTN_GHOST, 'mt-2')}>
            {loadingMore && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('showOlder')}
          </button>
        )}
      </section>

      <MeetingSettingsForm agentId={agent.id} meta={meta} initial={settings} onSaved={setSettings} />
    </section>
  );
}
