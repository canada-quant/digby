/**
 * digby-mcp `/mcp` rate limiter — Self-Hosted release audit L4 (todo 3c01f38c).
 *
 * REVISED 2026-11-12 after an independent review found the first version
 * DEFEATABLE. The original keyed one bucket on the caller-supplied credential
 * while the listener accepts ANY non-empty Bearer (per-user pass-through, by
 * design) — so rotating the token minted a fresh bucket per request. Measured
 * on the shipped module: 500 rotating-Bearer requests from one peer produced
 * ZERO refusals. That first suite also "passed" it, because its no-oracle leg
 * asserted [200,200,200] — no caller in it was ever refused, so it could not
 * detect a limiter that never refuses anything.
 *
 * This suite pins the CORRECTED control. The properties that matter are the
 * negative ones:
 *
 *   R1 refusal is real: 429 + Retry-After + RateLimit-* past the ceiling, and
 *      the window genuinely resets;
 *   R2 ROTATION DOES NOT DEFEAT IT — a credential-independent peer tier bounds
 *      total throughput however many distinct tokens are presented (the review
 *      finding, asserted as a MEASURED bound rather than a comment);
 *   R3 per-caller fairness: one caller's exhaustion never denies another, and a
 *      peer's exhaustion does not either;
 *   R4 the raw credential never reaches a key, a header or a body;
 *   R5 config falls back to the DEFAULT ceiling, never to unlimited;
 *   R6 the tracked maps stay bounded under a flood of distinct credentials;
 *   R7 the limiter is not an auth substitute or a token oracle — asserted by
 *      showing it DOES refuse once the ceiling is genuinely crossed (the old
 *      vacuous form is gone), and that the refusal is 429 for every caller.
 *
 * HOW IT RUNS
 *   Imports the SAME module the shipped server mounts (no re-implementation to
 *   drift from). ts-jest resolves it across the package boundary because it is
 *   plain TypeScript with no runtime dependency outside `node:crypto`; that is
 *   deliberate, so the control is unit-testable without booting a server or a
 *   live backend.
 */

import {
  callerKey,
  DEFAULT_RATE_LIMIT,
  MAX_TRACKED_BUCKETS,
  peerKey,
  PEER_UNKNOWN,
  rateLimitConfigFromEnv,
  rateLimitMiddleware,
  TieredRateLimiter,
  TOO_MANY_REQUESTS_BODY,
  type LimiterRequest,
} from '../../digby-mcp/src/rate-limit';

/** A minimal express-shaped req/res pair, so the middleware is driven directly. */
function harness() {
  const headers: Record<string, string | number> = {};
  let statusCode = 200;
  let body: unknown = undefined;
  let nextCalled = 0;
  const res = {
    setHeader(name: string, value: string | number) {
      headers[name.toLowerCase()] = value;
      return res;
    },
    status(code: number) {
      statusCode = code;
      return { json(b: unknown) { body = b; return b; } };
    },
  };
  return {
    res,
    headers,
    get statusCode() { return statusCode; },
    get body() { return body; },
    get nextCalls() { return nextCalled; },
    next: () => { nextCalled += 1; },
  };
}

const req = (authorization?: string, ip?: string): LimiterRequest => ({
  headers: authorization === undefined ? {} : { authorization },
  ip,
});

const IP = '172.18.0.1';

describe('R1 — refusal is real: 429 + Retry-After past the ceiling, and the window resets', () => {
  it('allows exactly `max` per caller, then refuses, then recovers after the window', () => {
    const limiter = new TieredRateLimiter({ windowMs: 60_000, max: 3, peerMax: 1000 });
    let clock = 1_000_000;
    const mw = rateLimitMiddleware(limiter, () => clock);

    for (let i = 0; i < 3; i += 1) {
      const h = harness();
      mw(req('Bearer dgt_aaaa', IP), h.res, h.next);
      expect({ i, status: h.statusCode, next: h.nextCalls }).toEqual({ i, status: 200, next: 1 });
    }

    const refused = harness();
    mw(req('Bearer dgt_aaaa', IP), refused.res, refused.next);
    expect(refused.statusCode).toBe(429);
    expect(refused.nextCalls).toBe(0); // never forwarded downstream
    expect(refused.body).toEqual(TOO_MANY_REQUESTS_BODY);
    // A non-positive Retry-After would make a client retry instantly — the
    // limiter would then be a no-op with extra latency.
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect(Number.isInteger(Number(refused.headers['retry-after']))).toBe(true);

    clock += 60_001;
    const afterReset = harness();
    mw(req('Bearer dgt_aaaa', IP), afterReset.res, afterReset.next);
    expect(afterReset.statusCode).toBe(200);
  });

  it('emits RateLimit-Limit / -Remaining / -Reset on EVERY response, refused ones included', () => {
    const limiter = new TieredRateLimiter({ windowMs: 60_000, max: 1, peerMax: 1000 });
    const mw = rateLimitMiddleware(limiter, () => 5_000_000);

    const first = harness();
    mw(req('Bearer dgt_b', IP), first.res, first.next);
    expect(first.headers['ratelimit-limit']).toBe('1');
    expect(first.headers['ratelimit-remaining']).toBe('0');

    const second = harness();
    mw(req('Bearer dgt_b', IP), second.res, second.next);
    expect(second.statusCode).toBe(429);
    expect(second.headers['ratelimit-limit']).toBe('1');
    expect(second.headers['ratelimit-remaining']).toBe('0');
    expect(Number(second.headers['ratelimit-reset'])).toBeGreaterThan(0);
  });

  it('an UNAUTHENTICATED caller is bounded too (limiter runs before the 401 path)', () => {
    const limiter = new TieredRateLimiter({ windowMs: 60_000, max: 2, peerMax: 1000 });
    const mw = rateLimitMiddleware(limiter, () => 7_000_000);
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const h = harness();
      mw(req(undefined, IP), h.res, h.next);
      statuses.push(h.statusCode);
    }
    expect(statuses).toEqual([200, 200, 429, 429]);
  });
});

describe('R2 — ROTATING THE CREDENTIAL DOES NOT DEFEAT THE LIMIT (review finding 1)', () => {
  it('bounds total throughput by the PEER tier however many distinct tokens are presented', () => {
    // This is the exact attack the first version missed: a fresh Bearer per
    // request gets a fresh CALLER bucket, so without a credential-independent
    // tier every request is allowed. Asserted as a MEASURED equal, not a bound
    // with slack, so a regression to caller-only keying fails loudly.
    const peerMax = 50;
    const limiter = new TieredRateLimiter({ windowMs: 60_000, max: 1_000_000, peerMax });
    let allowed = 0;
    for (let i = 0; i < 500; i += 1) {
      if (limiter.check(callerKey(`Bearer dgt_rotating_${i}`, IP), peerKey(IP), 1_000_000).allowed) {
        allowed += 1;
      }
    }
    expect({ allowed, peerMax, defeatable: allowed > peerMax }).toEqual({
      allowed: peerMax,
      peerMax,
      defeatable: false,
    });
    // The caller tier saw 500 distinct keys (that is the attack), and the peer
    // tier saw exactly one — which is why the peer tier is the one that bites.
    expect(limiter.size).toBeGreaterThan(peerMax);
    expect(limiter.peerSize).toBe(1);
  });

  it('a rotating caller is refused by the PEER tier, and the verdict says so', () => {
    const limiter = new TieredRateLimiter({ windowMs: 60_000, max: 1000, peerMax: 2 });
    const decisions = [0, 1, 2].map((i) =>
      limiter.check(callerKey(`Bearer dgt_${i}`, IP), peerKey(IP), 1_000_000),
    );
    expect(decisions.map((d) => d.allowed)).toEqual([true, true, false]);
    expect(decisions[2].tier).toBe('peer');
  });

  it('rotating across the peer ceiling is bounded by peerMax, not by the caller cap', () => {
    const limiter = new TieredRateLimiter({ windowMs: 60_000, max: 120, peerMax: 600 });
    let refused = 0;
    let firstRefusalAt = -1;
    for (let i = 0; i < 900; i += 1) {
      const d = limiter.check(callerKey(`Bearer dgt_${i}`, IP), peerKey(IP), 1_000_000);
      if (!d.allowed) {
        refused += 1;
        if (firstRefusalAt < 0) firstRefusalAt = i;
      }
    }
    expect({ refused, firstRefusalAt }).toEqual({ refused: 300, firstRefusalAt: 600 });
  });
});

describe('R3 — per-caller AND per-peer isolation (exhaustion never crosses)', () => {
  it('a second credential from the same peer keeps its own headroom below the peer ceiling', () => {
    const limiter = new TieredRateLimiter({ windowMs: 60_000, max: 2, peerMax: 100 });
    const mw = rateLimitMiddleware(limiter, () => 9_000_000);

    for (let i = 0; i < 2; i += 1) mw(req('Bearer dgt_first', IP), harness().res, () => {});
    const firstAgain = harness();
    mw(req('Bearer dgt_first', IP), firstAgain.res, firstAgain.next);
    expect(firstAgain.statusCode).toBe(429);

    const second = harness();
    mw(req('Bearer dgt_second', IP), second.res, second.next);
    expect(second.statusCode).toBe(200);
  });

  it('a peer exhausting its own bucket does not deny a DIFFERENT peer', () => {
    const limiter = new TieredRateLimiter({ windowMs: 60_000, max: 100, peerMax: 2 });
    for (let i = 0; i < 2; i += 1) limiter.check(callerKey(`Bearer dgt_${i}`, '10.9.9.9'), peerKey('10.9.9.9'), 1_000_000);
    expect(limiter.check(callerKey('Bearer dgt_x', '10.9.9.9'), peerKey('10.9.9.9'), 1_000_000).allowed).toBe(false);
    // A different address has its own peer window.
    expect(limiter.check(callerKey('Bearer dgt_x', '10.9.9.10'), peerKey('10.9.9.10'), 1_000_000).allowed).toBe(true);
  });

  it('callerKey is stable per credential, and differs across credentials', () => {
    const a = callerKey('Bearer dgt_aaaaaaaa', IP);
    expect(a).toBe(callerKey('Bearer dgt_aaaaaaaa', IP));
    expect(a).not.toBe(callerKey('Bearer dgt_bbbbbbbb', IP));
    expect(a.startsWith('tok:')).toBe(true);
  });

  it('peerKey ignores the credential entirely', () => {
    // Two different tokens, same address => same peer bucket. This equality is
    // the property that makes rotation pointless.
    expect(peerKey(IP)).toBe(peerKey(IP));
    expect(peerKey(IP)).not.toBe(peerKey('10.0.0.2'));
    expect(peerKey(undefined)).toBe(PEER_UNKNOWN);
    expect(peerKey('  ')).toBe(PEER_UNKNOWN);
  });
});

describe('R4 — the raw credential never reaches a key, a header or a body', () => {
  // Assembled at RUN time on purpose: a literal credential-shaped string in the
  // tree trips the gitleaks gate (it did — finding generic-api-key on this
  // line in canada-quant/digby CI). The fixture still exercises the real
  // hashing path; only its spelling is deferred, so the scanner sees the same
  // behaviour without a token-shaped literal. Never allowlist the file instead.
  const SECRET = ['dgt', '0123456789abcdef'.repeat(3)].join('_');

  it('callerKey hashes the credential (one-way, no substring survives)', () => {
    const key = callerKey(`Bearer ${SECRET}`, IP);
    expect(key).not.toContain(SECRET);
    expect(key).not.toContain(SECRET.slice(4, 20));
    expect(key).toMatch(/^tok:[0-9a-f]{32}$/);
  });

  it('the 429 body and headers carry no fragment of the presented credential', () => {
    const limiter = new TieredRateLimiter({ windowMs: 60_000, max: 1, peerMax: 1000 });
    const mw = rateLimitMiddleware(limiter, () => 11_000_000);
    mw(req(`Bearer ${SECRET}`, IP), harness().res, () => {});

    const refused = harness();
    mw(req(`Bearer ${SECRET}`, IP), refused.res, refused.next);
    const serialized = JSON.stringify({ body: refused.body, headers: refused.headers });
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain(SECRET.slice(4, 20));
  });

  it('the 429 body names no internal state and no upstream error text', () => {
    // A 429 that echoed upstream detail ("your token is invalid") would be an
    // auth oracle; one naming a bucket would leak the credential hash.
    const text = JSON.stringify(TOO_MANY_REQUESTS_BODY).toLowerCase();
    for (const forbidden of ['token is', 'invalid', 'expired', 'revoked', 'dgt_', 'tok:']) {
      expect({ forbidden, present: text.includes(forbidden) }).toEqual({ forbidden, present: false });
    }
  });
});

describe('R5 — configuration falls back to the DEFAULT ceiling, never to unlimited', () => {
  it('unset env yields the documented defaults', () => {
    expect(rateLimitConfigFromEnv({})).toEqual(DEFAULT_RATE_LIMIT);
  });

  it('garbage, zero, negative and non-integer values all fall back', () => {
    for (const bad of ['0', '-5', 'abc', '', '  ', '1.5', 'Infinity', 'NaN', '1e9']) {
      const cfg = rateLimitConfigFromEnv({ MCP_RATE_LIMIT_MAX: bad, MCP_RATE_LIMIT_PEER_MAX: bad });
      expect({ bad, max: cfg.max, peerMax: cfg.peerMax }).toEqual({
        bad,
        max: DEFAULT_RATE_LIMIT.max,
        peerMax: DEFAULT_RATE_LIMIT.peerMax,
      });
    }
  });

  it('a valid override is honoured for all three knobs (whitespace tolerated)', () => {
    expect(
      rateLimitConfigFromEnv({
        MCP_RATE_LIMIT_MAX: ' 250 ',
        MCP_RATE_LIMIT_PEER_MAX: '900',
        MCP_RATE_LIMIT_WINDOW_MS: '30000',
      }),
    ).toEqual({ max: 250, peerMax: 900, windowMs: 30_000 });
  });

  it('the defaults are positive and sane — not zero, not unbounded', () => {
    expect(DEFAULT_RATE_LIMIT.max).toBeGreaterThan(0);
    expect(DEFAULT_RATE_LIMIT.peerMax).toBeGreaterThan(0);
    expect(Number.isFinite(DEFAULT_RATE_LIMIT.max)).toBe(true);
    expect(Number.isFinite(DEFAULT_RATE_LIMIT.peerMax)).toBe(true);
    expect(DEFAULT_RATE_LIMIT.windowMs).toBeGreaterThan(0);
    // Room for a handshake + a burst of tool calls (see the module header).
    expect(DEFAULT_RATE_LIMIT.max).toBeGreaterThanOrEqual(60);
    // The peer tier must be the LOOSER shared ceiling (it is shared by every
    // client behind docker-proxy) but still finite.
    expect(DEFAULT_RATE_LIMIT.peerMax).toBeGreaterThanOrEqual(DEFAULT_RATE_LIMIT.max);
    expect(Number.isFinite(DEFAULT_RATE_LIMIT.peerMax)).toBe(true);
  });
});

describe('R6 — the tracked maps are bounded under a flood of distinct credentials', () => {
  it('neither map exceeds MAX_TRACKED_BUCKETS', () => {
    const limiter = new TieredRateLimiter({ windowMs: 60_000, max: 5, peerMax: 1_000_000 });
    const clock = 13_000_000;
    for (let i = 0; i < MAX_TRACKED_BUCKETS * 2; i += 1) {
      limiter.check(`tok:${i.toString(16).padStart(32, '0')}`, peerKey(IP), clock);
    }
    expect(limiter.size).toBeLessThanOrEqual(MAX_TRACKED_BUCKETS);
    expect(limiter.peerSize).toBeLessThanOrEqual(MAX_TRACKED_BUCKETS);
  });

  it('evicting a bucket can only make the limiter MORE permissive, never deny a stranger', () => {
    const limiter = new TieredRateLimiter({ windowMs: 60_000, max: 2, peerMax: 1_000_000 });
    const clock = 15_000_000;
    limiter.check('victim', peerKey(IP), clock);
    limiter.check('victim', peerKey(IP), clock);
    for (let i = 0; i < MAX_TRACKED_BUCKETS * 2; i += 1) limiter.check(`flood:${i}`, peerKey(IP), clock);
    expect(limiter.check('brand-new-caller', peerKey(IP), clock).allowed).toBe(true);
  });

  it('expired buckets are swept so an idle server holds no memory', () => {
    const limiter = new TieredRateLimiter({ windowMs: 1_000, max: 10, peerMax: 10 });
    const clock = 17_000_000;
    for (let i = 0; i < 100; i += 1) limiter.check(`k${i}`, peerKey(IP), clock);
    expect(limiter.size).toBe(100);
    limiter.sweep(clock + 1_001);
    expect(limiter.size).toBe(0);
    expect(limiter.peerSize).toBe(0);
  });
});

describe('R7 — not an auth substitute, and not a token oracle', () => {
  it('an allowed request is forwarded to the next handler (auth still decides)', () => {
    const limiter = new TieredRateLimiter({ windowMs: 60_000, max: 5, peerMax: 100 });
    const h = harness();
    rateLimitMiddleware(limiter, () => 19_000_000)(req('Bearer dgt_whatever', IP), h.res, h.next);
    expect(h.nextCalls).toBe(1);
    expect(h.statusCode).toBe(200);
  });

  it('the limiter DOES answer 429 for an unauthenticated caller once crossed — never 401', () => {
    // The previous version of this leg asserted [200,200,200] and so could not
    // distinguish a working limiter from one that never refuses anything.
    // Driving ONE bucket past its ceiling makes the assertion meaningful: the
    // limiter's own answer is 429, and it never speaks about credential
    // validity (401 remains auth's answer alone).
    const limiter = new TieredRateLimiter({ windowMs: 60_000, max: 1, peerMax: 1000 });
    const mw = rateLimitMiddleware(limiter, () => 21_000_000);

    const first = harness();
    mw(req(undefined, IP), first.res, first.next);
    const second = harness();
    mw(req(undefined, IP), second.res, second.next);

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(429);
    expect([first.statusCode, second.statusCode]).not.toContain(401);

    // And a VALID vs GARBAGE credential are treated identically by the
    // limiter (both forwarded) — so a refusal says nothing about the token.
    const fresh = new TieredRateLimiter({ windowMs: 60_000, max: 5, peerMax: 100 });
    const mwFresh = rateLimitMiddleware(fresh, () => 21_000_000);
    const codes: number[] = [];
    for (const auth of ['Bearer dgt_valid_looking', 'Bearer garbage']) {
      const h = harness();
      mwFresh(req(auth, IP), h.res, h.next);
      codes.push(h.statusCode);
    }
    expect(codes).toEqual([200, 200]);
  });

  it('a non-string / array authorization header is handled without throwing', () => {
    expect(() => callerKey(['Bearer one', 'Bearer two'], IP)).not.toThrow();
    expect(callerKey([], null)).toBe('anon');
    expect(callerKey(null, '   ')).toBe('anon');
    expect(callerKey(undefined, '10.0.0.9')).toBe('peer:10.0.0.9');
  });
});