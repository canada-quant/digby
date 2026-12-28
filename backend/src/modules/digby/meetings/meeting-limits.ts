/**
 * SUP-4 meetings — bounds, defaults and the availability switch. Pure leaf.
 */

export const MEETING_LIMITS = Object.freeze({
  /** A meeting an agent is in (or joining) at a time. */
  liveMeetingsPerAgent: 1,
  /** Meetings one owner's agents are in at a time. */
  liveMeetingsPerOwner: 3,
  titleMax: 200,
  urlMax: 2048,
  /** Lead time for calendar auto-join (minutes before the start). */
  leadMinutesMin: 0,
  leadMinutesMax: 15,
  keywordMax: 100,
  /** Answers posted into one meeting's chat. */
  answersPerMeeting: 20,
  /** Minimum gap between two questions handed to the agent in one meeting. */
  answerGapMs: 8_000,
  answerMaxChars: 1_000,
  /** The incremental action-item pass runs every N new transcript lines. */
  extractEveryLines: 40,
  /** Transcript lines per meeting-chat checkpoint (or every checkpointMs, whichever first). */
  checkpointLines: 30,
  checkpointMs: 3 * 60_000,
  /** Transcript context handed to a question run / the summary (characters, newest kept). */
  questionContextChars: 8_000,
  summaryContextChars: 24_000,
  /** Lines returned per GET of a meeting (paginate with ?after=). */
  transcriptPage: 2_000,
  listPage: 50,
  /** Waiting in the lobby before giving up. */
  lobbyTimeoutMs: 10 * 60_000,
  /** Alone in the call (after others were there) before leaving. */
  aloneTimeoutMs: 2 * 60_000,
  /** Nobody else ever joined, before leaving. */
  emptyTimeoutMs: 15 * 60_000,
  maxDurationMs: 4 * 60 * 60_000,
  /** The pump's poll interval and lease. */
  pumpTickMs: 2_000,
  pumpLeaseMs: 30_000,
  /** Consecutive failed polls before the meeting is given up as lost. */
  pumpMaxFailures: 45,
  /** Calendar auto-join: agents and events looked at per pass. */
  autoJoinAgentsPerPass: 50,
  autoJoinEventsPerAgent: 25,
  /** How far ahead the calendar is read (lead time + slack). */
  calendarWindowMs: 60 * 60_000,
  /** An event already this far underway is not auto-joined. */
  autoJoinLateMs: 10 * 60_000,
  /** Owner-supplied announcement override length (admins). */
  announceMax: 300,
  /** Bot-free local audio meeting capture bounds. */
  localLinesPerBatch: 100,
  localLineMaxChars: 2_000,
  localParticipantsMax: 100,
  localWhispersMax: 10,
  localMaxLinesPerMeeting: 20_000,
  /** Idle timeout (no new transcript lines/activity) before a local capture is auto-ended. */
  localIdleTimeoutMs: 15 * 60_000,
});

/** The meeting states. `joining` covers navigating + pre-join; `in_meeting` = active bot-free local capture. */
export const MEETING_STATES = ['joining', 'lobby', 'joined', 'in_meeting', 'leaving', 'ended', 'failed'] as const;
export type MeetingState = (typeof MEETING_STATES)[number];

export const LIVE_MEETING_STATES: readonly MeetingState[] = ['joining', 'lobby', 'joined', 'in_meeting', 'leaving'];

export function isLiveMeetingState(s: unknown): boolean {
  return typeof s === 'string' && (LIVE_MEETING_STATES as readonly string[]).includes(s);
}

/** Days transcript lines are kept (the meeting row and its summary stay). 0 = keep. */
export function transcriptRetentionDays(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.MEETINGS_TRANSCRIPT_RETENTION_DAYS ?? 90);
  if (!Number.isFinite(n) || n < 0) return 90;
  return Math.min(3650, Math.floor(n));
}

/**
 * Can this instance send agents to meetings? The hosted browser service must
 * be on (BROWSER_SERVICE_ENABLED + BROWSER_SERVICE_SECRET), and the feature not
 * switched off (MEETINGS_DISABLED=1).
 */
export function meetingsAvailability(env: NodeJS.ProcessEnv = process.env): { available: boolean; reason: string | null } {
  if (/^(1|true|yes)$/i.test(env.MEETINGS_DISABLED || '')) return { available: false, reason: 'Meetings are switched off on this Digby (MEETINGS_DISABLED).' };
  if (!/^(1|true|yes)$/i.test(env.BROWSER_SERVICE_ENABLED || '')) {
    return { available: false, reason: 'Meetings need the hosted browser service, which is not enabled on this Digby (BROWSER_SERVICE_ENABLED).' };
  }
  if (!(env.BROWSER_SERVICE_SECRET || '').trim()) {
    return { available: false, reason: 'Meetings need the hosted browser service, which has no secret configured (BROWSER_SERVICE_SECRET).' };
  }
  return { available: true, reason: null };
}

/** Ops kill switch MEETINGS_DISABLED=1: no new meeting starts (live ones still end cleanly). */
export function meetingsDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes)$/i.test(String(env.MEETINGS_DISABLED ?? '').trim());
}

/** The audio fallback is an admin opt-in on top of the per-agent setting. */
export function audioFallbackAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes)$/i.test(env.MEETINGS_AUDIO_FALLBACK_ENABLED || '');
}

/** SystemSetting key: announce on join (admin-configurable, default ON). */
export const MEETINGS_ANNOUNCE_SETTING = 'meetings.announce_on_join';
