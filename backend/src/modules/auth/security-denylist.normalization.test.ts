/**
 * Subject normalization — behavioural fixtures
 * (goal 6c5459d9, todos 055b00d4 + 44de011d, 2026-11-09).
 *
 * WHY THIS FILE EXISTS. `normalizeSubject` is the single function that decides
 * what a ban is STORED as and therefore what it MATCHES. If it is wrong, a ban
 * silently fails to match the very input that created it — the worst shape for
 * a security control, because the operator sees "banned" and the attacker is
 * still in. The merged suite pins CIDR masking and the lifetime/expiry contract
 * thoroughly, but it calls `normalizeSubject` exactly ONCE (a single CIDR case).
 * Email case-folding, IPv4 leading-zero canonicalization, IPv6 case-folding and
 * the opaque-id length bound were all unexercised.
 *
 * Normalization is NOT cosmetic, and these fixtures are written as tripwires:
 * each asserts the canonical OUTPUT, so removing a case-fold or a length bound
 * fails a test instead of quietly widening what can be banned.
 *
 * Every value is DISPOSABLE: RFC 5737 documentation ranges, RFC 3849 IPv6
 * documentation space, example domains and synthetic ids.
 */

jest.mock('../../config/database', () => ({
  __esModule: true,
  default: { securityDenylist: { findMany: jest.fn() } },
}));
jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../crossmodel/platform/loop-metrics.service', () => ({
  __esModule: true,
  LOOP_METRIC_KINDS: { SECURITY_DENYLIST_LOOKUP_FAILED: 'security_denylist_lookup_failed' },
  recordLoopMetric: jest.fn(),
}));

import { normalizeSubject } from './security-denylist.service';

// ── email ───────────────────────────────────────────────────────────────────

describe('email — case-folded so one mailbox cannot occupy two rows', () => {
  it('lowercases the address', () => {
    expect(normalizeSubject('email', 'Fixture.User@Example.COM')).toBe('fixture.user@example.com');
  });

  it('trims surrounding whitespace before validating (a pasted address)', () => {
    expect(normalizeSubject('email', '  fixture@example.com  ')).toBe('fixture@example.com');
  });

  it('folds case AND trims in one pass', () => {
    expect(normalizeSubject('email', ' Fixture@Example.Com ')).toBe('fixture@example.com');
  });

  it('gives two differently-cased spellings the SAME subject', () => {
    // The ban is written under one spelling and must still match the other.
    const a = normalizeSubject('email', 'Banned@Example.com');
    const b = normalizeSubject('email', 'banned@EXAMPLE.COM');
    expect(a).not.toBeNull();
    expect(b).toBe(a);
  });

  it.each([
    ['no-at-sign', 'a bare string'],
    ['@example.com', 'no local part'],
    ['fixture@', 'no domain'],
    ['fixture@example', 'no dot in the domain'],
    ['two@@example.com', 'a doubled at-sign'],
    ['a b@example.com', 'an embedded space'],
    ['', 'empty'],
    ['   ', 'whitespace only'],
  ])('refuses %j (%s)', (value) => {
    expect(normalizeSubject('email', value)).toBeNull();
  });
});

// ── IPv4 ────────────────────────────────────────────────────────────────────

describe('IPv4 — canonical dotted-quad, so equivalent spellings are one subject', () => {
  it('returns the canonical dotted quad for a plain address', () => {
    expect(normalizeSubject('ip', '203.0.113.7')).toBe('203.0.113.7');
  });

  it('strips leading zeros rather than storing them', () => {
    // "203.000.113.007" and "203.0.113.7" are the same host; they must not be
    // two ban rows, and a ban on one must match the other.
    expect(normalizeSubject('ip', '203.000.113.007')).toBe('203.0.113.7');
    expect(normalizeSubject('ip', '203.000.113.007')).toBe(normalizeSubject('ip', '203.0.113.7'));
  });

  it('trims whitespace', () => {
    expect(normalizeSubject('ip', '  203.0.113.7 ')).toBe('203.0.113.7');
  });

  it.each([
    ['999.1.1.1', 'octet above 255'],
    ['203.0.113', 'three octets'],
    ['203.0.113.7.8', 'five octets'],
    ['203.0.113.-1', 'negative octet'],
    ['203.0.113.x', 'non-numeric octet'],
    ['', 'empty'],
  ])('refuses %j (%s) rather than approximating it', (value) => {
    expect(normalizeSubject('ip', value)).toBeNull();
  });
});

// ── IPv6 ────────────────────────────────────────────────────────────────────

describe('IPv6 — case-folded exact match; anything unparseable is REFUSED', () => {
  it('lowercases a hex IPv6 address so one host is one subject', () => {
    expect(normalizeSubject('ip', '2001:DB8::1')).toBe('2001:db8::1');
  });

  it('gives two differently-cased spellings the SAME subject', () => {
    const a = normalizeSubject('ip', '2001:DB8::ABCD');
    const b = normalizeSubject('ip', '2001:db8::abcd');
    expect(a).not.toBeNull();
    expect(b).toBe(a);
  });

  it('accepts the loopback and unique-local forms as exact addresses', () => {
    expect(normalizeSubject('ip', '::1')).toBe('::1');
    expect(normalizeSubject('ip', 'FD00::5')).toBe('fd00::5');
  });

  it('REFUSES a /128-shaped IPv6 BECAUSE the implementation only does exact match', () => {
    // Documented mismatch, pinned deliberately rather than papered over: the
    // docstring on `normalizeSubject` claimed an "exact /128-shaped string"
    // was accepted, but the hex/colon guard rejects the "/128" the same way it
    // rejects any other unparseable input. Refusing LOUDLY (the operator gets
    // invalid_subject from createBan) is the honest failure; the alternative —
    // silently truncating to a /64 — would ban a whole provider range.
    // To ban a single v6 host, pass the bare address as type 'ip'.
    expect(normalizeSubject('ip', '2001:db8::1/128')).toBeNull();
  });

  it('REFUSES an IPv4-mapped IPv6 address (a general v6 parser that would over-match)', () => {
    // "::ffff:203.0.113.7" contains dots, so the hex-only guard rejects it.
    // Accepting it would create a subject that neither the v4 nor the v6
    // matcher reliably hits; refusing keeps the ban surface honest.
    expect(normalizeSubject('ip', '::ffff:203.0.113.7')).toBeNull();
  });

  it('REFUSES a zone-scoped address (the %scope suffix is not part of the address)', () => {
    expect(normalizeSubject('ip', 'fe80::1%eth0')).toBeNull();
  });

  it('refuses a bare word that is not an address at all', () => {
    expect(normalizeSubject('ip', 'unknown')).toBeNull();
  });
});

// ── opaque ids: account / guest ─────────────────────────────────────────────

describe('account + guest — opaque server-issued ids, bounded but not reformatted', () => {
  it('passes an account uuid through unchanged (no case folding — ids are case-sensitive)', () => {
    const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    expect(normalizeSubject('account', id)).toBe(id);
  });

  it('passes a guest session id through unchanged', () => {
    const sid = '11111111-2222-3333-4444-555555555555';
    expect(normalizeSubject('guest', sid)).toBe(sid);
  });

  it('does NOT lowercase an id — a folded id would never match the live session', () => {
    const mixed = 'AAAAaaaa-BBBBbbbb-CCCCcccc';
    expect(normalizeSubject('guest', mixed)).toBe(mixed);
  });

  it('accepts an id at the 128-char bound', () => {
    const atBound = 'a'.repeat(128);
    expect(normalizeSubject('account', atBound)).toBe(atBound);
  });

  it('refuses an id one char over the bound', () => {
    expect(normalizeSubject('account', 'a'.repeat(129))).toBeNull();
  });

  it('refuses an empty id', () => {
    expect(normalizeSubject('guest', '')).toBeNull();
  });

  it('trims surrounding whitespace off an id', () => {
    expect(normalizeSubject('guest', '  abc-123  ')).toBe('abc-123');
  });
});

// ── refusal of unknown subject types ────────────────────────────────────────

describe('unknown subject types are refused, never guessed', () => {
  it.each(['phone', 'user_agent', 'domain', 'asn', ''])('refuses type %j', (type) => {
    expect(normalizeSubject(type as any, 'anything')).toBeNull();
  });
});