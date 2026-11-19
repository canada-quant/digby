/**
 * compose-envfile-key-parity.test.ts — every SELFHOST_* key the APPLICATION reads
 * from the environment must actually be forwarded into a container.
 *
 * THE DEFECT THIS EXISTS TO KILL (independent review 2026-11-11, PR #15 F1)
 *   The security fix that made first-admin promotion fail-closed introduced an
 *   explicit opt-in, SELFHOST_ADMIN_FIRST_SIGNUP, documented in
 *   selfhost.env.example, docs/SELF_HOST.md, SECURITY.md and the air-gap
 *   installer. The compose files are EXPLICIT ALLOWLISTS with no `env_file:`
 *   (each says so in its own comment), and the key was added to NONE of them:
 *
 *     $ grep -c SELFHOST_ADMIN_FIRST_SIGNUP docker-compose.selfhost*.yml \
 *         docker-compose.airgap.yml
 *     0
 *     0
 *     0
 *
 *   `backend/Dockerfile` never COPYs `.env` and the backend container mounts no
 *   `.env`, so dotenv reads a path that does not exist. An operator who followed
 *   the docs got mode `off` anyway — the escape hatch shipped as dead code, and
 *   the setup checklist row reported `missing: [SELFHOST_ADMIN_EMAIL]` while the
 *   flag sat set in `.env`.
 *
 *   The existing compose-envfile.test.ts covers `--env-file` (interpolation),
 *   which is a DIFFERENT failure: a key can interpolate perfectly and still
 *   never be placed in the container. That is why this file parses the
 *   allowlist itself.
 *
 * WHY THE KEY LIST IS EXPLICIT — and not "every SELFHOST_* in the env example":
 *   SELFHOST_BIND_ADDR and SELFHOST_PORT are COMPOSE-level, consumed by the
 *   caddy `ports:` mapping (`"${SELFHOST_BIND_ADDR:-0.0.0.0}:${SELFHOST_PORT:-8080}:8080"`).
 *   They are deliberately absent from every container's `environment:`, and
 *   forwarding them would be meaningless. Only keys the backend actually reads
 *   via `process.env` belong in the container allowlist; `EXPECTED_FORWARDED`
 *   below is that list, and E2 keeps it honest against the source tree.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

const REPO_ROOT = join(__dirname, '..', '..', '..');

const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf8');

/**
 * Compose-level knobs: they shape the compose model (published ports), never a
 * container's environment. Listed so the exclusion is a decision on the record
 * rather than an omission.
 */
const COMPOSE_ONLY = ['SELFHOST_BIND_ADDR', 'SELFHOST_PORT'] as const;

/**
 * The SELFHOST_* keys the backend reads through `process.env` and therefore
 * needs INSIDE the container. E2 re-derives this from the source tree so the
 * list cannot silently drift from the code.
 */
const EXPECTED_FORWARDED = [
  'SELFHOST_ADMIN_EMAIL',
  'SELFHOST_ADMIN_FIRST_SIGNUP',
  'SELFHOST_PUBLIC_URL',
] as const;

/** Keys the operator is instructed to write into `.env`, from the example file. */
function envExampleKeys(): string[] {
  return read('selfhost.env.example')
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .map((line) => /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1])
    .filter((k): k is string => Boolean(k) && k.startsWith('SELFHOST_'))
    .sort();
}

/**
 * Keys the compose file forwards into a container, from `KEY=${KEY:-…}` /
 * `KEY=${KEY}` allowlist entries.
 */
function composeForwardedKeys(rel: string): string[] {
  const keys = new Set<string>();
  for (const m of read(rel).matchAll(/^\s*-\s*([A-Z][A-Z0-9_]*)=\$\{\1(?::-)?[^}]*\}/gm)) {
    keys.add(m[1]);
  }
  return [...keys].sort();
}

const COMPOSES = [
  'docker-compose.selfhost.yml',
  'docker-compose.selfhost.published.yml',
  'docker-compose.airgap.yml',
];

describe('every app-consumed SELFHOST_* key reaches a container', () => {
  it('E1 — the env example declares the keys this suite is about (not vacuous)', () => {
    const keys = envExampleKeys();
    for (const expected of EXPECTED_FORWARDED) {
      expect(keys).toContain(expected);
    }
  });

  /**
   * E2 — derive the list from the CODE. Anything the backend reads via
   * `process.env.SELFHOST_*` must be in EXPECTED_FORWARDED, so adding a new
   * self-host env knob fails here until it is forwarded AND registered.
   */
  it('E2 — EXPECTED_FORWARDED covers every SELFHOST_* key the backend reads', () => {
    const sources = [
      'backend/src/modules/crossmodel/platform/instance-setup.ts',
      'backend/src/modules/crossmodel/fleet/deploy-health.ts',
    ];
    const readByApp = new Set<string>();
    for (const rel of sources) {
      const src = read(rel);
      // Direct reads: `env.SELFHOST_X` and `process.env.SELFHOST_X`.
      for (const m of src.matchAll(/env\.(SELFHOST_[A-Z0-9_]+)|process\.env\.(SELFHOST_[A-Z0-9_]+)/g)) {
        readByApp.add(m[1] ?? m[2]);
      }
      // Indirect reads: `env[CONST]` where CONST is a string literal holding the
      // key name (the opt-in is read this way so the name exists in one place).
      for (const m of src.matchAll(/const\s+([A-Z0-9_]+)\s*=\s*'(SELFHOST_[A-Z0-9_]+)'/g)) {
        const [, constName, keyName] = m;
        if (new RegExp(`env\\[${constName}\\]`).test(src)) readByApp.add(keyName);
      }
    }
    // Sanity: the extraction found the keys we care about, including the one
    // that is read indirectly (this assertion is what caught the gap).
    expect(readByApp.has('SELFHOST_ADMIN_FIRST_SIGNUP')).toBe(true);
    expect(readByApp.has('SELFHOST_ADMIN_EMAIL')).toBe(true);
    const composeOnly = new Set<string>(COMPOSE_ONLY);
    const undeclared = [...readByApp]
      .filter((k) => !composeOnly.has(k))
      .filter((k) => !(EXPECTED_FORWARDED as readonly string[]).includes(k));
    expect(undeclared).toEqual([]);
  });

  it.each(COMPOSES)('E3 — %s forwards every app-consumed SELFHOST_* key', (compose) => {
    const forwarded = composeForwardedKeys(compose);
    const missing = EXPECTED_FORWARDED.filter((k) => !forwarded.includes(k));
    expect({ compose, missing }).toEqual({ compose, missing: [] });
  });

  /**
   * E4 — THE F1 PIN. The source compose and its two RENDERED children are one
   * contract: a key added only to the source is dropped on the published and
   * air-gap paths, which is exactly how F1 shipped. Asserted on all three.
   */
  it('E4 — the opt-in reaches all three deploy paths (the F1 regression)', () => {
    for (const compose of COMPOSES) {
      expect({ compose, has: composeForwardedKeys(compose).includes('SELFHOST_ADMIN_FIRST_SIGNUP') })
        .toEqual({ compose, has: true });
    }
  });

  /**
   * E5 — negative control: the detector is not vacuous. A key absent from the
   * allowlist must be reported missing, so E3 cannot pass by parsing nothing.
   */
  it('E5 — negative control: an unforwarded key IS reported missing', () => {
    const forwarded = composeForwardedKeys('docker-compose.selfhost.yml');
    expect(forwarded).toContain('SELFHOST_ADMIN_EMAIL');
    expect(forwarded).not.toContain('SELFHOST_NOT_A_REAL_KEY');
    // Compose-only knobs are genuinely absent from the allowlist — which is why
    // they are excluded by name above rather than assumed.
    expect(forwarded).not.toContain('SELFHOST_BIND_ADDR');
  });
});