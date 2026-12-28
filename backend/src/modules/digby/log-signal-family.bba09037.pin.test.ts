/**
 * ADJUDICATION PIN — LEAD ticket bba09037 (log-signal family bba09037),
 * 2026-11-10, lane a5529474.
 *
 * VERDICT: DESIGNED OBSERVABILITY — NOT a framework defect. No production
 * change accompanies this pin, deliberately: silencing this warn would REMOVE a
 * security signal.
 *
 * THE CLASS. Fingerprint `invalid credentials`, 36 rows / 24 h across 6 distinct
 * hours, source `error-handler`. Emitting site: `errorHandler` in
 * middleware/error-handler.ts, for a 401 AppError on POST /api/auth/login —
 * i.e. a WRONG PASSWORD (auth.service.ts:284/291 throw it for an unknown/
 * inactive user and for a password mismatch).
 *
 * WHY IT MUST STAY A WARN. `isStaleSessionError` demotes the HANDLED 401s — an
 * expired access token, and a non-login 401 (refresh token gone, user
 * deactivated) — to info so they never persist. A failed LOGIN is explicitly
 * excluded from that demotion (`statusCode === 401 && !isLogin` is required),
 * because it is the one 401 that can be an ATTACK. The warn row is the record
 * that a password guess happened; it also carries `ip` + a HASH of the attempted
 * email (never the address) and feeds the `auth_login_failed` loop_metric that
 * the brute-force/`auth_escalate_4h` detector counts. So the warn is the
 * DETECTOR'S INPUT — the 2026-10-17 demotion wave exists precisely because
 * stale browser tokens were ~46% of warn rows, and the login class was kept out
 * of it on purpose.
 *
 * WHY RECURRENCE AFTER CLOSE IS EXPECTED, AND WHY THAT IS NOT A DEFECT. Any
 * internet-facing login form receives wrong passwords continuously — bots,
 * typo'd saved credentials, an owner testing. 36 rows across 6 hours is a few
 * per hour on a public endpoint, which is normal operation, not a retry storm
 * and not lost suppression state (there is no suppression to lose here: every
 * failed login is a distinct, meaningful, attributable event). The sweep's
 * dedupe is a WEEK key + stable title, so any class that legitimately keeps
 * emitting is re-filed in a later window by design; the family's own
 * `familyQueue` block on this very ticket recorded 5 considered / 2 trueDefects
 * / 3 falsePositives — i.e. the filer does NOT claim all six are defects.
 *
 * WHAT WOULD MAKE IT A REAL DEFECT (the recall bar — a future lane must check
 * this before re-adjudicating): a SPIKE far beyond baseline (the escalation
 * detector's territory), a sustained single-source burst, or login rows for
 * accounts that do not exist at scale (enumeration). None is present here: the
 * rows are ordinary distributed wrong-password traffic, and the detector —
 * not the ticket queue — is the mechanism that acts on a real spike.
 */
jest.mock('../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), log: jest.fn() },
}));
jest.mock('./platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { LOG_SIGNAL_SWEEP: 'log_signal_sweep' },
}));

import fs from 'fs';
import path from 'path';
import { normalizeLogMessage } from './fleet/log-signal-sweep.service';
import {
  ACCEPTANCE_METRIC_DESIGNED_CLASS_KEY,
  AUTOFILER_DEFAULT_METRIC_SOURCE,
  designedAlarmOfMetric,
  designedObservabilityOfFingerprint,
  fingerprintOfLogSignalTitle,
  logSignalDefaultMetric,
  logSignalNoBarContext,
  retireDesignedDefaultMetric,
} from './feedback/acceptance-metric-defaults';

const BACKEND_SRC = path.join(__dirname, '..', '..');
function read(rel: string): string {
  return fs.readFileSync(path.join(BACKEND_SRC, rel), 'utf8');
}

describe('bba09037 — a failed LOGIN stays a warn: it is the attack-recall signal, not noise', () => {
  const src = read('middleware/error-handler.ts');

  it('the stale-session demotion EXPLICITLY excludes a login 401', () => {
    // This single clause is what keeps wrong-password rows out of the
    // info/handled demotion. Flipping it would silently blind the detector.
    expect(src).toContain('return err instanceof AppError && statusCode === 401 && !isLogin;');
  });

  it('the demotion predicate names the login case in its contract', () => {
    expect(src).toContain('Never a forged/malformed JWT (JsonWebTokenError) and never a failed login —');
    expect(src).toContain('those can be attacks and stay warn. Pure.');
  });

  it('the emit branches: stale session → handled/info, everything else → warn', () => {
    expect(src).toContain('if (isStaleSession) logHandled(\'Client error:\', logMeta);');
    expect(src).toContain('else logger.warn(\'Client error:\', logMeta);');
  });

  it('the row still carries the detector inputs: an ip and a HASH (never the address)', () => {
    expect(src).toContain('...(login ? { ip: login.ip, emailHash: login.emailHash } : {}),');
    // The hash, not the email — raw probe/account material never reaches a row.
    expect(src).toContain("return createHash('sha256').update(value).digest('hex').slice(0, 16);");
  });

  it('the login 401 CLASS is identified by route, so only real login guesses carry it', () => {
    expect(src).toContain('const LOGIN_PATH = /^\\/api\\/auth\\/login(?:[/?#]|$)/;');
    expect(src).toContain("if (String(req.method || '').toUpperCase() !== 'POST') return false;");
  });

  it('a failed login still records auth_login_failed — the detector is fed (it is not just a log)', () => {
    expect(src).toContain('AUTH_LOGIN_FAILED');
    expect(src).toContain('if (login) recordLoginFailure(login);');
  });

  it('the emitting site is the password check, not persistence or a retry loop', () => {
    const auth = read('modules/auth/auth.service.ts');
    const throws = auth.match(/throw new AppError\(401, 'Invalid credentials'\);/g) ?? [];
    // Two on the login path (unknown/inactive user, password mismatch) and one
    // on account deletion's confirm dialog.
    expect(throws.length).toBe(3);
    expect(auth).toContain('const isValidPassword = await comparePassword(data.password, user.password);');
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// 2026-12-28 — REGISTRY HEAL (ticket bba09037, family lane 68508874). The ticket
// was reopened after the Nov-11 ADJ-2 close landed `deployed_verified` (the
// auto-filer bar happened to measure 2 <= 2 on 2026-11-12) and a normal 4-row
// day (2026-12-27: four error-handler warn rows, all AuthService.login 401s)
// re-filed it. The class joins DESIGNED_OBSERVABILITY_SIGNATURES so the
// unattainable `app_error_log_count <= 2 / 24 h` volume bar is neither minted
// on new filings nor kept on the existing row (read-time retire).
// ═════════════════════════════════════════════════════════════════════════════

const CLASS_ID = 'login-failed-401-invalid-credentials';
const ROW = 'Invalid credentials';
const FP = 'invalid credentials';

// The STORED auto-filer bar from THIS ticket's context (source
// 'autofiler-default', baseline 36 rows / 6 h at filing, target 2).
const BAR = {
  probe: 'app_error_log_count' as const,
  params: {
    level: 'warn',
    source: 'error-handler',
    messagePattern: 'invalid credentials',
    excludeLogClass: 'external',
  },
  operator: '<=' as const,
  target: 2,
  windowHours: 24,
};

describe('bba09037 — registry heal (lane 68508874): the failed-login 401 class gets NO volume bar', () => {
  it('binds the ticket fingerprint: normalizeLogMessage keeps the exact phrase', () => {
    expect(normalizeLogMessage(ROW)).toBe(FP);
    expect(fingerprintOfLogSignalTitle('log-signal: ' + FP)).toBe(FP);
  });

  it('the designed-observability registry matches this fingerprint (the heal id added by this lane)', () => {
    expect(designedObservabilityOfFingerprint(FP, ROW)?.id).toBe(CLASS_ID);
    // fingerprint-only call (the retire path passes no exampleMessage)
    expect(designedObservabilityOfFingerprint(FP)?.id).toBe(CLASS_ID);
    const stamp = logSignalNoBarContext(FP, ROW);
    expect(stamp).toMatchObject({
      acceptanceMetricMissing: true,
      [ACCEPTANCE_METRIC_DESIGNED_CLASS_KEY]: CLASS_ID,
    });
  });

  it('logSignalDefaultMetric mints NO bar for this signal — the unattainable `<= 2/24h` shape can never return', () => {
    expect(logSignalDefaultMetric({
      fingerprint: normalizeLogMessage(ROW),
      exampleMessage: ROW,
      levels: ['warn'],
      sources: ['error-handler'],
      quietTarget: 2,
    })).toBeNull();
  });

  it('retireDesignedDefaultMetric drains the STORED autofiler-default bar this ticket carries (the read-time half of the heal)', () => {
    expect(retireDesignedDefaultMetric(BAR, AUTOFILER_DEFAULT_METRIC_SOURCE, FP)).toMatchObject({
      retired: true,
      metric: null,
      designed: { id: CLASS_ID, class: 'designed-observability' },
    });
    // with the raw row (the verifier passes both)
    expect(retireDesignedDefaultMetric(BAR, 'autofiler-default', FP, ROW).retired).toBe(true);
    // ABSENT source counts as auto-filed — also retired.
    expect(retireDesignedDefaultMetric(BAR, undefined, FP).retired).toBe(true);
    // A lane's hand-authored bar is its own judgement — never touched.
    expect(retireDesignedDefaultMetric(BAR, 'lane-authored', FP).retired).toBe(false);
    // An UNRELATED fingerprint keeps its bar (the retire is class-scoped).
    expect(retireDesignedDefaultMetric(BAR, 'autofiler-default', 'oauth: invalid credentials').retired).toBe(false);
  });

  it('the metric-surface ruling path matches too — and needs the fingerprint to agree (metricNeedsFingerprint)', () => {
    expect(designedAlarmOfMetric(BAR, 'autofiler-default', FP, ROW)).toMatchObject({
      id: CLASS_ID,
      class: 'designed-observability',
    });
    // Without a fingerprint the bare fragment is ambiguous — no claim.
    expect(designedAlarmOfMetric(BAR, 'autofiler-default')).toBeNull();
    // A DIFFERENT ticket whose fragment happens to be the bare phrase but whose
    // fingerprint is another class keeps its own bar.
    expect(designedAlarmOfMetric(BAR, 'autofiler-default', 'oauth: invalid credentials', 'OAuth: Invalid credentials')).toBeNull();
    // The provenance escape hatch (explicitlyHandAuthored): a lane's own
    // marker is never redirected.
    expect(designedAlarmOfMetric(BAR, 'lane-authored', FP, ROW)).toBeNull();
  });

  it('PRECISION (registry boundary): a message that merely embeds the phrase or a variant never matches', () => {
    const lookalikes = [
      'OAuth: Invalid credentials',
      'Invalid credentials for provider google',
      'BigQuery: invalid credentials (401)',
      'Failed login: Invalid credentials',
    ];
    for (const row of lookalikes) {
      const fp = normalizeLogMessage(row);
      expect(designedObservabilityOfFingerprint(fp, row)).toBeNull();
      expect(logSignalDefaultMetric({ fingerprint: fp, exampleMessage: row, levels: ['warn'], sources: ['error-handler'], quietTarget: 2 })).not.toBeNull();
    }
  });

  it('the emit site stays pinned unchanged (warn = attack-recall signal; the demotion still excludes a login 401)', () => {
    const handler = read('middleware/error-handler.ts');
    expect(handler).toContain('return err instanceof AppError && statusCode === 401 && !isLogin;');
    expect(handler).toContain("else logger.warn('Client error:', logMeta);");
    const auth = read('modules/auth/auth.service.ts');
    expect((auth.match(/throw new AppError\(401, 'Invalid credentials'\);/g) ?? []).length).toBe(3);
  });
});