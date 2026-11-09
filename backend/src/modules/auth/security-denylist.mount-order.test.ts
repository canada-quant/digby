/**
 * Denylist MOUNT ORDER — the invariant that makes the ban real
 * (goal 6c5459d9, todos 055b00d4 + 44de011d, 2026-11-09).
 *
 * WHY THIS FILE EXISTS. A denylist middleware is only as strong as its position
 * in the Express stack, and NO test asserted that position. The merged suites
 * call the two guards as plain functions, which is the right way to test their
 * DECISIONS — but it passes just as well when `app.ts` mounts them in the wrong
 * place, or not at all. That is the failure this file exists to catch:
 *
 *  • If `denylistIpGuard` is mounted AFTER the open routers, an ip/cidr ban
 *    stops covering the traffic it exists for — precisely the unauthenticated
 *    attacker hitting /api/auth/login or spraying guest sessions. The guard's
 *    own unit tests would stay green the whole time.
 *  • If `denylistIdentityGuard` is mounted BEFORE `authenticate`, `req.user` is
 *    not populated yet, so it sees no subject and every account/email ban
 *    silently does nothing.
 *  • If a NEW open router is added ABOVE the ip guard, that router becomes a
 *    ban bypass without anyone touching the denylist code.
 *
 * These are SOURCE-ORDER assertions on purpose. The property is "appears at
 * position N relative to the guard", which is a fact about the file's
 * composition, not a runtime behaviour any single unit call can observe.
 * A behavioural equivalent would need to boot the whole app with a real
 * database and an authenticated request — far heavier, and it would not tell a
 * reviewer which line to move. Same shape as the repo's existing f92–f102 pins.
 */

const fs = require('fs');
const path = require('path');

export {}; // module scope (sibling pin tests declare top-level fs/path the same way)

function repoRoot(start: string): string {
  let d = start;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(d, 'backend/src/app.ts'))) return d;
    d = path.dirname(d);
  }
  throw new Error('backend/src/app.ts not found walking up from ' + start);
}

const appSrc: string = fs.readFileSync(path.join(repoRoot(__dirname), 'backend/src/app.ts'), 'utf8');

/** Index of a mount, or -1. Fails loudly rather than silently passing on a rename. */
function at(needle: string): number {
  const i = appSrc.indexOf(needle);
  if (i === -1) throw new Error(`app.ts no longer contains ${JSON.stringify(needle)} — update this pin deliberately`);
  return i;
}

describe('app.ts — the denylist guards are mounted, and in the only order that works', () => {
  it('imports BOTH guards from the denylist middleware', () => {
    expect(appSrc).toMatch(/import\s*\{[^}]*denylistIpGuard[^}]*denylistIdentityGuard[^}]*\}\s*from\s*'\.\/middleware\/security-denylist'/);
  });

  it('mounts denylistIpGuard on the BARE /api root (it is not merely imported)', () => {
    // 2026-11-09 COVERAGE DEFECT this pin now forbids: the guard used to be
    // mounted via `mountApi(app, '', denylistIpGuard)`, which expands to
    // /api/crossmodel + /api/digby ONLY. Every router mounted directly under
    // /api (`/api/auth/*`, `/api/users`, `/api/dashboard`, `/api/ai-chats`)
    // therefore had NO ip-ban coverage — proven live in production, where a
    // banned 203.0.113.7 got 403 on /api/crossmodel/models but still got 400 on
    // /api/auth/login. Goal requirement 4 names signup and login explicitly.
    expect(at("app.use('/api', denylistIpGuard)")).toBeGreaterThan(-1);
    // …and it must NOT be mounted through mountApi again (prefix-scoped).
    expect(appSrc).not.toContain("mountApi(app, '', denylistIpGuard)");
  });

  it('mounts denylistIdentityGuard (it is not merely imported)', () => {
    expect(at("mountApi(app, '', denylistIdentityGuard)")).toBeGreaterThan(-1);
  });

  it('the IP guard runs BEFORE the open routers — an unauthenticated flood is the target', () => {
    // Anchor on the MOUNT, not the bare name: the identifier also appears in
    // the import block at the top of the file, and `indexOf(name)` would read
    // that import as "mounted above the guard". (It did — first draft of this
    // file failed on exactly that.)
    const ipGuard = at("app.use('/api', denylistIpGuard)");
    const openRoutes = at("mountApi(app, '', crossmodelOpenRoutes)");
    expect(ipGuard).toBeLessThan(openRoutes);
  });

  it('the IP guard runs BEFORE /api/auth — login and register are the whole point', () => {
    // THE REGRESSION PIN for the 2026-11-09 hole: /api/auth is mounted with a
    // raw app.use (it is not a crossmodel-prefix router), so only a bare-/api
    // mount of the guard can cover it. If someone moves the guard below this
    // line, or back onto mountApi, login becomes an un-bannable surface again.
    const ipGuard = at("app.use('/api', denylistIpGuard)");
    const authRouter = at("app.use('/api/auth', authRoutes)");
    expect(ipGuard).toBeLessThan(authRouter);
    // Same for the other routers that live directly under /api rather than
    // under the rename prefix — each one was uncovered by the old mount.
    for (const rawMount of ["app.use('/api/users', usersRoutes)", "app.use('/api/dashboard', dashboardRoutes)"]) {
      expect({ mount: rawMount, belowGuard: at(rawMount) > ipGuard }).toEqual({ mount: rawMount, belowGuard: true });
    }
  });

  it('the IP guard runs BEFORE the single authenticate guard', () => {
    // Bans must answer before any identity work: an unbanned request pays no
    // extra cost, and a banned IP is refused without reading a token.
    expect(at("app.use('/api', denylistIpGuard)")).toBeLessThan(at('mountApi(app, \'\', authenticate)'));
  });

  it('the IDENTITY guard runs AFTER authenticate — before it, req.user is empty', () => {
    const auth = at("mountApi(app, '', authenticate)");
    const identityGuard = at("mountApi(app, '', denylistIdentityGuard)");
    expect(identityGuard).toBeGreaterThan(auth);
  });

  it('the IDENTITY guard runs BEFORE the authed crossmodel router', () => {
    // Otherwise an account/email ban would be enforced only after the account's
    // own traffic had already reached the product surface.
    expect(at("mountApi(app, '', denylistIdentityGuard)")).toBeLessThan(at("mountApi(app, '', crossmodelRoutes)"));
  });

  it('the two guards run in the documented order (IP first, then identity)', () => {
    expect(at("app.use('/api', denylistIpGuard)")).toBeLessThan(at("mountApi(app, '', denylistIdentityGuard)"));
  });
});

describe('app.ts — the ip guard is mounted on the BARE /api root, not a prefix', () => {
  it('mounts at the bare API root, so EVERY /api route is covered', () => {
    // THIS ASSERTION IS THE 2026-11-09 REGRESSION. It used to read
    // `expect(appSrc).toContain("mountApi(app, '', denylistIpGuard)")` under the
    // heading "mounts at the bare API root" — but `mountApi` is NOT the bare API
    // root: it expands to /api/crossmodel and /api/digby only (api-prefixes.ts).
    // So the pin asserted the exact opposite of its own name and passed while
    // /api/auth/login, /api/users, /api/dashboard and /api/ai-chats had no
    // ip-ban coverage at all. Verified live in production: a banned 203.0.113.7
    // got 403 on /api/crossmodel/models but still got 400 on /api/auth/login.
    // The guard must be on `app.use('/api', …)`, which the raw auth/users
    // routers also sit under.
    expect(appSrc).toContain("app.use('/api', denylistIpGuard)");
    // It must NOT be re-mounted through mountApi (prefix-scoped, and a second
    // mount would double the lookup on the prefixes it did cover).
    expect(appSrc).not.toContain("mountApi(app, '', denylistIpGuard)");
    expect(appSrc).not.toMatch(/mountApi\(app,\s*'\/crossmodel',\s*denylistIpGuard\)/);
    expect(appSrc).not.toMatch(/mountApi\(app,\s*'\/auth',\s*denylistIpGuard\)/);
  });
});

describe('app.ts — no open router is mounted above the ip guard', () => {
  it('every OPEN-section mount appears below the ip guard', () => {
    const ipGuard = at("app.use('/api', denylistIpGuard)");
    // The open routers documented in the mount-order contract. Each is a
    // potential ban bypass if it is ever hoisted above the guard.
    for (const openRouter of [
      'crossmodelOpenRoutes',
      'orgSsoOpenRoutes',
      'brandingPackPublicRoutes',
      'instancesOpenRoutes',
    ]) {
      // Anchor on the MOUNT (`mountApi(app, …)`) — each identifier also appears
      // in the import block, and matching the bare name would test the import.
      const i = at(`mountApi(app, '', ${openRouter})`);
      expect({ router: openRouter, belowGuard: i > ipGuard }).toEqual({ router: openRouter, belowGuard: true });
    }
  });
});

describe('the guards themselves — internal paths are exempt by construction', () => {
  it('the ip guard consults isInternalPath before deriving any subject', () => {
    const src = fs.readFileSync(path.join(repoRoot(__dirname), 'backend/src/middleware/security-denylist.ts'), 'utf8');
    const guardStart = src.indexOf('export const denylistIpGuard');
    expect(guardStart).toBeGreaterThan(-1);
    const guardBody = src.slice(guardStart);
    const internalCheck = guardBody.indexOf('isInternalPath(');
    const derive = guardBody.indexOf('peelClientIp(');
    // Health/metrics must be short-circuited BEFORE an address is derived, so a
    // bad ban can never make the box stop answering the ALB.
    expect(internalCheck).toBeGreaterThan(-1);
    expect(derive).toBeGreaterThan(-1);
    expect(internalCheck).toBeLessThan(derive);
  });

  it('the identity guard does NOT re-check the ip (the ip guard already ran)', () => {
    const src = fs.readFileSync(path.join(repoRoot(__dirname), 'backend/src/middleware/security-denylist.ts'), 'utf8');
    const guardStart = src.indexOf('export const denylistIdentityGuard');
    expect(guardStart).toBeGreaterThan(-1);
    const guardBody = src.slice(guardStart);
    expect(guardBody).not.toContain('peelClientIp');
    expect(guardBody).not.toContain('isDenied({ ip');
  });
});