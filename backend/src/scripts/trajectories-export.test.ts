/**
 * ENG-17 — `npm run trajectories:export`: the npm entry (compiled dist first,
 * tsx fallback), the argument parser, and a dry run against fixture runs —
 * both through the pure fixture exporter and through the real CLI process
 * (no database: --fixtures).
 */

import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { promisify } from 'util';
import { exportFromFixtures, filtersOf, parseArgs } from './trajectories-export';
import { normalizeTrainingConfig } from '../modules/crossmodel/training/trajectory-settings';
import { validateTrajectoryLine } from '../modules/crossmodel/training/trajectory-schema';
import { ALL_FIXTURES } from '../modules/crossmodel/training/__fixtures__/runs';

const run = promisify(execFile);
const backendRoot = path.resolve(__dirname, '..', '..');
const secret = () => `ghp_${crypto.randomBytes(24).toString('hex').slice(0, 36)}`;

describe('entry', () => {
  it('lives under src/scripts and the npm script prefers dist/ with a tsx fallback, forwarding "$@"', () => {
    expect(fs.existsSync(path.join(backendRoot, 'src', 'scripts', 'trajectories-export.ts'))).toBe(true);
    const script: string = JSON.parse(fs.readFileSync(path.join(backendRoot, 'package.json'), 'utf8')).scripts['trajectories:export'];
    expect(script).toContain('dist/scripts/trajectories-export.js');
    expect(script).toContain('tsx src/scripts/trajectories-export.ts');
    expect(script).toMatch(/"\$@"/);
  });
});

describe('parseArgs', () => {
  it('both flag forms, repeated and comma-separated kinds, filters', () => {
    const a = parseArgs(['--since', '2026-11-01', '--until=2026-11-20', '--kind', 'coding', '--kind=chat,browser', '--min-reward', '0.25', '--has-checks', '--model=glm', '--role', 'coding', '--limit', '50', '--out', 'x.jsonl.gz']);
    expect(a.errors).toEqual([]);
    expect(a).toMatchObject({ kinds: ['coding', 'chat', 'browser'], minReward: 0.25, hasChecks: true, model: 'glm', role: 'coding', limit: 50, out: 'x.jsonl.gz', dryRun: false });
    expect(a.since?.toISOString()).toBe('2026-11-01T00:00:00.000Z');
    expect(filtersOf(a)).toMatchObject({ kinds: ['coding', 'chat', 'browser'], minReward: 0.25, hasChecks: true, limit: 50 });
    expect(filtersOf(parseArgs(['--since=2026-11-01', '--dry-run'])).kinds).toEqual(['coding', 'chat', 'computer', 'browser']);
  });

  it('reports every problem instead of guessing', () => {
    expect(parseArgs([]).errors).toEqual(['--since is required', '--out is required (a file path, or - for stdout) unless --dry-run']);
    expect(parseArgs(['--since', 'yesterday-ish', '--dry-run']).errors).toEqual(['--since needs a date (got "yesterday-ish")']);
    expect(parseArgs(['--since=2026-11-01', '--dry-run', '--kind', 'telepathy']).errors[0]).toContain('--kind must be one of');
    expect(parseArgs(['--since=2026-11-01', '--dry-run', '--min-reward', '3']).errors).toEqual(['--min-reward must be a number in [-1, 1]']);
    expect(parseArgs(['--since=2026-11-01', '--dry-run', '--limit', '0']).errors).toEqual(['--limit must be a positive integer']);
    expect(parseArgs(['--since=2026-11-01', '--dry-run', '--out']).errors).toEqual(['--out needs a value']);
    expect(parseArgs(['--since=2026-11-01', '--dry-run', '--frobnicate']).errors).toEqual(['unknown flag --frobnicate']);
    expect(parseArgs(['--fixtures', 'runs.json', '--dry-run']).errors).toEqual([]);
  });
});

describe('dry run against fixtures', () => {
  it('builds, filters and validates every fixture run', () => {
    const { lines, stats, invalid } = exportFromFixtures(ALL_FIXTURES(secret()), filtersOf(parseArgs(['--fixtures=x', '--dry-run'])), normalizeTrainingConfig({ enabled: true }));
    expect(invalid).toEqual([]);
    expect(lines.map((l) => l.id)).toEqual(['coding:run-coding-1', 'coding:run-coding-2', 'chat:msg-chat-1', 'chat:msg-chat-2', 'chat:msg-chat-3']);
    expect(stats).toMatchObject({ candidates: 5, exported: 5, byKind: { coding: 2, chat: 3, browser: 1, computer: 1 } });
    const coding = exportFromFixtures(ALL_FIXTURES(secret()), filtersOf(parseArgs(['--fixtures=x', '--dry-run', '--kind', 'coding', '--has-checks'])), normalizeTrainingConfig({ enabled: true }));
    expect(coding.lines.map((l) => l.id)).toEqual(['coding:run-coding-1', 'coding:run-coding-2']); // verify labels / a CI merge label
    expect(coding.stats.excluded).toEqual({ filtered: 3 });
    const green = exportFromFixtures(ALL_FIXTURES(secret()), filtersOf(parseArgs(['--fixtures=x', '--dry-run', '--kind', 'coding', '--has-checks', '--min-reward', '0'])), normalizeTrainingConfig({ enabled: true }));
    expect(green.lines.map((l) => l.id)).toEqual(['coding:run-coding-1']);
    const windowed = exportFromFixtures(ALL_FIXTURES(secret()), filtersOf(parseArgs(['--fixtures=x', '--dry-run', '--since', '2026-11-10T10:30:00Z'])), normalizeTrainingConfig({ enabled: true }));
    expect(windowed.lines.map((l) => l.id)).toEqual(['chat:msg-chat-1', 'chat:msg-chat-2', 'chat:msg-chat-3']);
  });

  describe('the real CLI process (no database)', () => {
    let dir: string;
    let fixtures: string;
    let key: string;
    beforeAll(async () => {
      dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'eng17-cli-'));
      fixtures = path.join(dir, 'runs.json');
      key = secret();
      await fs.promises.writeFile(fixtures, JSON.stringify(ALL_FIXTURES(key)));
    });
    afterAll(async () => { await fs.promises.rm(dir, { recursive: true, force: true }); });
    const cli = (args: string[]) => run(process.execPath, [path.join(backendRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'), path.join(backendRoot, 'src', 'scripts', 'trajectories-export.ts'), ...args], { cwd: backendRoot, env: { ...process.env, DATABASE_URL: '' }, maxBuffer: 16 * 1024 * 1024 });

    it('--dry-run prints the stats and writes nothing', async () => {
      const out = path.join(dir, 'dry.jsonl.gz');
      const { stdout, stderr } = await cli(['--fixtures', fixtures, '--dry-run', '--out', out, '--kind', 'chat']);
      expect(stdout).toBe('');
      const report = JSON.parse(stderr);
      expect(report).toMatchObject({ mode: 'fixtures', dryRun: true, invalid: [], stats: { exported: 3, byKind: { chat: 3 } } });
      expect(fs.existsSync(out)).toBe(false);
    }, 60_000);

    it('--out writes gzip JSONL whose every line validates and carries no secret', async () => {
      const out = path.join(dir, 'all.jsonl.gz');
      await cli(['--fixtures', fixtures, '--out', out]);
      const text = zlib.gunzipSync(fs.readFileSync(out)).toString('utf8');
      const parsed = text.trim().split('\n').map((l) => JSON.parse(l));
      expect(parsed).toHaveLength(5);
      for (const l of parsed) expect(validateTrajectoryLine(l)).toEqual([]);
      expect(text).not.toContain(key);
    }, 60_000);
  });
});
