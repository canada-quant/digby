/**
 * SUP-7 telephony — the `telephony` cron (worker.ts, every 5 minutes; DB and
 * outbound HTTPS to the provider, never the workspaces volume, so any worker
 * may claim it). Each step bounded and never throwing:
 *
 *   1. VOICEMAIL retries — recordings the webhook could not transcribe yet
 *      (the speech stack was down) are fetched and transcribed again, then
 *      deleted at the provider; after TELEPHONY_LIMITS.voicemailMaxAttempts the
 *      owner is told and the recording stays at the provider;
 *   2. RETENTION — call transcripts and text bodies older than
 *      TELEPHONY_TRANSCRIPT_RETENTION_DAYS (default 90, 0 = keep) are cleared;
 *      the metadata rows stay (at most once an hour per process).
 *
 * A no-op ('off') while telephony is off; retention still runs when it was
 * on before (rows exist), so old words still expire after a provider is unset.
 */

import { telephonyConfig, transcriptRetentionDays } from './telephony-config';
import { runRetentionOnce } from './telephony.service';
import { retryPendingVoicemails } from './voice-calls';

export const TELEPHONY_CRON_JOB_ID = 'telephony';
export const TELEPHONY_CRON_INTERVAL_SEC = 300;

let lastRetentionAt = 0;
const RETENTION_EVERY_MS = 60 * 60_000;

export async function runTelephonyCronOnce(now = new Date()): Promise<string> {
  const parts: string[] = [];
  if (telephonyConfig().enabled) {
    try {
      const n = await retryPendingVoicemails();
      if (n) parts.push(`${n} voicemail(s) transcribed`);
    } catch (e: any) {
      parts.push(`voicemail retry failed: ${String(e?.name ?? 'error')}`);
    }
  } else {
    parts.push('off');
  }
  if (now.getTime() - lastRetentionAt >= RETENTION_EVERY_MS) {
    lastRetentionAt = now.getTime();
    try {
      const r = await runRetentionOnce(transcriptRetentionDays(), now);
      if (r.lines || r.bodies) parts.push(`retention: ${r.lines} line(s), ${r.bodies} text(s)`);
    } catch (e: any) {
      parts.push(`retention failed: ${String(e?.name ?? 'error')}`);
    }
  }
  return parts.join('; ').slice(0, 200);
}

/** Tests only. */
export function __resetTelephonyCronForTests(): void {
  lastRetentionAt = 0;
}
