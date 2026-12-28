/**
 * Meetings (SUP-4) — pure helpers for the agent's Meetings tab.
 *
 * The link check here is for the form only (instant feedback); the server
 * parses the link again with the shared logic the browser service runs and is
 * the authority. Mirrors its rules: Google Meet codes (abc-defg-hij), Zoom
 * /j/ /w/ /wc/join/ links and personal rooms, Teams meetup-join and /meet/
 * links; no credentials in the URL; http(s) only.
 *
 * Copy lives in the `meetings` i18n namespace: these helpers return catalog
 * KEYS (and params), never English.
 */

import type { MeetingPlatform, MeetingState, TranscriptLine } from './api/meetings';

/** Product names — written as they are in every language. */
export const MEETING_PLATFORM_LABEL: Readonly<Record<MeetingPlatform, string>> = Object.freeze({
  meet: 'Google Meet',
  zoom: 'Zoom',
  teams: 'Microsoft Teams',
  local: 'Local audio',
});

const TEAMS_HOSTS = new Set(['teams.microsoft.com', 'teams.live.com', 'teams.microsoft.us', 'gov.teams.microsoft.us', 'dod.teams.microsoft.us']);

/** The platform of a join link, or null when it is not one we can join. Pure. */
export function detectMeetingLink(raw: string): MeetingPlatform | null {
  const s = String(raw ?? '').trim();
  if (!s || s.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`);
  } catch {
    return null;
  }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password) return null;
  const host = u.hostname.toLowerCase();
  const path = u.pathname.replace(/\/+$/, '');
  if (host.endsWith('safelinks.protection.outlook.com')) {
    const inner = u.searchParams.get('url');
    return inner ? detectMeetingLink(inner) : null;
  }
  if (host === 'meet.google.com') return /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/i.test(path) ? 'meet' : null;
  if (/(^|\.)zoom\.us$|(^|\.)zoomgov\.com$/i.test(host)) {
    return /^\/(?:j|w|wc\/join|s)\/\d{9,12}$/.test(path) || /^\/wc\/\d{9,12}\/(?:join|start)$/.test(path) || /^\/my\/[a-z0-9._-]{1,64}$/i.test(path) ? 'zoom' : null;
  }
  if (TEAMS_HOSTS.has(host)) return /^\/l\/meetup-join\//i.test(path) || /^\/meet\/\d{6,20}$/i.test(path) ? 'teams' : null;
  return null;
}

export interface SendDraft {
  url: string;
  title: string;
}

/** Catalog keys (namespace `meetings`) for the form's errors. */
export type SendDraftErrors = Partial<{
  url: 'urlRequired' | 'urlTooLong' | 'urlUnsupported';
  title: 'titleTooLong' | 'titleOneLine';
}>;

/** Validate the "send to a meeting" form. Returns catalog keys. Pure. */
export function validateSendDraft(d: SendDraft, limits: { urlMax: number; titleMax: number } = { urlMax: 2048, titleMax: 200 }): SendDraftErrors {
  const errors: SendDraftErrors = {};
  const url = d.url.trim();
  if (!url) errors.url = 'urlRequired';
  else if (url.length > limits.urlMax) errors.url = 'urlTooLong';
  else if (!detectMeetingLink(url)) errors.url = 'urlUnsupported';
  const title = d.title.trim();
  if (title.length > limits.titleMax) errors.title = 'titleTooLong';
  else if (/[\r\n]/.test(d.title)) errors.title = 'titleOneLine';
  return errors;
}

/** The catalog key of a state's label. */
export function stateKey(s: MeetingState) {
  return `state_${s}` as const;
}

export const MEETING_STATE_CLASS: Readonly<Record<MeetingState, string>> = Object.freeze({
  joining: 'border-line text-ink-2',
  lobby: 'border-warn/40 bg-warn/10 text-warn-ink',
  joined: 'border-success-border bg-success-soft text-success-strong',
  in_meeting: 'border-success-border bg-success-soft text-success-strong',
  leaving: 'border-line text-ink-2',
  ended: 'border-line text-ink-3',
  failed: 'border-destructive/40 text-destructive',
});

export function isLiveState(s: MeetingState): boolean {
  return s === 'joining' || s === 'lobby' || s === 'joined' || s === 'in_meeting' || s === 'leaving';
}

const SKIP_REASONS = ['off', 'no_link', 'cancelled', 'declined', 'all_day', 'too_late', 'not_organizer', 'no_external', 'keyword'] as const;
export type SkipKey = `skip_${(typeof SKIP_REASONS)[number]}`;

/** Why an upcoming event will not be joined: the server's reason → a catalog key (null = unknown reason). Pure. */
export function skipReasonKey(reason: string | null | undefined): SkipKey | null {
  return (SKIP_REASONS as readonly string[]).includes(String(reason)) ? (`skip_${reason}` as SkipKey) : null;
}

export type DurationParts =
  | { key: 'durationUnderMinute'; params: Record<string, never> }
  | { key: 'durationMinutes'; params: { min: number } }
  | { key: 'durationHours'; params: { h: number; m: string } };

/** A duration as a catalog key + params ("42 min", "1h 05m", "under a minute"), or null. Pure. */
export function durationParts(fromIso: string | null, toIso: string | null, now: number = Date.now()): DurationParts | null {
  if (!fromIso) return null;
  const a = new Date(fromIso).getTime();
  const b = toIso ? new Date(toIso).getTime() : now;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  const min = Math.max(0, Math.round((b - a) / 60_000));
  if (min < 1) return { key: 'durationUnderMinute', params: {} };
  if (min < 60) return { key: 'durationMinutes', params: { min } };
  return { key: 'durationHours', params: { h: Math.floor(min / 60), m: String(min % 60).padStart(2, '0') } };
}

/** Merge a fetched transcript page into what the view already holds (by seq, no duplicates). Pure. */
export function mergeTranscript(have: readonly TranscriptLine[], page: readonly TranscriptLine[]): TranscriptLine[] {
  if (!page.length) return have as TranscriptLine[];
  const bySeq = new Map<number, TranscriptLine>();
  for (const l of have) bySeq.set(l.seq, l);
  for (const l of page) bySeq.set(l.seq, l);
  return [...bySeq.values()].sort((x, y) => x.seq - y.seq);
}

/** "15:04" in the viewer's clock (`intl` = useFormat().intl; undefined = the runtime default). */
export function clockTime(iso: string, intl?: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString(intl, { hour: '2-digit', minute: '2-digit' });
}

/** "Tue 20 Nov, 15:00" in the viewer's clock. */
export function whenLabel(iso: string, intl?: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString(intl, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}
