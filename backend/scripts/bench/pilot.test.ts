/**
 * ENG-16: `scripts/bench/pilot.sh`, the one-command benchmark pilot.
 *
 * The pilot spends real model money, so the properties that matter are pinned
 * through its --dry-run output:
 *   - every `npm run bench` run carries --limit and --max-usd (never uncapped);
 *   - models default to the keys present in .env, and key values are never printed;
 *   - the SWE-bench artefact names it builds match the bench's own modelSlugOf;
 *   - bad input stops before any step.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { modelSlugOf } from '../../src/modules/digby/evals/bench/types';

const SCRIPT = path.resolve(__dirname, '../../../scripts/bench/pilot.sh');
const SECRET = 'zk-test-value-must-never-print';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'bench-pilot-'));
  writeFileSync(path.join(dir, 'docker-compose.selfhost.published.yml'), 'name: digby-selfhost\n');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function pilot(args: string[], envFile?: string) {
  if (envFile !== undefined) writeFileSync(path.join(dir, '.env'), envFile);
  const env = { ...process.env };
  delete env.BASH_ENV;
  delete env.ENV;
  delete env.DEEPSEEK_API_KEY;
  delete env.ZAI_API_KEY;
  delete env.MOONSHOT_API_KEY;
  const r = spawnSync('bash', [SCRIPT, ...args], { cwd: dir, env, encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const benchRuns = (out: string) =>
  out.split('\n').filter(l => l.startsWith('+ docker compose') && l.includes(' npm run bench -- --suite '));

describe('pilot.sh --dry-run', () => {
  it('caps every bench run with --limit and --max-usd, for both suites', () => {
    const { code, out } = pilot(['--suite', 'both', '--model', 'glm-5.3', '--limit', '3', '--max-usd', '2.5', '--dry-run'], '');
    expect(code).toBe(0);
    const runs = benchRuns(out);
    expect(runs).toHaveLength(2);
    for (const l of runs) {
      expect(l).toContain('--limit 3');
      expect(l).toContain('--max-usd 2.5');
      expect(l).toContain('--model glm-5.3');
    }
    // Each download is validated offline before it is run.
    expect(out.indexOf('validate --suite terminal-bench')).toBeLessThan(out.indexOf('--suite terminal-bench --tasks /bench/terminal-bench-2 --model'));
    expect(out.indexOf('validate --suite swe-bench-verified')).toBeLessThan(out.indexOf('--suite swe-bench-verified --tasks /bench/swe-bench-verified.jsonl --model'));
  });

  it('defaults to the models whose key is set in .env, and never prints a key', () => {
    const { code, out } = pilot(['--dry-run'], `ZAI_API_KEY="${SECRET}" # Z.ai\nMOONSHOT_API_KEY=\n`);
    expect(code).toBe(0);
    expect(out).toContain('models=glm-5.3 ');
    expect(out).not.toContain('kimi-k3');
    expect(out).not.toContain(SECRET);
    const both = pilot(['--dry-run'], `ZAI_API_KEY=${SECRET}\nMOONSHOT_API_KEY=${SECRET}\n`);
    expect(both.out).toContain('models=glm-5.3 kimi-k3 ');
    expect(both.out).not.toContain(SECRET);
  });

  it('refuses to start with no model, and never runs uncapped', () => {
    const none = pilot(['--dry-run'], 'ZAI_API_KEY=\n');
    expect(none.code).toBe(2);
    expect(none.out).toContain('no model to run');
    expect(none.out).not.toContain('+ ');
    for (const bad of ['0', '-1', 'none', '']) {
      const r = pilot(['--model', 'glm-5.3', '--max-usd', bad, '--dry-run'], '');
      expect(r.code).toBe(2);
      expect(r.out).not.toContain('+ ');
    }
    expect(pilot(['--model', 'glm-5.3', '--limit', '0', '--dry-run'], '').code).toBe(2);
    expect(pilot(['--model', 'glm-5.3', '--suite', 'all', '--dry-run'], '').code).toBe(2);
    expect(pilot(['--model', 'glm-5.3', '--tb2-ref', 'main;rm', '--dry-run'], '').code).toBe(2);
  });

  it('names SWE-bench artefacts exactly as the bench does (modelSlugOf)', () => {
    const labels = ['glm-5.3', 'gw:Kimi::K3', 'local/qwen3 coder:30b', 'seat:coding_default'];
    const args = ['--suite', 'swe-bench-verified', '--swe-harness', '--dry-run'];
    for (const m of labels) args.push('--model', m);
    const { code, out } = pilot(args, '');
    expect(code).toBe(0);
    for (const m of labels) {
      const slug = modelSlugOf(m);
      expect(out).toContain(`--predictions_path out/swe-pilot/predictions-${slug}.jsonl`);
      expect(out).toContain(`--swe-report /bench/digby-${slug}.digby-pilot.json`);
    }
  });

  it('mounts the workspace volume outside /app for Terminal-Bench (link mode)', () => {
    const { out } = pilot(['--model', 'glm-5.3', '--dry-run'], '');
    const [run] = benchRuns(out);
    expect(run).toContain('-v digby_coding_workspaces:/bench-ws -e CODING_WORKSPACE_ROOT=/bench-ws');
  });
});
