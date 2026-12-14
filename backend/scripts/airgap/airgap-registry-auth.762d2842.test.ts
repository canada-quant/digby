/**
 * airgap-registry-auth.762d2842.test.ts — the gate must NAME the missing
 * package-access grant instead of guessing "is it published?" (defect family
 * airgap-gate-registry-auth, ticket 762d2842).
 *
 * Ported from the private upstream tree's pin test (same ticket). The login
 * step self-diagnoses: docker login SUCCEEDS for any well-formed credential,
 * so a repository whose Actions token lacks package READ access goes green at
 * login and dies at the first pull with a manifest 403. The probe performs
 * docker's own token exchange (Basic auth at /token -> a registry JWT) and GETs
 * the manifest (body discarded):
 * 200 readable / 403 denied / 404 unpublished. A raw GitHub token
 * as a Bearer header is REJECTED by the ghcr v2 API, so the exchange form is
 * required or the probe false-positives.
 *
 * LEGS (public-tree scope)
 *   L1 the workflow (.github/workflows/airgap-gate.yml) self-diagnoses at login
 *   time and carries the lockstep markers, and no private-owner markers.
 *   L3 every `run:` block in the workflow parses under bash -n (the probe is
 *   new shell in a CI-critical file).
 *
 * The upstream test's R1-R3 replay legs drive build-bundle.sh's 403
 * classification and L2/L4 read the private export rules; neither subject
 * exists in this tree yet, so those legs are not carried here.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'airgap-gate.yml');

const workflowText = readFileSync(WORKFLOW, 'utf-8');

/** Extract every YAML block scalar body (`key: |`) — same extractor contract as workflow-shell-syntax.test.ts. */
function extractBlockScalars(text: string): Array<{ line: number; body: string }> {
  const lines = text.split('\n');
  const blocks: Array<{ line: number; body: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const header = /^(\s*)[A-Za-z_][\w-]*:\s*\|[-+]?\s*$/.exec(lines[i]);
    if (!header) continue;
    const headerIndent = header[1].length;
    const bodyLines: string[] = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const line = lines[j];
      if (line.trim() === '') { bodyLines.push(''); continue; }
      const indent = line.length - line.trimStart().length;
      if (indent <= headerIndent) break;
      bodyLines.push(line.slice(Math.min(headerIndent + 2, indent)));
    }
    blocks.push({ line: i + 1, body: bodyLines.join('\n') });
    i = j - 1;
  }
  return blocks;
}

/** bash -n the given script text; null = parses, else bash's stderr. */
function bashParseError(script: string): string | null {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'airgap-parse-'));
  const file = path.join(dir, 'block.sh');
  try {
    writeFileSync(file, script, 'utf-8');
    try {
      execFileSync('bash', ['-n', file], { stdio: 'pipe' });
      return null;
    } catch (err) {
      const e = err as { stderr?: Buffer | string };
      return e.stderr ? e.stderr.toString() : 'bash -n failed';
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('airgap registry-auth self-diagnosis (ticket 762d2842)', () => {
  it('L1 — the workflow self-diagnoses and carries the lockstep markers', () => {
    expect(workflowText).toContain('packages: read');
    expect(workflowText).toContain('docker login ghcr.io');
    expect(workflowText).toContain('ghcr.io/token?scope=repository:canada-quant/digby-backend:pull&service=ghcr.io');
    expect(workflowText).toContain('ghcr.io/v2/canada-quant/digby-backend/manifests/$V');
    expect(workflowText).toContain('Manage Actions access');
    expect(workflowText).toContain("cron: '17 6 * * *'");
    // the probe rides the workflow-level env pair, never a re-interpolated
    // copy of it (a duplicated pair drifts from the build)
    expect(workflowText).toContain('for V in "$FROM_VERSION" "$TO_VERSION"');
    // only org package names — no private owner markers
    expect(workflowText).not.toMatch(/pasta[-_ ]paul/i);
    // the registry JWT never appears on a command line: no `-H` argv form
    // carries it, and the manifest probe takes it from a stdin curl config
    // (-K -). docker login already reads the token with --password-stdin; the
    // JWT exchanged for it is just as secret.
    expect(workflowText).not.toMatch(/-H\s+"?Authorization: Bearer \$JWT/);
    const lines = workflowText.split('\n');
    const probe = lines.findIndex((l) => l.includes('manifests/$V'));
    expect(probe).toBeGreaterThan(0);
    const probeWindow = lines.slice(probe - 3, probe + 1).join('\n');
    expect(probeWindow).toContain('header = "Authorization: Bearer %s"');
    expect(probeWindow).toMatch(/printf[^\n]*\$JWT[^\n]*\n[^\n]*curl -sS -K -/);
  });

  it('L3 — every run: block in the workflow parses under bash -n (the probe is new shell in a CI-critical file)', () => {
    const blocks = extractBlockScalars(workflowText);
    expect(blocks.length).toBeGreaterThan(15); // not a vacuous pass
    const failures = blocks
      .map((b) => (b.body.trim() === '' ? `block at line ${b.line}: EMPTY body` : bashParseError(b.body) ? `block at line ${b.line}: ${bashParseError(b.body)}` : null))
      .filter((f): f is string => f !== null);
    expect(failures).toEqual([]);
  }, 120_000);
});
