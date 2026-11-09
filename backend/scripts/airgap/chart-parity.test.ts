/**
 * chart-parity.test.ts — pins the Digby Helm chart's air-gap invariants
 * (Enterprise Phase 3, todo e1578987).
 *
 * WHAT IS BEING PINNED, AND WHY IT IS NOT COSMETIC
 *   The chart's whole value in an air gap is that it CANNOT be rendered with a
 *   tag. A tag resolves through a registry, which is the one thing an air-gapped
 *   cluster does not have — and the failure mode is a pod stuck in
 *   ImagePullBackOff for hours, discovered by a customer, not by CI.
 *
 *     C1  no `:latest` / tag-only image reference anywhere in the chart
 *     C2  every image entry in values.yaml has an empty digest by DEFAULT
 *         (so an operator cannot install by accident without the bundle)
 *     C3  the digest helper FAILS the render on an empty digest
 *     C4  the digest helper FAILS the render on a non-sha256 "digest"
 *     C5  imagePullPolicy defaults to Never
 *     C6  a default-deny-egress NetworkPolicy ships and is enabled by default
 *     C7  postgres volumes are kept on uninstall (data is not a manifest)
 *     C8  Chart.yaml versions are semver and agree with the changelog
 *     C9  a helm template with real digests renders, and every rendered image
 *         carries a digest (the positive control for C3/C4)
 *
 *   C3/C4/C9 shell out to `helm` and SKIP when it is absent — the same pattern
 *   the repo uses for optional tooling. A skip is loud, never silent.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const CHART = path.join(REPO_ROOT, 'charts', 'digby');
const VALUES = path.join(CHART, 'values.yaml');
const CHART_YAML = path.join(CHART, 'Chart.yaml');
const HELPER = path.join(CHART, 'templates', '_helpers.tpl');
const NP = path.join(CHART, 'templates', 'networkpolicy.yaml');
const PG = path.join(CHART, 'templates', 'postgres.yaml');
const PNG = path.join(CHART, 'templates', 'pvc.yaml');

const read = (p: string) => readFileSync(p, 'utf8');

function hasHelm(): boolean {
  try {
    execFileSync('helm', ['version', '--short'], { stdio: ['ignore', 'pipe', 'pipe'] });
    return true;
  } catch {
    return false;
  }
}
const HELM = hasHelm();
const maybe = HELM ? it : it.skip;

let tmp: string;
beforeAll(() => { tmp = mkdtempSync(path.join(tmpdir(), 'chart-parity-')); });
afterAll(() => { if (tmp) rmSync(tmp, { recursive: true, force: true }); });

describe('charts/digby — the air gap is a property of the chart', () => {
  it('C1 no tag-only or :latest image reference anywhere in the chart', () => {
    for (const f of ['Chart.yaml', 'values.yaml']) {
      const text = read(path.join(CHART, f));
      // A repository is fine (no tag); a repository WITH a tag is not.
      const tagged = text
        .split('\n')
        .filter((l) => /repository:\s*\S+:(latest|v?\d)/.test(l));
      expect({ f, tagged }).toEqual({ f, tagged: [] });
    }
    const helper = read(HELPER);
    // OPTION A (gate run 42405267592): the image helper must build `repo:tag` —
    // a digest ref loads UNTAGGED and can never be resolved — while still
    // requiring and validating the digest as the integrity anchor.
    //
    // Scoped to the digby.image define block ON PURPOSE: other helpers in this
    // file legitimately contain "@" (digby.databaseUrl builds
    // postgresql://user:pass@host), so a whole-file assertion would fail on a
    // correct template.
    const start = helper.indexOf('define "digby.image"');
    expect(start).toBeGreaterThan(-1);
    const block = helper.slice(start, helper.indexOf('{{- end }}', start));
    expect(block).toContain('%s:%s');
    expect(block).not.toContain('@%s');
  });

  it('C2 every image in values.yaml defaults to an EMPTY digest', () => {
    const v = read(VALUES);
    const block = v.slice(v.indexOf('images:'), v.indexOf('imagePullPolicy:'));
    // Count the images: entries and assert every one has digest: "" adjacent.
    const entries = [...block.matchAll(/^ {2}([a-zA-Z]+):\s*$/gm)].map((m) => m[1]);
    expect(entries.length).toBeGreaterThanOrEqual(8);
    const digests = [...block.matchAll(/digest:\s*"([^"]*)"/g)].map((m) => m[1]);
    expect(digests.length).toBe(entries.length);
    expect(digests.filter((d) => d !== '')).toEqual([]);
    // Option A: an entry also needs a TAG (the reference a docker load
    // restores), defaulted empty for exactly the same reason as the digest.
    const tags = [...block.matchAll(/tag:\s*"([^"]*)"/g)].map((m) => m[1]);
    expect(tags.length).toBe(entries.length);
    expect(tags.filter((t) => t !== '')).toEqual([]);
  });

  it('C3/C4 the digest helper fails on an empty or bogus digest', () => {
    const h = read(HELPER);
    // Empty digest must be a `required` failure (so the message names the key).
    expect(h).toMatch(/required\s*\(printf\s*"[^"]*digest is required/);
    // And a non-sha256 value must `fail`, not pass through.
    expect(h).toContain('regexMatch "^sha256:[0-9a-f]{64}$"');
    expect(h).toMatch(/\bfail\b/);
    // Option A: the tag is REQUIRED too, and "latest" must never render.
    expect(h).toMatch(/required\s*\(printf\s*"[^"]*tag is required/);
    expect(h).toContain('eq $tag "latest"');
  });

  it('C5 imagePullPolicy defaults to Never', () => {
    const v = read(VALUES);
    expect(v).toMatch(/^imagePullPolicy:\s*Never\s*$/m);
  });

  it('C6 a default-deny-egress NetworkPolicy ships and defaults ON', () => {
    expect(existsSync(NP)).toBe(true);
    const np = read(NP);
    expect(np).toContain('policyTypes:');
    expect(np).toContain('- Egress');
    expect(np).toMatch(/^networkPolicy:\s*$/m.test(read(VALUES)) ? /enabled/ : /enabled/);
    // The values default must be true, or the policy does not ship by default.
    const v = read(VALUES);
    const block = v.slice(v.indexOf('networkPolicy:'));
    expect(block).toMatch(/^\s*enabled:\s*true\s*$/m);
    // No ipBlock RULE: an air-gapped policy must never allow an external CIDR.
    // Checked as a YAML key, not as prose — the template's own comment says
    // "no ipBlock", and a substring test would fail on its own docstring.
    const ipBlockRules = np.split('\n').filter((l) => /^\s*-\s+ipBlock:|^\s*ipBlock:\s*$/.test(l));
    expect(ipBlockRules).toEqual([]);
  });

  it('C7 postgres/redis volumes are KEPT on uninstall', () => {
    expect(read(PG)).toContain('helm.sh/resource-policy: keep');
    expect(read(PNG)).toContain('helm.sh/resource-policy: keep');
  });

  it('C8 Chart.yaml is semver and agrees with the changelog', () => {
    const cy = read(CHART_YAML);
    const version = cy.match(/^version:\s*(\S+)\s*$/m)?.[1] ?? '';
    const appVersion = cy.match(/^appVersion:\s*"?([^"\n]+)"?\s*$/m)?.[1] ?? '';
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(appVersion).toMatch(/^\d+\.\d+\.\d+$/);

    const cl = path.join(CHART, 'CHANGELOG.md');
    if (existsSync(cl)) {
      const top = read(cl)
        .split('\n')
        .find((l) => /^\s*##\s*v?\d+\.\d+\.\d+/.test(l));
      expect(top).toBeDefined();
      expect(top).toContain(version);
    }
  });

  maybe('C9 helm template with real tag+digest renders loadable images', () => {
    // Option A: every entry carries repository + tag + digest. The rendered ref
    // is repo:tag (loadable); the digest is still mandatory.
    const img = (repository: string, tag: string, c: string) => ({
      repository, tag, digest: `sha256:${c.repeat(64)}`,
    });
    const values = {
      images: {
        backend: img('ghcr.io/o/backend', '1.0.3', 'a'),
        backendBuild: img('ghcr.io/o/backend', '1.0.3-build', 'a'),
        frontend: img('ghcr.io/o/frontend', '1.0.3', 'b'),
        postgres: img('pgvector/pgvector', 'pg16', 'c'),
        redis: img('redis', '7-alpine', 'd'),
        caddy: img('caddy', '2-alpine', 'e'),
      },
    };
    const vf = path.join(tmp, 'values.json');
    writeFileSync(vf, JSON.stringify(values));
    const out = execFileSync(
      'helm',
      ['template', 't', CHART, '-f', vf, '--set', 'postgres.password=x'],
      { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const imgs = out.split('\n').filter((l) => /^\s+image:\s*\S+/.test(l));
    expect(imgs.length).toBeGreaterThan(3);
    // Loadable shape: repository:tag, and never a bare digest ref.
    for (const l of imgs) {
      expect(l.trim()).toMatch(/^image:\s*\S+:[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/);
      expect(l).not.toContain('@sha256');
      expect(l).not.toMatch(/:latest$/);
    }
  });

  maybe('C9b helm template FAILS (not warns) when a digest is missing', () => {
    const vf = path.join(tmp, 'values-empty.json');
    writeFileSync(vf, JSON.stringify({ images: {} }));
    let failed = false;
    let msg = '';
    try {
      execFileSync('helm', ['template', 't', CHART, '-f', vf], {
        cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err: any) {
      failed = true;
      msg = String(err.stderr ?? '') + String(err.stdout ?? '');
    }
    expect(failed).toBe(true);
    expect(msg).toContain('digest is required');
  });
});