/**
 * render-airgap-compose.test.ts — pins the air-gap compose generator
 * (Enterprise Phase 3, todo e1578987).
 *
 * WHAT IS BEING PINNED, AND WHY IT IS A SECURITY-SHAPED TEST
 *   The generator's whole job is to make an install that CANNOT reach a
 *   registry, and that a `docker load` can actually satisfy. So the legs are
 *   about REFUSAL and LOADABILITY, not arithmetic:
 *
 *     A1 every image: in the rendered output is tag-addressed (loadable)
 *     A2 every service with an image also carries `pull_policy: never`
 *     A3 a v1 digest-ref STRING lock entry is refused — that is the form that
 *        produced an UNTAGGED load (gate run 42405267592) and it must never
 *        render again
 *     A3b a `:latest` tag is refused (a bundle is a pinned release)
 *     A4 a service with no lock entry is refused (an incomplete bundle)
 *     A5 a lock entry naming a service the compose lacks is refused (a stale
 *        entry means the bundle carries an image nothing runs)
 *     A6 backend/relay/worker are keyed SEPARATELY — the same image under three
 *        services must not collapse into one entry
 *     A7 the committed docker-compose.airgap.yml matches a fresh render
 *     A8 the committed lock is v2 and covers every image service
 *     A9 the DIGEST survives as a comment beside each image — integrity is not
 *        silently dropped when the runnable reference became a tag
 *
 * HOW IT RUNS THE GENERATOR
 *   The generator is ESM (.mjs) and jest does not transform it, so importing it
 *   throws "Cannot use import statement outside a module". The sibling suite
 *   (backend/scripts/selfhost/render-published-compose.test.ts) solves the same
 *   problem by shelling out; this one uses the generator's `--print` mode with a
 *   FIXTURE source + FIXTURE lock, so every refusal leg asserts an exit code and
 *   never touches the committed file.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// __dirname = <repo>/backend/scripts/airgap -> three up is the repo root.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const GENERATOR = path.join(REPO_ROOT, 'scripts', 'airgap', 'render-airgap-compose.mjs');
const SOURCE = path.join(REPO_ROOT, 'docker-compose.selfhost.published.yml');
const TARGET = path.join(REPO_ROOT, 'docker-compose.airgap.yml');
const LOCK = path.join(REPO_ROOT, 'deploy', 'airgap', 'images.lock.json');

const read = (p: string) => readFileSync(p, 'utf8');
const HEX = (c: string) => c.repeat(64);
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
// A loadable reference: repository:tag, with no digest suffix.
const TAG_ADDRESSED_RE = /^\s+image:\s*\S+:[A-Za-z0-9_][A-Za-z0-9._-]{0,127}\s*$/;

const FIXTURE_COMPOSE = `services:
  backend:
    image: ghcr.io/o/x-backend:1.0.3
    ports:
      - "1:1"
  relay:
    image: ghcr.io/o/x-backend:1.0.3
  external:
    image: caddy:2-alpine
volumes:
  v: {}
`;

let tmp: string;
beforeAll(() => { tmp = mkdtempSync(path.join(tmpdir(), 'airgap-compose-')); });
afterAll(() => { if (tmp) rmSync(tmp, { recursive: true, force: true }); });

/** Run the generator against a fixture; return { rc, stdout, stderr }. */
function run(lock: object, compose = FIXTURE_COMPOSE) {
  const cfile = path.join(tmp, `c-${Math.random().toString(36).slice(2)}.yml`);
  const lfile = path.join(tmp, `l-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(cfile, compose);
  writeFileSync(lfile, JSON.stringify(lock));
  try {
    const stdout = execFileSync('node', [GENERATOR, '--print', '--lock', lfile], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, AIRGAP_SOURCE: cfile },
    });
    return { rc: 0, stdout, stderr: '' };
  } catch (err: any) {
    return { rc: err.status ?? 1, stdout: err.stdout ?? '', stderr: String(err.stderr ?? '') };
  }
}

const GOOD_LOCK = {
  backend: { repository: 'ghcr.io/o/x-backend', tag: '1.0.3', digest: `sha256:${HEX('a')}` },
  relay: { repository: 'ghcr.io/o/x-backend', tag: '1.0.3', digest: `sha256:${HEX('a')}` },
  external: { repository: 'caddy', tag: '2-alpine', digest: `sha256:${HEX('b')}` },
};

describe('render-airgap-compose — the air gap is enforced, not hoped for', () => {
  it('A1/A2 every image is tag-addressed AND pull_policy: never', () => {
    const { rc, stdout } = run(GOOD_LOCK);
    expect(rc).toBe(0);
    const imgs = stdout.split('\n').filter((l) => /^\s+image:/.test(l));
    expect(imgs).toHaveLength(3);
    for (const line of imgs) expect(line).toMatch(TAG_ADDRESSED_RE);
    // The regression that cost gate run 42405267592: a digest-ref image line.
    for (const line of imgs) expect(line).not.toContain('@sha256');
    const never = stdout.split('\n').filter((l) => /^\s+pull_policy: never$/.test(l));
    expect(never).toHaveLength(imgs.length);
    // No floating tag survived anywhere.
    expect(stdout).not.toMatch(/image:\s*\S+:latest\s*$/m);
  });

  it('A3 a v1 digest-ref STRING lock entry is refused', () => {
    // This exact form is what made the bundle unloadable: it renders
    // `repo@sha256:…`, which docker load can never satisfy.
    const { rc, stderr } = run({
      ...GOOD_LOCK,
      relay: `ghcr.io/o/x-backend@sha256:${HEX('a')}`,
    });
    expect(rc).toBe(2);
    expect(stderr).toContain('v1 digest-ref string');
  });

  it('A3b a :latest tag is refused', () => {
    const { rc, stderr } = run({
      ...GOOD_LOCK,
      external: { repository: 'caddy', tag: 'latest', digest: `sha256:${HEX('b')}` },
    });
    expect(rc).toBe(2);
    expect(stderr).toContain('latest');
  });

  it('A4 a service with no lock entry is refused', () => {
    const { rc, stderr } = run({ backend: GOOD_LOCK.backend, external: GOOD_LOCK.external });
    expect(rc).toBe(2);
    expect(stderr).toContain('no lock entry for service');
    expect(stderr).toContain('relay');
  });

  it('A5 a lock entry for a service the compose lacks is refused', () => {
    const { rc, stderr } = run({
      ...GOOD_LOCK,
      ghost: { repository: 'ghcr.io/o/ghost', tag: '1.0.0', digest: `sha256:${HEX('c')}` },
    });
    expect(rc).toBe(2);
    expect(stderr).toContain('no image: in the compose');
    expect(stderr).toContain('ghost');
  });

  it('A6 shared-image services are keyed separately and both render', () => {
    // backend and relay are ONE repo+tag but TWO services. An image-string
    // keyed map could not have expressed this; keying by service must.
    const { rc, stdout } = run(GOOD_LOCK);
    expect(rc).toBe(0);
    const backendRefs = (stdout.match(/x-backend:1\.0\.3/g) ?? []).length;
    expect(backendRefs).toBe(2);
  });

  it('A7 the committed air-gap compose matches a fresh render (no drift)', () => {
    expect(existsSync(TARGET)).toBe(true);
    const out = execFileSync('node', [GENERATOR, '--check'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(out).toContain('no drift');
  });

  it('A8 the committed lock is v2 and covers every image service', () => {
    expect(existsSync(LOCK)).toBe(true);
    const raw = JSON.parse(read(LOCK));
    expect(raw.schemaVersion).toBe(2);
    const images: Record<string, any> = raw.images ?? raw;
    const entries = Object.entries(images);
    expect(entries.length).toBeGreaterThan(10);

    // Every entry is a v2 OBJECT carrying a bare repo, a pinned tag, a digest.
    const offenders: string[] = [];
    for (const [k, v] of entries) {
      if (typeof v === 'string') { offenders.push(`${k}: v1 string`); continue; }
      if (!v.repository || v.repository.includes('@') || v.repository.includes(':')) {
        offenders.push(`${k}: repository not bare`);
      }
      if (!v.tag || v.tag === 'latest') offenders.push(`${k}: bad tag ${v.tag}`);
      if (!DIGEST_RE.test(v.digest ?? '')) offenders.push(`${k}: bad digest`);
    }
    expect(offenders).toEqual([]);

    // backend/relay/worker are three DISTINCT keys even though they share a ref.
    for (const k of ['backend', 'relay', 'worker']) expect(images[k]).toBeDefined();
    expect(images.backend.digest).toBe(images.relay.digest);
    expect(images.backend.digest).toBe(images.worker.digest);

    // migrate needs the -build image (the production stage has no prisma CLI).
    expect(images.migrate.tag).toContain('-build');

    // The source's image services and the lock's keys must be the same set.
    const src = read(SOURCE);
    const svcWithImage = [...src.matchAll(/^ {2}([a-z][a-z0-9_-]*):\s*$[\s\S]*?^ {4}image:/gm)].map((m) => m[1]);
    expect(svcWithImage.length).toBeGreaterThan(0);
    const unlocked = svcWithImage.filter((s) => !images[s]);
    expect(unlocked).toEqual([]);
  });

  it('A9 the recorded digest survives beside each rendered image', () => {
    const { rc, stdout } = run(GOOD_LOCK);
    expect(rc).toBe(0);
    // Integrity is not dropped just because the runnable ref is a tag: every
    // image line is preceded by the digest comment it was resolved from.
    const digestComments = stdout.split('\n').filter((l) => /^\s+# digest: \S+@sha256:[0-9a-f]{64}$/.test(l));
    const imgs = stdout.split('\n').filter((l) => /^\s+image:/.test(l));
    expect(digestComments).toHaveLength(imgs.length);
    expect(stdout).toContain(`@sha256:${HEX('a')}`);
  });
});