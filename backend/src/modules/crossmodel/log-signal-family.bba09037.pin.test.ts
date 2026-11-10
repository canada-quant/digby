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
import fs from 'fs';
import path from 'path';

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