/**
 * SELF-HOSTED ARTIFACT POSTURE (L2/R1, todo 3c01f38c) — the Self-Hosted image
 * must not SHIP production Digby artifacts.
 *
 * HISTORY — READ THIS BEFORE "SIMPLIFYING" THE TEST
 *   The first revision of this test asserted Dockerfile TEXT (that a
 *   `DIGBY_INSTANCE`-conditional `RUN` existed, that it named each artifact, and
 *   that it sat before `FROM … AS production`). It was green, and the shipped
 *   image still carried every artifact. Independent review caught it.
 *
 *   The real leak was a SECOND copy nobody looked at. `lib/site/og.tsx` does
 *   `readFileSync(process.cwd(), 'public', <logo>)` — a dynamic read Next's
 *   output-file tracer cannot resolve, so it conservatively copied the whole
 *   `public/` tree into `.next/standalone/**\/public`. The runtime stage's FIRST
 *   copy is `COPY --from=build /app/.next/standalone ./`, and Docker COPY MERGES
 *   directories, so a later `COPY …/app/public` could not remove a file the
 *   traced copy had already placed there. Pruning only `public/` was cosmetic.
 *
 *   So this file does the thing that would have caught it: it EXTRACTS the real
 *   prune block out of frontend/Dockerfile and EXECUTES it (sh, in a scratch
 *   dir) against a tree that reproduces the real build-stage layout — `public/`
 *   AND `.next/standalone/**\/public` — then asserts on the resulting
 *   FILESYSTEM. A regression that drops either location, or the conditional,
 *   fails here.
 *
 * WHAT IS ASSERTED
 *   1. Behaviour: after the prune runs as a self-host build, every artifact
 *      present in THIS tree is gone from BOTH locations; unrelated public files
 *      survive.
 *   2. Behaviour: as a Cloud / plain build (unset or 'prod'), NOTHING is
 *      removed — the hosted image is unchanged.
 *   3. Config: next.config.ts excludes `./public/**` from the trace, so the
 *      wasted (and dangerous) second copy is never produced in the first place.
 *   4. Self-Hosted passes DIGBY_INSTANCE as a BUILD arg, so `isSelfHostedBuild()`
 *      is true at build time — without this the conditional above is dead and
 *      every artifact ships. This is the seam that makes the prune real.
 *
 * WHAT THIS TREE DOES **NOT** CONTAIN (and the test therefore does not assert)
 *   The signed desktop apps (`Digby.dmg`, `Digby-Setup.exe`, `DigbyAgent.pkg`)
 *   are absent from this repository — only the two update feeds are prunable here
 *   (the MIT Mac agent tarball survives in both frontend/Dockerfile and
 *   docker/images/lite/Dockerfile). Both prune blocks still NAME all five Cloud-only artifacts (so a
 *   Cloud tree that does carry them behaves identically), and the behavioural
 *   test drives whichever are actually on disk rather than assuming six.
 *   `docker-compose.app.yml` (the hosted compose) is likewise not in this tree,
 *   so the "Cloud sets no DIGBY_INSTANCE" assertion is scoped to the composes
 *   that DO exist here.
 *
 * NOT a proof of Docker layer semantics: `docker` is unavailable in CI. The
 * COPY-merge reasoning above is why the prune covers both paths; the test
 * enforces that it keeps covering both.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const FRONTEND_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(FRONTEND_ROOT, '..');

const read = (p: string) => readFileSync(p, 'utf8');
const readRepo = (p: string) => readFileSync(path.join(REPO_ROOT, p), 'utf8');

const DOCKERFILE = read(path.join(FRONTEND_ROOT, 'Dockerfile'));

/** Every Digby Cloud-only production artifact removed on a self-host.
 *  `digby-imessage-agent.tar.gz` is intentionally NOT here — it is a pure MIT
 *  source tarball built from `agents/macos/` that self-hosted installs serve
 *  from their own origin for Connect Device (iMessage / Browser / Computer Use). */
const CLOUD_ONLY_ARTIFACTS = [
  'Digby.dmg',
  'Digby-Setup.exe',
  'DigbyAgent.pkg',
  'desktop-latest.json',
  'windows-latest.json',
] as const;

/** Only the artifacts this repository actually tracks (see the header note). */
const ARTIFACTS_IN_THIS_TREE = CLOUD_ONLY_ARTIFACTS.filter((f) =>
  existsSync(path.join(FRONTEND_ROOT, 'public', f)),
);

/** Public files that must SURVIVE the prune (the site and self-host Connect Device need them). */
const SURVIVORS = [
  'manifest.json',
  'favicon-32x32.png',
  'install-digby-agent.sh',
  'digby-imessage-agent.tar.gz',
] as const;

/**
 * Pull the prune's shell body out of the Dockerfile: the `RUN if [ … DIGBY_
 * INSTANCE … ]` block, minus the `RUN ` prefix. Throws (failing the suite) if
 * the block is gone, so deleting the prune cannot silently pass.
 */
function pruneScript(): string {
  const m = DOCKERFILE.match(/RUN (if \[ -n "\$\{DIGBY_INSTANCE[^]*?\n    fi\n)/);
  if (!m) throw new Error('frontend/Dockerfile has no DIGBY_INSTANCE-conditional prune RUN block');
  return m[1];
}

/** Reproduce the build-stage layout: the source tree AND the traced standalone copy. */
function scaffold(dir: string): void {
  const trees = [
    'public',
    '.next/standalone/frontend/public', // what the tracer actually produced here
    '.next/standalone/public', // defensive: a non-nested tracing root
  ];
  for (const tree of trees) {
    mkdirSync(path.join(dir, tree), { recursive: true });
    for (const f of [...ARTIFACTS_IN_THIS_TREE, ...SURVIVORS]) {
      writeFileSync(path.join(dir, tree, f), 'artifact-bytes');
    }
  }
}

/** Run the real prune block in `dir` under the given instance kind. */
function runPrune(dir: string, instance: string | undefined): void {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.DIGBY_INSTANCE;
  if (instance !== undefined) env.DIGBY_INSTANCE = instance;
  execFileSync('sh', ['-c', pruneScript()], { cwd: dir, env, stdio: 'pipe' });
}

const survivors = (dir: string, tree: string) =>
  SURVIVORS.filter((f) => existsSync(path.join(dir, tree, f)));
const artifacts = (dir: string, tree: string) =>
  ARTIFACTS_IN_THIS_TREE.filter((f) => existsSync(path.join(dir, tree, f)));

describe('Self-Hosted image prunes production artifacts from BOTH copies (L2/R1)', () => {
  const dirs: string[] = [];
  const scratch = () => {
    const d = mkdtempSync(path.join(tmpdir(), 'selfhost-prune-'));
    dirs.push(d);
    return d;
  };
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('the tree really does track at least one prunable artifact (guards a vacuous suite)', () => {
    // If this repo ever stops tracking them entirely, the behavioural test
    // below would pass for the wrong reason. Fail loudly instead.
    expect(ARTIFACTS_IN_THIS_TREE.length).toBeGreaterThan(0);
  });

  it('prunes every tracked artifact from public/ AND the standalone copies', () => {
    const dir = scratch();
    scaffold(dir);
    runPrune(dir, 'selfhost');
    // No artifact may survive ANYWHERE — including a path a future edit forgets.
    for (const tree of ['public', '.next/standalone/frontend/public', '.next/standalone/public']) {
      expect(artifacts(dir, tree), `artifacts survived in ${tree}`).toEqual([]);
    }
    // The tree the runtime stage copies EXPLICITLY must keep the files the site
    // actually serves. (The traced standalone copies are removed wholesale by
    // `rm -rf .next/standalone/*/public` — deliberate: the runtime stage takes
    // public/ from the explicit `COPY --from=build /app/public` instead.)
    expect(survivors(dir, 'public')).toEqual([...SURVIVORS]);
  });

  it('leaves the build completely untouched on Cloud (unset)', () => {
    const dir = scratch();
    scaffold(dir);
    runPrune(dir, undefined);
    for (const tree of ['public', '.next/standalone/frontend/public', '.next/standalone/public']) {
      expect(artifacts(dir, tree).length).toBe(ARTIFACTS_IN_THIS_TREE.length);
      expect(survivors(dir, tree).length).toBe(SURVIVORS.length);
    }
  });

  it("leaves the build untouched when DIGBY_INSTANCE='prod'", () => {
    const dir = scratch();
    scaffold(dir);
    runPrune(dir, 'prod');
    expect(artifacts(dir, 'public').length).toBe(ARTIFACTS_IN_THIS_TREE.length);
  });

  it('the prune covers the standalone path at all (guards a cosmetic-only future edit)', () => {
    // If someone "simplifies" the block back to `public/` only, this fails with a
    // message naming the real leak rather than a bare file listing.
    expect(pruneScript()).toMatch(/\.next\/standalone/);
  });

  it('docker/images/lite/Dockerfile prunes all 5 Cloud-only artifacts and preserves digby-imessage-agent.tar.gz', () => {
    const liteDockerfile = readRepo('docker/images/lite/Dockerfile');
    const rmMatch = liteDockerfile.match(/^[ \t]*(rm -f public\/Digby\.dmg[^\n]*)/m);
    const standaloneMatch = liteDockerfile.match(/^[ \t]*(rm -rf \.next\/standalone\/public[^\n]*)/m);
    expect(rmMatch, 'lite Dockerfile missing Cloud-only artifact rm -f line').not.toBeNull();
    expect(standaloneMatch, 'lite Dockerfile missing .next/standalone public cleanup').not.toBeNull();
    const liteScript = `${rmMatch![1].replace(/;\s*\\\s*$/, '')}; ${standaloneMatch![1].replace(/;\s*\\\s*$/, '')}`;
    for (const artifact of CLOUD_ONLY_ARTIFACTS) {
      expect(liteScript, `lite Dockerfile does not prune ${artifact}`).toContain(artifact);
    }
    expect(liteScript, 'lite Dockerfile must preserve digby-imessage-agent.tar.gz').not.toContain(
      'digby-imessage-agent.tar.gz',
    );
    const dir = scratch();
    scaffold(dir);
    execFileSync('sh', ['-c', liteScript], { cwd: dir, stdio: 'pipe' });
    for (const tree of ['public', '.next/standalone/frontend/public', '.next/standalone/public']) {
      expect(artifacts(dir, tree), `lite artifacts survived in ${tree}`).toEqual([]);
    }
    expect(survivors(dir, 'public')).toEqual([...SURVIVORS]);
  });

  it('names every Cloud-only artifact for pruning and preserves digby-imessage-agent.tar.gz', () => {
    const script = pruneScript();
    for (const artifact of CLOUD_ONLY_ARTIFACTS) {
      expect(script, `${artifact} is not pruned`).toContain(artifact);
    }
    expect(script, 'digby-imessage-agent.tar.gz must survive self-host builds').not.toContain(
      'digby-imessage-agent.tar.gz',
    );
  });

  it('next.config.ts excludes public/** from the output-file trace', () => {
    const config = read(path.join(FRONTEND_ROOT, 'next.config.ts'));
    expect(config).toMatch(/['"]\.\/public\/\*\*['"]/);
  });

  it('Self-Hosted passes DIGBY_INSTANCE as a BUILD arg, so the prune is live', () => {
    // The conditional above is only real if the value reaches the BUILD. A
    // runtime-only `environment:` entry would leave the build a Cloud build.
    for (const compose of [
      'docker-compose.selfhost.yml',
      'docker-compose.selfhost.published.yml',
      'docker-compose.airgap.yml',
    ]) {
      const text = readRepo(compose);
      const frontend = text.slice(text.indexOf('\n  frontend:'));
      expect(frontend, `${compose} frontend block missing`).not.toBe('');
      expect(frontend, `${compose} never passes DIGBY_INSTANCE=selfhost`).toMatch(
        /^\s*-\s*DIGBY_INSTANCE=selfhost\s*$/m,
      );
    }
  });
});