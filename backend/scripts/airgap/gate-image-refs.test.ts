/**
 * gate-image-refs.test.ts — the air-gap gate must never address an image by a
 * BARE name, and must never build a runnable ref out of `RepoDigests`
 * (Enterprise Phase 3, todo e1578987).
 *
 * THE DEFECT THIS EXISTS TO KILL (gate run 42429773720, 2026-11-08T00:45:59Z)
 *   L3 passed for the first time (the documented SELFHOST_ADMIN_EMAIL path
 *   works), and the very next leg died on:
 *
 *     Error response from daemon: No such image: digby-backend:latest
 *
 *   The source line was:
 *
 *     REF=$(docker image inspect digby-backend --format '{{index .RepoDigests 0}}')
 *
 *   TWO independent faults on one line, both already proven on this lane:
 *
 *   1. `docker image inspect digby-backend` implies the tag `:latest`. No
 *      bundle ever loads `digby-backend:latest` — the refs are repo-qualified
 *      (`ghcr.io/canada-quant/digby-backend:1.0.3`). Docker answers with the
 *      literal string `No such image: digby-backend:latest`, which names the
 *      invented tag and sends you looking for a missing image that is present.
 *
 *   2. `{{index .RepoDigests 0}}` could not have worked even with the right
 *      name. This is the Option A finding itself: a `docker save` by TAG
 *      produces an archive with NO RepoTags, so a `docker load` restores an
 *      image whose `RepoDigests` is EMPTY — it is daemon-side registry
 *      metadata and not part of the archive format. Index [0] on an empty
 *      slice yields nothing, so the ref would have been blank.
 *
 *   The working shape is to ASK THE RUNNING CONTAINER what image it is:
 *   `.Config.Image` is the ref the container was created from, so it is
 *   correct by construction and needs no tag literal at all.
 *
 * WHY A STATIC TEST
 *   Each of these costs a ~20 minute gate run to discover, and the gate only
 *   ever reaches one new leg per run. This suite runs in ~1 second in the
 *   ordinary backend shard.
 *
 * LEGS
 *   G1 no bare image name in a `docker image inspect` / `docker run` position
 *   G2 no `.RepoDigests` used to DERIVE a runnable ref in the gate workflow
 *   G3 the positive shape exists (the gate gets its ref from .Config.Image),
 *      so G1/G2 cannot pass by the workflow having stopped doing this at all
 *   G4 NEGATIVE CONTROL: the detectors flag the historical bad lines and clear
 *      the fixed ones
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

// __dirname = <repo>/backend/scripts/airgap -> three up is the repo root.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const GATE_WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'airgap-gate.yml');

/** True when `name` is a bare tag-less, repo-less image reference. */
function isBareImageName(name: string): boolean {
  const n = name.replace(/^['"]|['"]$/g, '');
  if (!n) return false;
  // Anything variable-driven, digest-pinned, repo-qualified or tagged is fine:
  // the runner is expected to compute refs, not spell them.
  if (/[$({]/.test(n)) return false;
  if (n.includes('/')) return false; // repo-qualified (or a registry host)
  if (n.includes(':')) return false; // explicit tag (or registry port)
  if (n.includes('@')) return false; // digest-pinned
  return /^[a-z0-9][a-z0-9._-]*$/i.test(n);
}

/** `docker run` flags that consume the FOLLOWING token as their value. */
const RUN_FLAGS_WITH_VALUE = new Set([
  '--name',
  '--network',
  '--net',
  '-v',
  '--volume',
  '--entrypoint',
  '-e',
  '--env',
  '-p',
  '--publish',
  '-u',
  '--user',
  '-w',
  '--workdir',
  '--restart',
  '-m',
  '--memory',
  '--cpus',
  '--label',
  '-l',
  '--mount',
  '--platform',
  '--log-driver',
  '--health-cmd',
]);

/**
 * The image ref of a `docker run`, parsed POSITIONALLY: skip flags (and the
 * value of a flag that takes one), and the first remaining token is the image.
 * Everything after the image is the command, which is never an image.
 *
 * A naive "any bare token" scan is wrong and self-defeating: it reads
 * `--name airgap-stub` and reports the CONTAINER name as a bare image.
 */
function dockerRunImageRef(line: string): string | null {
  const m = /docker\s+run\b(.*)$/.exec(line);
  if (!m) return null;
  const tokens = m[1].trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.startsWith('-')) {
      // `--flag=value` carries its own value; otherwise a known value-flag
      // swallows the next token.
      if (!tok.includes('=') && RUN_FLAGS_WITH_VALUE.has(tok)) i++;
      continue;
    }
    return tok; // first positional == the image
  }
  return null;
}

/** Every `docker image inspect <bare>` / `docker run … <bare>` occurrence. */
function bareImageReferences(text: string): string[] {
  const out: string[] = [];
  text.split('\n').forEach((line, i) => {
    if (/^\s*#/.test(line)) return; // comments describe the defect; they are not it
    for (const m of line.matchAll(/docker\s+image\s+inspect\s+(\S+)/g)) {
      if (isBareImageName(m[1])) out.push(`${i + 1}: docker image inspect ${m[1]}`);
    }
    const runImage = dockerRunImageRef(line);
    if (runImage && isBareImageName(runImage)) {
      out.push(`${i + 1}: docker run … ${runImage}`);
    }
  });
  return out;
}

/** Lines that derive a runnable ref from RepoDigests. */
function repoDigestRefs(text: string): string[] {
  const out: string[] = [];
  text.split('\n').forEach((line, i) => {
    if (/^\s*#/.test(line)) return;
    if (/RepoDigests/.test(line)) out.push(`${i + 1}: ${line.trim()}`);
  });
  return out;
}

describe('air-gap gate: image references must resolve on a docker-loaded host', () => {
  const workflowText = readFileSync(GATE_WORKFLOW, 'utf8');

  it('G1 — no bare (tag-less, repo-less) image name is handed to docker', () => {
    expect(bareImageReferences(workflowText)).toEqual([]);
  });

  it('G2 — no runnable ref is derived from RepoDigests (empty for a loaded image)', () => {
    expect(repoDigestRefs(workflowText)).toEqual([]);
  });

  it('G3 — the gate still derives its stub image ref from the running container', () => {
    // Without this, G1/G2 could pass merely because the workflow stopped
    // needing an image ref at all.
    expect(workflowText).toContain('.Config.Image');
  });

  it('G4 — NEGATIVE CONTROL: the historical bad shapes are flagged, the fix is clean', () => {
    // Verbatim from the gate before the fix (gate run 42429773720).
    const bad = [
      "          REF=$(docker image inspect digby-backend --format '{{index .RepoDigests 0}}')",
    ].join('\n');
    expect(bareImageReferences(bad).length).toBeGreaterThan(0);
    expect(repoDigestRefs(bad).length).toBeGreaterThan(0);

    const good = [
      "          REF=$(docker inspect digby-backend --format '{{.Config.Image}}')",
    ].join('\n');
    expect(bareImageReferences(good)).toEqual([]);
    expect(repoDigestRefs(good)).toEqual([]);

    // A repo-qualified or tagged ref is never a bare-name defect.
    expect(isBareImageName('ghcr.io/canada-quant/digby-backend:1.0.3')).toBe(false);
    expect(isBareImageName('redis:7-alpine')).toBe(false);
    expect(isBareImageName('caddy:2-alpine')).toBe(false);
    // …while the shape that broke the run is.
    expect(isBareImageName('digby-backend')).toBe(true);
  });
});