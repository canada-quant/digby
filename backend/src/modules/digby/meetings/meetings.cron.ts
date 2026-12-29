/**
 * SUP-4 meetings — the `meetings` cron (worker.ts, every 60 s; DB + outbound
 * HTTPS, never the workspaces volume, so any worker may claim it).
 *
 * One pass, each step bounded and never throwing:
 *   1. calendar AUTO-JOIN (meeting-calendar.ts) — only agents whose owner
 *      opted in; idempotent per calendar event;
 *   2. ORPHANED PUMPS — a live meeting whose pump lease lapsed (the process
 *      that started it went away) is picked up here, as is an ended meeting
 *      still owed its summary;
 *   3. transcript RETENTION, at most once an hour per process.
 *
 * Kill switch: MEETINGS_DISABLED=1 (meetingsAvailability) stops 1; 2 and 3 keep
 * running so meetings already under way still end cleanly and old
 * transcripts still expire.
 */

import { sweepStaleLocalMeetings } from './local-meeting.service';
import { runMeetingsAutoJoinOnce } from './meeting-calendar';
import { resumeOrphanedPumps } from './meeting-pump';
import { runMeetingRetentionOnce } from './meeting-transcript';
import { runPreCallDossiersOnce } from './pre-call-dossier';

export const MEETINGS_CRON_JOB_ID = 'meetings';
export const MEETINGS_CRON_INTERVAL_SEC = 60;

let lastRetentionAt = 0;
const RETENTION_EVERY_MS = 60 * 60_000;

export async function runMeetingsCronOnce(now = new Date()): Promise<string> {
  const parts: string[] = [];
  parts.push(await runMeetingsAutoJoinOnce(now).catch((e) => `auto-join failed: ${String(e?.message ?? e)}`));
  parts.push(await runPreCallDossiersOnce(now).catch((e) => `pre-call failed: ${String(e?.message ?? e)}`));
  try {
    const swept = await sweepStaleLocalMeetings(now);
    if (swept) parts.push(`swept ${swept} local meeting(s)`);
  } catch (e: any) {
    parts.push(`local sweep failed: ${String(e?.message ?? e).slice(0, 60)}`);
  }
  try {
    const n = await resumeOrphanedPumps(now);
    if (n) parts.push(`resumed ${n} pump(s)`);
  } catch (e: any) {
    parts.push(`pumps failed: ${String(e?.message ?? e).slice(0, 60)}`);
  }
  if (now.getTime() - lastRetentionAt >= RETENTION_EVERY_MS) {
    lastRetentionAt = now.getTime();
    const r = await runMeetingRetentionOnce(now);
    if (r.lines || r.notes) parts.push(`retention: ${r.lines} line(s), ${r.notes} note(s)`);
  }
  return parts.join('; ').slice(0, 200);
}
