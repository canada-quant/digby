'use client';

/**
 * SpeakerTranscript (CHAT-13) — a diarized transcript: who said what, when.
 *
 * Renders the speaker legend (one chip per speaker, token colours
 * --speaker-1…8 so each voice keeps its colour in both themes) and the
 * transcript as runs of consecutive segments by the same speaker, each with
 * its start time. Speakers can be renamed in place ("S1" → "Priya"): names are
 * this viewer's own, kept in this browser for this recording only (never sent
 * anywhere), and can be reset by clearing the name.
 *
 * Phrasing content only (spans, not divs/lists): it renders beneath the inline
 * audio player, which may sit inside a markdown paragraph.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, Pencil } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import type { SpeakerSegment, SpeakersUnavailableReason } from '@/lib/api/crossmodel';

/** Static class sets per speaker colour token (static strings so Tailwind
 *  generates them). S9 and beyond cycle through the eight. */
export const SPEAKER_TONES = [
  { text: 'text-speaker-1', dot: 'bg-speaker-1', soft: 'bg-speaker-1/10', border: 'border-speaker-1/40' },
  { text: 'text-speaker-2', dot: 'bg-speaker-2', soft: 'bg-speaker-2/10', border: 'border-speaker-2/40' },
  { text: 'text-speaker-3', dot: 'bg-speaker-3', soft: 'bg-speaker-3/10', border: 'border-speaker-3/40' },
  { text: 'text-speaker-4', dot: 'bg-speaker-4', soft: 'bg-speaker-4/10', border: 'border-speaker-4/40' },
  { text: 'text-speaker-5', dot: 'bg-speaker-5', soft: 'bg-speaker-5/10', border: 'border-speaker-5/40' },
  { text: 'text-speaker-6', dot: 'bg-speaker-6', soft: 'bg-speaker-6/10', border: 'border-speaker-6/40' },
  { text: 'text-speaker-7', dot: 'bg-speaker-7', soft: 'bg-speaker-7/10', border: 'border-speaker-7/40' },
  { text: 'text-speaker-8', dot: 'bg-speaker-8', soft: 'bg-speaker-8/10', border: 'border-speaker-8/40' },
] as const;

export type SpeakerTone = (typeof SPEAKER_TONES)[number];

/** Pure: the colour for a speaker. "S<n>" maps to tone n-1 (cycling); any
 *  other label falls back to its position in `speakers`. */
export function speakerTone(label: string, speakers: readonly string[] = []): SpeakerTone {
  const m = /^S(\d+)$/.exec(label);
  const idx = m ? Number(m[1]) - 1 : Math.max(0, speakers.indexOf(label));
  return SPEAKER_TONES[((idx % SPEAKER_TONES.length) + SPEAKER_TONES.length) % SPEAKER_TONES.length];
}

/** Pure: seconds → "m:ss" (or "h:mm:ss" from an hour). */
export function formatClock(seconds: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export interface SpeakerRun {
  speaker: string;
  start: number;
  end: number;
  segments: SpeakerSegment[];
}

/** Pure: consecutive segments by the same speaker become one run (the label
 *  shows once per run, like a chat transcript). */
export function groupSpeakerRuns(segments: readonly SpeakerSegment[]): SpeakerRun[] {
  const runs: SpeakerRun[] = [];
  for (const seg of segments) {
    const last = runs[runs.length - 1];
    if (last && last.speaker === seg.speaker) {
      last.segments.push(seg);
      last.end = Math.max(last.end, seg.end);
      continue;
    }
    runs.push({ speaker: seg.speaker, start: seg.start, end: seg.end, segments: [seg] });
  }
  return runs;
}

/** Where a recording's speaker names live in this browser. */
export function speakerNamesStorageKey(id: string): string {
  return `digby:speaker-names:${id}`;
}

/** This viewer's names for a recording's speakers (empty when none or unreadable). */
export function loadSpeakerNames(storageKey?: string): Record<string, string> {
  if (!storageKey) return {};
  try {
    const raw = window.localStorage.getItem(storageKey);
    const parsed = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].trim() !== ''),
    );
  } catch {
    return {};
  }
}

function saveSpeakerNames(storageKey: string | undefined, names: Record<string, string>): void {
  if (!storageKey) return;
  try {
    if (Object.keys(names).length === 0) window.localStorage.removeItem(storageKey);
    else window.localStorage.setItem(storageKey, JSON.stringify(names));
  } catch {
    /* private window / storage blocked: names last for this view only */
  }
}

/** The longest name a speaker can be given. */
export const SPEAKER_NAME_MAX = 40;

/** Pure: the plain-language reason a transcript has no speakers. */
export function speakersUnavailableText(reason: SpeakersUnavailableReason | null | undefined): string {
  switch (reason) {
    case 'hosted_provider':
      return 'Speakers are not separated: this instance uses a hosted speech-to-text service. Self-hosted speech-to-text labels speakers.';
    case 'diarization_failed':
      return 'Speakers could not be separated for this recording, so this is the plain transcript.';
    default:
      return 'Speakers are not separated: this instance’s speech-to-text server does not support it.';
  }
}

function SpeakerChip({
  label,
  name,
  tone,
  onRename,
}: {
  label: string;
  name: string;
  tone: SpeakerTone;
  onRename: (next: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const inputRef = useRef<HTMLInputElement>(null);
  const renamed = name !== label;

  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  const commit = () => {
    onRename(draft.trim().slice(0, SPEAKER_NAME_MAX));
    setEditing(false);
  };

  if (editing) {
    return (
      <span className={cn('inline-flex items-center gap-1 rounded-full border py-0.5 pl-2 pr-1', tone.border, tone.soft)}>
        <span className={cn('size-2 shrink-0 rounded-full', tone.dot)} aria-hidden />
        <input
          ref={inputRef}
          value={draft}
          maxLength={SPEAKER_NAME_MAX}
          aria-label={`Name for ${label}`}
          placeholder={label}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') { e.preventDefault(); commit(); }
            if (e.key === 'Escape') { e.preventDefault(); setDraft(name); setEditing(false); }
          }}
          onBlur={commit}
          className="w-28 bg-transparent text-xs text-foreground outline-none placeholder:text-muted-foreground"
        />
        <Button
          variant="ghost" size="icon" className="size-6"
          aria-label={`Save name for ${label}`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={commit}
        >
          <Check className="size-3.5" />
        </Button>
      </span>
    );
  }
  return (
    <span className={cn('inline-flex items-center gap-1.5 rounded-full border py-0.5 pl-2 pr-1 text-xs', tone.border, tone.soft)} data-speaker-chip={label}>
      <span className={cn('size-2 shrink-0 rounded-full', tone.dot)} aria-hidden />
      <span className={cn('font-medium', tone.text)}>{name}</span>
      {renamed && <span className="text-muted-foreground">({label})</span>}
      <Button
        variant="ghost" size="icon" className="size-6"
        aria-label={`Rename ${name}`}
        title={`Rename ${name}`}
        onClick={() => { setDraft(renamed ? name : ''); setEditing(true); }}
      >
        <Pencil className="size-3" />
      </Button>
    </span>
  );
}

export function SpeakerTranscript({
  segments,
  speakers,
  storageKey,
  className,
}: {
  segments: SpeakerSegment[];
  /** Labels in order of first appearance (S1 first). */
  speakers: string[];
  /** Keeps this viewer's speaker names for the recording (e.g. its file id). */
  storageKey?: string;
  className?: string;
}) {
  const [names, setNames] = useState<Record<string, string>>({});
  // Read after mount: the server render (and first client render) shows labels.
  useEffect(() => { setNames(loadSpeakerNames(storageKey)); }, [storageKey]);
  const legendId = useId();
  const runs = useMemo(() => groupSpeakerRuns(segments), [segments]);
  // Every speaker the transcript names, in first-appearance order, even if the
  // server's list missed one.
  const legend = useMemo(() => {
    const out = [...speakers];
    for (const s of segments) if (!out.includes(s.speaker)) out.push(s.speaker);
    return out;
  }, [speakers, segments]);
  const nameOf = (label: string) => names[label] || label;

  const rename = (label: string, next: string) => {
    setNames((prev) => {
      const updated = { ...prev };
      if (next && next !== label) updated[label] = next;
      else delete updated[label];
      saveSpeakerNames(storageKey, updated);
      return updated;
    });
  };

  return (
    <span className={cn('flex w-full flex-col gap-2 rounded-lg border bg-muted/30 p-3', className)} data-speaker-transcript>
      <span className="flex flex-wrap items-center gap-1.5" role="group" aria-labelledby={legendId}>
        <span id={legendId} className="mr-1 text-xs font-medium text-muted-foreground">
          {legend.length === 1 ? '1 speaker' : `${legend.length} speakers`}
        </span>
        {legend.map((label) => (
          <SpeakerChip
            key={label}
            label={label}
            name={nameOf(label)}
            tone={speakerTone(label, legend)}
            onRename={(next) => rename(label, next)}
          />
        ))}
      </span>
      <span className="flex flex-col gap-2" role="list" aria-label="Transcript by speaker">
        {runs.map((run, i) => {
          const tone = speakerTone(run.speaker, legend);
          return (
            <span key={`${run.speaker}-${run.start}-${i}`} role="listitem" className={cn('flex flex-col gap-0.5 border-l-2 pl-2.5', tone.border)} data-speaker-run={run.speaker}>
              <span className="flex items-baseline gap-2 text-xs">
                <span className={cn('font-semibold', tone.text)} data-speaker-name>{nameOf(run.speaker)}</span>
                <span className="tabular-nums text-muted-foreground">{formatClock(run.start)}</span>
              </span>
              <span className="text-sm text-foreground [overflow-wrap:anywhere]">
                {run.segments.map((s) => s.text).join(' ')}
              </span>
            </span>
          );
        })}
      </span>
    </span>
  );
}
