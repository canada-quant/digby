/**
 * REPLAY PIN — log-signal family members 25fdcf07 and 262c8031 (2026-11-14,
 * lane 4e41e629), dispatched under the log-signal family bar established by
 * lane 3c519389 (aa78609f / b568e1df / 81078e54 / 66a1490e / da74ae16).
 *
 * BOTH VERDICTS ARE **DESIGNED OBSERVABILITY — NOT A DEFECT**, and the defect
 * being fixed is the same one the 598c6299 lane found: the adjudication
 * existed (or was obvious from the emit site) but was never REGISTERED, so
 * every weekly filing inherited an autofiler `<= 2` volume default that no
 * correct fix can clear, and the post-deploy verifier re-measured it (the
 * dc4f7ff5 reopen loop).
 *
 * ── 25fdcf07 — `invalid signature` (6 rows / 24 h, 3 silence-separated
 *    clusters, sources `error-handler` + `/app/node_modules/jsonwebtoken/
 *    verify.js:97:14`) ───────────────────────────────────────────────────────
 * Emitting sites: `errorHandler` (middleware/error-handler.ts:166 —
 * `logger.warn('Client error:', logMeta)` where logMeta.message is
 * `err.message`) and the auth middleware's own warn arm
 * (middleware/auth.ts:102). The taxonomy at middleware/auth.ts:100 states the
 * contract: an EXPIRED token, or a dead pre-rotation token whose own `exp` is
 * past, is a STALE SESSION and is demoted to info so it never persists; an
 * invalid token with a LIVE expiry "can be forgery and stays warn". That arm
 * is backed by middleware/auth-signal.ts, the compensating attack signal added
 * because the 2026-08-08 demotion wave removed the forgery fingerprint from
 * the error scanners.
 *
 * So every row is one of exactly two DESIGNED outcomes — the forgery detector
 * firing, or a genuine client presenting a token this instance's JWT_SECRET
 * does not sign. The class is measured properly by the `invalid_token_spike`
 * loop_metric that recordInvalidTokenSignal feeds, never by a row count.
 *
 * ── 262c8031 — `invalid credentials` (3 rows / 24 h, 3 clusters, source
 *    `error-handler`) ──────────────────────────────────────────────────────
 * A failed LOGIN (auth.service.ts:284 for unknown/inactive user, :291 for a
 * password mismatch). ALREADY adjudicated DESIGNED by the family LEAD ticket
 * bba09037 — its pin, modules/crossmodel/log-signal-family.bba09037.pin.test.ts,
 * asserts the exact clause that keeps a login 401 out of the stale-session
 * demotion (`statusCode === 401 && !isLogin`), because it is the one 401 that
 * can be an ATTACK and it feeds the `auth_login_failed` loop_metric the
 * brute-force detector counts. The verdict landed with NO registry signature,
 * which is the gap this pin closes.
 *
 * ── WHAT THIS FILE DOES **NOT** CLAIM ──────────────────────────────────────
 * Neither class is silenced and neither stops FILING: only the METRIC decision
 * consults DESIGNED_OBSERVABILITY_SIGNATURES, so `designedAlarmOfFingerprint`
 * still returns null for both and the sweep keeps reporting them (pinned
 * below). The rows are the only per-event account of who was rejected, and for
 * the login class they ARE the detector's input.
 *
 * Style: emit-line assertions read SOURCE TEXT (the warn vocabulary is the
 * contract the hourly sweep fingerprints — a reworded warn, a dropped tag or a
 * new demotion is a behaviour change worth a red suite); behavioural
 * assertions drive the SHIPPED helpers, never a re-implementation.
 */
import * as fs from 'fs';
import * as path from 'path';

import {
  AUTOFILER_DEFAULT_METRIC_SOURCE,
  designedAlarmOfFingerprint,
  designedAlarmOfMetric,
  designedObservabilityOfFingerprint,
  logSignalDefaultMetric,
} from './acceptance-metric-defaults';

// This file lives at src/modules/crossmodel/feedback/ — three levels below src/.
const BACKEND_SRC = path.resolve(__dirname, '../../..');
const read = (rel: string): string => fs.readFileSync(path.join(BACKEND_SRC, rel), 'utf8');

/** The two live fingerprints, verbatim from each ticket's `normalized message`. */
const SIGNATURE_FP = 'invalid signature';
const CREDENTIALS_FP = 'invalid credentials';

/** The SIBLING fingerprint on the same emit site — the auth middleware's own
 *  warn arm, which interpolates the reason into its own template. Different
 *  fingerprint, different volume, keeps its own bar. */
const AUTH_MIDDLEWARE_FP = 'authentication failed (client token, bearer): invalid signature';

describe('25fdcf07 — a rejected JWT signature is the forgery detector firing, not a defect', () => {
  it('matches the registry on the FINGERPRINT surface', () => {
    expect(designedObservabilityOfFingerprint(SIGNATURE_FP)?.id).toBe('jwt-invalid-signature-rejection');
  });

  it('matches on the METRIC surface — this is what stops the verifier reopening a correct fix', () => {
    // The autofiler's default bar for this ticket: the derived fragment IS the
    // whole message here (stableLiteralFragment('invalid signature') ===
    // 'invalid signature', pinned in ticket-metric.baseline.test.ts:198).
    const metric = logSignalDefaultMetric({ fingerprint: SIGNATURE_FP, levels: ['warn'], sources: ['error-handler'] });
    expect(metric).not.toBeNull();
    expect(String(metric?.params?.messagePattern)).toBe(SIGNATURE_FP);
    const hit = designedAlarmOfMetric(metric!, AUTOFILER_DEFAULT_METRIC_SOURCE);
    expect(hit?.id).toBe('jwt-invalid-signature-rejection');
    expect(hit?.class).toBe('designed-observability');
    // ...and a HAND-AUTHORED metric is still never redirected (the escape hatch).
    expect(designedAlarmOfMetric(metric!, 'manual')).toBeNull();
  });

  it('does NOT swallow the auth middleware\'s own template — a different fingerprint keeps its bar', () => {
    // The anchor is the WHOLE message. A substring test would claim this one,
    // which is a different emit site with its own volume and its own bar.
    expect(designedObservabilityOfFingerprint(AUTH_MIDDLEWARE_FP)).toBeNull();
    expect(designedObservabilityOfFingerprint('jwt malformed')).toBeNull();
    expect(designedObservabilityOfFingerprint('jwt expired')).toBeNull();
    expect(designedObservabilityOfFingerprint('')).toBeNull();
    expect(designedObservabilityOfFingerprint(null)).toBeNull();
  });

  it('is NOT a filing-stop — the sweep still files it (only the metric decision consults the set)', () => {
    // If this ever returns a designed-ALARM, the class would be skipped at the
    // filing decision and the per-event forgery record would stop existing.
    expect(designedAlarmOfFingerprint(SIGNATURE_FP)).toBeNull();
  });

  it('the emitting sites still WARN — a demotion would blind the forgery signal', () => {
    const handler = read('middleware/error-handler.ts');
    // The 401 client-error branch persists at warn, and a JsonWebTokenError
    // stays out of the stale-session demotion on purpose.
    expect(handler).toContain("if (isStaleSession) logHandled('Client error:', logMeta);");
    expect(handler).toContain("else logger.warn('Client error:', logMeta);");
    expect(handler).toContain("const isJwtClientError = err.name === 'TokenExpiredError' || err.name === 'JsonWebTokenError';");
    // ...and the row still feeds the spike counter the detector reads.
    expect(handler).toContain("if (err.name === 'JsonWebTokenError') recordInvalidTokenSignal(req.ip, 'error-handler', buildInvalidTokenSample(req));");

    const auth = read('middleware/auth.ts');
    // A live-expiry invalid signature is possible forgery and stays warn; only
    // the DEAD-token shape is handled.
    expect(auth).toContain("const stale = errName === 'TokenExpiredError' || isDeadTokenShape(token);");
    expect(auth).toContain('else logger.warn(line, error);');
    expect(auth).toContain("if (errName === 'JsonWebTokenError' && !stale) recordInvalidTokenSignal(req.ip, 'authenticate', buildInvalidTokenSample(req, token));");
  });

  it('the stale-session rule is what makes the residual class SMALL — and it is still in place', () => {
    const signal = read('middleware/auth-signal.ts');
    // The dead-token demotion is the reason a 24 h window carries a handful of
    // rows rather than a flood; if it were removed the class would spike and
    // this verdict would need revisiting (its own kill switch is the tell).
    expect(signal).toContain('export function isDeadTokenShape(');
    expect(signal).toContain('AUTH_DEAD_TOKEN_STALE_DISABLED');
  });
});

describe('262c8031 — a failed login is the attack-recall signal (bba09037), now registered', () => {
  it('matches the registry on the FINGERPRINT surface', () => {
    expect(designedObservabilityOfFingerprint(CREDENTIALS_FP)?.id).toBe('login-invalid-credentials');
  });

  it('matches on the METRIC surface', () => {
    const metric = logSignalDefaultMetric({ fingerprint: CREDENTIALS_FP, levels: ['warn'], sources: ['error-handler'] });
    expect(metric).not.toBeNull();
    expect(String(metric?.params?.messagePattern)).toBe(CREDENTIALS_FP);
    const hit = designedAlarmOfMetric(metric!, AUTOFILER_DEFAULT_METRIC_SOURCE);
    expect(hit?.id).toBe('login-invalid-credentials');
    expect(hit?.class).toBe('designed-observability');
    expect(designedAlarmOfMetric(metric!, 'manual')).toBeNull();
  });

  it('does NOT swallow the OTHER 401 fingerprints — each keeps its own bar', () => {
    // Same emit site, different classes with different remedies.
    expect(designedObservabilityOfFingerprint('invalid refresh token')).toBeNull();
    expect(designedObservabilityOfFingerprint('user not found')).toBeNull();
    expect(designedObservabilityOfFingerprint('password changed — sign in again')).toBeNull();
    expect(designedObservabilityOfFingerprint('')).toBeNull();
  });

  it('is NOT a filing-stop — the class keeps filing', () => {
    expect(designedAlarmOfFingerprint(CREDENTIALS_FP)).toBeNull();
  });

  it('the login 401 stays a warn AND still feeds the brute-force detector', () => {
    const handler = read('middleware/error-handler.ts');
    // The single clause bba09037 pins: a login 401 is NEVER demoted to info.
    expect(handler).toContain('return err instanceof AppError && statusCode === 401 && !isLogin;');
    expect(handler).toContain('if (login) recordLoginFailure(login);');
    expect(handler).toContain('AUTH_LOGIN_FAILED');
  });

  it('the emitting site is the password check, not a retry loop', () => {
    const auth = read('modules/auth/auth.service.ts');
    const throws = auth.match(/throw new AppError\(401, 'Invalid credentials'\);/g) ?? [];
    // Two on the login path (unknown/inactive user, password mismatch) plus the
    // account-deletion confirm dialog — the bba09037 count, re-asserted here so
    // a new emitter of this exact message cannot appear unnoticed.
    expect(throws.length).toBe(3);
  });
});

describe('registry integrity — the two new signatures are distinct and reachable', () => {
  it('neither class is claimed by any OTHER signature', () => {
    // First-match registry: a pre-existing entry that matched these messages
    // would make this pin vacuous (it would assert someone else's verdict).
    expect(designedObservabilityOfFingerprint(SIGNATURE_FP)?.id).toBe('jwt-invalid-signature-rejection');
    expect(designedObservabilityOfFingerprint(CREDENTIALS_FP)?.id).toBe('login-invalid-credentials');
    // A designed ALARM (the filing-stop set) must not match either — asserted
    // above per class; restated here as the registry-integrity invariant.
    expect(designedAlarmOfFingerprint(SIGNATURE_FP)).toBeNull();
    expect(designedAlarmOfFingerprint(CREDENTIALS_FP)).toBeNull();
  });
});
