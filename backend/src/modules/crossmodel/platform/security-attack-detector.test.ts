/**
 * Security-attack detector POLICY pin tests (goal 6c5459d9, todo d40084f6).
 *
 * These pin the safety decisions, not the arithmetic. The arithmetic (a set
 * larger than a cap trips) is nearly impossible to get wrong; what is easy to get
 * wrong — and catastrophic if it is — is WHOM the platform is allowed to contain
 * automatically. Every test below that asserts an EMPTY action list is a tripwire
 * on the lockout-lever class:
 *
 *   - a failed login is attacker-forgeable (anyone can POST a wrong password for
 *     any address), so containing on `account_enumeration` would let an attacker
 *     log a victim out on demand;
 *   - a forged JWT's `sub` is typed by the attacker, so containing on
 *     `forged_token` is the same lever wearing a different hat;
 *   - therefore automatic containment requires an identity PROVEN to be the actor
 *     by a valid session, and only then may it revoke.
 *
 * The kill switch is pinned separately: it must stop the AUTOMATIC action while
 * leaving detection and manual admin control untouched.
 */

import {
  SECURITY_ATTACK_WINDOW_SEC,
  SECURITY_ATTACK_DEFAULT_MAX_DISTINCT_TARGETS,
  SECURITY_ATTACK_SIGNALS,
  SECURITY_AUTOMATIC_CONTAINMENT_ACTIONS,
  SECURITY_GUEST_CONTAINMENT_ACTIONS,
  securityAttackBucket,
  securityAttackWindowKey,
  securityAttackTripKey,
  securityAttackSourceKey,
  securityAttackMaxDistinctTargets,
  securityAttackTripped,
  securityAutoContainmentDisabled,
  securityContainmentActions,
  securitySignalMaySelfContain,
  securitySignalMaySelfContainGuest,
  securityAttackReason,
  renderSecurityAttackAlert,
} from './security-attack-detector';

describe('securityAttackBucket — FIXED windows, never a sliding TTL', () => {
  it('puts two observations inside the same window in the SAME bucket', () => {
    const base = 1_700_000_000_000;
    expect(securityAttackBucket(base)).toBe(securityAttackBucket(base + 60_000));
  });

  it('moves to a NEW bucket once the window has elapsed (old targets cannot be re-read)', () => {
    const base = 1_700_000_000_000;
    const step = SECURITY_ATTACK_WINDOW_SEC * 1000;
    expect(securityAttackBucket(base + step)).toBe(securityAttackBucket(base) + 1);
  });

  it('falls back on a junk width instead of making every caller share a "NaN" key', () => {
    const base = 1_700_000_000_000;
    expect(securityAttackBucket(base, NaN)).toBe(securityAttackBucket(base, SECURITY_ATTACK_WINDOW_SEC));
    expect(securityAttackBucket(base, 0)).toBe(securityAttackBucket(base, SECURITY_ATTACK_WINDOW_SEC));
    expect(securityAttackBucket(base, -5)).toBe(securityAttackBucket(base, SECURITY_ATTACK_WINDOW_SEC));
  });

  it('falls back on a junk timestamp rather than throwing on the auth path', () => {
    expect(Number.isFinite(securityAttackBucket(NaN))).toBe(true);
  });
});

describe('window / trip keys', () => {
  it('separates signals so one sweep cannot consume another signal’s window', () => {
    const a = securityAttackWindowKey('account_enumeration', 'ip:abc', 7);
    const b = securityAttackWindowKey('forged_token', 'ip:abc', 7);
    expect(a).not.toBe(b);
  });

  it('namespaces window and trip markers differently', () => {
    expect(securityAttackWindowKey('forged_token', 'sub:x', 1)).not.toBe(securityAttackTripKey('forged_token', 'sub:x', 1));
  });

  it('keeps bucket identity in the key so a previous window is never re-read', () => {
    expect(securityAttackWindowKey('forged_token', 'sub:x', 1)).not.toBe(securityAttackWindowKey('forged_token', 'sub:x', 2));
  });
});

describe('securityAttackSourceKey — which axis a window is counted on', () => {
  it('prefers the IP hash for an anonymous sweep', () => {
    expect(securityAttackSourceKey({ ipHash: 'deadbeef' })).toBe('ip:deadbeef');
  });

  it('prefers the IP over a subject when both are present (an anonymous call has no proven identity)', () => {
    expect(securityAttackSourceKey({ ipHash: 'deadbeef', subjectId: 'u1' })).toBe('ip:deadbeef');
  });

  it('uses the subject for a forgery so a human reads the axis they will act on', () => {
    expect(securityAttackSourceKey({ subjectId: 'u1' })).toBe('sub:u1');
  });

  it('uses the user id for an authenticated actor', () => {
    expect(securityAttackSourceKey({ userId: 'u1' })).toBe('user:u1');
  });

  it('degrades a blank identity to "unknown" instead of throwing', () => {
    expect(securityAttackSourceKey({})).toBe('unknown');
    expect(securityAttackSourceKey({ ipHash: '   ', subjectId: '', userId: null })).toBe('unknown');
  });
});

describe('securityAttackMaxDistinctTargets — a misconfiguration may not alarm on one person', () => {
  it('floors a too-small value at 3 so retrying your own password is never an incident', () => {
    expect(securityAttackMaxDistinctTargets({ SECURITY_ATTACK_MAX_DISTINCT_TARGETS: '1' })).toBe(SECURITY_ATTACK_DEFAULT_MAX_DISTINCT_TARGETS);
    expect(securityAttackMaxDistinctTargets({ SECURITY_ATTACK_MAX_DISTINCT_TARGETS: '2' })).toBe(SECURITY_ATTACK_DEFAULT_MAX_DISTINCT_TARGETS);
  });

  it('honours a sane override', () => {
    expect(securityAttackMaxDistinctTargets({ SECURITY_ATTACK_MAX_DISTINCT_TARGETS: '50' })).toBe(50);
  });

  it('falls back on garbage', () => {
    expect(securityAttackMaxDistinctTargets({ SECURITY_ATTACK_MAX_DISTINCT_TARGETS: 'lots' })).toBe(SECURITY_ATTACK_DEFAULT_MAX_DISTINCT_TARGETS);
    expect(securityAttackMaxDistinctTargets({})).toBe(SECURITY_ATTACK_DEFAULT_MAX_DISTINCT_TARGETS);
  });
});

describe('securityAttackTripped — strict >, NaN-safe', () => {
  it('does NOT trip at exactly the cap (at the limit is not over it)', () => {
    expect(securityAttackTripped(12, 12)).toBe(false);
  });

  it('trips one over the cap', () => {
    expect(securityAttackTripped(13, 12)).toBe(true);
  });

  it('never trips on a garbage count — a detector that fires on unknown input manufactures incidents', () => {
    expect(securityAttackTripped(NaN, 12)).toBe(false);
    expect(securityAttackTripped(99, NaN)).toBe(false);
    expect(securityAttackTripped(Infinity, Infinity)).toBe(false);
  });
});

describe('securityAutoContainmentDisabled — kill switch', () => {
  it('is off by default', () => {
    expect(securityAutoContainmentDisabled({})).toBe(false);
  });

  it('accepts 1 / true in any case', () => {
    expect(securityAutoContainmentDisabled({ SECURITY_AUTO_CONTAINMENT_DISABLED: '1' })).toBe(true);
    expect(securityAutoContainmentDisabled({ SECURITY_AUTO_CONTAINMENT_DISABLED: 'TRUE' })).toBe(true);
    expect(securityAutoContainmentDisabled({ SECURITY_AUTO_CONTAINMENT_DISABLED: ' true ' })).toBe(true);
  });

  it('does not treat a stray value as an armed kill switch', () => {
    expect(securityAutoContainmentDisabled({ SECURITY_AUTO_CONTAINMENT_DISABLED: '0' })).toBe(false);
    expect(securityAutoContainmentDisabled({ SECURITY_AUTO_CONTAINMENT_DISABLED: 'yes-please' })).toBe(false);
  });
});

describe('securityContainmentActions — THE LOCKOUT-LEVER TRIPWIRE', () => {
  it('NEVER contains an unauthenticated actor, whatever the signal says', () => {
    // The whole safety argument of this slice: a signal naming an identity the
    // caller cannot PROVE is the actor must never reach a revoke call. Both
    // anonymous signals here are attacker-forgeable.
    for (const signal of SECURITY_ATTACK_SIGNALS) {
      expect(securityContainmentActions(signal, false, false)).toEqual([]);
    }
  });

  it('never auto-contains on a forged token even when the caller claims an actor (the sub is attacker-typed)', () => {
    expect(securityContainmentActions('forged_token', false, true)).toEqual([]);
  });

  it('contains an AUTHENTICATED identity sweeping distinct accounts — a breach in progress', () => {
    expect(securityContainmentActions('account_enumeration', false, true)).toEqual([...SECURITY_AUTOMATIC_CONTAINMENT_ACTIONS]);
  });

  it('contains an authenticated burst', () => {
    expect(securityContainmentActions('authenticated_burst', false, true)).toEqual(['revoke_sessions', 'cancel_runs']);
  });

  it('takes NO action when the kill switch is on, even for a containable signal', () => {
    expect(securityContainmentActions('authenticated_burst', true, true)).toEqual([]);
    expect(securityContainmentActions('account_enumeration', true, true)).toEqual([]);
  });

  it('offers no deactivation and no IP block — the closed action set', () => {
    expect([...SECURITY_AUTOMATIC_CONTAINMENT_ACTIONS].sort()).toEqual(['cancel_runs', 'revoke_sessions']);
  });
});

describe('securitySignalMaySelfContain', () => {
  it('is true only where the actor is proven to be the target', () => {
    expect(securitySignalMaySelfContain('authenticated_burst')).toBe(true);
    expect(securitySignalMaySelfContain('account_enumeration')).toBe(false);
    expect(securitySignalMaySelfContain('forged_token')).toBe(false);
  });
});

describe('securityAttackReason — closed set of literals, no user text', () => {
  it('maps every signal to a stable code', () => {
    for (const signal of SECURITY_ATTACK_SIGNALS) {
      const reason = securityAttackReason(signal);
      expect(reason).toMatch(/^[a-z_]+$/);
    }
  });

  it('falls back rather than echoing an unknown signal back into a log line', () => {
    expect(securityAttackReason('something_new' as any)).toBe('unknown_signal');
  });
});

describe('renderSecurityAttackAlert — redaction by construction', () => {
  const base = { signal: 'account_enumeration' as const, reason: 'distinct_accounts_from_one_source', distinctTargets: 40, cap: 12 };

  it('carries only the signal, counts, an opaque hash and the reason code', () => {
    const line = renderSecurityAttackAlert(base, { sourceHash: 'abc123', contained: [] });
    expect(line).toContain('security:account_enumeration');
    expect(line).toContain('distinct_targets=40');
    expect(line).toContain('source=abc123');
    expect(line).toContain('contained=none');
  });

  it('DROPS an absent hash rather than rendering "undefined" into the alert', () => {
    const line = renderSecurityAttackAlert(base, { contained: [] });
    expect(line).not.toContain('undefined');
    expect(line).not.toContain('source=');
  });

  it('names the containment actions actually taken', () => {
    const line = renderSecurityAttackAlert({ ...base, signal: 'authenticated_burst' }, { contained: ['revoke_sessions', 'cancel_runs'] });
    expect(line).toContain('contained=revoke_sessions+cancel_runs');
  });

  it('says so plainly when the kill switch suppressed the automatic action', () => {
    const line = renderSecurityAttackAlert(base, { contained: [], autoDisabled: true });
    expect(line).toContain('kill switch');
    expect(line).toContain('alert only');
  });

  it('renders contained=pending when emitted BEFORE containment — never a verdict it cannot know', () => {
    const line = renderSecurityAttackAlert(base, { contained: [], pending: true });
    expect(line).toContain('contained=pending');
    expect(line).not.toContain('contained=none');
  });

  it('never interpolates a field it was not given', () => {
    const line = renderSecurityAttackAlert(base, { contained: [], autoDisabled: false });
    expect(line).not.toMatch(/undefined|null|\[object/);
  });
});
describe('the GUEST containment arm — a separate, smaller closed set', () => {
  it('offers cancel_runs ONLY — a guest has no credentials to revoke', () => {
    // The load-bearing asymmetry. A guest session is a bare UUID cookie, not a
    // credential family: revoke_sessions would delete nothing and report
    // refreshTokensRevoked: 0, so an alert would claim containment that never
    // happened. Asserting the exact array keeps that honest set from widening.
    expect([...SECURITY_GUEST_CONTAINMENT_ACTIONS]).toEqual(['cancel_runs']);
  });

  it('does NOT widen the account action set — that pin stays exactly two actions', () => {
    // Regression guard: the account set is the deliberate closed tripwire (no
    // deactivation, no IP block). Adding a guest action to it would silently
    // widen what an ACCOUNT containment may do, which is not this slice's scope.
    expect([...SECURITY_AUTOMATIC_CONTAINMENT_ACTIONS].sort()).toEqual(['cancel_runs', 'revoke_sessions']);
  });

  it('is a strict subset of the account actions — a guest can never get MORE than an account', () => {
    for (const action of SECURITY_GUEST_CONTAINMENT_ACTIONS) {
      expect(SECURITY_AUTOMATIC_CONTAINMENT_ACTIONS).toContain(action);
    }
    expect(SECURITY_GUEST_CONTAINMENT_ACTIONS.length).toBeLessThan(SECURITY_AUTOMATIC_CONTAINMENT_ACTIONS.length);
  });
});

describe('securitySignalMaySelfContainGuest — only the signal where the guest IS the actor', () => {
  it('is true ONLY for authenticated_burst', () => {
    expect(securitySignalMaySelfContainGuest('authenticated_burst')).toBe(true);
  });

  it('is false for an enumeration (its targets are victims) and a forged token (its sub is attacker-typed)', () => {
    expect(securitySignalMaySelfContainGuest('account_enumeration')).toBe(false);
    expect(securitySignalMaySelfContainGuest('forged_token')).toBe(false);
  });

  it('agrees with the ACCOUNT rule on every signal — the same one-signal safety argument', () => {
    for (const signal of SECURITY_ATTACK_SIGNALS) {
      expect(securitySignalMaySelfContainGuest(signal)).toBe(securitySignalMaySelfContain(signal));
    }
  });
});

describe('securityContainmentActions — the guest arm, and the proofs that must NOT reach it', () => {
  it('contains a PROVEN guest on an authenticated burst — cancels the run, nothing else', () => {
    expect(securityContainmentActions('authenticated_burst', false, false, true)).toEqual(['cancel_runs']);
  });

  it('NEVER contains a guest whose session was not proven (the id was read off a query/body)', () => {
    // The lockout-lever gate, guest edition: an unproven id is attacker-nameable,
    // so acting on it would cancel any visitor's run that an attacker can name.
    for (const signal of SECURITY_ATTACK_SIGNALS) {
      expect(securityContainmentActions(signal, false, false, false)).toEqual([]);
    }
  });

  it('never contains a PROVEN guest on an enumeration or a forged token', () => {
    expect(securityContainmentActions('account_enumeration', false, false, true)).toEqual([]);
    expect(securityContainmentActions('forged_token', false, false, true)).toEqual([]);
  });

  it('the kill switch stops the guest arm too — detection and alerting survive', () => {
    expect(securityContainmentActions('authenticated_burst', true, false, true)).toEqual([]);
  });

  it('prefers the ACCOUNT arm when the caller somehow supplies both proofs', () => {
    // An authenticated actor is the stronger, better-attested case: it must take
    // the account action set (revoke + cancel), never the weaker guest one.
    expect(securityContainmentActions('authenticated_burst', false, true, true))
      .toEqual([...SECURITY_AUTOMATIC_CONTAINMENT_ACTIONS]);
  });
});

describe('securityAttackSourceKey — a proven guest is keyed on ITSELF, never on a shared IP', () => {
  it('keys a proven guest on its own session id', () => {
    expect(securityAttackSourceKey({ guestSessionId: 'sess-abc' })).toBe('guest:sess-abc');
  });

  it('outranks a shared IP — NAT would otherwise pool unrelated visitors into one window', () => {
    // If the IP won, one household's spray would open a window that a neighbour's
    // ordinary use feeds, and containment could land on the wrong tab.
    expect(securityAttackSourceKey({ guestSessionId: 'sess-abc', ipHash: 'deadbeef' })).toBe('guest:sess-abc');
  });

  it('still falls back to the IP when no guest session was proven', () => {
    expect(securityAttackSourceKey({ ipHash: 'deadbeef' })).toBe('ip:deadbeef');
  });

  it('ignores a blank/whitespace guest id rather than keying a shared "guest:" bucket', () => {
    expect(securityAttackSourceKey({ guestSessionId: '   ', ipHash: 'deadbeef' })).toBe('ip:deadbeef');
  });
});
