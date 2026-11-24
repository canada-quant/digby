/**
 * Every bind-mount source the self-host compose file mounts, and the repo ships,
 * must be STAGED into the air-gap bundle beside the rendered compose file.
 *
 * WHY THIS TEST EXISTS
 *   build-bundle.sh step 4b refuses a bundle whose compose mounts a repo-shipped
 *   path that the bundle lacks (otherwise docker creates an empty directory and
 *   the operator's install breaks or silently loses the content). That refusal
 *   only runs inside the nightly air-gap gate, which pulls every image and takes
 *   minutes. ENG-9 (#99) added `./plugins:/app/plugins:ro` to backend and
 *   worker, and nothing staged `plugins/`, so the gate failed three nights
 *   running (runs 44688467510, 44875845939, 44993999831) before anyone read it.
 *
 *   This is the same invariant, checked statically on every PR: for each
 *   `- ./<path>:` volume source in docker-compose.selfhost.yml that exists in the
 *   repo, build-bundle.sh must copy "$ROOT/<path>" to "$STAGE/compose/<path>".
 *   Sources the repo does NOT ship (./branding, ./deploy-state) are
 *   operator-provided by design and are skipped, exactly as step 4b does.
 */

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const read = (p: string) => readFileSync(path.join(REPO_ROOT, p), 'utf8');

/** Relative volume sources, `- ./x:/y[:ro]`, as step 4b of build-bundle.sh parses them. */
function mountSources(composeText: string): string[] {
  const out = new Set<string>();
  for (const raw of composeText.split('\n')) {
    const m = raw.match(/^\s+-\s+(\.[^:\s]+):/);
    if (m) out.add(m[1].replace(/^\.\//, ''));
  }
  return [...out].sort();
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

describe('air-gap bundle stages every repo-shipped compose mount source', () => {
  const compose = read('docker-compose.selfhost.yml');
  const buildBundle = read('scripts/airgap/build-bundle.sh');
  const sources = mountSources(compose);
  const shipped = sources.filter((rel) => existsSync(path.join(REPO_ROOT, rel)));

  it('finds the mount sources it is meant to guard (the parser still matches the compose shape)', () => {
    expect(shipped).toEqual(expect.arrayContaining(['deploy/selfhost/Caddyfile', 'plugins']));
  });

  it.each(shipped)('build-bundle.sh copies %s into $STAGE/compose', (rel) => {
    const copy = new RegExp(`cp (?:-[A-Za-z]+ )?"\\$ROOT/${escape(rel)}/?" "\\$STAGE/compose/${escape(rel)}/?"`);
    expect(buildBundle).toMatch(copy);
  });

  it('operator-provided sources are not in the repo (so the bundle rightly leaves them out)', () => {
    const operatorProvided = sources.filter((rel) => !existsSync(path.join(REPO_ROOT, rel)));
    expect(operatorProvided).toEqual(expect.arrayContaining(['branding']));
  });
});
