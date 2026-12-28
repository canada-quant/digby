'use client';

/**
 * One meeting (SUP-4): the LIVE view while the agent is in it — state,
 * transcript as it arrives, action items and decisions so far, and Leave —
 * and the PAST view afterwards: the summary, action items with owners,
 * decisions, open questions, participants and the full transcript.
 *
 * Live meetings are polled every few seconds; the transcript is fetched
 * incrementally (?after=<last line>) and merged by line number. Copy: the
 * `meetings` i18n namespace.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import { ArrowLeft, CheckSquare, Gavel, HelpCircle, Loader2, LogOut, MessageSquareText, Radio, ScrollText, Users } from 'lucide-react';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { useFormat, useT } from '@/lib/i18n/client';
import { namedAgentErrorMessage } from '@/lib/api/named-agents';
import { meetingsApi, type MeetingDetail, type TranscriptLine } from '@/lib/api/meetings';
import { chatHref } from '@/lib/named-agents';
import { MEETING_STATE_CLASS, clockTime, durationParts, isLiveState, mergeTranscript, stateKey, whenLabel } from '@/lib/meetings';
import { BTN_DANGER, BTN_GHOST } from './AgentBits';

export const LIVE_POLL_MS = 3000;

export function MeetingStatePill({ state }: { state: MeetingDetail['state'] }) {
  const t = useT('meetings');
  return (
    <span data-meeting-state={state} className={cn('inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10.5px] font-medium', MEETING_STATE_CLASS[state])}>
      {(state === 'joined' || state === 'in_meeting') && <span className="size-1.5 animate-pulse rounded-full bg-current" aria-hidden="true" />}
      {t(stateKey(state))}
    </span>
  );
}

/** The TL;DR line of the stored summary (Markdown), unescaped. */
export function tldrOf(summary: string | null): string | null {
  const m = String(summary ?? '').match(/\*\*TL;DR\*\*\s+(.+)/);
  return m ? m[1].replace(/\\([*_`#[\]])/g, '$1').trim() : null;
}

/** A duration in the active locale, or null. */
export function useDuration() {
  const t = useT('meetings');
  return (from: string | null, to: string | null): string | null => {
    const d = durationParts(from, to);
    return d ? t(d.key, d.params) : null;
  };
}

function Section({ icon: Icon, title, children, count }: { icon: React.ElementType; title: string; children: React.ReactNode; count?: number }) {
  return (
    <section className="rounded-lg border border-line p-3" aria-label={title}>
      <h4 className="mb-2 flex items-center gap-1.5 text-[12.5px] font-semibold text-ink">
        <Icon className="size-3.5 text-ink-3" aria-hidden="true" /> {title}
        {typeof count === 'number' && <span className="font-normal text-ink-3">({count})</span>}
      </h4>
      {children}
    </section>
  );
}

function Transcript({ lines, live, total }: { lines: TranscriptLine[]; live: boolean; total: number }) {
  const t = useT('meetings');
  const { intl } = useFormat();
  const end = useRef<HTMLDivElement | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    // Follow the newest line while live, unless the reader scrolled up.
    const el = box.current;
    if (!live || !el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    if (nearBottom) end.current?.scrollIntoView?.({ block: 'end' });
  }, [lines.length, live]);
  if (!lines.length) {
    return <p className="text-[12px] text-ink-3" data-transcript-empty>{live ? t('transcriptEmptyLive') : total === 0 ? t('transcriptGone') : t('noLines')}</p>;
  }
  return (
    <div ref={box} className="max-h-[420px] overflow-y-auto pr-1" data-transcript>
      <ol className="space-y-1.5">
        {lines.map((l) => (
          <li key={l.seq} className="text-[12.5px] leading-relaxed" data-line={l.seq}>
            <span className="mr-1.5 text-[10.5px] tabular-nums text-ink-3">{clockTime(l.spokenAt, intl)}</span>
            <span className="font-semibold text-ink">{l.speaker}</span>
            {l.source !== 'captions' && <span className="ml-1 rounded border border-line px-1 text-[10px] text-ink-3">{l.source === 'chat' ? t('sourceChat') : t('sourceAudio')}</span>}
            <span className="text-ink-2">: {l.text}</span>
          </li>
        ))}
      </ol>
      <div ref={end} />
    </div>
  );
}

export function MeetingView({ meetingId, onBack, onChanged, backLabel }: {
  meetingId: string;
  onBack?: () => void;
  onChanged?: (m: MeetingDetail) => void;
  backLabel?: string;
}) {
  const t = useT('meetings');
  const { intl } = useFormat();
  const duration = useDuration();
  const [meeting, setMeeting] = useState<MeetingDetail | null>(null);
  const [lines, setLines] = useState<TranscriptLine[]>([]);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [postSummary, setPostSummary] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const after = useRef(0);
  const onChangedRef = useRef(onChanged);
  useEffect(() => { onChangedRef.current = onChanged; }, [onChanged]);

  const load = useCallback(async (initial: boolean) => {
    if (initial) { setLoading(true); setError(false); }
    try {
      let m = await meetingsApi.get(meetingId, after.current);
      let merged: TranscriptLine[] = m.transcript.lines;
      // Page through a long transcript on first open.
      for (let i = 0; i < 20 && m.transcript.hasMore; i += 1) {
        after.current = m.transcript.nextAfter;
        m = await meetingsApi.get(meetingId, after.current);
        merged = [...merged, ...m.transcript.lines];
      }
      after.current = Math.max(after.current, m.transcript.nextAfter);
      setLines((have) => mergeTranscript(have, merged));
      setMeeting(m);
      onChangedRef.current?.(m);
    } catch {
      if (initial) setError(true);
    } finally {
      if (initial) setLoading(false);
    }
  }, [meetingId]);

  useEffect(() => {
    after.current = 0;
    setLines([]);
    void load(true);
  }, [load]);

  const live = !!meeting && isLiveState(meeting.state);
  useEffect(() => {
    if (!live) return undefined;
    const timer = setInterval(() => { void load(false); }, LIVE_POLL_MS);
    return () => clearInterval(timer);
  }, [live, load]);

  const leave = async () => {
    if (!meeting) return;
    setLeaving(true);
    try {
      if (meeting.platform === 'local') {
        const ended = await meetingsApi.finishLocal(meeting.id);
        const updated: MeetingDetail = {
          ...meeting,
          state: ended.state ?? 'ended',
          live: false,
          endReason: ended.endReason ?? 'owner_stopped',
          endedAt: ended.endedAt ?? new Date().toISOString(),
          summary: ended.summary ?? meeting.summary,
          transcript: meeting.transcript,
        };
        setMeeting(updated);
        onChangedRef.current?.(updated);
        toast.message(t('localStoppedToast'));
        void load(false);
      } else {
        const m = await meetingsApi.leave(meeting.id, { postSummary });
        setMeeting((x) => (x ? { ...x, ...m, transcript: x.transcript } : x));
        onChangedRef.current?.(m);
        toast.message(postSummary ? t('leavingWithSummary') : t('leavingToast'));
      }
    } catch (err) {
      toast.error(namedAgentErrorMessage(err, t('leaveFailed')));
    } finally {
      setLeaving(false);
      setConfirmLeave(false);
    }
  };

  if (loading && !meeting) {
    return (
      <div aria-busy="true" aria-label={t('loadingMeeting')} className="space-y-3">
        <span className="block h-5 w-56 animate-pulse rounded bg-hover" />
        <span className="block h-24 w-full animate-pulse rounded-lg bg-hover" />
        <span className="block h-40 w-full animate-pulse rounded-lg bg-hover" />
      </div>
    );
  }
  if (error || !meeting) return <LoadErrorState message={t('meetingLoadError')} onRetry={() => void load(true)} retrying={loading} />;

  const tldr = tldrOf(meeting.summary);
  const took = duration(meeting.joinedAt, meeting.endedAt);
  const facts = [
    meeting.platformLabel,
    whenLabel(meeting.joinedAt ?? meeting.createdAt, intl),
    took,
    meeting.participantCount ? t('participantCount', { count: meeting.participantCount }) : null,
    meeting.source === 'calendar' ? t('fromCalendar') : null,
  ].filter(Boolean).join(' · ');

  return (
    <div data-meeting-view={meeting.id} data-meeting-live={live ? 'true' : 'false'} className="space-y-3">
      {onBack && (
        <button type="button" onClick={onBack} className={cn(BTN_GHOST, 'border-transparent px-1')}>
          <ArrowLeft className="size-3.5" aria-hidden="true" /> {backLabel ?? t('allMeetings')}
        </button>
      )}
      <header className="flex flex-col gap-3 sm:flex-row sm:items-start">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            {live && <Radio className="size-4 text-success-strong" aria-hidden="true" />}
            <h3 className="truncate text-[15px] font-semibold text-ink">{meeting.title || t('meetingFallbackTitle', { platform: meeting.platformLabel })}</h3>
            <MeetingStatePill state={meeting.state} />
          </div>
          <p className="mt-0.5 text-[11.5px] text-ink-3">{facts}</p>
          <p className="mt-0.5 break-all text-[11px] text-ink-3" title={t('joinLinkRedacted')}>{meeting.urlRedacted}</p>
          {meeting.endSentence && <p className="mt-1 text-[12px] text-ink-2" data-end-sentence>{meeting.endSentence}</p>}
          {meeting.state === 'lobby' && <p className="mt-1 text-[12px] text-warn-ink" role="status">{t('lobbyWaiting')}</p>}
          {live && meeting.captionsSource === 'none' && <p className="mt-1 text-[12px] text-warn-ink" role="status">{t('captionsOff')}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {meeting.chatId && (
            <Link href={chatHref(meeting.chatId)} className={BTN_GHOST}>
              <MessageSquareText className="size-3.5" aria-hidden="true" /> {t('meetingChat')}
            </Link>
          )}
          {live && meeting.state !== 'leaving' && (
            <button type="button" onClick={() => setConfirmLeave(true)} disabled={leaving} className={BTN_DANGER} data-leave-meeting>
              {leaving ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : <LogOut className="size-3.5" aria-hidden="true" />} {t('leave')}
            </button>
          )}
        </div>
      </header>

      {!live && tldr && (
        <section className="rounded-lg border border-line bg-bg-2 p-3" aria-label={t('summaryAria')} data-meeting-summary>
          <h4 className="mb-1 text-[12.5px] font-semibold text-ink">{t('tldr')}</h4>
          <p className="text-[12.5px] leading-relaxed text-ink-2">{tldr}</p>
        </section>
      )}

      <div className="grid gap-3 md:grid-cols-2">
        <Section icon={CheckSquare} title={live ? t('actionItemsSoFar') : t('actionItems')} count={meeting.actionItems.length}>
          {meeting.actionItems.length ? (
            <ul className="space-y-1 text-[12.5px] text-ink-2" data-action-items>
              {meeting.actionItems.map((a, i) => (
                <li key={`${i}-${a.text}`}>
                  {a.text}
                  {a.owner && <span className="ml-1 font-medium text-ink">— {a.owner}</span>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-[12px] text-ink-3">{live ? t('noActionItemsLive') : t('noneNoted')}</p>
          )}
        </Section>
        <Section icon={Gavel} title={t('decisions')} count={meeting.decisions.length}>
          {meeting.decisions.length ? (
            <ul className="space-y-1 text-[12.5px] text-ink-2">{meeting.decisions.map((d, i) => <li key={`${i}-${d}`}>{d}</li>)}</ul>
          ) : (
            <p className="text-[12px] text-ink-3">{live ? t('noneYet') : t('noneNoted')}</p>
          )}
        </Section>
      </div>

      {!live && meeting.openQuestions.length > 0 && (
        <Section icon={HelpCircle} title={t('openQuestions')} count={meeting.openQuestions.length}>
          <ul className="space-y-1 text-[12.5px] text-ink-2">{meeting.openQuestions.map((q, i) => <li key={`${i}-${q}`}>{q}</li>)}</ul>
        </Section>
      )}

      {meeting.participants.length > 0 && (
        <Section icon={Users} title={t('participantsSeen')} count={meeting.participants.length}>
          <p className="text-[12.5px] text-ink-2">{meeting.participants.map((p) => p.name).join(', ')}</p>
        </Section>
      )}

      <Section icon={ScrollText} title={live ? t('liveTranscript') : t('transcript')} count={lines.length}>
        <Transcript lines={lines} live={live} total={meeting.transcriptLineCount} />
      </Section>

      <AlertDialog open={confirmLeave} onOpenChange={(o) => { if (!o && !leaving) setConfirmLeave(false); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('leaveTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('leaveBody')}</AlertDialogDescription>
          </AlertDialogHeader>
          {meeting.platform !== 'local' && meeting.state === 'joined' && (
            <label className="flex items-center justify-between gap-3 rounded-md border border-line px-3 py-2 text-[12.5px] text-ink">
              <span>{t('postSummaryFirst')} <span className="block text-[11px] text-ink-3">{t('postSummaryFirstHint')}</span></span>
              <Switch checked={postSummary} onCheckedChange={setPostSummary} aria-label={t('postSummaryFirst')} />
            </label>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={leaving}>{t('cancel')}</AlertDialogCancel>
            <AlertDialogAction disabled={leaving} onClick={(e) => { e.preventDefault(); void leave(); }} className="bg-destructive text-white hover:bg-destructive/90" data-confirm-leave>
              {leaving && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />} {t('leave')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
