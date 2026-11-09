/**
 * workflow-shell-syntax.test.ts — every `run:` shell block in the air-gap gate
 * workflow must PARSE, and this suite pins the exact parse defect that shipped
 * to CI and cost a gate run (Enterprise Phase 3, todo e1578987).
 *
 * THE DEFECT THIS EXISTS TO KILL (gate run 42425336517, 2026-11-07T23:43:16Z)
 *   The gate had reached L3 for the first time — 12 of 13 checks green, install
 *   leg running — and then the single leg `install · admin · chat · upgrade ·
 *   rollback with no egress` FAILED. The log's last two lines were:
 *
 *     /home/runner/work/_temp/….sh: line 27: unexpected EOF while looking for
 *       matching `"'
 *     register HTTP 201
 *     ##[error]Process completed with exit code 2
 *
 *   `register HTTP 201` is the tell. The L3 signup this leg exists to prove had
 *   ALREADY SUCCEEDED — the product was fine. Bash had read the whole script to
 *   EOF and failed to PARSE it, then executed what it could and exited 2. The
 *   offending source line (airgap-gate.yml:418) was:
 *
 *     … echo "::error::register returned $CODE""; exit 1; }
 *                                              ^^ a doubled quote
 *
 *   The second `"` closes the string; the string that follows runs to EOF, so
 *   the file's closing `fi`/heredocs were all swallowed as string content.
 *
 * WHY A STATIC TEST AND NOT A GATE LEG
 *   `bash -n` on the same text exits 2 in ~2ms and names the line. Discovering
 *   it through the gate costs a ~16 minute bundle build plus the no-egress
 *   install sequence. This defect survived FOUR gate runs precisely because each
 *   earlier run died upstream of L3, so L3's shell had never been parsed before.
 *   A whole-workflow parse is the only check that covers legs CI has not reached.
 *
 * LEGS
 *   W1 every `run:` block in airgap-gate.yml parses under `bash -n`
 *   W2 the workflow actually contains many such blocks (no vacuous pass)
 *   W3 NEGATIVE CONTROL: the historical pre-fix line is FLAGGED and the fixed
 *      line is not — so W1 cannot pass on an artefact of a toothless extractor
 *   W4 the extractor reads block scalars correctly: it must not silently return
 *      an empty block for a `run: |` it sees (that would make W1 vacuous per-block)
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// __dirname = <repo>/backend/scripts/airgap -> three up is the repo root.
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const GATE_WORKFLOW = path.join(REPO_ROOT, '.github', 'workflows', 'airgap-gate.yml');

/**
 * Extract the body of every YAML block scalar (`key: |`) at any indentation.
 * Returns the block's first line number and its de-indented text.
 *
 * GitHub renders a `run:` block scalar with its common leading indentation
 * stripped, so we strip `indent + 2` (the conventional two-space body offset)
 * and clamp at zero to stay safe for oddly-indented bodies.
 */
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
      if (line.trim() === '') {
        bodyLines.push('');
        continue;
      }
      const indent = line.length - line.trimStart().length;
      if (indent <= headerIndent) break; // block ends at the first shallower line
      bodyLines.push(line.slice(Math.min(headerIndent + 2, indent)));
    }

    blocks.push({ line: i + 1, body: bodyLines.join('\n') });
    i = j - 1;
  }

  return blocks;
}

/**
 * `bash -n` the given script text. Returns null when it parses, or the stderr
 * bash printed when it does not.
 */
function bashParseError(script: string): string | null {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'airgap-shell-'));
  const file = path.join(dir, 'block.sh');
  try {
    writeFileSync(file, script, 'utf8');
    execFileSync('bash', ['-n', file], { stdio: 'pipe' });
    return null;
  } catch (err) {
    const e = err as { stderr?: Buffer | string; status?: number | null };
    const stderr = e.stderr ? e.stderr.toString().trim() : '';
    // A missing `bash` binary is an environment fault, never a script fault —
    // surface it instead of silently "passing".
    if (typeof e.status !== 'number') {
      throw new Error(`could not run bash -n (is bash installed?): ${stderr || String(err)}`);
    }
    return stderr || `bash -n exited ${e.status}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('air-gap gate workflow: every run: shell block must parse', () => {
  const workflowText = readFileSync(GATE_WORKFLOW, 'utf8');
  const blocks = extractBlockScalars(workflowText);

  it('W2 — the workflow really does carry many block scalars (W1 is not vacuous)', () => {
    // The gate workflow drives a bundle build, install, upgrade and rollback in
    // shell; anything near zero here means the extractor or the file changed
    // shape and W1 would be asserting nothing.
    expect(blocks.length).toBeGreaterThan(15);
    // Each extracted body must be non-empty: an empty body can never fail a
    // parse, which would be a silent hole in W1 (see W4).
    for (const block of blocks) {
      expect(block.body.trim().length).toBeGreaterThan(0);
    }
  });

  it('W1 — every run: block parses under bash -n', () => {
    const failures = blocks
      .map((block) => {
        const error = bashParseError(block.body);
        return error ? `block at line ${block.line}: ${error}` : null;
      })
      .filter((f): f is string => f !== null);

    expect(failures).toEqual([]);
  });

  it('W3 — NEGATIVE CONTROL: the historical pre-fix line is flagged, the fix is clean', () => {
    // Verbatim from airgap-gate.yml:418 before the fix (doubled quote after
    // $CODE). This is the exact text that failed gate run 42425336517.
    const preFix = [
      'set -euo pipefail',
      'if true; then',
      '[ "$CODE" = "201" ] || { cat "$RUNNER_TEMP/reg.json"; echo "::error::register returned $CODE""; exit 1; }',
      'fi',
    ].join('\n');
    expect(bashParseError(preFix)).toContain('unexpected EOF');

    // The shipped text must be the clean one.
    const postFix = [
      'set -euo pipefail',
      'if true; then',
      '[ "$CODE" = "201" ] || { cat "$RUNNER_TEMP/reg.json"; echo "::error::register returned $CODE"; exit 1; }',
      'fi',
    ].join('\n');
    expect(bashParseError(postFix)).toBeNull();
  });

  it('W4 — the extractor reads a block body (does not hand bash an empty script)', () => {
    const sample = ['jobs:', '  a:', '    - name: x', '      run: |', '        echo one', '        echo two'].join('\n');
    const parsed = extractBlockScalars(sample);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].body).toBe('echo one\necho two');
    // …and a shell fault inside a body is still surfaced through the extractor.
    const broken = ['jobs:', '  a:', '    - name: x', '      run: |', '        echo "unclosed'].join('\n');
    expect(bashParseError(extractBlockScalars(broken)[0].body)).not.toBeNull();
  });
});