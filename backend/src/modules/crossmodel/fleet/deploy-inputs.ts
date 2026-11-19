/**
 * Deploy-input predicates — the ONE source of truth for "does this changed path
 * reach a deployed container?".
 *
 * WHY THIS LEAF EXISTS (ticket a36d6cb2): two very different callers need the
 * same answer about a changed-path list, and they had drifted apart.
 *   • the deploy VIEW (fleet-telemetry.ts `classifyWorkerLag`) asks it to explain
 *     a coding box's lag — "is the un-rolled delta something the worker image or
 *     its runtime env depends on?" — and it mirrored the deploy script's input
 *     hash with an inline helper;
 *   • the ticket CLOSE gate (feedback/fix-state.ts, the merged ∧ deployed
 *     done-bar) needs the harder question "will a box EVER be built from this
 *     fix sha?" — for a diff that ships in no image the answer is never, and a
 *     bar that demands box telemetry for it is unsatisfiable by construction
 *     (the live specimen: the fix for ticket 7397c36b, squash cfbe8fba, a
 *     `*.test.ts`-only diff that WAS main head while every box lagged by design
 *     — reproduced on ticket a36d6cb2).
 * Duplicating the rule a second time is how a close gate and a deploy reading
 * come to disagree about the same commit, so both import it from here.
 *
 * LEAF: zero imports, no I/O, pure string work — fix-state.ts's module header
 * pins its static graph to prisma + logger + import-free leaves, and this is
 * one (same discipline as platform/instance-targets.ts and feedback/lane-home.ts).
 *
 * KEEP IN SYNC with scripts/deploy/deploy-coding-worker.sh (the "Input hash"
 * block): the worker is rebuilt only when the worker image (backend/ minus
 * tests / *.md / env / dist) or its runtime env (docker-compose.app.yml)
 * changed. A rule change in that script belongs here in the same PR.
 */

/**
 * Is this path an input to the CODING-WORKER / backend deploy (so a change to
 * it forces the worker image or its runtime env to be rebuilt)?
 *
 * Mirrors the deploy script's HASH `find(1)` exactly. Non-backend paths matter
 * only for the compose file: env overrides / secrets are box-local files and
 * never appear in a GitHub compare.
 */
export function isWorkerDeployInput(path: string): boolean {
  const p = String(path ?? '');
  if (!p) return false;
  if (!p.startsWith('backend/')) return p === 'docker-compose.app.yml';
  const rest = p.slice('backend/'.length);
  if (rest.startsWith('node_modules/') || rest.startsWith('dist/') || rest.startsWith('coverage/') || rest.startsWith('tests/') || rest.startsWith('.vscode/') || rest.startsWith('.idea/')) return false;
  const name = rest.split('/').pop() ?? rest;
  if (name === '.env' || name.startsWith('.env.') || name === '.gitignore') return false;
  if (name.endsWith('.test.ts') || name.endsWith('.md') || name.endsWith('.log')) return false;
  return true;
}

/**
 * Test files as the DEPLOY SCRIPT spells its exclusion: `*.test.ts` only.
 *
 * Deliberately NOT `*.spec.ts` (ticket a36d6cb2 review): the deploy script's
 * hash `find(1)` excludes `*.test.ts` and nothing else, so a `backend/` spec
 * file DOES change the input hash and a wave WILL roll for it — the strict bar
 * is satisfiable there, so waiving it would loosen the gate past what the
 * ticket asked for. Fail closed; the box proves it.
 */
const TEST_FILE_RE = /(\.test\.[cm]?[jt]sx?|(^|\/)test_[^/]+\.py|_test\.py)$/;

/**
 * Does this path ship in NO deployed artefact at all — i.e. is it provably
 * incapable of changing what any running container does?
 *
 * DELIBERATELY NARROW, and expressed as an ALLOW-LIST of locations rather than
 * a suffix test. A suffix test is what made the first cut of this fix a real
 * fail-open (found in review, and it is the reason this predicate is written
 * the long way): a blanket `*.md` exempted `frontend/content/help/*.md`, and
 * those files are BAKED into the frontend image by frontend/Dockerfile
 * `COPY --from=build /app/content ./content` and read from disk AT REQUEST
 * TIME by frontend/lib/help-docs.ts — so a one-line help-doc fix would have
 * machine-closed as "live" while every deployed frontend kept serving the old
 * text. Any `.md` under a directory that has a Dockerfile is therefore strict.
 *
 * EXEMPT (each proven, not assumed):
 *   • `backend/` + `*.test.*` / `test_*.py` / `*_test.py` — the deploy
 *     script's own hash exclusion, so no wave can ever roll for it;
 *   • `backend/` + `.md` — likewise hash-excluded (see the script's find(1));
 *   • repo-root `*.md` (README.md, AGENTS.md, …) — the repo root is in NO build
 *     context (every Dockerfile's context is its own subdirectory) and both
 *     sub-image .dockerignore files drop their own README.md, so these bytes
 *     reach no container;
 *   • `.digby/` — agent state / rules / notes, outside every build context.
 * NOT exempt — `docs/`: frontend/scripts/sync-help-docs.mjs mirrors ten docs
 * files into frontend/content/help/, which frontend/Dockerfile BAKES and
 * frontend/lib/help-docs.ts serves at request time. Never add `docs/` back
 * here without removing that mirror.
 * Everything else returns false, INCLUDING things that also never roll a
 * worker box but DO ship somewhere: `frontend/` (frontend image),
 * `.github/` (pipeline), `scripts/` (deploy path), and a `backend/` spec file
 * (not hash-excluded). A false here only ever makes the close gate STRICTER.
 *
 * BELT: a path the deploy script treats as a worker input is never exempt,
 * even if a rule below would match it.
 */
export function pathShipsNoImage(path: string): boolean {
  const p = String(path ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p) return false;
  if (isWorkerDeployInput(p)) return false;
  // backend/: the deploy script hash-excludes its test files and its markdown,
  // so a change to either cannot trigger a wave at all.
  if (p.startsWith('backend/')) {
    const name = p.split('/').pop() ?? p;
    return TEST_FILE_RE.test(name) || /\.md$/i.test(name);
  }
  // `.digby/` — agent state / rules / notes, outside every build context.
  if (/^\.digby\//.test(p)) return true;
  // A repo-root markdown file (README.md, AGENTS.md). No Dockerfile builds with
  // the repo ROOT as its context (every context is its own subdirectory) and
  // both sub-image .dockerignore files exclude their own README.md, so these
  // bytes reach no container. ROOT-ANCHORED: `frontend/README.md` is NOT this.
  if (/^[^/]+\.md$/i.test(p)) return true;
  // `docs/` IS NOT EXEMPT (ticket a36d6cb2 second review finding — a real
  // fail-open in the first cut): `frontend/scripts/sync-help-docs.mjs` mirrors
  // ten `docs/*.md` files into `frontend/content/help/*.md`, the frontend image
  // BAKES that directory (`COPY . .` then `COPY --from=build /app/content
  // ./content`) and `frontend/lib/help-docs.ts` reads it AT REQUEST TIME under
  // `dynamic = 'force-dynamic'`. So a docs-only change CAN reach a running
  // container, just through the frontend rather than the worker — and no wave
  // in this pipeline rebuilds the frontend, so it would serve stale text while
  // the ticket closed "live". Fail closed; the strict bar proves real deployment.
  return false;
}

/**
 * Every changed path ships in no image (and the list is NON-EMPTY — an absent /
 * unreadable file list is never proof). Pure; the close gate's exemption input.
 */
export function isNonDeployingChange(files: Array<{ filename?: string } | string> | null | undefined): boolean {
  if (!Array.isArray(files) || !files.length) return false;
  const paths = files.map((f) => (typeof f === 'string' ? f : String(f?.filename ?? '')));
  if (paths.some((p) => !p)) return false;
  return paths.every(pathShipsNoImage);
}