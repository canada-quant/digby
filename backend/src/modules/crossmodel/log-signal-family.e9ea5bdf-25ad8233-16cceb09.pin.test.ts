/**
 * Characterization pins — log-signal family bba09037 (2026-11-10, lane
 * a5529474). SIX sweep auto-filings arrived as ONE family; this file pins the
 * THREE that are genuinely the same defect. The lead (bba09037, the login-401
 * class) is pinned separately in log-signal-family.bba09037.pin.test.ts because
 * its root cause is a different one — same filer, different defect.
 *
 * THIS FILE PINS THE THREE BRIGHTDATA MEMBERS — e9ea5bdf / 25ad8233 /
 * 16cceb09 — because they are one defect: the direct tier's
 * `DirectUpstreamError` catch logged EVERY upstream rejection as an untagged
 * warn, so the sweep could not tell the VENDOR's verdict about one request
 * from OUR credentials/zone being broken. The frames, verbatim from prod:
 *
 *   e9ea5bdf  scrape_as_markdown  invalid_path         http=400  "this endpoint is not supported"
 *   25ad8233  search_engine       sr_rate_limit        http=429  "auto-throttled … decrease your request rate to 14/min"
 *   16cceb09  search_engine       failed_query_rejected http=429 "this query recently failed … try again after a minimum of 15 seconds"
 *
 * All three self-heal (a supported URL, a slower cadence, 15 s later), none is
 * retried (`DirectUpstreamError` is deterministic by design — pinned at
 * brightdata-direct.test.ts:232), and the gateway tier still answers the call,
 * so the user is SERVED. The warn IS the visibility record; the only thing
 * wrong was its TAG.
 *
 * WHAT THE FIX MOVES, AND WHAT IT MUST NEVER MOVE: the message text is
 * unchanged (fingerprint, operator greps, `stringContaining` assertions), and
 * only `isVendorVerdictUpstreamCode` codes take `logExternal`. OUR config
 * failures — a revoked/absent token, a disabled/absent zone, an ACL/IP refusal
 * (`client_10030`, `client_10020`, `auth_*`) — stay UNTAGGED warns that the
 * sweep keeps filing, because those never heal on retry and every search
 * answers 200-with-nothing until an operator fixes them (the 2026-08-06
 * invisible-outage class). Both directions are replayed below: a recall pin
 * asserting a broken-config code STILL files is the whole point.
 *
 * WHY RECURRENCE AFTER CLOSE IS EXPECTED: the sweep's dedupe is a WEEK key + a
 * stable title, and the vendor legitimately keeps issuing these verdicts across
 * a fleet, so the class re-appears in every window forever. The tag stops the
 * TICKETING; the row is still written and queryable (logExternal = warn), and
 * every fall-through still calls noteMiss, so web_fetch_path keeps carrying
 * directClass.
 */
import fs from 'fs';
import path from 'path';

// The SAME two mock boundaries brightdata-direct.test.ts uses: the leaf reads
// env at import (config/env.ts parseEnv `process.exit(1)`s in a bare test env —
// measured: it reds the whole suite with "4 child process exceptions"), and
// `log` is required by logExternal (utils/log-level.ts). Mocking them here is
// what lets the PURE decision below be driven on the SHIPPED helper.
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));
jest.mock('axios', () => ({ __esModule: true, default: { post: jest.fn() } }));

const BACKEND_SRC = path.join(__dirname, '..', '..');
function read(rel: string): string {
  return fs.readFileSync(path.join(BACKEND_SRC, rel), 'utf8');
}

describe('members e9ea5bdf / 25ad8233 / 16cceb09 — the vendor verdict is tagged external, OUR config stays loud', () => {
  const src = read('modules/crossmodel/brightdata-direct.ts');

  it('the three live member codes are in the vendor-verdict set', () => {
    // The literal frames the sweep filed on — a rename here is a behaviour
    // change worth a red suite, because the set IS the adjudication.
    expect(src).toContain("'invalid_path',");
    expect(src).toContain("'sr_rate_limit',");
    expect(src).toContain("'failed_query_rejected',");
    // Sibling of failed_query_rejected (the vendor documents the same 15 s
    // query ban under both spellings) — carried so the class cannot re-file
    // under a name the set happened to miss.
    expect(src).toContain("'repeat_query_rejected',");
  });

  it('policy_* refusals are vendor verdicts too (the existing host-memo class)', () => {
    expect(src).toContain("return c.startsWith('policy_') || VENDOR_VERDICT_UPSTREAM_CODES.has(c);");
  });

  it('the upstream catch site SPLITS the loudness — tagged when vendor, untagged when ours', () => {
    // Behavioural contract in source form: the same message string feeds both
    // arms, so the fingerprint cannot drift between them.
    expect(src).toContain(
      'const upstreamMessage =\n'
      + '        `BrightData direct: ${toolName} UPSTREAM rejection (x-brd-err-code=${err.code}, http=${err.status})`',
    );
    expect(src).toContain('if (isVendorVerdictUpstreamCode(err.code)) logExternal(upstreamMessage, upstreamMeta);');
    expect(src).toContain('else logger.warn(upstreamMessage, upstreamMeta);');
    // The row is never dropped from the miss telemetry.
    expect(src).toContain('noteMiss(classifyDirectMiss(err));');
    expect(src).toContain('return null;');
  });

  it('the scrape_batch per-URL emit got the same split (one concern, both call sites)', () => {
    expect(src).toContain('if (isVendorVerdictUpstreamCode(e.code)) logExternal(batchMessage, batchMeta);');
    expect(src).toContain('else logger.warn(batchMessage, batchMeta);');
    expect(src).toContain('BrightData direct: scrape_batch URL ${String(u).slice(0, 60)} UPSTREAM rejection');
  });

  it('DETECTOR-RECALL-style guard: the zone/config outage class is NOT retagged', () => {
    // The ZONE CONFIG ERROR arm and the raw-http catch-all keep their existing
    // polarities: the zone arm is an untagged warn (must file — invisible
    // outage), and only http_5xx / net_* take logExternal in the catch-all.
    expect(src).toContain('ZONE CONFIG ERROR');
    expect(src).toContain(
      'const vendorDegraded = /^http_5\\d\\d$/.test(missClass) || missClass.startsWith(\'net_\');',
    );
    expect(src).toContain('if (vendorDegraded) logExternal(failedMessage, { source: \'brightdata-direct\', tool: toolName });');
    expect(src).toContain('else logger.warn(failedMessage, { source: \'brightdata-direct\', tool: toolName });');
  });
});

describe('isVendorVerdictUpstreamCode — the pure decision (shipped helper, not a re-implementation)', () => {
  // The module is imported through jest.resetModules per case because the leaf
  // resolves credentials/env at import time in sibling suites.
  const load = () => {
    jest.resetModules();
    return require('./brightdata-direct') as typeof import('./brightdata-direct');
  };

  it('the three live member codes and every policy_* refusal are vendor verdicts', () => {
    const { isVendorVerdictUpstreamCode } = load();
    for (const code of ['invalid_path', 'sr_rate_limit', 'failed_query_rejected', 'repeat_query_rejected']) {
      expect(isVendorVerdictUpstreamCode(code)).toBe(true);
    }
    for (const code of ['policy_20020', 'policy_anything']) {
      expect(isVendorVerdictUpstreamCode(code)).toBe(true);
    }
  });

  it('RECALL: our-config codes (token / zone / ACL) are explicitly NOT vendor verdicts', () => {
    const { isVendorVerdictUpstreamCode } = load();
    for (const code of [
      'client_10030', // ip not whitelisted — OUR zone config
      'client_10020', // zone/ACL refusal
      'client_10002', // zone not found (also its own DirectZoneError arm)
      'auth_failed',
      'invalid_token',
      'account_suspended',
    ]) {
      expect(isVendorVerdictUpstreamCode(code)).toBe(false);
    }
  });

  it('an absent/blank code is never a vendor verdict (fails toward FILING, the safe direction)', () => {
    const { isVendorVerdictUpstreamCode } = load();
    expect(isVendorVerdictUpstreamCode(undefined)).toBe(false);
    expect(isVendorVerdictUpstreamCode(null)).toBe(false);
    expect(isVendorVerdictUpstreamCode('')).toBe(false);
  });
});