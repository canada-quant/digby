/**
 * compose-envfile.test.ts — pins that every `docker compose` invocation the
 * air-gap bundle depends on is given `--env-file`, and that the bundle LAYOUT is
 * the reason why (Enterprise Phase 3, todo e1578987).
 *
 * THE DEFECT THIS EXISTS TO KILL (gate run 42418967915, 2026-11-07T22:21Z)
 *   The gate got further than any run before it: `Load images from the bundle`
 *   PASSED, `L10 ZERO image pulls` PASSED, and all 22 services came up —
 *   `Container digby-caddy Started` at 22:21:31.371Z. The step then died 0.3s
 *   later with:
 *
 *     error while interpolating services.backend.environment.[]:
 *     required variable JWT_SECRET is missing a value
 *
 *   Compose interpolates its whole config model BEFORE creating anything, so an
 *   interpolation error cannot follow successful container starts inside ONE
 *   command. The `up -d` (which passed `--env-file .env`) had already succeeded;
 *   the failing command was the `ps` on the NEXT line, which did not.
 *
 * WHY `--env-file` IS MANDATORY HERE — this is the structural fact, not a typo:
 *   The bundle stages the compose file at `<bundle>/compose/docker-compose.airgap.yml`
 *   and the operator's env file at `<bundle>/.env`. Compose derives its PROJECT
 *   DIRECTORY from the first `-f`, i.e. `<bundle>/compose`, and looks for `.env`
 *   THERE. `<bundle>/.env` is therefore invisible unless it is passed explicitly.
 *   E4 pins this layout so the reason cannot be lost.
 *
 * WHY IT IS NOT COSMETIC
 *   The same shape reaches customers, not just CI:
 *     - install-offline.sh prints diagnostics the operator reads when the stack
 *       will not start;
 *     - upgrade.sh prints the `pg_dump` command an operator is told to run
 *       BEFORE an irreversible, forward-only schema migration;
 *     - the bundle README prints that same `pg_dump`.
 *   A `pg_dump` line that cannot interpolate fails at precisely the moment the
 *   operator is protecting their data — and on an air-gapped host there is no
 *   second copy of that database.
 *
 * WHY THIS IS A STATIC TEST AND NOT A GATE LEG
 *   Each of these defects (mount source, then env file) cost a full gate run —
 *   a ~16 minute bundle build — to discover. This suite runs in the ordinary
 *   backend shard in well under a second and names the offending line.
 *
 * LEGS
 *   E1 the gate workflow: every `docker compose … -f …` passes `--env-file`,
 *      and there is at least one such invocation (no vacuous pass)
 *   E2 every shipped bundle script: same rule
 *   E3 the bundle README: same rule (an operator copies those lines verbatim)
 *   E4 the LAYOUT fact that forces this: compose under compose/, .env at the
 *      bundle root — so the project dir and the env file disagree
 *   E5 NEGATIVE CONTROL: the detector actually flags a bare invocation, so a
 *      green E1–E3 cannot be an artefact of a broken matcher
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';

// __dirname = <repo>/backend/scripts/airgap -> three up is the repo root.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

const GATE_WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'airgap-gate.yml');
const BUNDLE_SCRIPTS = [
  'install-offline.sh',
  'upgrade.sh',
  'rollback.sh',
  'load-images.sh',
  'verify-bundle.sh',
].map((f) => path.join(REPO_ROOT, 'scripts', 'airgap', f));
const BUNDLE_README = path.join(REPO_ROOT, 'scripts', 'airgap', 'README.md');
const BUNDLE_BUILDER = path.join(REPO_ROOT, 'scripts', 'airgap', 'build-bundle.sh');

/**
 * A line that invokes compose against a specific FILE without saying which env
 * file to interpolate.
 *
 * Excluded on purpose:
 *   - `docker compose version` — no model is built, nothing to interpolate;
 *   - lines with no `-f` — compose may then find `.env` beside the default
 *     file, which is the source-tree case, not the bundle case.
 */
function isBareComposeFileInvocation(line: string): boolean {
  if (!/docker compose\b/.test(line)) return false;
  if (/docker compose version\b/.test(line)) return false;
  if (!/\s-f\s/.test(line)) return false;
  return !/--env-file/.test(line);
}

/** Every bare invocation in `text`, as `lineNumber: text` for a legible failure. */
function bareInvocations(text: string): string[] {
  const out: string[] = [];
  text.split('\n').forEach((line, i) => {
    if (isBareComposeFileInvocation(line)) out.push(`${i + 1}: ${line.trim()}`);
  });
  return out;
}

/** Count every compose-against-a-file invocation, bare or correct. */
function composeFileInvocationCount(text: string): number {
  return text
    .split('\n')
    .filter(
      (l) => /docker compose\b/.test(l) && !/docker compose version\b/.test(l) && /\s-f\s/.test(l),
    ).length;
}

describe('air-gap bundle: compose invocations must declare their env file', () => {
  it('E1 — the gate workflow passes --env-file everywhere it names a compose file', () => {
    const text = readFileSync(GATE_WORKFLOW, 'utf8');
    const bare = bareInvocations(text);

    // Guard against a vacuous pass: this workflow definitely drives compose.
    expect(composeFileInvocationCount(text)).toBeGreaterThan(5);
    expect(bare).toEqual([]);
  });

  it.each(BUNDLE_SCRIPTS.map((p) => [path.basename(p), p] as const))(
    'E2 — shipped bundle script %s passes --env-file wherever it names a compose file',
    (_name, file) => {
      const bare = bareInvocations(readFileSync(file, 'utf8'));
      expect(bare).toEqual([]);
    },
  );

  it('E3 — the bundle README only shows --env-file invocations an operator can copy', () => {
    const text = readFileSync(BUNDLE_README, 'utf8');
    const bare = bareInvocations(text);
    // The README must actually document at least one compose command, or E3 is
    // asserting nothing.
    expect(composeFileInvocationCount(text)).toBeGreaterThan(0);
    expect(bare).toEqual([]);
  });

  it('E4 — pins the layout that MAKES --env-file mandatory: compose under compose/, .env at the bundle root', () => {
    const builder = readFileSync(BUNDLE_BUILDER, 'utf8');
    // The compose file is rendered INTO <bundle>/compose/ …
    expect(builder).toContain('"$STAGE/compose/docker-compose.airgap.yml"');
    // … while the operator's env file is staged at the bundle ROOT.
    expect(builder).toContain('cp "$ROOT/selfhost.env.example" "$STAGE/selfhost.env.example"');
    expect(builder).not.toContain('selfhost.env.example" "$STAGE/compose/');

    // Compose takes its project directory from the first -f, so with the compose
    // at compose/ the default `.env` lookup lands in compose/.env — which nothing
    // writes. That disagreement is the whole reason every call site must say
    // --env-file explicitly.
    const composeDir = path.posix.dirname('compose/docker-compose.airgap.yml');
    expect(composeDir).toBe('compose');
  });

  it('E5 — negative control: the detector flags a bare invocation (E1-E3 are not vacuous)', () => {
    expect(
      isBareComposeFileInvocation('docker compose -f "$COMPOSE" -f gate-override.yml ps'),
    ).toBe(true);
    expect(
      isBareComposeFileInvocation(
        'docker compose --env-file .env -f "$COMPOSE" -f gate-override.yml ps',
      ),
    ).toBe(false);
    // Not a file invocation at all — must never be flagged.
    expect(isBareComposeFileInvocation('docker compose version')).toBe(false);
    expect(isBareComposeFileInvocation('docker compose up -d')).toBe(false);
  });
});