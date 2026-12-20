/**
 * AGT-8 — work-sync error vocabulary. A source's `lastError` is ALWAYS one of
 * these codes: never a provider message (which can echo a file name), never
 * content. The UI turns the code into copy (i18n catalog `workSync`).
 *
 * Pure leaf.
 */

export const WORK_SYNC_ERROR_CODES = [
  'not_connected',      // the owner's Microsoft / Google connection is gone
  'token_refresh',      // the connection exists but its token could not be refreshed
  'needs_consent',      // the connection lacks a required scope (the toggle / admin re-consents)
  'not_configured',     // the provider app is not set up on this instance
  'target_not_found',   // the drive / library / shared drive is gone or no longer visible
  'forbidden',          // the provider refused (403) — the account may not read the target
  'throttled',          // 429 / 503 beyond what one run will wait — the source backs off (Retry-After)
  'provider_down',      // 5xx / network / timeout
  'cursor_reset',       // the provider invalidated the cursor (Graph 410) — a full re-crawl started
  'airgap',             // DIGBY_AIRGAP=1: cloud sync is off on this instance
  'internal',           // anything else (logged with ids only)
] as const;
export type WorkSyncErrorCode = (typeof WORK_SYNC_ERROR_CODES)[number];

/** A provider HTTP failure, normalized across Graph and Google. */
export class ProviderHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    public readonly retryAfterMs?: number,
  ) {
    super(`provider HTTP ${status || 'no response'} ${code}`);
    this.name = 'ProviderHttpError';
  }
}

/** A failure that is the SOURCE's state, not a bug (the engine records the code and moves on). */
export class SyncStateError extends Error {
  constructor(public readonly code: WorkSyncErrorCode, public readonly retryAfterMs?: number) {
    super(`work sync: ${code}`);
    this.name = 'SyncStateError';
  }
}

/** Map any thrown value (GraphApiError, ProviderHttpError, SyncStateError, other) to a code + optional wait. */
export function classifySyncError(err: unknown): { code: WorkSyncErrorCode; retryAfterMs?: number } {
  if (err instanceof SyncStateError) return { code: err.code, retryAfterMs: err.retryAfterMs };
  const e = err as { status?: unknown; retryAfterMs?: unknown; name?: unknown; code?: unknown } | null;
  const status = typeof e?.status === 'number' ? e.status : null;
  const retryAfterMs = typeof e?.retryAfterMs === 'number' && e.retryAfterMs >= 0 ? e.retryAfterMs : undefined;
  if (status === null) return { code: 'internal' };
  if (status === 429 || status === 503) return { code: 'throttled', retryAfterMs };
  if (status === 410) return { code: 'cursor_reset' };
  if (status === 401) return { code: 'token_refresh' };
  if (status === 403) return { code: 'forbidden' };
  if (status === 404) return { code: 'target_not_found' };
  if (status === 0 || status >= 500) return { code: 'provider_down', retryAfterMs };
  return { code: 'internal' };
}
