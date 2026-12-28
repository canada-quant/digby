/**
 * Google MCP Client
 *
 * Calls the self-hosted Google MCP container via JSON-RPC 2.0 / MCP Streamable HTTP.
 * Mirrors the pattern in mcp-search.ts but passes a per-user Google access token
 * via the X-Google-Token header (resolved from DB by the token manager).
 *
 * The Google MCP container runs at http://google-mcp-prod:8000 (Docker network).
 * It validates X-API-Key then forwards X-Google-Token to the inner MCP server.
 *
 * Returns formatted context strings. READS surface a failed call as ONE readable
 * line (2026-10-04, integrations/integration-error.ts) — Google rejected the
 * account's credentials (reconnect / "Update permissions") / rate-limited /
 * Google down / the google-mcp connector did not answer — instead of '' (which
 * the coding executor rendered as "No Gmail messages matched …", a failure
 * dressed as an empty result). Not-connected, a per-account not-found and
 * genuinely-empty results keep ''; WRITES are unchanged.
 * INTEGRATION_ERROR_SURFACE_DISABLED=1 restores the old silent ''.
 */

import axios from 'axios';
import logger from '../../../utils/logger';
import { logExternal } from '../../../utils/log-level';
import { getAllValidTokens, hasGoogleConnected } from './token-manager';
import { extractPdfText } from '../pdf-extract';
// A leaf (imports only 'path'; its own seat runtime is lazily required) — the
// magic-byte sniffer gmail attachments now route on (d3cfbb44).
import { detectImageMime } from '../coding/view-image';
import {
  IntegrationApiError, INTEGRATION_SERVICES, integrationErrorSurfaceDisabled, surfacedOrEmpty,
  connectorTransportError, mcpOperationLabel, classifyUpstreamErrorText, stripErrorPrefix,
  parseRetryAfterMs,
} from '../integrations/integration-error';

const SERVICE = INTEGRATION_SERVICES.google;
/** Reads run strict (a failure throws IntegrationApiError) unless the kill switch is set. */
const strictRead = () => !integrationErrorSurfaceDisabled();
const opOf = (toolName: string) => mcpOperationLabel(toolName, '');

/** Fan-out failure → IntegrationApiError (a plain rejection — an isError the classifier did not recognise — keeps its words as kind 'other'). */
function asIntegrationError(toolName: string, err: any): IntegrationApiError {
  return err instanceof IntegrationApiError ? err : new IntegrationApiError(SERVICE, opOf(toolName), 'other', null, stripErrorPrefix(String(err?.message ?? err)));
}

/** Labeled failure lines for a strict fan-out (one account → the bare line). */
function failureSections(failures: Array<{ label: string; err: IntegrationApiError }>, accountCount: number): string[] {
  return failures.map(f => (accountCount > 1 ? `--- ${f.label} ---\n${f.err.message}` : f.err.message));
}

const GOOGLE_MCP_URL     = process.env.GOOGLE_MCP_URL || 'http://google-mcp-prod:8000/mcp';
const GOOGLE_MCP_API_KEY = process.env.GOOGLE_MCP_API_KEY;

// ── Gmail quota backoff (ticket d1aab160, 2026-11-23) ─────────────────────
//
// INCIDENT: several accounts/sessions reading Gmail in a burst drained the
// shared OAuth client's Gmail per-minute quota ("Quota exceeded for quota
// metric 'Total Query Cost' / 'Units per minute per user'"), every gmail_*
// call in the burst rejected, and a multi-step mail task (an invoice sweep)
// aborted with a data gap — the surfaced rate-limit line was honest, but
// nothing PACED or RETRIED, so a burst failure read to the caller like a dead
// end while a minute-later manual retry succeeded.
//
// Fix, layered with the google-mcp container's own per-API-call retry:
//   1. callMcpWithToken below retries a quota-classified rejection of a gmail
//      READ tool (writes are never auto-retried — the container layer's own
//      rule is "a GET retry is always safe"; a write is not idempotent) with
//      exponential backoff + full jitter, honoring a provider retry-after
//      hint parsed from the error text, bounded by a total wait budget
//      ENFORCED AFTER THE JITTER (single wait ≤8s, total ≤20s; a fully-drained
//      per-minute pool is not sleepable-through inside one tool call — the
//      budget catches the burst-drain cases).
//   2. The multi-account fan-out for gmail reads runs SEQUENTIALLY (one
//      account's whole page at a time) instead of Promise.allSettled parallel —
//      the per-account pacer that keeps a 3-account sweep from tripling the
//      instantaneous quota burn — under ONE shared 20s wait budget threaded
//      through the whole sweep (not 20s per account leg).
//   3. The status is distinguishable: a retry that SUCCEEDS appends a
//      throttled-retry note to TEXT results (never to a base64 attachment
//      envelope — gmail_get_attachment's JSON is machine-parsed downstream);
//      exhausted retries reject with an IntegrationApiError whose line names
//      THROTTLED, the retry count and the original quota text — never ''
//      (which the executor renders as "No Gmail messages matched …", a
//      failure dressed as an empty result).
// Kill switch: GMAIL_QUOTA_RETRY_DISABLED=1 restores the single-shot behaviour.

/** d1aab160 review (note 1): READ tools only — the container layer deliberately
 *  retries GETs alone ("a quota rejection means Google refused the request
 *  BEFORE executing it, so a GET retry is always safe"); the backend layer
 *  matches that rule so a quota-classified rejection of a WRITE (send/draft)
 *  is never auto-retried — a write is not idempotent, and even a
 *  pre-execution rejection leaves the duplicate-send door theoretically open. */
const GMAIL_QUOTA_RETRY_TOOLS = new Set([
  'gmail_list_messages',
  'gmail_read_message',
  'gmail_get_message_html',
  'gmail_get_attachment',
]);
const GMAIL_QUOTA_RETRY_MAX       = 3;       // retries after the first attempt
const GMAIL_QUOTA_RETRY_BASE_MS   = 1_000;
const GMAIL_QUOTA_RETRY_FACTOR    = 2.5;
const GMAIL_QUOTA_RETRY_WAIT_CAP  = 8_000;   // single wait ceiling
const GMAIL_QUOTA_RETRY_BUDGET_MS = 20_000;  // total in-call wait ceiling

export function gmailQuotaRetryDisabled(): boolean {
  const v = String(process.env.GMAIL_QUOTA_RETRY_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

/** A quota/429-shaped rejection: an IntegrationApiError the classifier already
 *  called rate-limited, or any error whose words classify as quota/rate-limit
 *  (the non-strict and JSON-RPC paths reject with plain Errors whose message
 *  is the provider's text). */
function isQuotaRejection(err: unknown): boolean {
  if (err instanceof IntegrationApiError && err.kind === 'rate_limited') return true;
  return classifyUpstreamErrorText(String((err as any)?.message ?? err)) === 'rate_limited';
}

/**
 * The deterministic PRE-JITTER wait for retry `attempt` (0-based): the
 * exponential base (BASE × FACTOR^attempt), floored at the provider's
 * retry-after hint when one was parsed, capped at the single-wait cap. Clamped
 * to `remainingBudgetMs` — a result of 0 means "the next wait would blow the
 * total budget: stop retrying". Pure; exported for the d1aab160 replay pin.
 */
export function computeGmailQuotaBackoffMs(attempt: number, hintMs: number | null, remainingBudgetMs: number): number {
  const exp  = Math.min(GMAIL_QUOTA_RETRY_BASE_MS * GMAIL_QUOTA_RETRY_FACTOR ** attempt, GMAIL_QUOTA_RETRY_WAIT_CAP);
  const base = hintMs !== null && hintMs > 0 ? Math.min(Math.max(hintMs, exp), GMAIL_QUOTA_RETRY_WAIT_CAP) : exp;
  return Math.max(0, Math.min(base, remainingBudgetMs));
}

/** Sleep seam — tests replace it to observe the backoff without real timers. */
type QuotaSleep = (ms: number) => Promise<void>;
const defaultQuotaSleep: QuotaSleep = (ms) => new Promise((r) => setTimeout(r, ms));
let quotaSleep: QuotaSleep = defaultQuotaSleep;
/** @internal test seam — pass null to restore the real sleep. */
export function __setGmailQuotaSleepForTest(fn: QuotaSleep | null): void {
  quotaSleep = fn ?? defaultQuotaSleep;
}

/** The exhausted-quota rejection: the SAME error — its rendered line already
 *  carries the full provider quota text and the "try again in a minute"
 *  action — with a THROTTLED marker appended that names the automated retries
 *  already spent, so the model reads "the pacer already tried; re-call in a
 *  minute", never a bare rate-limit line it could misread as a dead end (and
 *  never '', which the executor renders as "No Gmail messages matched"). A
 *  non-IntegrationApiError keeps its original shape (the non-strict legacy
 *  contract must not gain a new error class). */
function enrichQuotaExhausted(err: any, attempts: number, waitedMs: number, hintMs: number | null): any {
  if (!(err instanceof IntegrationApiError)) return err;
  const hint = hintMs !== null ? `, provider hint: retry after ~${Math.max(1, Math.round(hintMs / 1000))}s` : '';
  err.message = `${err.message} [THROTTLED: ${attempts} automated ${attempts === 1 ? 'retry' : 'retries'} over ${(waitedMs / 1000).toFixed(1)}s (exponential backoff + jitter) already spent${hint}]`;
  return err;
}

// ── Core MCP call (SSE streaming response) ────────────────────────────────────

/**
 * Low-level MCP call using an explicit access token.
 * All callers should use this so multi-account fan-out is straightforward.
 */
/**
 * `strict` (reads only): a transport failure (gateway), a JSON-RPC error, a
 * missing server key and an isError part that classifies as auth / rate-limited
 * / down all reject with IntegrationApiError; an UNCLASSIFIED isError (not
 * found, no permission on that file) stays a plain Error so the try-every-
 * account readers keep treating it as "not this account". Non-strict (writes,
 * and reads under the kill switch) is byte-identical to before.
 */
/**
 * MCP call with the d1aab160 quota retry layer: a gmail READ tool
 * (GMAIL_QUOTA_RETRY_TOOLS) whose call rejects with a quota/429 shape is
 * retried (exponential backoff + full jitter, provider hint honored,
 * budget-bounded — ONE shared budget when a sequential multi-account loop
 * threads its deadline in). Every other tool, and every other failure, is
 * byte-identical to the single-shot call below.
 */
async function callMcpWithToken(
  token: string,
  toolName: string,
  params: Record<string, unknown>,
  strict = false,
  deadlineAt?: number,
  timeoutMs?: number,
): Promise<string | null> {
  if (!GMAIL_QUOTA_RETRY_TOOLS.has(toolName) || gmailQuotaRetryDisabled()) {
    return callMcpWithTokenOnce(token, toolName, params, strict, timeoutMs);
  }
  // d1aab160 review (B3): ONE in-call wait budget. A sequential multi-account
  // loop (fanOut / getGmailMessage / fetchGmailAttachmentRaw) threads the SAME
  // absolute deadline into every leg so N account legs cannot multiply the
  // backoff — a 3-account sweep stays ≤20s of total sleep, never 20s × N. A
  // direct call gets its own fresh budget.
  const deadline = deadlineAt ?? Date.now() + GMAIL_QUOTA_RETRY_BUDGET_MS;
  let attempt  = 0;   // retries spent so far
  let waitedMs = 0;   // total time spent backing off
  for (;;) {
    try {
      const result = await callMcpWithTokenOnce(token, toolName, params, strict, timeoutMs);
      if (attempt > 0) {
        const note = `[Note: Google quota-throttled this call; ${attempt} automated ${attempt === 1 ? 'retry' : 'retries'} over ${(waitedMs / 1000).toFixed(1)}s succeeded (exponential backoff with jitter) — the result below is complete, no data was lost to throttling.]`;
        // d1aab160 review (B1): NEVER append the note to a base64 JSON
        // envelope. gmail_get_attachment's success result is a pure
        // JSON.stringify({...}) that every consumer machine-parses
        // (attachmentEnvelopeToText, the 99145890 auto-ingest hook,
        // gmail-knowledge.service) — text after the JSON breaks JSON.parse
        // and the agent gets the raw base64 blob instead of extracted text
        // (the 9abf588f regression shape). The quota-healed fact still
        // surfaces in the log line, and the exhausted path still carries
        // THROTTLED.
        // 3cb07f6e: the same purity rule for gmail_get_message_html — its
        // success result is the raw HTML document VERBATIM, a pass-through
        // the agent feeds straight into capture_page_pdf's `html` input; a
        // trailing note would render into the PDF built from it.
        if (result && (isEnvelopeResult(result) || toolName === 'gmail_get_message_html')) {
          logger.info(`Google MCP: ${toolName} quota-healed after ${attempt} automated ${attempt === 1 ? 'retry' : 'retries'} — machine-parsed result returned WITHOUT the throttled-retry note (the JSON envelope / verbatim document must stay pure).`);
          return result;
        }
        return result ? `${result}\n\n${note}` : note;
      }
      return result;
    } catch (err: any) {
      if (!isQuotaRejection(err)) throw err;
      const hintMs = parseRetryAfterMs(String(err?.message ?? ''));
      if (attempt >= GMAIL_QUOTA_RETRY_MAX) throw enrichQuotaExhausted(err, attempt, waitedMs, hintMs);
      // The budget left, by BOTH clocks: the (possibly shared) deadline — wall
      // time, so a multi-leg fan-out bounds the whole sweep (B3) — and this
      // leg's own accumulated wait, the exact counter (B2: a wall-clock-only
      // gate lets the total overshoot whenever the sleep seam resolves
      // without consuming real time — and 1.5x jitter could exceed a budget
      // computed only pre-jitter). computeGmailQuotaBackoffMs clamps the
      // base to this; 0 means "no room left: stop".
      const budgetLeft = Math.min(deadline - Date.now(), GMAIL_QUOTA_RETRY_BUDGET_MS - waitedMs);
      const waitBase = computeGmailQuotaBackoffMs(attempt, hintMs, budgetLeft);
      if (waitBase <= 0) throw enrichQuotaExhausted(err, attempt, waitedMs, hintMs);
      // Full jitter [50%, 150%): concurrent retriers spread across the window
      // instead of stampeding the quota reset together. The jitter multiplies
      // the PRE-clamped base, so the sleep is re-clamped AFTER it (d1aab160
      // review, B2): a 1.5x jitter over an 8s hint-floored base was a 12s
      // single wait — past the documented 8s cap and past the 20s budget.
      // The pre-jitter clamp alone enforced neither.
      const sleepMs = Math.min(
        Math.max(50, Math.round(waitBase * (0.5 + Math.random()))),
        GMAIL_QUOTA_RETRY_WAIT_CAP,
        budgetLeft,
      );
      waitedMs += sleepMs;
      attempt  += 1;
      // dd360c7d (2026-11-26, log-signal family lane 2ad983c6, family lead
      // 6352cacd — this member): this beat is provider-imposed —
      // isQuotaRejection gated the catch (Google's own quota verdict on the
      // user's mailbox), and the backoff is the DESIGNED response (d1aab160:
      // exponential backoff + full jitter, budget-bounded, provider hint
      // honored). The warn stays (level + message UNCHANGED — the sweep's
      // fingerprint and the operator greps keep matching) but is written via
      // logExternal so the row carries logClass 'external' (the object form —
      // splat-safe, utils/log-level) and stops counting provider quota
      // pressure as an internal fault. The exhausted path
      // (enrichQuotaExhausted → THROTTLED) still surfaces as a real failure;
      // the healed path still logs its info note.
      logExternal(`Google MCP: ${toolName} quota-limited (attempt ${attempt + 1} of ${GMAIL_QUOTA_RETRY_MAX + 1}) — backing off ${sleepMs}ms${hintMs !== null ? ` (provider hint ${hintMs}ms)` : ''}`, { source: 'google-mcp', tool: toolName });
      await quotaSleep(sleepMs);
    }
  }
}

// MCP call timeouts: 25s covers every read and every normal write. An
// attachment-bearing write can legitimately carry ~35MB of JSON base64, which
// can outlast 25s on a slow uplink — timing out there reports "NOT SENT" while
// the send may still complete, and a blind retry duplicates the email (review
// MAJOR-1, ticket 0b5808cf). Attachment-bearing write callers thread the
// extended value through callMcpWithToken.
const GOOGLE_MCP_DEFAULT_TIMEOUT_MS = 25000;
const GOOGLE_MCP_ATTACHMENT_WRITE_TIMEOUT_MS = 120000;

/**
 * Low-level single-shot MCP call using an explicit access token.
 * All callers should use this so multi-account fan-out is straightforward.
 */
async function callMcpWithTokenOnce(
  token: string,
  toolName: string,
  params: Record<string, unknown>,
  strict = false,
  timeoutMs = GOOGLE_MCP_DEFAULT_TIMEOUT_MS,
): Promise<string | null> {
  const op = opOf(toolName);
  if (!GOOGLE_MCP_API_KEY) {
    logger.warn(`Google MCP: GOOGLE_MCP_API_KEY not set, skipping ${toolName}`);
    if (strict) throw new IntegrationApiError(SERVICE, op, 'not_configured', null, 'GOOGLE_MCP_API_KEY unset');
    return null;
  }

  const requestId = Date.now() + Math.floor(Math.random() * 10000);

  try {
    const response = await axios.post(
      GOOGLE_MCP_URL,
      {
        jsonrpc: '2.0',
        method:  'tools/call',
        params:  { name: toolName, arguments: params },
        id:      requestId,
      },
      {
        headers: {
          'Content-Type':   'application/json',
          'Accept':         'application/json, text/event-stream',
          'X-API-Key':      GOOGLE_MCP_API_KEY,
          'X-Google-Token': token,
        },
        timeout:      timeoutMs,
        responseType: 'stream',
      }
    );

    return new Promise((resolve, reject) => {
      const stream = response.data;
      let buffer   = '';
      let resolved = false;

      const safetyTimer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          stream.destroy();
          const e = new Error(`Google MCP ${toolName} timed out`);
          reject(strict ? connectorTransportError(SERVICE, op, e) : e);
        }
      }, timeoutMs);

      stream.on('data', (chunk: Buffer) => {
        if (resolved) return;
        buffer += chunk.toString();

        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const rawJson = trimmed.slice(5).trim();
          if (!rawJson || rawJson === '[DONE]') continue;

          try {
            const parsed = JSON.parse(rawJson);
            if (parsed.id !== requestId) continue;

            resolved = true;
            clearTimeout(safetyTimer);
            stream.destroy();

            if (parsed.error) {
              reject(strict
                ? new IntegrationApiError(SERVICE, op, 'other', null, `MCP error: ${parsed.error.message || 'unknown'}`)
                : new Error(parsed.error.message || 'MCP error'));
              return;
            }

            const content = parsed.result?.content;
            if (!content || !Array.isArray(content)) { resolve(null); return; }
            const text = content.find((c: any) => c.type === 'text')?.text || null;
            // The MCP SDK wraps a thrown tool error as a NORMAL result with
            // isError — reject so multi-account loops try the next account
            // instead of returning "Error: …" text as if it were content.
            if (parsed.result?.isError) {
              const kind = strict && text ? classifyUpstreamErrorText(text) : null;
              reject(kind
                ? new IntegrationApiError(SERVICE, op, kind, null, stripErrorPrefix(text as string))
                : new Error(text || `MCP tool ${toolName} error`));
              return;
            }
            resolve(text);
          } catch { /* skip non-JSON SSE lines */ }
        }
      });

      stream.on('error', (err: Error) => {
        if (!resolved) { resolved = true; clearTimeout(safetyTimer); reject(strict ? connectorTransportError(SERVICE, op, err) : err); }
      });

      stream.on('end', () => {
        if (!resolved) {
          resolved = true;
          clearTimeout(safetyTimer);
          const e = new Error(`SSE stream ended without response for ${toolName}`);
          reject(strict ? connectorTransportError(SERVICE, op, e) : e);
        }
      });
    });
  } catch (error: any) {
    logger.warn(`Google MCP ${toolName} failed: ${error.message}`);
    if (strict) throw connectorTransportError(SERVICE, op, error);
    return null;
  }
}

// ── Account resolution (labels) ───────────────────────────────────────────────

export type GoogleAccountResolution =
  | { ok: true; token: string }
  | { ok: false; reason: 'not_connected' | 'refresh_failed' | 'label_not_found'; message: string };

const normLabel = (s: string) => s.trim().toLowerCase();

/**
 * Match a caller-supplied account label against a connected account. The only
 * place models ever SEE labels is the fan-out section headers, which render
 * '--- Label (email) ---' — so accept the bare label, the email address, and
 * the full displayed composite, all case-insensitively, instead of demanding
 * the exact-case DB value (which made every mislabeled read a false
 * "not found", user reports 2026-08-08→08-11).
 */
function accountMatchesLabel(account: { label: string; email?: string }, raw: string): boolean {
  const wanted = normLabel(raw);
  if (!wanted) return false;
  if (normLabel(account.label) === wanted) return true;
  if (account.email) {
    if (normLabel(account.email) === wanted) return true;
    if (normLabel(`${account.label} (${account.email})`) === wanted) return true;
    // 'Anything (email)' composite still resolves on the email half.
    const m = /\(([^()]+)\)\s*$/.exec(raw);
    if (m && normLabel(m[1]) === normLabel(account.email)) return true;
  }
  return false;
}

/** Displayed form of the connected accounts — for error messages the model can act on. */
function formatAccountList(accounts: Array<{ label: string; email?: string }>): string {
  return accounts.map(a => (a.email ? `${a.label} (${a.email})` : a.label)).join(', ');
}

/**
 * Resolve a connected Google account to a live access token, distinguishing
 * WHY resolution failed (not connected / token refresh failed / bad label) so
 * callers can surface an actionable message instead of a generic "no result".
 */
export async function resolveGoogleAccount(userId: string, label?: string): Promise<GoogleAccountResolution> {
  const accounts = await getAllValidTokens(userId);
  if (accounts.length === 0) {
    const connected = await hasGoogleConnected(userId);
    return connected
      ? { ok: false, reason: 'refresh_failed', message: 'Google is connected but its access token could not be refreshed — reconnect the account in Settings → Integrations.' }
      : { ok: false, reason: 'not_connected', message: 'Google is not connected — connect an account in Settings → Integrations.' };
  }
  if (!label) return { ok: true, token: accounts[0].token }; // deterministic first-connected default
  const match = accounts.find(a => accountMatchesLabel(a, label));
  if (match) return { ok: true, token: match.token };
  return {
    ok: false,
    reason: 'label_not_found',
    message: `No connected Google account matches "${label}". Connected accounts: ${formatAccountList(accounts)}. Pass the bare label or the email address (case-insensitive).`,
  };
}

/**
 * Convenience wrapper: resolves a connected account token for userId (label
 * fuzzy-matched; omitted → first connected), then calls the MCP tool.
 */
async function callGoogleMcpTool(
  userId: string,
  toolName: string,
  params: Record<string, unknown>,
  label?: string,
  strict = false,
): Promise<string | null> {
  const account = await resolveGoogleAccount(userId, label);
  if (!account.ok) {
    logger.warn(`Google MCP: ${account.reason} for userId=${userId}${label ? ` (label=${label})` : ''}, skipping ${toolName}`);
    return null;
  }
  return callMcpWithToken(account.token, toolName, params, strict);
}

/**
 * Strict fan-out across every connected account (gmail list / calendar / drive
 * list): any rejected leg is a REAL failure for that account. All failed → the
 * failure lines are the answer; some failed → they ride under the successful
 * sections. Non-strict drops failed legs exactly as before.
 *
 * `sequential` (d1aab160 pacer, gmail reads): one account's whole page at a
 * time instead of Promise.allSettled parallel — the parallel fan-out is
 * exactly the burst that drains the shared OAuth client's per-minute quota.
 * Rejections are swallowed into the same failures list (the allSettled
 * semantics), so one throttled account never aborts the rest.
 */
async function fanOut(
  accounts: Array<{ token: string; label: string; email?: string }>,
  toolName: string,
  params: Record<string, unknown>,
  opts: { sequential?: boolean } = {},
): Promise<{ sections: string[]; failureText: string }> {
  const strict = strictRead();
  const failures: Array<{ label: string; err: IntegrationApiError }> = [];

  if (opts.sequential) {
    const sections: string[] = [];
    // ONE shared in-call wait budget across the whole sweep (d1aab160 review,
    // B3): computed here, threaded into every leg — the sequential pacer
    // bounds the TOTAL backoff at 20s, not 20s per account leg.
    const deadline = Date.now() + GMAIL_QUOTA_RETRY_BUDGET_MS;
    for (const account of accounts) {
      const label = account.email ? `${account.label} (${account.email})` : account.label;
      try {
        const result = await callMcpWithToken(account.token, toolName, params, strict, deadline);
        if (result) sections.push(`--- ${label} ---\n${result}`);
      } catch (err: any) {
        if (strict) failures.push({ label, err: asIntegrationError(toolName, err) });
      }
    }
    if (sections.length > 0) sections.push(...failureSections(failures, 2));
    return { sections, failureText: sections.length === 0 ? failureSections(failures, accounts.length).join('\n') : '' };
  }

  const settled = await Promise.allSettled(
    accounts.map(async (account) => {
      const label = account.email ? `${account.label} (${account.email})` : account.label;
      let result: string | null;
      try {
        result = await callMcpWithToken(account.token, toolName, params, strict);
      } catch (err: any) {
        if (strict) failures.push({ label, err: asIntegrationError(toolName, err) });
        throw err;
      }
      if (!result) return null;
      return `--- ${label} ---\n${result}`;
    })
  );
  const sections = settled
    .filter((r): r is PromiseFulfilledResult<string> => r.status === 'fulfilled' && r.value !== null)
    .map(r => r.value);
  if (sections.length > 0) sections.push(...failureSections(failures, 2));
  return { sections, failureText: sections.length === 0 ? failureSections(failures, accounts.length).join('\n') : '' };
}

/**
 * Strict try-every-account bookkeeping: an IntegrationApiError (auth / rate /
 * down / gateway / MCP error) on an account is kept; a plain Error (not found /
 * no access on THIS account) is the expected miss and is not. When no account
 * produced an answer the first kept failure is returned instead of ''.
 */
function firstSurfaced(errors: unknown[]): string {
  if (!strictRead()) return '';
  for (const e of errors) if (e instanceof IntegrationApiError) return e.message;
  return '';
}

// ── Public tool functions ─────────────────────────────────────────────────────

/**
 * List Gmail messages from ALL connected Google accounts / workspaces.
 * Queries each account SEQUENTIALLY (the d1aab160 per-account pacer — the
 * parallel fan-out is the burst that drains the shared OAuth client's quota)
 * and labels the results with the account name. calendar/drive fan-outs stay
 * parallel.
 *
 * Previously only queried the first connected account — users with multiple
 * Google accounts (e.g. paul@sunday.market) would never see emails from
 * non-primary accounts.
 *
 * `maxResults` / `offset` (ticket 77db3707) are the page handle: a page is a
 * SAMPLE of the account's result set, and gmail-mcp marks every answer
 * [COMPLETE …] or [INCOMPLETE — N match(es) NOT shown] with the offset that
 * reaches the rest. Omitting them keeps the historical 25-per-page default.
 *
 * `label` (ticket 5185f61f) scopes the search to the matching account(s) —
 * fuzzy-matched exactly like every other Google tool (bare label, email, or
 * the 'Label (email)' composite; a bare label shared by two accounts runs
 * both, each under its own section header). Omitted, every connected
 * account is searched as before; an unknown label answers with the
 * connected-account list instead of silently searching nothing.
 */
export async function getGmailMessages(
  userId: string,
  query = '',
  maxResults?: number,
  offset?: number,
  label?: string,
): Promise<string> {
  try {
    const accounts = await getAllValidTokens(userId);

    if (accounts.length === 0) return '';

    // Ticket 5185f61f: an explicit `label` scopes the search to the matching
    // account(s) — the same fuzzy match as every other Google tool (bare label,
    // email, or the 'Label (email)' composite from section headers; a bare
    // label shared by two accounts runs both, each under its own header — the
    // drive_search precedent). The unlabeled all-account fan-out stays the
    // default; an unknown label is an actionable error, never a silent empty
    // search.
    const targets = label ? accounts.filter(a => accountMatchesLabel(a, label)) : accounts;
    if (label && targets.length === 0) {
      return `No connected Google account matches "${label}" — this search was NOT run. ` +
        `Connected accounts: ${formatAccountList(accounts)}. Pass the bare label or the email address (case-insensitive).`;
    }

    // Fan-out: query every connected account — SEQUENTIALLY (d1aab160): the
    // parallel Promise.allSettled fan-out is the burst that drains the shared
    // OAuth client's per-minute Gmail quota; one account's whole page at a
    // time paces the sweep (each callMcpWithToken also retries quota with
    // backoff, so a mid-sweep throttle heals instead of aborting). The pacer
    // rides the SAME kill switch as the retry layer so =1 restores the whole
    // pre-d1aab160 behaviour (parallel fan-out, single-shot calls).
    const { sections, failureText } = await fanOut(targets, 'gmail_list_messages', {
      query: query || undefined,
      ...(maxResults === undefined ? {} : { maxResults }),
      ...(offset === undefined ? {} : { offset }),
    }, { sequential: !gmailQuotaRetryDisabled() });

    if (sections.length === 0) return failureText;

    logger.info(
      `Google MCP: gmail_list_messages for userId=${userId}${label ? ` (label=${label})` : ''} across ${targets.length} account(s), query="${query}"`
    );
    return `[Gmail Messages]\n${sections.join('\n\n')}`;
  } catch (err) { return surfacedOrEmpty(err); }
}

/**
 * The allow-list a fan-out answer's `--- Label (email) ---` section headers are
 * trusted against (a divider a message body quotes is never an account).
 * Each account contributes its lower-cased label, email AND the exact
 * `label (email)` divider identity so parsers can require both to match the
 * same connected account.
 */
export async function listGoogleAccountKeys(userId: string): Promise<string[]> {
  const accounts = await getAllValidTokens(userId);
  return [...new Set(accounts.flatMap((a) => {
    const label = a.label.toLowerCase();
    const email = a.email?.toLowerCase();
    return email ? [label, email, `${label} (${email})`] : [label];
  }))];
}

/**
 * Read a single Gmail message by ID. Returns formatted text. Pass label to read
 * from a specific connected account; without it, tries every connected account
 * (message IDs are account-specific — the old first-connected default 404'd
 * real messages living in a second account).
 */
export async function getGmailMessage(userId: string, messageId: string, label?: string): Promise<string> {
  try {
    if (label) {
      const result = await callGoogleMcpTool(userId, 'gmail_read_message', { messageId }, label, strictRead());
      return result ? `[Gmail Message]\n${result}` : '';
    }
    const accounts = await getAllValidTokens(userId);
    const errors: unknown[] = [];
    // ONE wait budget across the try-every-account loop (d1aab160 review, B3).
    const deadline = Date.now() + GMAIL_QUOTA_RETRY_BUDGET_MS;
    for (const account of accounts) {
      try {
        const result = await callMcpWithToken(account.token, 'gmail_read_message', { messageId }, strictRead(), deadline);
        if (result) return `[Gmail Message]\n${result}`;
      } catch (e) { errors.push(e); /* message not in this account — try the next */ }
    }
    return firstSurfaced(errors);
  } catch (err) { return surfacedOrEmpty(err); }
}

/**
 * Ticket 3cb07f6e — the raw HTML body of one Gmail message, for pass-through
 * consumers (capture_page_pdf's `html` input → PDF fileId). Unlike
 * getGmailMessage this does NOT wrap the answer in a "[Gmail Message]"
 * header: the container tool returns the HTML document verbatim, and a
 * wrapper line would ride into the PDF rendered from it. Label routing
 * mirrors getGmailMessage (message IDs are account-specific); every failure
 * surfaces the container's plain-text error line, which the agent reads
 * verbatim.
 */
export async function getGmailMessageHtml(userId: string, messageId: string, label?: string): Promise<string> {
  try {
    if (label) {
      // callGoogleMcpTool answers string | null (getGmailMessage's idiom):
      // null → '' → the executor's "No Gmail message with that ID" fallback.
      const result = await callGoogleMcpTool(userId, 'gmail_get_message_html', { messageId }, label, strictRead());
      return result ?? '';
    }
    const accounts = await getAllValidTokens(userId);
    const errors: unknown[] = [];
    // ONE wait budget across the try-every-account loop (d1aab160 review, B3).
    const deadline = Date.now() + GMAIL_QUOTA_RETRY_BUDGET_MS;
    for (const account of accounts) {
      try {
        // A message found in this account answers with its HTML (or the
        // container's no-HTML error line — a real answer); a message NOT in
        // this account rejects — try the next.
        const result = await callMcpWithToken(account.token, 'gmail_get_message_html', { messageId }, strictRead(), deadline);
        if (result) return result;
      } catch (e) { errors.push(e); /* message not in this account — try the next */ }
    }
    return firstSurfaced(errors);
  } catch (err) { return surfacedOrEmpty(err); }
}

/**
 * gmail_get_attachment returns binary attachments as a base64 JSON envelope —
 * unreadable to the answering model and transcript-bloating (feedback 9abf588f:
 * a PDF quote "failed to download" repeatedly even though the fetch succeeded).
 * Post-process the envelope here: PDFs go through the shared SOTA extractor
 * (pdf-parse + Gemini OCR fallback — the same path chat uploads use), DOCX
 * through mammoth, returning model-readable text. Images (d3cfbb44) are
 * described by the shared vision hop (image-describe.ts — the Image reader
 * seat, HEIC converted to JPEG inside, the same hop view_image and chat
 * uploads' analyzer use). Other binaries keep the base64 envelope, and every
 * extraction failure falls back to it unchanged.
 */
async function attachmentEnvelopeToText(result: string): Promise<string> {
  let env: { filename?: string; mimeType?: string; encoding?: string; base64?: string; resolvedVia?: string; sizeAmbiguous?: boolean; ambiguityNote?: string };
  try { env = JSON.parse(result); } catch { return result; }
  if (!env || env.encoding !== 'base64' || typeof env.base64 !== 'string' || !env.filename) return result;

  const buf    = Buffer.from(env.base64, 'base64');
  // Preserve the gmail-mcp server's resolution markers (tickets 9a818013/a7f6c4e4):
  // resolvedVia:'stale-id-fallback' says the caller's ROTATED attachmentId was
  // downloaded directly — the coding-integrations metric AND the agent's picture of
  // which path served the bytes both key on this string surviving the rebuild.
  const markers = [
    ...(env.resolvedVia ? [`Resolved: ${env.resolvedVia}`] : []),
    ...(env.sizeAmbiguous && env.ambiguityNote ? [`Note: ${env.ambiguityNote}`] : []),
  ];
  const header = `Filename: ${env.filename}\nMimeType: ${env.mimeType || 'application/octet-stream'}\nSize: ${buf.length} bytes${markers.length ? `\n${markers.join('\n')}` : ''}`;
  try {
    if (env.mimeType === 'application/pdf' || /\.pdf$/i.test(env.filename)) {
      const text = (await extractPdfText(buf, env.filename)).trim();
      if (text) return `${header}\n\n── Extracted text ──\n${text.substring(0, 20000)}`;
    } else if (/wordprocessingml|msword/i.test(env.mimeType || '') || /\.docx?$/i.test(env.filename)) {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const mammoth = require('mammoth');
      const { value } = await mammoth.extractRawText({ buffer: buf });
      if (value && value.trim()) return `${header}\n\n── Extracted text ──\n${value.trim().substring(0, 20000)}`;
    } else if (isImageMime(env.mimeType || '', env.filename, buf)) {
      // Images (d3cfbb44): photographed documents emailed as IMG_xxxx.HEIC/JPG
      // were unreadable — a base64 blob the answering model cannot see. Route
      // the bytes to the shared vision hop (the Image reader seat — the same
      // one view_image, chat-upload analysis and the KB ingester use) and
      // return its description as model-readable text.
      return await imageAttachmentToText(result, buf, env, header);
    }
  } catch (e) {
    logger.warn('getGmailAttachment: text extraction failed — returning base64 envelope unchanged:', e);
  }
  return result;
}

// ── Image attachments (d3cfbb44) ────────────────────────────────────────────

/** Vision-cap bytes cap, matching the coding view_image tool (VIEW_IMAGE_MAX_BYTES). */
const GMAIL_ATTACHMENT_MAX_IMAGE_BYTES = 6 * 1024 * 1024;

/**
 * An attachment is an image when EITHER its declared mime or its extension
 * says image AND the magic bytes confirm it (view-image.ts detectImageMime —
 * PNG/JPEG/GIF/WebP/BMP/HEIC). The double gate keeps a mislabeled binary
 * (e.g. application/octet-stream IMG_0754.HEIC — Gmail sometimes serves
 * exactly that) readable while a non-image can never be routed to the vision
 * seat: the sniffer names the mime the BYTES prove, so the hop receives the
 * right format and HEIC is detected even without a declared mime.
 */
function isImageMime(declared: string, filename: string, buf: Buffer): boolean {
  const declaredIsImage = /^image\//i.test(declared);
  const nameIsImage     = /\.(png|jpe?g|gif|webp|bmp|heic|heif|dib|jpe|jfif)$/i.test(filename);
  if (!declaredIsImage && !nameIsImage) return false;
  return detectImageMime(buf, filename) !== null;
}

/** Framing for the vision description (header + the seat's answer). */
async function imageAttachmentToText(
  result: string, // the ORIGINAL envelope string — every fallback returns it verbatim
  buf: Buffer,
  env: { filename?: string; mimeType?: string },
  header: string,
): Promise<string> {
  if (buf.length > GMAIL_ATTACHMENT_MAX_IMAGE_BYTES) {
    // Honest, actionable, and cheap: the answer must not bloat the transcript
    // with megabytes of base64 the model cannot read anyway.
    return `${header}\n\nThis image attachment was downloaded but is too large for the vision reader (${(buf.length / (1024 * 1024)).toFixed(1)} MB > the ${GMAIL_ATTACHMENT_MAX_IMAGE_BYTES / (1024 * 1024)} MB cap), so its content could not be read. Ask the user to send a smaller version or a PDF (PDFs are text-extracted).`;
  }
  try {
    // Lazy require (the mammoth precedent): image-describe pulls the seat
    // runtime; google-mcp's module graph stays unchanged for its suites.
    const { describeImageWithVision } = require('../image-describe') as typeof import('../image-describe');
    // The sniffer names the mime the BYTES prove (a declared image/octet-stream
    // HEIC still routes correctly); the declared mime is only a last resort.
    const mime = detectImageMime(buf, env.filename || '') || env.mimeType || 'image/png';
    const description = await describeImageWithVision(buf, mime, env.filename || 'attachment');
    return `${header}\n\n── Image description (rendered by the vision model) ──\n${description}`;
  } catch (e) {
    logger.warn('getGmailAttachment: image description failed — returning base64 envelope unchanged:', e);
    // The envelope unchanged (the documented fallback): the model can still
    // relay the filename/mime/size facts to the user.
    return result;
  }
}

/**
 * Download a single Gmail attachment. With `label`, reads from that specific
 * connected account (feedback cb6a90b1 — parity with the other Google read
 * tools after #192); without it, tries every connected account (message IDs are
 * account-specific), returning the first account that has the attachment. Text
 * files come back as inline text; PDF/DOCX binaries as extracted text; images
 * (HEIC/JPG/PNG…) as a vision-model description (d3cfbb44); other binaries as
 * base64 JSON. Returns '' only when nothing downloadable was found.
 *
 * 2026-10-01 (tickets 9a818013 / a7f6c4e4): the gmail-mcp server now resolves
 * rotated (stale-but-valid) attachmentIds by downloading directly with the
 * caller's ID and surface real Gmail API errors — those answers are CONTENT, so
 * the old squelch (which dropped every per-account "Could not find that
 * attachment" to '' and left the agent a generic "No matching Gmail attachment")
 * is narrowed to the two genuinely-empty markers. Per-account outcomes are
 * logged so a dead download path is attributable in the box logs.
 */
const ATTACHMENT_EMPTY_RE = /^(Message .+ has no attachments\.|Could not find that attachment in message .+\.)/;

/**
 * The raw gmail-mcp answer for one attachment, BEFORE the model-oriented
 * `attachmentEnvelopeToText` post-processing (ticket 99145890): the KB
 * ingestion service needs the ORIGINAL envelope (filename/mimeType/base64/
 * messageId) so it can run the knowledge-base-standard extractors itself,
 * not the chat-optimized text.
 *
 *  ok        — true when `result` is CONTENT: a base64 JSON envelope (binary
 *              attachment, `envelope:true`), the header+content text of a
 *              text-like attachment, or a hard per-account download failure
 *              surfaced by the server (the caller decides how to treat it).
 *  result    — the raw MCP answer verbatim ('' when nothing was found).
 *  envelope  — true when result parses as the base64 JSON envelope shape.
 */
export interface GmailAttachmentRaw {
  ok: boolean;
  result: string;
  envelope: boolean;
}

function isEnvelopeResult(result: string): boolean {
  try {
    const env = JSON.parse(result);
    return !!(env && env.encoding === 'base64' && typeof env.base64 === 'string' && env.filename);
  } catch { return false; }
}

/**
 * Fetch the RAW gmail-mcp answer for one attachment (no envelope→text
 * post-processing). Account resolution, error surfacing and the
 * try-every-account loop are IDENTICAL to getGmailAttachment — this is the
 * same body split out so the KB ingester (gmail-knowledge.service) can share
 * the download path without a second Gmail API call shape.
 */
export async function fetchGmailAttachmentRaw(
  userId: string,
  messageId: string,
  attachmentId?: string,
  filename?: string,
  label?: string,
): Promise<GmailAttachmentRaw> {
  const args: Record<string, unknown> = { messageId };
  if (attachmentId) args.attachmentId = attachmentId;
  if (filename)     args.filename     = filename;

  try {
    // Named account → go straight to it instead of the try-every-account loop
    // (the loop can mask a per-account failure and fans out duplicate reads).
    if (label) {
      const account = await resolveGoogleAccount(userId, label);
      if (!account.ok) return { ok: false, result: '', envelope: false };
      const result = await callMcpWithToken(account.token, 'gmail_get_attachment', args, strictRead());
      if (!result) return { ok: false, result: '', envelope: false };
      if (ATTACHMENT_EMPTY_RE.test(result)) {
        logger.warn(`Google MCP: gmail_get_attachment userId=${userId} messageId=${messageId} account=${label}: no/unknown attachment`);
        return { ok: false, result: '', envelope: false };
      }
      return { ok: true, result, envelope: isEnvelopeResult(result) };
    }
    const accounts = await getAllValidTokens(userId);
    const errors: unknown[] = [];
    // ONE wait budget across the try-every-account loop (d1aab160 review, B3).
    const deadline = Date.now() + GMAIL_QUOTA_RETRY_BUDGET_MS;
    for (const account of accounts) {
      try {
        const result = await callMcpWithToken(account.token, 'gmail_get_attachment', args, strictRead(), deadline);
        if (!result) continue;
        // A hard download failure (real Gmail API error, surfaced by the server) can
        // only come from the account that OWNS the message — non-owners reject on the
        // message fetch itself — so it is the actionable answer: return it.
        if (/^Attachment download failed/.test(result)) {
          logger.warn(`Google MCP: gmail_get_attachment userId=${userId} messageId=${messageId} account=${account.label}: ${result.substring(0, 160)}`);
          return { ok: true, result, envelope: false };
        }
        // Skip accounts that don't own this message (404 → null) or report no/unknown attachment.
        if (ATTACHMENT_EMPTY_RE.test(result)) continue;
        return { ok: true, result, envelope: isEnvelopeResult(result) };
      } catch (e) {
        logger.warn(`Google MCP: gmail_get_attachment userId=${userId} messageId=${messageId} account=${account.label} failed: ${(e as Error).message}`);
        errors.push(e);
        /* try the next account */
      }
    }
    logger.warn(`Google MCP: gmail_get_attachment userId=${userId} messageId=${messageId}: no account produced a download (tried ${accounts.length})`);
    return { ok: false, result: firstSurfaced(errors), envelope: false };
  } catch (err) { return { ok: false, result: surfacedOrEmpty(err), envelope: false }; }
}

export async function getGmailAttachment(
  userId: string,
  messageId: string,
  attachmentId?: string,
  filename?: string,
  label?: string,
): Promise<string> {
  const fetched = await fetchGmailAttachmentRaw(userId, messageId, attachmentId, filename, label);
  if (!fetched.ok) return fetched.result;
  return attachmentEnvelopeToText(fetched.result);
}

/**
 * Render a fetchGmailAttachmentRaw answer as the agent-facing text (the same
 * transform getGmailAttachment applies) — lets a caller that needs the RAW
 * envelope too (the 99145890 auto-ingest hook) share ONE download instead of
 * fetching twice.
 */
export async function gmailAttachmentTextFromRaw(raw: GmailAttachmentRaw): Promise<string> {
  return raw.ok ? attachmentEnvelopeToText(raw.result) : raw.result;
}

// ── Attachment → generated file (ticket 9fa35328, 2026-12-01) ────────────────
//
// The INBOUND half of the mailbox loop: the send-side attachments resolver
// (ticket 0b5808cf / earlier change) made {fileId} the currency of Gmail writes;
// this is the matching gather step — materialize a fetched attachment's
// ORIGINAL bytes as an owner-scoped generatedFile row so an agent can hand
// the document itself (not a restatement of its text) to create_document /
// update_document / the attachments {fileId} form / add_knowledge_file. The
// base64 never transits the model context: the envelope is parsed HERE and
// only the fileId manifest goes back to the agent.

/** A parsed, validated attachment envelope — the bytes gmail-mcp actually downloaded. */
interface ParsedGmailAttachment {
  filename: string;
  mimeType: string;
  base64: string;
  bytes: number;
}

/**
 * Parse + validate the base64 JSON envelope. Returns null when `result` is
 * not an envelope (text-like answer, oversize notice, surfaced failure) OR
 * when its base64 is corrupted — a file row must never store garbage bytes
 * (Buffer.from silently truncates invalid base64, so the shape is checked
 * explicitly, the same mod-4 guard earlier change's write side applies).
 */
function parseAttachmentEnvelope(result: string): ParsedGmailAttachment | null {
  if (!isEnvelopeResult(result)) return null;
  try {
    const env = JSON.parse(result);
    const base64 = String(env.base64 ?? '').replace(/\s+/g, '');
    if (!base64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 !== 0) return null;
    const bytes = Math.floor((base64.length - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0)) * 3 / 4);
    if (!bytes) return null;
    return { filename: String(env.filename), mimeType: String(env.mimeType || 'application/octet-stream'), base64, bytes };
  } catch { return null; }
}

/**
 * The `format` column of generated_files (the extension the Files page shows).
 * Derived from the attachment filename; 'bin' for none — the column is a free
 * string (generate_image already stores image formats).
 */
function generatedFileFormatFromFilename(filename: string): string {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(filename);
  return m ? m[1].toLowerCase() : 'bin';
}

/** A saved attachment as the agent sees it — the fileId manifest, never the bytes. */
export interface SavedGmailAttachmentFile {
  id: string;
  filename: string;
  mimeType: string;
  bytes: number;
}

/**
 * Materialize a fetched Gmail attachment (a fetchGmailAttachmentRaw result
 * that IS an envelope) as a Digby generated file, owner-scoped like every
 * create_document row: `generated_files.data` holds the base64 payload (the
 * exact storage convention earlier change's write-side resolver reads back with
 * `generatedFile.findFirst({ where: { id, userId } })`).
 *
 * The owner is resolved BEFORE the insert (ticket e4d345a9): an unresolvable
 * account surfaces as one honest sentence, never a raw Prisma P2003 — the
 * same typed containment createGeneratedFileRow applies.
 */
/**
 * Kill switch (ticket 9fa35328, registry row GMAIL_ATTACHMENT_SAVE_DISABLED):
 * saveTo:'file' writes a generated_files row from inside a Gmail READ tool —
 * per the #541 doctrine (GMAIL_AUTO_INGEST_DISABLED), a new DB-write path
 * inside a read tool must be instantly revertible from box env without a
 * deploy.
 */
function gmailAttachmentSaveDisabled(): boolean {
  const v = String(process.env.GMAIL_ATTACHMENT_SAVE_DISABLED ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'on';
}

export async function saveGmailAttachmentAsGeneratedFile(
  userId: string,
  raw: string,
  opts: { chatId?: string | null } = {},
): Promise<{ ok: true; file: SavedGmailAttachmentFile } | { ok: false; message: string }> {
  if (gmailAttachmentSaveDisabled()) {
    return { ok: false, message: 'saving Gmail attachments as files is disabled on this box (GMAIL_ATTACHMENT_SAVE_DISABLED) — read the attachment inline instead (omit saveTo).' };
  }
  const att = parseAttachmentEnvelope(raw);
  if (!att) {
    return { ok: false, message: 'the download did not return original attachment bytes (text-like, oversized, failed, or a corrupted envelope) — re-call without saveTo to read it inline.' };
  }
  const chatId = typeof opts.chatId === 'string' && opts.chatId.trim() ? opts.chatId.trim() : null;
  try {
    // Tool-executor is the generated-file SEAM, loaded lazily (import-graph
    // discipline — the 0b5808cf resolver does the same for prisma): its quota
    // guard (the per-user cap every create_document / generate_image insert
    // passes) and its owner-contained insert (createGeneratedFileRow, the
    // e4d345a9 P2003 containment) are the SAME guards every other
    // generated-file creator uses — this path must not be the one bypass
    // (review finding M1, ticket 9fa35328).
    const { generatedFileQuotaError, createGeneratedFileRow } = await import('../tool-executor');
    const quota = await generatedFileQuotaError(userId, att.bytes, { newRow: true, surface: 'document' });
    if (quota) {
      logger.warn(`Gmail attachment NOT saved (9fa35328) — quota: user=${userId} bytes=${att.bytes}`);
      return { ok: false, message: quota };
    }
    const row = await createGeneratedFileRow({
      userId,
      chatId,
      filename: att.filename,
      format: generatedFileFormatFromFilename(att.filename),
      mimeType: att.mimeType,
      size: att.bytes,
      data: att.base64,
    }, 'document');
    logger.info(`Gmail attachment saved as generated file (9fa35328) userId=${userId} filename=${att.filename} bytes=${att.bytes}`);
    return { ok: true, file: { id: String(row.id), filename: att.filename, mimeType: att.mimeType, bytes: att.bytes } };
  } catch (err: any) {
    // createGeneratedFileRow throws GeneratedFileOwnerError (code
    // 'owner_unresolved', the model-facing e4d345a9 sentence) — surface it
    // verbatim, never the raw Prisma P2003 text.
    if (String(err?.code ?? '') === 'owner_unresolved' || /File storage is unavailable/.test(String(err?.message ?? ''))) {
      logger.warn(`Gmail attachment NOT saved (9fa35328) — owner unresolved user=${userId}`);
      return { ok: false, message: String(err?.message ?? 'File storage is unavailable for this session.') };
    }
    logger.warn(`Gmail attachment NOT saved (9fa35328) — insert failed: ${String(err?.message ?? err).slice(0, 200)}`);
    return { ok: false, message: `storing the file failed — ${String(err?.message ?? err).slice(0, 200)}` };
  }
}

/** List Gmail drafts (or read one draft by draftId) across connected accounts or one labeled account. */
export async function listGmailDrafts(
  userId: string,
  maxResults = 20,
  draftId?: string,
  label?: string,
): Promise<string> {
  const params: Record<string, unknown> = { maxResults, ...(draftId ? { draftId } : {}) };
  try {
    if (label) {
      const result = await callGoogleMcpTool(userId, 'gmail_list_drafts', params, label, strictRead());
      return result ? `[Gmail Drafts]\n${result}` : '';
    }
    const accounts = await getAllValidTokens(userId);
    if (accounts.length === 0) return '';
    if (draftId) {
      const errors: unknown[] = [];
      for (const account of accounts) {
        try {
          const result = await callMcpWithToken(account.token, 'gmail_list_drafts', params, strictRead());
          if (result) return `[Gmail Draft]\n${result}`;
        } catch (e) { errors.push(e); }
      }
      return firstSurfaced(errors);
    }
    const { sections, failureText } = await fanOut(accounts, 'gmail_list_drafts', params);
    if (sections.length === 0) return failureText;
    return `[Gmail Drafts]\n${sections.join('\n\n')}`;
  } catch (err) { return surfacedOrEmpty(err); }
}

/** List Gmail labels across connected accounts or one labeled account. */
export async function listGmailLabels(userId: string, label?: string): Promise<string> {
  try {
    if (label) {
      const result = await callGoogleMcpTool(userId, 'gmail_list_labels', {}, label, strictRead());
      return result ? `[Gmail Labels]\n${result}` : '';
    }
    const accounts = await getAllValidTokens(userId);
    if (accounts.length === 0) return '';
    const { sections, failureText } = await fanOut(accounts, 'gmail_list_labels', {});
    if (sections.length === 0) return failureText;
    return `[Gmail Labels]\n${sections.join('\n\n')}`;
  } catch (err) { return surfacedOrEmpty(err); }
}

/** List Gmail inbox filters across connected accounts or one labeled account. */
export async function listGmailFilters(userId: string, label?: string): Promise<string> {
  try {
    if (label) {
      const result = await callGoogleMcpTool(userId, 'gmail_list_filters', {}, label, strictRead());
      return result ? `[Gmail Filters]\n${result}` : '';
    }
    const accounts = await getAllValidTokens(userId);
    if (accounts.length === 0) return '';
    const { sections, failureText } = await fanOut(accounts, 'gmail_list_filters', {});
    if (sections.length === 0) return failureText;
    return `[Gmail Filters]\n${sections.join('\n\n')}`;
  } catch (err) { return surfacedOrEmpty(err); }
}

/** Read Gmail account settings (vacation, send-as, forwarding, auto-forwarding, delegates). */
export async function getGmailSettings(
  userId: string,
  section: 'all' | 'vacation' | 'send_as' | 'forwarding' | 'auto_forwarding' | 'delegates' = 'all',
  label?: string,
): Promise<string> {
  const params = { section };
  try {
    if (label) {
      const result = await callGoogleMcpTool(userId, 'gmail_get_settings', params, label, strictRead());
      return result ? `[Gmail Settings]\n${result}` : '';
    }
    const accounts = await getAllValidTokens(userId);
    if (accounts.length === 0) return '';
    const { sections, failureText } = await fanOut(accounts, 'gmail_get_settings', params);
    if (sections.length === 0) return failureText;
    return `[Gmail Settings]\n${sections.join('\n\n')}`;
  } catch (err) { return surfacedOrEmpty(err); }
}

/**
 * List upcoming calendar events from ALL connected Google accounts / workspaces.
 * Queries each account in parallel and labels the results with the account name.
 * Defaults to next 7 days.
 * @param displayTimezone  Optional IANA timezone (e.g. "America/New_York") to display
 *                         all event times in the user's local timezone.
 */
export async function getCalendarEvents(
  userId: string,
  timeMin?: string,
  timeMax?: string,
  maxResults = 10,
  displayTimezone?: string,
): Promise<string> {
  try {
    const now = new Date();
    const accounts = await getAllValidTokens(userId);

    if (accounts.length === 0) return '';

    // Fan-out: query every connected workspace simultaneously
    const { sections, failureText } = await fanOut(accounts, 'calendar_list_events', {
      timeMin: timeMin || now.toISOString(),
      timeMax: timeMax || new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      maxResults,
      ...(displayTimezone ? { displayTimezone } : {}),
    });

    if (sections.length === 0) return failureText;

    logger.info(
      `Google MCP: calendar_list_events for userId=${userId} across ${accounts.length} account(s)`
    );
    return `[Google Calendar Events]\n${sections.join('\n\n')}`;
  } catch (err) { return surfacedOrEmpty(err); }
}

/**
 * Query Google Calendar free/busy availability across connected Google accounts
 * (or one labeled account). Queries accounts in parallel and labels sections
 * with the account name — matching getCalendarEvents.
 */
export async function getCalendarFreeBusy(
  userId: string,
  timeMin: string,
  timeMax: string,
  calendarIds?: string[],
  timeZone?: string,
  label?: string,
): Promise<string> {
  try {
    const accounts = await getAllValidTokens(userId);
    if (accounts.length === 0) return '';

    const targets = label ? accounts.filter(a => accountMatchesLabel(a, label)) : accounts;
    if (label && targets.length === 0) {
      return `No connected Google account matches "${label}" — this query was NOT run. ` +
        `Connected accounts: ${formatAccountList(accounts)}. Pass the bare label or the email address (case-insensitive).`;
    }

    const { sections, failureText } = await fanOut(targets, 'calendar_free_busy', {
      timeMin,
      timeMax,
      ...(calendarIds && calendarIds.length > 0 ? { calendarIds } : {}),
      ...(timeZone ? { timeZone } : {}),
    });

    if (sections.length === 0) return failureText;

    logger.info(
      `Google MCP: calendar_free_busy for userId=${userId}${label ? ` (label=${label})` : ''} across ${targets.length} account(s)`
    );
    return `[Google Calendar Free/Busy]\n${sections.join('\n\n')}`;
  } catch (err) { return surfacedOrEmpty(err); }
}

/**
 * List files in Google Drive. Pass label to search a specific connected
 * account; without it, fans out across ALL connected accounts with the same
 * '--- Label (email) ---' section headers gmail/calendar use (a second-account
 * Drive doc was previously undiscoverable without an exact label).
 */
export async function listDriveFiles(userId: string, query = '', label?: string): Promise<string> {
  try {
    if (label) {
      const result = await callGoogleMcpTool(userId, 'drive_list_files', { query, maxResults: 10 }, label, strictRead());
      return result ? `[Google Drive Files]\n${result}` : '';
    }
    const accounts = await getAllValidTokens(userId);
    if (accounts.length === 0) return '';

    const { sections, failureText } = await fanOut(accounts, 'drive_list_files', { query, maxResults: 10 });

    if (sections.length === 0) return failureText;

    logger.info(
      `Google MCP: drive_list_files for userId=${userId} across ${accounts.length} account(s), query="${query}"`
    );
    return `[Google Drive Files]\n${sections.join('\n\n')}`;
  } catch (err) { return surfacedOrEmpty(err); }
}

/**
 * Read the text content of a Google Doc. Pass label to read from a specific
 * connected account; without it, tries every connected account (document
 * access is account-specific — first account that can read it wins).
 */
export async function getDocContent(userId: string, documentId: string, label?: string): Promise<string> {
  try {
    if (label) {
      const result = await callGoogleMcpTool(userId, 'docs_read_document', { documentId }, label, strictRead());
      return result ? `[Google Doc Content]\n${result}` : '';
    }
    const accounts = await getAllValidTokens(userId);
    const errors: unknown[] = [];
    for (const account of accounts) {
      try {
        const result = await callMcpWithToken(account.token, 'docs_read_document', { documentId }, strictRead());
        if (result) return `[Google Doc Content]\n${result}`;
      } catch (e) { errors.push(e); /* not accessible from this account — try the next */ }
    }
    return firstSurfaced(errors);
  } catch (err) { return surfacedOrEmpty(err); }
}

/**
 * Read data from a Google Sheet. Pass label to read from a specific connected
 * account; without it, tries every connected account (first that can read it wins).
 */
export async function getSheetData(
  userId: string,
  spreadsheetId: string,
  range = '',
  label?: string,
): Promise<string> {
  try {
    if (label) {
      const result = await callGoogleMcpTool(userId, 'sheets_read_data', { spreadsheetId, range }, label, strictRead());
      return result ? `[Google Sheets Data]\n${result}` : '';
    }
    const accounts = await getAllValidTokens(userId);
    const errors: unknown[] = [];
    for (const account of accounts) {
      try {
        const result = await callMcpWithToken(account.token, 'sheets_read_data', { spreadsheetId, range }, strictRead());
        if (result) return `[Google Sheets Data]\n${result}`;
      } catch (e) { errors.push(e); /* not accessible from this account — try the next */ }
    }
    return firstSurfaced(errors);
  } catch (err) { return surfacedOrEmpty(err); }
}

/**
 * Send a Gmail email on behalf of the user.
 * NOTE: This is called only after explicit user confirmation in the chat UI.
 */
// ── Write helpers (2026-09-23, owner: "add all of that") ──────────────────────
// Writes NEVER fan out across accounts (a read may try every connected account;
// a write must land in exactly one). Resolution: the label when given; the only
// account when one is connected; otherwise a refusal naming the accounts. The
// account's GRANTED scopes are checked BEFORE the call so an account connected
// before the write scopes existed answers with the re-consent instruction
// (Account → Integrations → "Update permissions") instead of a Google 403.
import { missingScopesForTool, scopeShortName } from './google-scopes';

export type GoogleWriteResolution =
  | { ok: true; token: string; label: string; email?: string }
  | { ok: false; reason: 'not_connected' | 'refresh_failed' | 'label_not_found' | 'ambiguous' | 'missing_scopes'; message: string };

export async function resolveGoogleWriteAccount(userId: string, tool: string, label?: string): Promise<GoogleWriteResolution> {
  const accounts = await getAllValidTokens(userId);
  if (accounts.length === 0) {
    const connected = await hasGoogleConnected(userId);
    return connected
      ? { ok: false, reason: 'refresh_failed', message: 'Google is connected but its access token could not be refreshed — reconnect the account in Account → Integrations.' }
      : { ok: false, reason: 'not_connected', message: 'Google is not connected — connect an account in Account → Integrations first.' };
  }
  let chosen = accounts[0];
  if (label) {
    const match = accounts.find(a => accountMatchesLabel(a, label));
    if (!match) {
      return { ok: false, reason: 'label_not_found', message: `No connected Google account matches "${label}". Connected accounts: ${formatAccountList(accounts)}. Pass the bare label or the email address.` };
    }
    chosen = match;
  } else if (accounts.length > 1) {
    return { ok: false, reason: 'ambiguous', message: `This is a WRITE and ${accounts.length} Google accounts are connected (${formatAccountList(accounts)}) — pass label to say which account the change belongs to.` };
  }
  let granted: string[] = [];
  try {
    // Dynamic import (import-graph discipline): config/database pulls config/env,
    // which process.exit()s under test without env — the read path never needed it.
    const { default: prisma } = await import('../../../config/database');
    const row = await (prisma as any).googleOAuthToken.findFirst({ where: { userId, label: chosen.label }, select: { scopes: true } });
    granted = Array.isArray(row?.scopes) ? row.scopes : [];
  } catch { granted = []; }
  const missing = missingScopesForTool(tool, granted);
  if (missing.length) {
    return {
      ok: false, reason: 'missing_scopes',
      message: `The Google account "${chosen.label}"${chosen.email ? ` (${chosen.email})` : ''} was connected without the ${missing.map(scopeShortName).join(', ')} permission that ${tool} needs. The user must open Account → Integrations → Google → "Update permissions" for that account (a quick re-consent) — you cannot grant it yourself. Say that plainly; do not retry.`,
    };
  }
  return { ok: true, token: chosen.token, label: chosen.label, email: chosen.email };
}

// ── Attachments on Gmail write tools (ticket 0b5808cf, 2026-12-01) ──────────
//
// The agent-facing `attachments` parameter accepts four source forms per item;
// EVERY form is resolved to raw base64 HERE, in the backend, BEFORE the MCP
// write call — the google-mcp server only assembles MIME from the normalized
// {filename, mimeType, base64} it receives. An email must never go out (or into
// the drafts folder) promising attachments it does not carry, so ONE
// unresolvable item refuses the whole write.

/** One attachment spec exactly as the model writes it — exactly ONE source form per item. */
export interface GmailAttachmentSpec {
  /** Mailbox form: fetch an existing Gmail attachment (messageId + filename, or attachmentId). */
  messageId?: string;
  filename?: string;
  attachmentId?: string;
  /** Digby generated file (create_document output) — falls back to a chat-upload lookup. */
  fileId?: string;
  /** Digby chat upload (list_chat_uploads output). */
  chatFileId?: string;
  /** Inline form: already-resolved base64 bytes. */
  base64?: string;
  mimeType?: string;
}

/** The normalized form the MCP write tools accept (mirrors google-mcp's RawAttachment). */
export interface ResolvedGmailAttachment {
  filename: string;
  mimeType: string;
  base64: string;
}

export const GMAIL_ATTACHMENT_COUNT_CAP = 10;
export const GMAIL_ATTACHMENT_BYTES_CAP = 25 * 1024 * 1024;       // per item (Gmail raw-message limit)
export const GMAIL_TOTAL_ATTACHMENT_BYTES_CAP = 24 * 1024 * 1024; // all items — 25MiB decoded ≈ 34.9MB base64 and
                                                                  // Gmail caps a raw message at ~35MB, so the total
                                                                  // leaves headroom for the body (review MINOR-5)

/** The only write tools whose MCP schemas accept an `attachments` parameter (review MINOR-4). */
const ATTACHMENT_CAPABLE_WRITE_TOOLS = new Set([
  'gmail_create_draft', 'gmail_manage_draft', 'gmail_send_email', 'gmail_insert_message',
]);

/** Decoded byte length of base64 without decoding it. */
function base64DecodedBytes(b64: string): number {
  const m = b64.replace(/\s+/g, '');
  const pad = m.endsWith('==') ? 2 : m.endsWith('=') ? 1 : 0;
  return Math.floor(((m.length - pad) * 3) / 4);
}

/**
 * Resolve every attachment spec for a Gmail WRITE on one resolved account.
 * Mailbox attachments are fetched through the SAME account that will send
 * (the message must live in that mailbox). Digby files are owner-scoped
 * (prisma.generatedFile / prisma.chatFile, userId-bound — same gate shape as
 * add_knowledge_file).
 */
export async function resolveGmailWriteAttachments(
  userId: string,
  account: { token: string; label: string },
  raw: unknown,
): Promise<{ ok: true; attachments: ResolvedGmailAttachment[] } | { ok: false; message: string }> {
  if (!Array.isArray(raw)) {
    return { ok: false, message: 'attachments must be an array of attachment objects.' };
  }
  // [] means "no attachments", exactly like omitting the parameter — aligned with
  // runGoogleWriteTool's passthrough and google-mcp's normalizeRawAttachments([]) (review MINOR-6).
  if (raw.length === 0) return { ok: true, attachments: [] };
  if (raw.length > GMAIL_ATTACHMENT_COUNT_CAP) {
    return { ok: false, message: `Too many attachments (${raw.length}) — the cap is ${GMAIL_ATTACHMENT_COUNT_CAP}.` };
  }

  const attachments: ResolvedGmailAttachment[] = [];
  let total = 0;

  // Prisma is loaded lazily (import-graph discipline — resolveGoogleWriteAccount does the same).
  let prisma: any = null;
  const getPrisma = async (): Promise<any> => {
    if (!prisma) {
      const mod = await import('../../../config/database');
      prisma = mod.default;
    }
    return prisma;
  };

  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const nth = `attachment ${i + 1}`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, message: `${nth} is not an object — each attachment must be { messageId, filename } | { fileId } | { chatFileId } | { filename, base64 }.` };
    }
    const spec = item as GmailAttachmentSpec;
    const wantsMailbox = spec.messageId !== undefined;
    const wantsFile    = spec.fileId !== undefined;
    const wantsChat    = spec.chatFileId !== undefined;
    const wantsInline  = spec.base64 !== undefined;
    const sourceForms = [wantsMailbox, wantsFile, wantsChat, wantsInline].filter(Boolean).length;
    if (sourceForms !== 1) {
      return { ok: false, message: `${nth} must use exactly ONE source form — { messageId, filename } | { fileId } | { chatFileId } | { filename, base64 } (got ${sourceForms}).` };
    }

    let resolved: { filename: string; mimeType: string; base64: string } | null = null;

    if (wantsMailbox) {
      const messageId = String(spec.messageId ?? '').trim();
      if (!messageId) return { ok: false, message: `${nth}: messageId is empty.` };
      if (!spec.filename && !spec.attachmentId) {
        return { ok: false, message: `${nth}: the mailbox form needs filename (or attachmentId) alongside messageId.` };
      }
      const args: Record<string, unknown> = { messageId };
      if (spec.attachmentId) args.attachmentId = String(spec.attachmentId);
      if (spec.filename)     args.filename     = String(spec.filename);
      // Fetched on the SAME account the write resolved to — the message must
      // live in the mailbox that will carry the outgoing email.
      let result: string | null = null;
      try {
        result = await callMcpWithToken(account.token, 'gmail_get_attachment', args, strictRead());
      } catch (e: any) {
        return { ok: false, message: `${nth}: fetching "${spec.filename ?? spec.attachmentId}" from message ${messageId} failed — ${String(e?.message ?? e).slice(0, 200)}` };
      }
      if (!result || !isEnvelopeResult(result)) {
        // Text-like attachments return extracted TEXT, not bytes; oversized ones
        // refuse inline — either way there are no clean bytes to attach.
        return { ok: false, message: `${nth}: "${spec.filename ?? spec.attachmentId}" in message ${messageId} did not return raw bytes (it is text-like or too large to inline) — ${String(result ?? 'no result').slice(0, 200)}` };
      }
      const env = JSON.parse(result);
      resolved = { filename: String(env.filename), mimeType: String(env.mimeType ?? ''), base64: String(env.base64 ?? '') };
    } else if (wantsFile) {
      const fileId = String(spec.fileId ?? '').trim();
      if (!fileId) return { ok: false, message: `${nth}: fileId is empty.` };
      let foundEmptyGeneratedFile = false;
      try {
        const db = await getPrisma();
        const row = await db.generatedFile.findFirst({
          where: { id: fileId, userId },
          select: { filename: true, mimeType: true, data: true },
        });
        if (row?.data) {
          resolved = { filename: String(row.filename ?? 'file'), mimeType: String(row.mimeType ?? ''), base64: String(row.data) };
        } else if (row) {
          // Exists but carries no stored content — say THAT, not "no generated
          // file" (review MINOR-6).
          foundEmptyGeneratedFile = true;
        } else {
          // Same graceful fallback as add_knowledge_file: a model that passes a
          // chat-upload id in the fileId slot still gets its bytes.
          const chatRow = await db.chatFile.findFirst({ where: { id: fileId, userId }, select: { filename: true, mimeType: true, data: true } });
          if (chatRow?.data) {
            resolved = { filename: String(chatRow.filename ?? 'file'), mimeType: String(chatRow.mimeType ?? ''), base64: Buffer.from(chatRow.data).toString('base64') };
          }
        }
      } catch (e: any) {
        return { ok: false, message: `${nth}: reading generated file ${fileId} failed — ${String(e?.message ?? e).slice(0, 200)}` };
      }
      if (!resolved) return { ok: false, message: foundEmptyGeneratedFile
        ? `${nth}: generated file "${fileId}" exists but has no stored content — there is nothing to attach (ids come from create_document / list_files / list_chat_uploads).`
        : `${nth}: no generated file or chat upload with id "${fileId}" for this user (ids come from create_document / list_files / list_chat_uploads).` };
    } else if (wantsChat) {
      const chatFileId = String(spec.chatFileId ?? '').trim();
      if (!chatFileId) return { ok: false, message: `${nth}: chatFileId is empty.` };
      try {
        const db = await getPrisma();
        const row = await db.chatFile.findFirst({ where: { id: chatFileId, userId }, select: { filename: true, mimeType: true, data: true } });
        if (row?.data) {
          resolved = { filename: String(row.filename ?? 'file'), mimeType: String(row.mimeType ?? ''), base64: Buffer.from(row.data).toString('base64') };
        }
      } catch (e: any) {
        return { ok: false, message: `${nth}: reading chat upload ${chatFileId} failed — ${String(e?.message ?? e).slice(0, 200)}` };
      }
      if (!resolved) return { ok: false, message: `${nth}: no chat upload with id "${chatFileId}" for this user (ids come from list_chat_uploads).` };
    } else {
      // Inline form.
      const filename = String(spec.filename ?? '').trim();
      const base64 = String(spec.base64 ?? '').replace(/\s+/g, '');
      if (!filename) return { ok: false, message: `${nth}: the inline form needs filename alongside base64.` };
      if (!base64) return { ok: false, message: `${nth} ("${filename}"): base64 is empty.` };
      resolved = { filename, mimeType: String(spec.mimeType ?? ''), base64 };
    }

    if (!resolved.filename) resolved.filename = 'attachment';
    if (!resolved.base64) return { ok: false, message: `${nth} ("${resolved.filename}") resolved to no content.` };
    const size = base64DecodedBytes(resolved.base64);
    if (size > GMAIL_ATTACHMENT_BYTES_CAP) {
      return { ok: false, message: `${nth} ("${resolved.filename}") is ${Math.round(size / 1048576)}MB — over the ${Math.round(GMAIL_ATTACHMENT_BYTES_CAP / 1048576)}MB per-attachment cap. Reference it in the body or share it via Drive instead.` };
    }
    total += size;
    if (total > GMAIL_TOTAL_ATTACHMENT_BYTES_CAP) {
      return { ok: false, message: `Attachments total ${Math.round(total / 1048576)}MB — over the ${Math.round(GMAIL_TOTAL_ATTACHMENT_BYTES_CAP / 1048576)}MB total cap (Gmail cannot send larger raw messages). Drop the largest or share via Drive.` };
    }
    attachments.push({ filename: resolved.filename, mimeType: resolved.mimeType || 'application/octet-stream', base64: resolved.base64 });
  }

  return { ok: true, attachments };
}

/** Run one WRITE tool on exactly one account; returns the MCP text or a refusal message. */
export async function runGoogleWriteTool(
  userId: string,
  tool: string,
  params: Record<string, unknown>,
  label?: string,
): Promise<{ ok: boolean; text: string; account?: string; reason?: string }> {
  const acct = await resolveGoogleWriteAccount(userId, tool, label);
  if (!acct.ok) return { ok: false, text: acct.message, reason: acct.reason };
  try {
    // Attachments (ticket 0b5808cf): resolve EVERY spec to raw base64 BEFORE the
    // write — one unresolvable item refuses the whole call so no email ever goes
    // out (or into drafts) promising attachments it does not carry.
    let finalParams = params;
    let writeTimeoutMs: number | undefined;
    const wantsAttachments = Array.isArray(params.attachments) && (params.attachments as unknown[]).length > 0;
    if (wantsAttachments) {
      // Every OTHER write tool's MCP schema silently strips an unknown
      // `attachments` key — the items would resolve and then vanish with no
      // effect. Refuse here instead (review MINOR-4).
      if (!ATTACHMENT_CAPABLE_WRITE_TOOLS.has(tool)) {
        return {
          ok: false, reason: 'attachment_failed',
          text: `NOT DONE: ${tool} does not accept attachments — only gmail_create_draft, gmail_manage_draft (action=update), gmail_send_email and gmail_insert_message do. Remove the attachments parameter.`,
        };
      }
      if (tool === 'gmail_manage_draft' && (params.action === 'send' || params.action === 'delete')) {
        return {
          ok: false, reason: 'attachment_failed',
          text: `NOT DONE: gmail_manage_draft action=${params.action} cannot carry attachments — send delivers the draft's STORED content. Call action=update with the attachments first, then action=send.`,
        };
      }
      const resolved = await resolveGmailWriteAttachments(userId, { token: acct.token, label: acct.label }, params.attachments);
      if (!resolved.ok) {
        return { ok: false, reason: 'attachment_failed', text: `NOT SENT/CREATED — attachment resolution failed, so nothing was sent or drafted: ${resolved.message} Fix the attachments and retry the whole call.` };
      }
      finalParams = { ...params, attachments: resolved.attachments };
      // ~35MB of JSON base64 can outlast the default 25s MCP timeout (review MAJOR-1).
      writeTimeoutMs = GOOGLE_MCP_ATTACHMENT_WRITE_TIMEOUT_MS;
    }
    if (tool === 'calendar_rsvp_event' && acct.email && !finalParams.accountEmail) {
      finalParams = { ...finalParams, accountEmail: acct.email };
    }
    const result = await callMcpWithToken(acct.token, tool, finalParams, false, undefined, writeTimeoutMs);
    if (!result) return { ok: false, text: `Google ${tool} returned no result — the MCP bridge may be down; try again in a minute.`, reason: 'no_result' };
    logger.info(`Google MCP: ${tool} for userId=${userId} account=${acct.label}`);
    return { ok: true, text: result, account: acct.email ? `${acct.label} (${acct.email})` : acct.label };
  } catch (error: any) {
    const detail = String(error?.response?.data?.error?.message ?? error?.message ?? error).slice(0, 300);
    // A timed-out SEND has an UNKNOWN outcome — the MCP server may still have
    // delivered it, so a blind retry duplicates the email (review MAJOR-1).
    if ((tool === 'gmail_send_email' || (tool === 'gmail_manage_draft' && params.action === 'send')) && /(timed out|timeout)/i.test(detail)) {
      return {
        ok: false, reason: 'timeout_unknown_outcome',
        text: `Google ${tool} failed: ${detail} — the outcome is UNKNOWN: the send may still have gone out. Check the Sent folder (gmail_search from:me) before retrying, or the retry may deliver a duplicate.`,
      };
    }
    // 4d4e4185 (tool-failure-streak family lead, 2026-12-04): a quota-classified
    // WRITE rejection carries the d1aab160 pacing contract. Reads that hit the
    // per-minute quota retry in-call (callMcpWithToken) and exhausted reads
    // reject with a THROTTLED marker naming the retries spent; writes are NEVER
    // auto-retried (d1aab160 review note 1: a write is not idempotent, and even
    // a pre-execution rejection leaves the duplicate-send door open) — so the
    // write path's quota rejection used to surface as the BARE provider line,
    // the exact "burst failure read to the caller like a dead end" shape
    // d1aab160 fixed for reads. With no pacing signal the model's move (fire
    // the next call immediately) kept failing into the same drained
    // per-minute window: 3× gmail_manage_draft delete on three different
    // draftIds in ticket 4d4e4185. Observe-only — NO retry is added; the suffix
    // states the contract: the quota refused the request BEFORE it executed,
    // the window resets within about a minute, and immediate re-calls keep
    // failing (so there is no duplicate-write risk to wait out).
    if (isQuotaRejection(error)) {
      return {
        ok: false, reason: 'quota_throttled',
        text: `Google ${tool} failed: ${detail} — per-minute Google quota, not a dead end: the request was refused before it executed and the window resets within about a minute. Writes are never auto-retried here (a blind re-send can duplicate the write), so wait ~1 minute before the next Google call, then re-issue this one — for multi-step writes, verify what already landed before re-issuing; re-calling immediately will keep failing.`,
      };
    }
    return { ok: false, text: `Google ${tool} failed: ${detail}` };
  }
}

export async function sendGmailEmail(
  userId: string,
  to: string,
  subject: string,
  body: string,
  cc?: string,
  bcc?: string,
  label?: string,
): Promise<{ success: boolean; messageId?: string; error?: string }> {
  try {
    const result = await callGoogleMcpTool(userId, 'gmail_send_email', {
      to, subject, body,
      ...(cc  && { cc }),
      ...(bcc && { bcc }),
    }, label);
    if (!result) return { success: false, error: 'No response from Gmail tool' };
    logger.info(`Google MCP: gmail_send_email for userId=${userId} to=${to}${label ? ` from=${label}` : ''}`);
    return { success: true, messageId: result };
  } catch (error: any) {
    return { success: false, error: error.message };
  }
}

// ── In-chat Gmail draft card (ticket b6952bd4, 2026-12-06) ────────────────────
//
// The chat doctrine (chat-agent.service.ts "Writing & sending email") mandates
// REAL Gmail drafts via gmail_create_draft / gmail_manage_draft instead of the
// legacy in-band [SEND_EMAIL] marker — which left the owner with no editable
// card in the chat (the friction this ticket reports). The persisted
// tool_result envelope (coding-integrations googleWriteEnvelope) carries
// { ok, ids.draftId, account } — the FRONTEND reads that off the message parts
// and renders a card wired to the REAL draft through these three functions
// (exposed as HTTP routes by google-oauth.controller.ts):
//   getGmailDraft    → gmail_list_drafts single-draft read (authoritative content)
//   updateGmailDraft → gmail_manage_draft action=update (round-trip, never a fork)
//   sendGmailDraft   → gmail_manage_draft action=send (UI-confirmed send)

/** One attachment on the draft, as the card lists it (b6952bd4 owner scope).
 *  Size arrives HUMAN-FORMATTED from the read text ("1.2 MB") — the raw byte
 *  count is not recoverable — so it rides as a display label, not a number. */
export interface GmailDraftAttachment {
  filename: string;
  mimeType?: string;
  sizeLabel?: string;
  attachmentId?: string;
}

/** Structured view of one Gmail draft as the card edits it. */
export interface GmailDraftView {
  draftId: string;
  messageId?: string;
  to: string;
  cc?: string;
  subject: string;
  body: string;
  attachments: GmailDraftAttachment[];
  /** True when the draft's underlying message (and thus its attachment set)
   *  could not be read — the card must not offer edits and the update must
   *  refuse: an update that cannot carry the existing attachments forward
   *  would silently strip them (review B1). */
  attachmentsReadFailed?: boolean;
}

/** Parse the MCP server's single-draft read (gmailListDrafts with a draftId)
 *  into structured fields: "Draft ID: …" / "Message ID: …" / "To: …" /
 *  "Cc: …" / "Subject: …" / optional "Date: …", then a BLANK line and the body.
 *  The body may itself contain "To:"-shaped lines, so header parsing stops at
 *  the first blank line — exported pure so tests pin it without the MCP bridge. */
export function parseGmailDraftView(text: string): GmailDraftView | null {
  const src = String(text ?? '').replace(/^\[Gmail Drafts?\]\n/, '').trim();
  if (!src) return null;
  const lines = src.split('\n');
  const out: Partial<GmailDraftView> = {};
  let i = 0;
  const header = (prefix: string): string | null =>
    lines[i]?.startsWith(prefix) ? (lines[i++].slice(prefix.length) || null) : null;
  const draftId = header('Draft ID: ');
  if (!draftId) return null;
  const messageId = header('Message ID: ');
  const to = header('To: ');
  const cc = header('Cc: ');
  const subject = header('Subject: ');
  // Skip a trailing Date: header if present, then REQUIRE the blank separator
  // before the body (gmailListDrafts emits one; without it there is no body).
  if (lines[i]?.startsWith('Date: ')) i++;
  if (lines[i] !== '') return null;
  i++;
  const body = lines.slice(i).join('\n');
  if (to === null || subject === null || body === '') return null;
  return {
    draftId,
    ...(messageId ? { messageId } : {}),
    to,
    ...(cc ? { cc } : {}),
    subject,
    body,
    attachments: [],
  };
}

/**
 * Parse the "── Attachments (N) ──" block a gmail_read_message read emits for
 * the draft's underlying message (each row: "• name (mime, size) — attachmentId:
 * id"). Exported pure for tests.
 */
export function parseGmailDraftAttachments(readMessageText: string): GmailDraftAttachment[] {
  const text = String(readMessageText ?? '');
  const start = text.indexOf('── Attachments (');
  if (start < 0) return [];
  const out: GmailDraftAttachment[] = [];
  for (const line of text.slice(start).split('\n').slice(1)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('• ')) break; // the download-hint line ends the block
    const m = /^• (.+?) \(([^,()]+), ([^,()]+)\) — attachmentId: (\S+)$/.exec(trimmed);
    if (m) {
      const [, filename, mimeType, sizeLabel, attachmentId] = m;
      out.push({ filename, mimeType, sizeLabel, attachmentId });
      continue;
    }
    // Fallback: filename only (format drift must not hide a real attachment)
    const bare = /^• (.+)$/.exec(trimmed);
    if (bare) out.push({ filename: bare[1] });
  }
  return out;
}

/** Read ONE real Gmail draft (authoritative to/subject/body + attachments) for
 *  the card. Rides the labeled read paths — listGmailDrafts single-draft mode,
 *  then gmail_read_message on the draft's underlying message for the
 *  attachment block (both quota-retried by callMcpWithToken's read path).
 *  Attachment enrichment is best-effort: a read failure leaves the text view
 *  with an empty attachment list, never a failed card. */
export async function getGmailDraft(
  userId: string,
  draftId: string,
  label?: string,
): Promise<{ success: boolean; draft?: GmailDraftView; error?: string }> {
  const id = String(draftId ?? '').trim();
  if (!id) return { success: false, error: 'draftId is required' };
  try {
    const listed = await listGmailDrafts(userId, 1, id, label);
    const draft = parseGmailDraftView(String(listed ?? ''));
    if (!listed || !draft) {
      return { success: false, error: 'Draft not found in that Gmail account — it may have been sent, deleted, or live on a different connected account.' };
    }
    let attachments: GmailDraftAttachment[] = [];
    let attachmentsReadFailed = false;
    if (draft.messageId) {
      // A failed read_message returns error TEXT (getGmailMessage never throws
      // on read failure) — and error text contains no 'Message ID:' line, so
      // THAT is the success probe. Failing CLOSED here (b6952bd4 review B1):
      // the card disables editing and updateGmailDraft REFUSES when the
      // attachment set could not be verified — otherwise an update would
      // re-supply kept=[] and silently strip the attachments.
      try {
        const read = await getGmailMessage(userId, draft.messageId, label);
        const readText = String(read ?? '');
        if (readText.includes('Message ID:')) {
          attachments = parseGmailDraftAttachments(readText);
        } else {
          attachmentsReadFailed = true;
        }
      } catch { attachmentsReadFailed = true; }
    } else {
      // No Message ID printed — the attachment set is unverifiable.
      attachmentsReadFailed = true;
    }
    logger.info(`Google MCP: gmail draft read for userId=${userId} draftId=${id}${label ? ` account=${label}` : ''}${attachmentsReadFailed ? ' (attachments unreadable)' : ''}`);
    return { success: true, draft: { ...draft, attachments, attachmentsReadFailed } };
  } catch (error: any) {
    return { success: false, error: String(error?.response?.data?.error?.message ?? error?.message ?? error).slice(0, 300) };
  }
}

/** Round-trip the card's edits onto the REAL Gmail draft (update, never a
 *  fork) WITHOUT silently stripping attachments: the MCP update REPLACES the
 *  raw message, so the existing set is re-read first and re-supplied as
 *  mailbox-spec attachments (minus any `dropAttachments`), together with the
 *  card's NEW spec attachments. Resolution + timeout conventions ride
 *  runGoogleWriteTool, exactly like agent-initiated writes. Returns the fresh
 *  post-update view so the card re-renders the truth (new messageId, kept +
 *  added attachments) instead of echoing back the caller's own input. */
export async function updateGmailDraft(
  userId: string,
  draftId: string,
  change: {
    to?: string;
    subject?: string;
    body?: string;
    cc?: string;
    bcc?: string;
    /** NEW attachment specs ({fileId}|{chatFileId}|{messageId,filename}|{filename,base64}) */
    attachments?: unknown[];
    /** filenames of EXISTING draft attachments to remove */
    dropAttachments?: string[];
  },
  label?: string,
): Promise<{ success: boolean; draft?: GmailDraftView; error?: string }> {
  const id = String(draftId ?? '').trim();
  if (!id) return { success: false, error: 'draftId is required' };
  const drop = new Set(
    (Array.isArray(change.dropAttachments) ? change.dropAttachments : [])
      .map((s) => String(s ?? '').trim())
      .filter(Boolean),
  );

  // Read the current draft FIRST: its messageId + attachment list are what the
  // update must carry forward, and the read doubles as existence proof — an
  // unreadable draft refuses the update rather than re-creating it (a fork
  // would strand the original with its attachments).
  const current = await getGmailDraft(userId, id, label);
  if (!current.success || !current.draft) {
    return { success: false, error: `Cannot update — the draft could not be read: ${current.error ?? 'unknown error'} (refusing rather than re-create, so no attachment is silently dropped).` };
  }
  // Review B1 (fail-closed): an attachment set that could NOT be verified
  // makes the update refuse outright — the MCP update REPLACES the raw
  // message, and an unverifiable set can only be carried forward as "none",
  // which would silently strip real attachments.
  if (current.draft.attachmentsReadFailed) {
    return {
      success: false,
      error: 'Cannot update — the draft\'s attachments could not be read from Gmail, so an edit cannot be guaranteed to keep them. Send is still safe (it delivers the stored content); to edit, open the draft in Gmail or try again in a minute.',
    };
  }
  const messageId = current.draft.messageId;
  const kept = current.draft.attachments
    .filter((a) => !drop.has(a.filename))
    .map((a) => ({ messageId, filename: a.filename }));
  const added = (Array.isArray(change.attachments) ? change.attachments : [])
    .filter((a): a is Record<string, unknown> => !!a && typeof a === 'object' && !Array.isArray(a));
  const specs = [...kept, ...added];

  const textFields: Record<string, string> = {};
  for (const k of ['to', 'subject', 'body', 'cc', 'bcc'] as const) {
    const v = (change as Record<string, unknown>)[k];
    if (typeof v === 'string') textFields[k] = v;
  }

  const r = await runGoogleWriteTool(
    userId,
    'gmail_manage_draft',
    { action: 'update', draftId: id, ...textFields, attachments: specs },
    label,
  );
  if (!r.ok || !/^Updated Gmail draft\b/.test(String(r.text ?? ''))) {
    return { success: false, error: r.text || 'The draft update did not land — it may have been sent or deleted. Re-open it from Gmail Drafts if it still exists there.' };
  }
  logger.info(`Google MCP: gmail draft update for userId=${userId} draftId=${id}${label ? ` account=${label}` : ''}`);
  const fresh = await getGmailDraft(userId, id, label);
  return fresh.success && fresh.draft ? { success: true, draft: fresh.draft } : { success: true };
}

/** Send the REAL Gmail draft (the card's Send button — a UI-confirmed send,
 *  exactly the contract POST /google/send-email already serves for composed
 *  emails). Rides runGoogleWriteTool, which guards the unknown-outcome
 *  timeout posture; a rejection's text is surfaced verbatim (never retried
 *  blindly — the retry could duplicate the email). Returns the sent messageId
 *  so the row can be stamped. */
export async function sendGmailDraft(
  userId: string,
  draftId: string,
  label?: string,
): Promise<{ success: boolean; messageId?: string; error?: string }> {
  const id = String(draftId ?? '').trim();
  if (!id) return { success: false, error: 'draftId is required' };
  const r = await runGoogleWriteTool(userId, 'gmail_manage_draft', { action: 'send', draftId: id }, label);
  if (!r.ok) return { success: false, error: r.text };
  const text = String(r.text ?? '');
  // Only the tool-composed "Sent Gmail draft" line prefix counts as a send
  // signature (8d799b82: caller-controlled echoes must never forge one).
  if (!/^Sent Gmail draft\b/.test(text)) {
    return { success: false, error: 'The draft was not sent — it may have been deleted from Gmail already.' };
  }
  const messageId = /\bmessageId ([A-Za-z0-9_-]{3,})/.exec(text)?.[1];
  logger.info(`Google MCP: gmail draft send for userId=${userId} draftId=${id}${label ? ` from=${label}` : ''}`);
  return { success: true, ...(messageId ? { messageId } : {}) };
}
