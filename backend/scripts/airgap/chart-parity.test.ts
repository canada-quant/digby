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
 *   Chart 1.1.0 — the defects found preparing the first LIVE-cluster run
 *   (.github/workflows/helm-kind.yml, roadmap SEC-7). One leg per defect:
 *     C10 the migrate Job is post-install,pre-upgrade — never pre-install (a
 *         pre-install hook runs before postgres, its Secret and the
 *         ServiceAccount exist, so every first install deadlocked)
 *     C11 the ServiceAccount has its own template, gated by
 *         serviceAccount.create, not by networkPolicy.enabled
 *     C12 backend/relay/worker use `args` (keep the image ENTRYPOINT) and name
 *         entry files that exist (dist/index.js never did)
 *     C13 DATABASE_URL carries sslmode=disable and takes the password from the
 *         postgres Secret, so existingSecret works
 *     C14 the frontend binds 0.0.0.0, and every app pod is DIGBY_INSTANCE=selfhost
 *     C15 a claim renders only with the workload that mounts it (helm --wait on a
 *         WaitForFirstConsumer class); postgres mounts the backups claim
 *     C16 FEEDBACK_IMAGES_ROOT is the path the feedback volume is mounted at
 *     C17 observability values map to the SEC-6 env names, render only when
 *         set, and the collector egress rule is opt-in and never an ipBlock
 *     C18 charts/digby/ci/kind-values.yaml renders, and its secrets are fake
 *     C19 ldap values map to the LDAP_* env names the backend reads
 *     C20 TRAINING_DATA_DIR is where the training-data claim is mounted
 *
 *   Chart 1.3.0 — the SUP-3 / SUP-4 env compose forwards, values-driven:
 *     C21 teams.bot values map to TEAMS_BOT_*, the app secret only ever from a
 *         Secret key; rendered on backend + worker, only when set
 *     C22 meetings values map to MEETINGS_*; rendered on backend + worker,
 *         only when set; transcriptRetentionDays 0 is kept, a non-number fails
 *
 *   Chart 1.4.0 — the SUP-7 telephony env compose forwards, values-driven:
 *     C23 telephony values map to TELEPHONY_* / TWILIO_* / TELNYX_*; the Twilio
 *         auth token and the Telnyx API key only ever from a Secret key;
 *         rendered on backend + worker, only when set; a bad provider or a
 *         non-number retention fails the render
 *
 *   Chart 1.5.0 — the AGT-7 / ENG-20 env compose forwards, values-driven:
 *     C24 airgap.enabled maps to DIGBY_AIRGAP=1 (a value airgap.ts accepts);
 *         rendered on backend + worker, only when on
 *     C25 skillRegistry values map to DIGBY_SKILL_REGISTRY_*: the signing key
 *         only ever from a Secret key, MOUNTED as a file that
 *         DIGBY_SKILL_REGISTRY_SIGNING_KEY_FILE points at (the inline key is
 *         never rendered, a plain `signingKey` value fails the render); the
 *         trusted public keys from a string or a list; backend + worker, only
 *         when set
 *
 *   Chart 1.6.0 — consolidated MCP connectors (docs/MCP_GATEWAY.md):
 *     C26 all six connectors run in ONE `mcp-connectors` Deployment+Service on
 *         port 8000 (`images.mcpConnectors`), rendered only when at least one
 *         `mcp.connectors.*` flag is true, with `MCP_CONNECTORS` and
 *         `<NAME>_MCP_URL` wired into backend + worker
 *
 *   C3/C4/C9 and the helm halves of C10-C19 shell out to `helm` and SKIP when it
 *   is absent — the same pattern the repo uses for optional tooling. A skip is
 *   loud, never silent.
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

// ── Chart 1.1.0: the live-cluster defects (C10–C19) ─────────────────────────

const TEMPLATES = path.join(CHART, 'templates');
const tpl = (name: string) => read(path.join(TEMPLATES, name));
const CI_VALUES = path.join(CHART, 'ci', 'kind-values.yaml');
const BACKEND_DIR = path.join(REPO_ROOT, 'backend');

/** Real-looking digests for every image the default install renders. */
function baseImages() {
  const img = (repository: string, tag: string, c: string) => ({
    repository, tag, digest: `sha256:${c.repeat(64)}`,
  });
  return {
    backend: img('ghcr.io/o/backend', '1.1.0', 'a'),
    backendBuild: img('ghcr.io/o/backend', '1.1.0-build', 'a'),
    frontend: img('ghcr.io/o/frontend', '1.1.0', 'b'),
    postgres: img('pgvector/pgvector', 'pg16', 'c'),
    redis: img('redis', '7-alpine', 'd'),
    caddy: img('caddy', '2-alpine', 'e'),
    browserService: img('ghcr.io/o/browser-service', '1.1.0', 'f'),
  };
}

let renderSeq = 0;
/** `helm template` with the given values merged over real digests. */
function render(values: Record<string, unknown> = {}, extraArgs: string[] = []): string {
  const vf = path.join(tmp, `v-${renderSeq++}.json`);
  writeFileSync(vf, JSON.stringify({ images: baseImages(), ...values }));
  return execFileSync('helm', ['template', 't', CHART, '-f', vf, ...extraArgs], {
    cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/** The same, expecting the render to FAIL; returns helm's message. */
function renderError(values: Record<string, unknown>): string {
  try {
    render(values);
  } catch (err: any) {
    return String(err.stderr ?? '') + String(err.stdout ?? '');
  }
  throw new Error('expected helm template to fail, but it rendered');
}

/** Split a render into documents and find one by kind + metadata.name suffix. */
function docs(out: string): string[] {
  return out.split(/^---\s*$/m).map((d) => d.trim()).filter(Boolean);
}
function findDoc(out: string, kind: string, nameSuffix: string): string | undefined {
  return docs(out).find(
    (d) => new RegExp(`^kind:\\s*${kind}\\s*$`, 'm').test(d)
      && new RegExp(`^  name:\\s*\\S*${nameSuffix}\\s*$`, 'm').test(d),
  );
}

describe('charts/digby 1.1.0 — what the first live-cluster run found', () => {
  beforeAll(() => {
    if (!HELM) {
      // Loud, not silent: the static halves below still run.
      console.warn('chart-parity: `helm` is not on PATH — the helm-render legs of C10-C19 are SKIPPED');
    }
  });

  it('C10 the migrate Job is a post-install,pre-upgrade hook — never pre-install', () => {
    const m = tpl('migrate-job.yaml');
    const hook = m.match(/"helm\.sh\/hook":\s*(\S+)/)?.[1] ?? '';
    expect(hook).toBe('post-install,pre-upgrade');
    expect(hook).not.toContain('pre-install');
    // The Prisma CLI must not dial checkpoint.prisma.io behind a deny-all policy.
    expect(m).toMatch(/name:\s*CHECKPOINT_DISABLE\s*\n\s*value:\s*"1"/);
    // The dump still lands before migrate on an upgrade (lower weight first).
    const migrateWeight = Number(m.match(/hook-weight":\s*"(-?\d+)"/)?.[1]);
    const dumpWeight = Number(tpl('backup-job.yaml').match(/hook-weight":\s*"(-?\d+)"/)?.[1]);
    expect(dumpWeight).toBeLessThan(migrateWeight);
  });

  it('C11 the ServiceAccount is its own template, gated by serviceAccount.create', () => {
    expect(tpl('networkpolicy.yaml')).not.toMatch(/^kind:\s*ServiceAccount/m);
    const sa = tpl('serviceaccount.yaml');
    expect(sa).toMatch(/^\{\{-\s*if \.Values\.serviceAccount\.create\s*\}\}/);
    expect(sa).toMatch(/^kind:\s*ServiceAccount/m);
  });

  maybe('C11b the ServiceAccount renders with the policy off, and not with create=false', () => {
    const noPolicy = render({ networkPolicy: { enabled: false } });
    expect(findDoc(noPolicy, 'ServiceAccount', 't-digby')).toBeDefined();
    expect(findDoc(noPolicy, 'NetworkPolicy', 'default-deny-egress')).toBeUndefined();
    const noSa = render({ serviceAccount: { create: false, name: 'operator-sa' } });
    expect(findDoc(noSa, 'ServiceAccount', 't-digby')).toBeUndefined();
    expect(noSa).toContain('serviceAccountName: operator-sa');
  });

  it('C12 backend/relay/worker keep the ENTRYPOINT (args, not command) and run files that exist', () => {
    const b = tpl('backend.yaml');
    // No `command:` on the three app containers (comments excluded).
    const codeLines = b.split('\n').filter((l) => !/^\s*#/.test(l));
    expect(codeLines.filter((l) => /^\s+command:/.test(l))).toEqual([]);
    const entries = [...b.matchAll(/args:\s*\["node",\s*"(dist\/[a-z]+\.js)"\]/g)].map((x) => x[1]);
    expect(entries.sort()).toEqual(['dist/relay.js', 'dist/server.js', 'dist/worker.js']);
    // Each entry is compiled from a real source file, and the image keeps an
    // ENTRYPOINT for `args` to run under.
    for (const e of entries) {
      expect(existsSync(path.join(BACKEND_DIR, 'src', path.basename(e, '.js') + '.ts'))).toBe(true);
    }
    expect(JSON.parse(read(path.join(BACKEND_DIR, 'package.json'))).main).toBe('dist/server.js');
    expect(read(path.join(BACKEND_DIR, 'Dockerfile'))).toMatch(/^ENTRYPOINT \["\/entrypoint\.sh"\]/m);
    // Only the header comment may still name the old, non-existent entry file.
    expect(codeLines.join('\n')).not.toMatch(/args:.*dist\/index\.js|command:.*dist\/index\.js/);
  });

  it('C13 DATABASE_URL disables TLS and takes the password from the Secret', () => {
    const h = read(HELPER);
    const start = h.indexOf('define "digby.databaseUrl"');
    const block = h.slice(start, h.indexOf('{{- end }}', start));
    expect(block).toContain('sslmode=disable');
    expect(block).toContain('$(DIGBY_DB_PASSWORD)');
    expect(block).not.toContain('.Values.postgres.password');
    // The coupling that makes sslmode load-bearing: if database.ts stops keying
    // TLS off the URL, this leg must be revisited rather than silently pass.
    expect(read(path.join(BACKEND_DIR, 'src', 'config', 'database.ts'))).toContain('sslmode=disable');
  });

  maybe('C13b existingSecret feeds DIGBY_DB_PASSWORD, declared BEFORE DATABASE_URL; unsafe passwords fail', () => {
    const out = render({ postgres: { existingSecret: 'my-pg' } });
    const backend = findDoc(out, 'Deployment', '-backend')!;
    expect(backend).toBeDefined();
    const pw = backend.indexOf('name: DIGBY_DB_PASSWORD');
    const url = backend.indexOf('name: DATABASE_URL');
    expect(pw).toBeGreaterThan(-1);
    expect(url).toBeGreaterThan(pw); // $(VAR) only expands vars declared earlier
    expect(backend.slice(pw, url)).toMatch(/name:\s*my-pg/);
    for (const [kind, name] of [['Deployment', '-worker'], ['Deployment', '-relay'], ['Job', '-migrate']]) {
      const d = findDoc(out, kind, name)!;
      expect(d).toContain('?sslmode=disable');
      expect(d).toMatch(/name:\s*my-pg/);
    }
    expect(renderError({ postgres: { password: 'p@ss/word' } })).toContain('URL-safe');
  });

  maybe('C14 the frontend binds 0.0.0.0 and every app pod is DIGBY_INSTANCE=selfhost', () => {
    const out = render();
    const fe = findDoc(out, 'Deployment', '-frontend')!;
    expect(fe).toMatch(/name:\s*HOSTNAME\s*\n\s*value:\s*"0\.0\.0\.0"/);
    for (const name of ['-backend', '-relay', '-worker', '-frontend']) {
      const d = findDoc(out, 'Deployment', name)!;
      expect(d).toMatch(/name:\s*DIGBY_INSTANCE\s*\n\s*value:\s*selfhost/);
      expect(d).toMatch(/name:\s*NODE_ENV\s*\n\s*value:\s*production/);
    }
    // No whitespace-only lines left behind by empty includes.
    expect(out.split('\n').filter((l) => l.length > 0 && l.trim() === '')).toEqual([]);
  });

  maybe('C15 claims render only with the workload that mounts them; postgres mounts backups', () => {
    const def = render();
    expect(findDoc(def, 'PersistentVolumeClaim', '-browser-contexts')).toBeUndefined();
    expect(findDoc(def, 'PersistentVolumeClaim', '-caddy-data')).toBeDefined();
    expect(findDoc(render({ caddy: { enabled: false } }), 'PersistentVolumeClaim', '-caddy-data')).toBeUndefined();
    const browser = render({ browserService: { enabled: true } });
    expect(findDoc(browser, 'PersistentVolumeClaim', '-browser-contexts')).toBeDefined();
    expect(findDoc(browser, 'Deployment', '-browser-service')).toBeDefined();
    // Every rendered claim is mounted by some rendered workload, so none can sit
    // Pending under `helm install --wait` on a WaitForFirstConsumer class.
    const claims = docs(def)
      .filter((d) => /^kind:\s*PersistentVolumeClaim/m.test(d))
      .map((d) => d.match(/^  name:\s*(\S+)/m)![1]);
    expect(claims.length).toBeGreaterThan(0);
    const workloads = docs(def).filter((d) => /^kind:\s*(Deployment|StatefulSet)/m.test(d)).join('\n');
    for (const c of claims) expect(workloads).toContain(`claimName: ${c}`);
    const pg = findDoc(def, 'StatefulSet', '-postgres')!;
    expect(pg).toMatch(/mountPath:\s*\/backups\s*\n\s*readOnly:\s*true/);
    const dump = findDoc(def, 'Job', '-pre-upgrade-dump')!;
    expect(dump).toContain('podAffinity:');
    expect(dump).toMatch(/app\.kubernetes\.io\/component:\s*postgres/);
  });

  it('C16 FEEDBACK_IMAGES_ROOT is where the feedback volume is mounted (and matches compose)', () => {
    const b = tpl('backend.yaml');
    const roots = [...b.matchAll(/name:\s*FEEDBACK_IMAGES_ROOT\s*\n\s*value:\s*(\S+)/g)].map((x) => x[1]);
    expect(roots).toEqual(['/app/feedback-images', '/app/feedback-images']); // backend + worker
    expect(b).toContain('{ name: feedback-images, mountPath: /app/feedback-images }');
    expect(b).not.toContain('mountPath: /app/uploads/feedback');
    expect(read(path.join(REPO_ROOT, 'docker-compose.selfhost.yml'))).toContain('FEEDBACK_IMAGES_ROOT=/app/feedback-images');
  });

  it('C20 TRAINING_DATA_DIR is where the training-data claim is mounted on backend + worker (and matches compose)', () => {
    const b = tpl('backend.yaml');
    const roots = [...b.matchAll(/name:\s*TRAINING_DATA_DIR\s*\n\s*value:\s*(\S+)/g)].map((x) => x[1]);
    expect(roots).toEqual(['/app/training-data', '/app/training-data']); // backend + worker
    expect(b.split('{ name: training-data, mountPath: /app/training-data }').length - 1).toBe(2);
    expect(b.split('claimName: {{ $fullname }}-training-data }').length - 1).toBe(2);
    expect(tpl('pvc.yaml')).toContain('"training-data" $p.trainingData');
    const compose = read(path.join(REPO_ROOT, 'docker-compose.selfhost.yml'));
    expect(compose).toContain('TRAINING_DATA_DIR=/app/training-data');
    expect(compose).toContain('digby_training_data:/app/training-data');
  });

  /** The env names one helper renders (its define up to the next define). */
  const helperNames = (define: string): string[] => {
    const h = read(HELPER);
    const start = h.indexOf(`define "${define}"`);
    expect(start).toBeGreaterThan(0);
    const next = h.indexOf('{{- define "', start + 10);
    const block = h.slice(start, next === -1 ? undefined : next);
    return [...block.matchAll(/- name:\s*([A-Z_]+)/g)].map((x) => x[1]);
  };
  const composeForwards = (name: string): number => {
    const compose = read(path.join(REPO_ROOT, 'docker-compose.selfhost.yml'));
    return compose.split(`- ${name}=\${${name}:-}`).length - 1;
  };

  it('C21 teams.bot values map to exactly the SUP-3 env names; the app secret only ever from a Secret', () => {
    const names = ['TEAMS_BOT_APP_ID', 'TEAMS_BOT_APP_SECRET', 'TEAMS_BOT_TENANT_ID'];
    expect(helperNames('digby.teamsBotEnv').sort()).toEqual([...names].sort());
    const cfg = read(path.join(BACKEND_DIR, 'src', 'modules', 'crossmodel', 'channel-agents', 'channel-config.ts'));
    const doc = read(path.join(REPO_ROOT, 'docs', 'TEAMS_BOT.md'));
    for (const n of names) {
      expect(cfg).toContain(`env.${n}`);
      expect(doc).toContain(n);
      expect({ n, forwards: composeForwards(n) }).toEqual({ n, forwards: 2 }); // compose: backend + worker
    }
    const h = read(HELPER);
    expect(h).toMatch(/name: TEAMS_BOT_APP_SECRET\s*\n\s*valueFrom:\s*\n\s*secretKeyRef:/);
    expect(h).not.toMatch(/name: TEAMS_BOT_APP_SECRET\s*\n\s*value:/);
    const v = read(VALUES);
    const block = v.slice(v.indexOf('\nteams:'), v.indexOf('\nmeetings:'));
    for (const key of ['bot:', 'appId: ""', 'appSecretRef:', 'key: teams-bot-app-secret', 'tenantId: ""']) expect(block).toContain(key);
    expect(block).not.toMatch(/^\s+appSecret:/m);
    // backend + worker, never the relay.
    const b = tpl('backend.yaml');
    expect(b.split('include "digby.teamsBotEnv"').length - 1).toBe(2);
    expect(b.slice(b.indexOf('---- relay ----'), b.indexOf('---- worker ----'))).not.toContain('teamsBotEnv');
  });

  it('C22 meetings values map to exactly the SUP-4 env names', () => {
    const names = ['MEETINGS_DISABLED', 'MEETINGS_AUDIO_FALLBACK_ENABLED', 'MEETINGS_TRANSCRIPT_RETENTION_DAYS'];
    expect(helperNames('digby.meetingsEnv').sort()).toEqual([...names].sort());
    const limits = read(path.join(BACKEND_DIR, 'src', 'modules', 'crossmodel', 'meetings', 'meeting-limits.ts'));
    const doc = read(path.join(REPO_ROOT, 'docs', 'MEETINGS.md'));
    for (const n of names) {
      expect(limits).toContain(`env.${n}`);
      expect(doc).toContain(n);
      expect({ n, forwards: composeForwards(n) }).toEqual({ n, forwards: 2 }); // compose: backend + worker
    }
    // The backend reads 1|true|yes; the chart writes "1".
    expect(limits).toMatch(/\^\(1\|true\|yes\)\$/);
    const v = read(VALUES);
    const block = v.slice(v.indexOf('\nmeetings:'), v.indexOf('\nldap:'));
    for (const key of ['disabled: false', 'audioFallbackEnabled: false', 'transcriptRetentionDays: ""']) expect(block).toContain(key);
    const b = tpl('backend.yaml');
    expect(b.split('include "digby.meetingsEnv"').length - 1).toBe(2);
    expect(b.slice(b.indexOf('---- relay ----'), b.indexOf('---- worker ----'))).not.toContain('meetingsEnv');
  });

  maybe('C21b/C22b Teams and meetings env render only when set, on backend and worker; retention 0 is kept, a non-number fails', () => {
    const def = render();
    expect(def).not.toMatch(/TEAMS_BOT_|MEETINGS_/);

    const on = render({
      teams: { bot: { appId: '00000000-1111-4222-8333-444444444444', tenantId: 'contoso.example', appSecretRef: { name: 'teams-bot' } } },
      meetings: { disabled: true, audioFallbackEnabled: true, transcriptRetentionDays: 0 },
    });
    for (const name of ['-backend', '-worker']) {
      const d = findDoc(on, 'Deployment', name)!;
      expect(d).toMatch(/name:\s*TEAMS_BOT_APP_ID\s*\n\s*value:\s*"00000000-1111-4222-8333-444444444444"/);
      expect(d).toMatch(/name:\s*TEAMS_BOT_APP_SECRET\s*\n\s*valueFrom:\s*\n\s*secretKeyRef:\s*\n\s*name:\s*teams-bot\s*\n\s*key:\s*teams-bot-app-secret\s*\n/);
      expect(d).toMatch(/name:\s*TEAMS_BOT_TENANT_ID\s*\n\s*value:\s*"contoso\.example"/);
      expect(d).toMatch(/name:\s*MEETINGS_DISABLED\s*\n\s*value:\s*"1"/);
      expect(d).toMatch(/name:\s*MEETINGS_AUDIO_FALLBACK_ENABLED\s*\n\s*value:\s*"1"/);
      expect(d).toMatch(/name:\s*MEETINGS_TRANSCRIPT_RETENTION_DAYS\s*\n\s*value:\s*"0"/);
    }
    expect(findDoc(on, 'Deployment', '-relay')!).not.toMatch(/TEAMS_BOT_|MEETINGS_/);

    const some = render({ teams: { bot: { appId: 'abc' } }, meetings: { transcriptRetentionDays: 30 } });
    const be = findDoc(some, 'Deployment', '-backend')!;
    expect(be).toMatch(/name:\s*MEETINGS_TRANSCRIPT_RETENTION_DAYS\s*\n\s*value:\s*"30"/);
    expect(be).not.toMatch(/TEAMS_BOT_APP_SECRET|TEAMS_BOT_TENANT_ID|MEETINGS_DISABLED|MEETINGS_AUDIO_FALLBACK_ENABLED/);

    expect(renderError({ meetings: { transcriptRetentionDays: 'forever' } })).toContain('meetings.transcriptRetentionDays must be a whole number');
  });

  it('C23 telephony values map to exactly the SUP-7 env names; credentials only ever from a Secret', () => {
    const names = [
      'TELEPHONY_PROVIDER', 'TELEPHONY_PUBLIC_URL', 'TELEPHONY_TRANSCRIPT_RETENTION_DAYS', 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN',
      'TELNYX_API_KEY', 'TELNYX_PUBLIC_KEY', 'TELNYX_CONNECTION_ID', 'TELNYX_MESSAGING_PROFILE_ID',
    ];
    expect(helperNames('digby.telephonyEnv').sort()).toEqual([...names].sort());
    const cfg = read(path.join(BACKEND_DIR, 'src', 'modules', 'crossmodel', 'telephony', 'telephony-config.ts'));
    const doc = read(path.join(REPO_ROOT, 'docs', 'TELEPHONY.md'));
    for (const n of names) {
      expect({ n, inConfig: cfg.includes(n) }).toEqual({ n, inConfig: true });
      expect({ n, inDoc: doc.includes(n) }).toEqual({ n, inDoc: true });
      expect({ n, forwards: composeForwards(n) }).toEqual({ n, forwards: 2 }); // compose: backend + worker
    }
    const h = read(HELPER);
    for (const secret of ['TWILIO_AUTH_TOKEN', 'TELNYX_API_KEY']) {
      expect(h).toMatch(new RegExp(`name: ${secret}\\s*\\n\\s*valueFrom:\\s*\\n\\s*secretKeyRef:`));
      expect(h).not.toMatch(new RegExp(`name: ${secret}\\s*\\n\\s*value:`));
    }
    const v = read(VALUES);
    const block = v.slice(v.indexOf('\ntelephony:'), v.indexOf('\nskillRegistry:'));
    for (const key of ['provider: ""', 'publicUrl: ""', 'transcriptRetentionDays: ""', 'accountSid: ""', 'authTokenRef:', 'key: twilio-auth-token', 'apiKeyRef:', 'key: telnyx-api-key', 'publicKey: ""', 'connectionId: ""']) {
      expect(block).toContain(key);
    }
    expect(block).not.toMatch(/^\s+(authToken|apiKey):/m);
    const b = tpl('backend.yaml');
    expect(b.split('include "digby.telephonyEnv"').length - 1).toBe(2);
    expect(b.slice(b.indexOf('---- relay ----'), b.indexOf('---- worker ----'))).not.toContain('telephonyEnv');
  });

  maybe('C23b telephony env renders only when set, on backend and worker; a bad provider or retention fails', () => {
    expect(render()).not.toMatch(/TELEPHONY_|TWILIO_|TELNYX_/);
    const on = render({ telephony: { provider: 'twilio', publicUrl: 'https://digby.example.test', transcriptRetentionDays: 0, twilio: { accountSid: 'AC00000000000000000000000000000000', authTokenRef: { name: 'twilio' } } } });
    for (const name of ['-backend', '-worker']) {
      const d = findDoc(on, 'Deployment', name)!;
      expect(d).toMatch(/name:\s*TELEPHONY_PROVIDER\s*\n\s*value:\s*"twilio"/);
      expect(d).toMatch(/name:\s*TELEPHONY_TRANSCRIPT_RETENTION_DAYS\s*\n\s*value:\s*"0"/);
      expect(d).toMatch(/name:\s*TWILIO_AUTH_TOKEN\s*\n\s*valueFrom:\s*\n\s*secretKeyRef:\s*\n\s*name:\s*twilio\s*\n\s*key:\s*twilio-auth-token\s*\n/);
    }
    expect(findDoc(on, 'Deployment', '-relay')!).not.toMatch(/TELEPHONY_|TWILIO_/);
    expect(renderError({ telephony: { provider: 'carrier-pigeon' } })).toContain('telephony.provider must be twilio or telnyx');
    expect(renderError({ telephony: { transcriptRetentionDays: 'forever' } })).toContain('telephony.transcriptRetentionDays must be a whole number');
  });

  it('C24 airgap.enabled maps to DIGBY_AIRGAP=1, a value the backend reads', () => {
    expect(helperNames('digby.airgapEnv')).toEqual(['DIGBY_AIRGAP']);
    expect(read(HELPER)).toMatch(/name: DIGBY_AIRGAP\s*\n\s*value: "1"/);
    // connectors/airgap.ts is the one runtime flag, and "1" is a value it accepts.
    const flag = read(path.join(BACKEND_DIR, 'src', 'modules', 'crossmodel', 'connectors', 'airgap.ts'));
    expect(flag).toContain('env.DIGBY_AIRGAP');
    expect(flag).toContain("v === '1'");
    expect(composeForwards('DIGBY_AIRGAP')).toBe(2); // compose: backend + worker
    expect(read(path.join(REPO_ROOT, 'docs', 'SELF_HOST.md'))).toContain('airgap.enabled');
    const v = read(VALUES);
    const block = v.slice(v.indexOf('\nairgap:'), v.indexOf('\nnetworkPolicy:'));
    expect(block).toMatch(/^airgap:\s*\n\s+enabled: false\s*$/m);
    const b = tpl('backend.yaml');
    expect(b.split('include "digby.airgapEnv"').length - 1).toBe(2);
    expect(b.slice(b.indexOf('---- relay ----'), b.indexOf('---- worker ----'))).not.toContain('airgapEnv');
  });

  it('C25 skillRegistry values map to the ENG-20 env names; the signing key only ever from a mounted Secret', () => {
    const names = ['DIGBY_SKILL_REGISTRY_SIGNING_KEY_FILE', 'DIGBY_SKILL_REGISTRY_TRUSTED_KEYS'];
    expect(helperNames('digby.skillRegistryEnv').sort()).toEqual([...names].sort());
    const keys = read(path.join(BACKEND_DIR, 'src', 'modules', 'crossmodel', 'skills', 'registry-keys.ts'));
    const doc = read(path.join(REPO_ROOT, 'docs', 'SELF_HOST.md'));
    for (const n of names) {
      expect({ n, inKeys: keys.includes(`'${n}'`) }).toEqual({ n, inKeys: true });
      expect({ n, inDoc: doc.includes(n) }).toEqual({ n, inDoc: true });
      expect({ n, forwards: composeForwards(n) }).toEqual({ n, forwards: 2 }); // compose: backend + worker
    }
    expect(doc).toContain('skillRegistry');
    // The chart never renders the inline private key: the file form only.
    const h = read(HELPER);
    expect(h).not.toMatch(/- name: DIGBY_SKILL_REGISTRY_SIGNING_KEY\s*\n/);
    expect(h).toContain('skillRegistry.signingKey is not supported');
    // The _FILE path is where backend.yaml mounts the Secret's key, on backend + worker.
    const file = h.match(/name: DIGBY_SKILL_REGISTRY_SIGNING_KEY_FILE\s*\n\s*value:\s*(\S+)/)?.[1] ?? '';
    expect(file).toBe('/etc/digby/skill-registry/signing-key.pem');
    const b = tpl('backend.yaml');
    expect(b.split('{ name: skill-registry-signing-key, mountPath: /etc/digby/skill-registry, readOnly: true }').length - 1).toBe(2);
    expect(b.split('path: signing-key.pem').length - 1).toBe(2);
    expect(b.split('include "digby.skillRegistryEnv"').length - 1).toBe(2);
    expect(b.slice(b.indexOf('---- relay ----'), b.indexOf('---- worker ----'))).not.toMatch(/skillRegistry|skill-registry/);
    const v = read(VALUES);
    const block = v.slice(v.indexOf('\nskillRegistry:'), v.indexOf('\nairgap:'));
    for (const key of ['signingKeyRef:', 'name: ""', 'key: skill-registry-signing-key', 'trustedKeys: ""']) expect(block).toContain(key);
    expect(block).not.toMatch(/^\s+signingKey:/m);
  });

  maybe('C24b/C25b air-gap and skill-registry env render only when set, on backend and worker; a plain signing key fails', () => {
    expect(render()).not.toMatch(/DIGBY_AIRGAP|DIGBY_SKILL_REGISTRY_|skill-registry/);

    const on = render({
      airgap: { enabled: true },
      skillRegistry: {
        signingKeyRef: { name: 'skill-reg' },
        trustedKeys: [`Partner Digby=${'0'.repeat(64)}`, `Lab=${'A'.repeat(43)}=`],
      },
    });
    for (const name of ['-backend', '-worker']) {
      const d = findDoc(on, 'Deployment', name)!;
      expect(d).toMatch(/name:\s*DIGBY_AIRGAP\s*\n\s*value:\s*"1"/);
      expect(d).toMatch(/name:\s*DIGBY_SKILL_REGISTRY_SIGNING_KEY_FILE\s*\n\s*value:\s*\/etc\/digby\/skill-registry\/signing-key\.pem\s*\n/);
      // A list is joined with newlines (YAML "\n" in a double-quoted scalar).
      expect(d).toMatch(/name:\s*DIGBY_SKILL_REGISTRY_TRUSTED_KEYS\s*\n\s*value:\s*"Partner Digby=0{64}\\nLab=A{43}="/);
      expect(d).toContain('{ name: skill-registry-signing-key, mountPath: /etc/digby/skill-registry, readOnly: true }');
      expect(d).toMatch(/- name:\s*skill-registry-signing-key\s*\n\s*secret:\s*\n\s*secretName:\s*skill-reg\s*\n\s*items:\s*\n\s*- key:\s*skill-registry-signing-key\s*\n\s*path:\s*signing-key\.pem/);
      expect(d).not.toMatch(/name:\s*DIGBY_SKILL_REGISTRY_SIGNING_KEY\s*\n/);
    }
    expect(findDoc(on, 'Deployment', '-relay')!).not.toMatch(/DIGBY_AIRGAP|DIGBY_SKILL_REGISTRY_|skill-registry/);

    // Trusted keys alone (a string): no signing key, no mount, no air-gap flag.
    const some = render({ skillRegistry: { trustedKeys: `Partner Digby=${'A'.repeat(43)}=` } });
    const be = findDoc(some, 'Deployment', '-backend')!;
    expect(be).toMatch(/name:\s*DIGBY_SKILL_REGISTRY_TRUSTED_KEYS\s*\n\s*value:\s*"Partner Digby=A{43}="/);
    expect(be).not.toMatch(/SIGNING_KEY_FILE|skill-registry-signing-key|DIGBY_AIRGAP/);
    // A custom key name in the Secret is used as given; the file name stays.
    const custom = render({ skillRegistry: { signingKeyRef: { name: 'reg', key: 'ed25519.pem' } } });
    expect(findDoc(custom, 'Deployment', '-worker')!).toMatch(/secretName:\s*reg\s*\n\s*items:\s*\n\s*- key:\s*ed25519\.pem\s*\n\s*path:\s*signing-key\.pem/);

    expect(renderError({ skillRegistry: { signingKey: '-----BEGIN PRIVATE KEY-----' } })).toContain('skillRegistry.signingKey is not supported');
    expect(renderError({ skillRegistry: { trustedKeys: { partner: 'x' } } })).toContain('skillRegistry.trustedKeys must be a string or a list');
  });

  it('C26 mcp.yaml deploys ONE consolidated mcp-connectors Service on port 8000 and wires *_MCP_URL', () => {
    const mcp = tpl('mcp.yaml');
    expect(mcp).toContain('name: {{ $fullname }}-mcp-connectors');
    expect(mcp).toContain('.Values.images.mcpConnectors');
    expect(mcp).toContain('containerPort: 8000');
    expect(mcp).toContain('port: 8000');
    expect(mcp).toContain('name: MCP_CONNECTORS');
    expect(mcp).toContain('include "digby.appEnv"');
    expect(mcp).not.toMatch(/881[1-6]/);
    // Retired per-connector image keys must stay gone from values.yaml.
    const v = read(VALUES);
    expect(v).toContain('mcpConnectors:');
    for (const retired of ['googleMcp:', 'githubMcp:', 'xMcp:', 'slackMcp:', 'asanaMcp:', 'discordMcp:']) {
      expect(v).not.toContain(retired);
    }
    // Helper wires <NAME>_MCP_URL on both backend and worker.
    const h = read(HELPER);
    expect(h).toContain('define "digby.mcpConnectorsEnv"');
    expect(h).toContain('http://%s-mcp-connectors:8000/%s/mcp');
    const backendTpl = tpl('backend.yaml');
    expect((backendTpl.match(/include "digby\.mcpConnectorsEnv"/g) ?? []).length).toBe(2);
  });

  maybe('C26b mcp-connectors renders ONLY when at least one connector is enabled, and wires *_MCP_URL', () => {
    // Default (all false): no mcp-connectors workload and no *_MCP_URL overrides.
    const off = render();
    expect(findDoc(off, 'Deployment', '-mcp-connectors')).toBeUndefined();
    expect(findDoc(off, 'Service', '-mcp-connectors')).toBeUndefined();
    expect(findDoc(off, 'Deployment', '-backend')!).not.toMatch(/_MCP_URL/);

    const on = render({
      images: {
        ...baseImages(),
        mcpConnectors: {
          repository: 'ghcr.io/o/mcp-connectors',
          tag: '1.1.0',
          digest: `sha256:${'1'.repeat(64)}`,
        },
      },
      mcp: { connectors: { github: true, slack: true } },
    });
    const dep = findDoc(on, 'Deployment', '-mcp-connectors')!;
    const svc = findDoc(on, 'Service', '-mcp-connectors')!;
    expect(dep).toBeDefined();
    expect(svc).toBeDefined();
    expect(dep).toContain('image: ghcr.io/o/mcp-connectors:1.1.0');
    expect(dep).toMatch(/name:\s*MCP_CONNECTORS\s*\n\s*value:\s*"github,slack"/);
    expect(dep).toMatch(/name:\s*DIGBY_INSTANCE\s*\n\s*value:\s*"?selfhost"?/);
    expect(dep).toContain('containerPort: 8000');
    expect(svc).toContain('port: 8000');
    for (const workload of ['-backend', '-worker']) {
      const doc = findDoc(on, 'Deployment', workload)!;
      expect(doc).toMatch(/name:\s*GITHUB_MCP_URL\s*\n\s*value:\s*"http:\/\/t-digby-mcp-connectors:8000\/github\/mcp"/);
      expect(doc).toMatch(/name:\s*SLACK_MCP_URL\s*\n\s*value:\s*"http:\/\/t-digby-mcp-connectors:8000\/slack\/mcp"/);
      expect(doc).not.toMatch(/GOOGLE_MCP_URL/);
    }
  });

  it('C17 observability values map to exactly the SEC-6 env names', () => {
    const names = [
      'OTEL_EXPORTER_OTLP_ENDPOINT', 'OTEL_EXPORTER_OTLP_HEADERS', 'LANGFUSE_HOST',
      'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY', 'LANGFUSE_CAPTURE_CONTENT',
    ];
    const h = read(HELPER);
    const start = h.indexOf('define "digby.observabilityEnv"');
    const block = h.slice(start, h.indexOf('define "digby.ldapEnv"'));
    const rendered = [...block.matchAll(/- name:\s*([A-Z_]+)/g)].map((x) => x[1]);
    expect(rendered.sort()).toEqual([...names].sort());
    // Documented by the SEC-6 doc and read by the backend's telemetry config.
    const doc = read(path.join(REPO_ROOT, 'docs', 'OBSERVABILITY.md'));
    const cfg = read(path.join(BACKEND_DIR, 'src', 'utils', 'telemetry', 'config.ts'));
    for (const n of names) {
      expect(doc).toContain(n);
      expect(cfg).toContain(n);
    }
    const v = read(VALUES);
    expect(v).toMatch(/^observability:\s*$/m);
    const block2 = v.slice(v.indexOf('\nobservability:'), v.indexOf('\nldap:'));
    for (const key of ['endpoint:', 'headersSecretRef:', 'host:', 'secretRef:', 'captureContent: false', 'collectors: []']) {
      expect(block2).toContain(key);
    }
  });

  maybe('C17b exporters render only when set; the collector egress rule is opt-in, selector-bound, never an ipBlock', () => {
    const def = render();
    expect(def).not.toMatch(/OTEL_EXPORTER_OTLP|LANGFUSE_/);
    const np0 = findDoc(def, 'NetworkPolicy', 'default-deny-egress')!;
    expect((np0.match(/^\s+- to:/gm) ?? []).length).toBe(2); // DNS + same namespace

    const on = render({
      observability: {
        otlp: { endpoint: 'http://otel.obs.svc:4318', headersSecretRef: { name: 'otel-auth', key: 'h' } },
        langfuse: { host: 'http://lf.obs.svc:3000', secretRef: { name: 'lf' }, captureContent: true },
        collectors: [{
          podSelector: { 'app.kubernetes.io/name': 'otel' },
          namespaceSelector: { 'kubernetes.io/metadata.name': 'obs' },
          ports: [{ port: 4318 }],
        }],
      },
    });
    for (const name of ['-backend', '-worker']) {
      const d = findDoc(on, 'Deployment', name)!;
      expect(d).toMatch(/name:\s*OTEL_EXPORTER_OTLP_ENDPOINT\s*\n\s*value:\s*"http:\/\/otel\.obs\.svc:4318"/);
      expect(d).toMatch(/name:\s*OTEL_EXPORTER_OTLP_HEADERS\s*\n\s*valueFrom:\s*\n\s*secretKeyRef:\s*\n\s*name:\s*otel-auth\s*\n\s*key:\s*h\s*\n/);
      expect(d).toMatch(/name:\s*LANGFUSE_PUBLIC_KEY[\s\S]*?key:\s*public-key/);
      expect(d).toMatch(/name:\s*LANGFUSE_SECRET_KEY[\s\S]*?key:\s*secret-key/);
      expect(d).toMatch(/name:\s*LANGFUSE_CAPTURE_CONTENT\s*\n\s*value:\s*"true"/);
    }
    const np = findDoc(on, 'NetworkPolicy', 'default-deny-egress')!;
    expect((np.match(/^\s+- to:/gm) ?? []).length).toBe(3);
    expect(np).toMatch(/app\.kubernetes\.io\/name:\s*otel\s*$/m);
    expect(np).toMatch(/kubernetes\.io\/metadata\.name:\s*obs/);
    expect(np).toMatch(/port:\s*4318/);
    expect(np).not.toMatch(/^\s*-?\s*ipBlock:/m);

    expect(renderError({ observability: { collectors: [{ ports: [{ port: 4318 }] }] } })).toContain('podSelector is required');
    expect(renderError({ observability: { collectors: [{ podSelector: { a: 'b' } }] } })).toContain('ports is required');
  });

  it('C18 the CI values are obviously fake, and ci/ stays out of the packaged chart', () => {
    const ci = read(CI_VALUES);
    // Every secret-shaped value says so.
    const secretish = ci.split('\n').filter((l) => /^\s+[A-Z_]*(SECRET|KEY|HEADERS|PASSWORD)[A-Z_]*:\s*\S/.test(l));
    expect(secretish.length).toBeGreaterThanOrEqual(5);
    for (const l of secretish) expect(l).toContain('ci-not-a-secret');
    expect(ci).toMatch(/^\s+password:\s*ci-not-a-secret\s*$/m);
    // Placeholder digests only — the workflow supplies the real ones.
    const digests = [...ci.matchAll(/digest:\s*"([^"]+)"/g)].map((x) => x[1]);
    expect(digests.length).toBe(6);
    for (const d of digests) expect(d).toBe(`sha256:${'0'.repeat(64)}`);
    expect(ci).toMatch(/^imagePullPolicy:\s*Never\s*$/m);
    expect(read(path.join(CHART, '.helmignore'))).toMatch(/^ci\/$/m);
  });

  maybe('C18b helm template renders with the CI values (the same file the kind run installs)', () => {
    const out = execFileSync('helm', ['template', 'digby', CHART, '-n', 'digby', '-f', CI_VALUES], {
      cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    expect(findDoc(out, 'Secret', 'digby-env')).toBeDefined();
    expect(findDoc(out, 'Job', 'digby-migrate')).toBeDefined();
    const images = out.split('\n').filter((l) => /^\s+image:/.test(l)).map((l) => l.trim());
    expect(images.length).toBeGreaterThanOrEqual(8);
    for (const l of images) expect(l).toMatch(/^image: digby-ci\/[a-z]+:ci(-build)?$/);
    // The names the workflow port-forwards to and execs into.
    for (const n of ['digby-backend', 'digby-frontend', 'digby-caddy']) {
      expect(findDoc(out, 'Service', n)).toBeDefined();
    }
  });

  it('C19 ldap values map to the LDAP_* names the backend reads', () => {
    const h = read(HELPER);
    const block = h.slice(h.indexOf('define "digby.ldapEnv"'));
    const names = [...block.matchAll(/- name:\s*([A-Z_]+)/g)].map((x) => x[1]);
    expect(names.length).toBeGreaterThanOrEqual(10);
    const cfg = read(path.join(BACKEND_DIR, 'src', 'modules', 'auth', 'ldap', 'ldap-config.ts'));
    for (const n of names) expect(cfg).toContain(`'${n}'`);
  });

  maybe('C19b ldap env renders only when set, and the CA bundle is mounted from its Secret', () => {
    expect(render()).not.toMatch(/LDAP_/);
    const out = render({
      ldap: {
        url: 'ldaps://dc1.corp.example:636', bindDn: 'cn=svc,dc=corp,dc=example',
        bindPasswordSecretRef: { name: 'ldap-bind' }, searchBase: 'dc=corp,dc=example',
        userFilterAttr: 'sAMAccountName', caSecretRef: { name: 'ldap-ca', key: 'ca.pem' },
      },
    });
    const be = findDoc(out, 'Deployment', '-backend')!;
    expect(be).toMatch(/name:\s*LDAP_URL\s*\n\s*value:\s*"ldaps:\/\/dc1\.corp\.example:636"/);
    expect(be).toMatch(/name:\s*LDAP_BIND_PASSWORD\s*\n\s*valueFrom:\s*\n\s*secretKeyRef:\s*\n\s*name:\s*ldap-bind/);
    expect(be).toMatch(/name:\s*LDAP_CA_FILE\s*\n\s*value:\s*\/etc\/digby\/ldap\/ca\.crt/);
    expect(be).toMatch(/secretName:\s*ldap-ca[\s\S]*?key:\s*ca\.pem\s*\n\s*path:\s*ca\.crt/);
    expect(be).not.toMatch(/LDAP_ALLOW_INSECURE/);
    // The web process signs people in; the worker never needs the bind password.
    expect(findDoc(out, 'Deployment', '-worker')!).not.toMatch(/LDAP_/);
  });
});