/**
 * helm-kind-workflow.test.ts — pins the live-cluster chart workflow
 * (.github/workflows/helm-kind.yml, roadmap SEC-7) without running it.
 *
 * The workflow needs Docker and kind, so a broken one is otherwise found only
 * by a red run on a PR that touched charts/** — after a ~10 minute build. These
 * legs catch the cheap mistakes first:
 *
 *   K1 it parses as YAML (js-yaml when present; skipped loudly otherwise) and
 *      every `run:` block parses under `bash -n`
 *   K2 triggers: PRs touching charts/**, docker/images/** or the workflow, a
 *      nightly schedule and workflow_dispatch — never push, never
 *      pull_request_target (which would hand PR code a privileged token)
 *   K3 every action is first-party and pinned by full commit SHA, with the tag
 *      in a comment; there is no third-party action
 *   K4 kind, kubectl and helm are downloaded binaries checked against sha256
 *      values in the file, and the kind node image is pinned by digest
 *   K5 every job has a hard timeout and the critical path stays inside ~30 min
 *   K6 it is NOT a required check (.github/maintainer/policy.json) and has
 *      read-only permissions
 *   K7 it installs charts/digby/ci/kind-values.yaml and refuses to install
 *      while a placeholder digest survives
 *   K8 the checks the roadmap item names are all present
 *   K9 actionlint passes (skipped loudly when actionlint is not installed)
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'helm-kind.yml');
const POLICY = path.join(REPO_ROOT, '.github', 'maintainer', 'policy.json');
const text = readFileSync(WORKFLOW, 'utf8');

/** Same extractor as workflow-shell-syntax.test.ts: every `key: |` block body. */
function extractBlockScalars(src: string): Array<{ line: number; body: string }> {
  const lines = src.split('\n');
  const blocks: Array<{ line: number; body: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const header = /^(\s*)[A-Za-z_][\w-]*:\s*\|[-+]?\s*$/.exec(lines[i]);
    if (!header) continue;
    const headerIndent = header[1].length;
    const body: string[] = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const line = lines[j];
      if (line.trim() === '') { body.push(''); continue; }
      const indent = line.length - line.trimStart().length;
      if (indent <= headerIndent) break;
      body.push(line.slice(Math.min(headerIndent + 2, indent)));
    }
    blocks.push({ line: i + 1, body: body.join('\n') });
    i = j - 1;
  }
  return blocks;
}

function tryRequire(name: string): any | null {
  try {
    return require(name);
  } catch {
    return null;
  }
}
const yaml = tryRequire('js-yaml');

function hasBin(bin: string, args: string[]): boolean {
  try {
    execFileSync(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    return true;
  } catch {
    return false;
  }
}

describe('.github/workflows/helm-kind.yml', () => {
  let tmp: string;
  beforeAll(() => { tmp = mkdtempSync(path.join(os.tmpdir(), 'helm-kind-wf-')); });
  afterAll(() => { if (tmp) rmSync(tmp, { recursive: true, force: true }); });

  const parsed = yaml ? yaml.load(text) : null;

  (yaml ? it : it.skip)('K1 parses as YAML into the expected shape', () => {
    expect(parsed).toBeTruthy();
    expect(Object.keys(parsed.jobs).sort()).toEqual(['build', 'kind']);
    expect(parsed.jobs.kind.needs).toBe('build');
    expect(parsed.jobs.build.strategy.matrix.image.sort())
      .toEqual(['backend', 'caddy', 'frontend', 'postgres', 'redis']);
  });
  if (!yaml) {
    console.warn('helm-kind-workflow: js-yaml is not installed — K1 YAML parse SKIPPED (the bash legs still run)');
  }

  it('K1b every run: block parses under bash -n', () => {
    const blocks = extractBlockScalars(text);
    // Many blocks, so the leg cannot pass vacuously.
    expect(blocks.length).toBeGreaterThanOrEqual(12);
    const failures: string[] = [];
    for (const b of blocks) {
      expect(b.body.trim().length).toBeGreaterThan(0);
      const f = path.join(tmp, `block-${b.line}.sh`);
      writeFileSync(f, b.body);
      try {
        execFileSync('bash', ['-n', f], { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (err: any) {
        failures.push(`line ${b.line}: ${String(err.stderr ?? err.message).trim()}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('K2 triggers: chart/image PRs, nightly and dispatch — never push or pull_request_target', () => {
    const on = text.slice(text.indexOf('\non:'), text.indexOf('\npermissions:'));
    expect(on).toMatch(/pull_request:\s*\n\s*paths:/);
    for (const p of ["'charts/**'", "'docker/images/**'", "'.github/workflows/helm-kind.yml'"]) {
      expect(on).toContain(`- ${p}`);
    }
    expect(on).toMatch(/schedule:\s*\n\s*#[^\n]*\n\s*- cron: '\d+ \d+ \* \* \*'/);
    expect(on).toMatch(/^\s{2}workflow_dispatch:/m);
    expect(on).not.toMatch(/^\s{2}push:/m);
    expect(text).not.toContain('pull_request_target');
    // The cron is off the hour (the top-of-hour scheduler queue).
    const minute = Number(on.match(/- cron: '(\d+) /)?.[1]);
    expect(minute).not.toBe(0);
  });

  it('K3 every action is first-party and pinned by full commit SHA', () => {
    const uses = [...text.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)(.*)$/gm)].map((m) => ({ ref: m[1], rest: m[2] }));
    expect(uses.length).toBeGreaterThanOrEqual(4);
    for (const u of uses) {
      expect(u.ref).toMatch(/^actions\/(checkout|upload-artifact|download-artifact)@[0-9a-f]{40}$/);
      expect(u.rest).toMatch(/#\s*v\d+\.\d+\.\d+/);
    }
    // One SHA per action: two different pins for the same action would mean a
    // half-finished bump.
    const byAction = new Map<string, Set<string>>();
    for (const u of uses) {
      const [name, sha] = u.ref.split('@');
      if (!byAction.has(name)) byAction.set(name, new Set());
      byAction.get(name)!.add(sha);
    }
    for (const [, shas] of byAction) expect(shas.size).toBe(1);
  });

  it('K4 kind, kubectl and helm are sha256-checked downloads; the node image is pinned by digest', () => {
    for (const tool of ['KIND', 'KUBECTL', 'HELM']) {
      expect(text).toMatch(new RegExp(`^\\s+${tool}_VERSION: v\\d+\\.\\d+\\.\\d+\\s*$`, 'm'));
      expect(text).toMatch(new RegExp(`^\\s+${tool}_SHA256: [0-9a-f]{64}\\s*$`, 'm'));
      expect(text).toContain(`echo "\${${tool}_SHA256}  `);
    }
    expect((text.match(/sha256sum -c -/g) ?? []).length).toBe(3);
    expect(text).toMatch(/^\s+KIND_NODE_IMAGE: kindest\/node:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}\s*$/m);
    expect(text).toContain('--image "$KIND_NODE_IMAGE"');
    // No convenience installers that bypass the pins.
    expect(text).not.toMatch(/helm\/kind-action|azure\/setup-helm|azure\/setup-kubectl|get-helm-3|\| *(ba)?sh\b/);
  });

  it('K5 every job has a hard timeout and the critical path fits the budget', () => {
    const timeouts = [...text.matchAll(/^\s{4}timeout-minutes:\s*(\d+)\s*$/gm)].map((m) => Number(m[1]));
    expect(timeouts.length).toBe(2); // build, kind
    for (const t of timeouts) expect(t).toBeLessThanOrEqual(15);
    expect(timeouts.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(30);
    // The helm calls carry their own timeouts so a hang fails inside the job.
    for (const verb of ['install', 'upgrade', 'uninstall']) {
      const at = text.search(new RegExp(`^\\s+helm ${verb} "\\$RELEASE"`, 'm'));
      expect(at).toBeGreaterThan(-1);
      // The command, including its backslash-continued lines.
      const cmd = text.slice(at).split('\n').reduce<{ out: string[]; open: boolean }>((acc, line) => {
        if (!acc.open) return acc;
        acc.out.push(line);
        acc.open = line.trimEnd().endsWith('\\');
        return acc;
      }, { out: [], open: true }).out.join('\n');
      expect({ verb, cmd }).toEqual({ verb, cmd: expect.stringMatching(/--timeout \d+m/) });
    }
  });

  it('K6 not a required check, and read-only permissions', () => {
    const policy = JSON.parse(readFileSync(POLICY, 'utf8'));
    const required: string[] = policy.required_checks;
    expect(Array.isArray(required)).toBe(true);
    const names = [...text.matchAll(/^\s{4}name:\s*(.+)$/gm)].map((m) => m[1].trim());
    expect(names.length).toBe(2);
    for (const n of names) {
      expect(n.startsWith('helm-kind · ')).toBe(true);
      expect(required.some((r) => r.startsWith('helm-kind'))).toBe(false);
    }
    expect(text).toMatch(/^permissions:\s*\n\s{2}contents: read\s*$/m);
    expect(text).not.toMatch(/^\s+(packages|id-token|pull-requests|contents): write/m);
    // Checkouts never leave a token in .git/config for later steps.
    expect((text.match(/persist-credentials: false/g) ?? []).length).toBe(2);
  });

  it('K7 installs the CI values and refuses placeholder digests', () => {
    expect(existsSync(path.join(REPO_ROOT, 'charts', 'digby', 'ci', 'kind-values.yaml'))).toBe(true);
    expect(text).toMatch(/helm install "\$RELEASE" charts\/digby[\s\S]*?-f charts\/digby\/ci\/kind-values.yaml -f "\$RUNNER_TEMP\/kind-images.yaml"/);
    expect(text).toContain("grep -q 'sha256:0000000000000000'");
    // The digest the chart gets is checked against what the node holds.
    expect(text).toContain('crictl inspecti -o json');
  });

  it('K8 every check the roadmap item names is present', () => {
    const want: Array<[string, RegExp]> = [
      ['rollout', /rollout status deployment\/"\$RELEASE-\$deploy"/],
      ['migrate job', /wait --for=condition=complete job\/"\$RELEASE"-migrate/],
      ['backend health via port-forward', /port-forward[\s\S]*?127\.0\.0\.1:14000\/health/],
      ['frontend root via port-forward', /127\.0\.0\.1:13000\//],
      ['default-deny egress policy', /get networkpolicy "\$RELEASE"-default-deny-egress/],
      ['diagnostics on failure', /- name: Diagnostics\s*\n\s*if: failure\(\)/],
      ['pod logs + events', /kubectl logs[\s\S]*?--previous[\s\S]*?|kubectl get events/],
      ['uninstall', /helm uninstall "\$RELEASE"/],
      ['postgres PVC kept', /data-"\$RELEASE"-postgres-0/],
    ];
    for (const [label, re] of want) expect({ label, ok: re.test(text) }).toEqual({ label, ok: true });
    expect(text).toContain('kubectl get events');
  });

  const ACTIONLINT = hasBin('actionlint', ['--version']);
  (ACTIONLINT ? it : it.skip)('K9 actionlint passes', () => {
    const shellcheck = hasBin('shellcheck', ['--version']) ? [] : ['-shellcheck='];
    execFileSync('actionlint', [...shellcheck, WORKFLOW], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  });
  if (!ACTIONLINT) {
    console.warn('helm-kind-workflow: actionlint is not on PATH — K9 SKIPPED');
  }
});
