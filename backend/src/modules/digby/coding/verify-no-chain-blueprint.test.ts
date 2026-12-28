/**
 * Verifies that when `.digby/config.json` has no verify chain, the `verify`
 * tool keeps its exact `"No verify chain configured"` receipt contract while
 * appending a manifest-detected `.digby/config.json` blueprint for repos with
 * real Node/TS, Python, Rust, Go, or monorepo manifests — and appends nothing
 * for empty / pure-docs repos.
 */
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({
  __esModule: true,
  env: { NODE_ENV: 'test', JWT_SECRET: 'x'.repeat(32), JWT_REFRESH_SECRET: 'y'.repeat(32) },
}));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
  redisSubscriber: { subscribe: jest.fn(), on: jest.fn() },
}));

import { formatDetectedVerifyBlueprint } from './scaffolding.service';
import { executeCodingTool, type ToolContext } from './tools';
import { extractReceipt } from './run-receipts';

jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: jest.requireActual('../platform/loop-metric-kinds').LOOP_METRIC_KINDS,
}));
jest.mock('./verify-state', () => ({
  __esModule: true,
  recordVerify: jest.fn(async () => {}),
  recordVerifyAbsent: jest.fn(async () => {}),
}));

const makeCtx = (worktree: string): ToolContext => ({
  worktree,
  sessionId: 'sess-verify-blueprint-1',
  userId: 'user-1',
  permissionMode: 'auto',
  emit: jest.fn(),
  requestApproval: jest.fn(async () => 'allow' as const),
  execShell: jest.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })),
  alwaysAllow: new Set<string>(),
});

async function mkRepo(files: Record<string, string>): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'digby-verify-bp-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
  }
  return dir;
}

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length) {
    const d = dirs.pop()!;
    await fs.rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

describe('formatDetectedVerifyBlueprint & verify tool no-chain guidance', () => {
  it('returns empty string for empty or pure-docs repos (zero false-positive blueprints)', async () => {
    const dir = await mkRepo({ 'README.md': '# Docs only\n' });
    dirs.push(dir);

    expect(await formatDetectedVerifyBlueprint(dir)).toBe('');
    const out = await executeCodingTool(makeCtx(dir), 'verify', {});
    expect(out).toContain('No verify chain configured');
    expect(out).not.toContain('Detected candidate verify commands');
  });

  it('appends a valid JSON .digby/config.json blueprint for Node/TypeScript repos and preserves receipt parsing', async () => {
    const dir = await mkRepo({
      'package.json': JSON.stringify({
        name: 'example-app',
        scripts: { typecheck: 'tsc --noEmit', lint: 'eslint .', test: 'vitest run' },
        devDependencies: { typescript: '^5.8.0' },
      }),
      'tsconfig.json': '{}',
    });
    dirs.push(dir);

    const out = await executeCodingTool(makeCtx(dir), 'verify', {});
    expect(out.startsWith('No verify chain configured')).toBe(true);
    expect(out).toContain('Detected candidate verify commands from repo manifests');
    const jsonMatch = out.match(/```json\n([\s\S]+?)\n```/);
    expect(jsonMatch).not.toBeNull();
    const parsed = JSON.parse(jsonMatch![1]);
    expect(parsed).toEqual({
      version: 1,
      verify: ['typecheck', 'lint', 'test'],
      commands: {
        typecheck: 'npm run typecheck',
        lint: 'npm run lint',
        test: 'npm run test',
      },
    });

    // Receipt contract unchanged: passed=false, failedStage=null
    const receipt = extractReceipt('verify', {}, out, new Date('2026-12-28T00:00:00Z'));
    expect(receipt).toMatchObject({ tool: 'verify', ids: { passed: false, failedStage: null } });
  });

  it('detects Python (pyproject.toml), Rust (Cargo.toml), Go (go.mod), and backend/frontend monorepos', async () => {
    const pyDir = await mkRepo({
      'pyproject.toml': '[project]\nname = "demo"\ndependencies = ["pytest", "mypy"]\n',
    });
    const rsDir = await mkRepo({ 'Cargo.toml': '[package]\nname = "demo"\nversion = "0.1.0"\n' });
    const goDir = await mkRepo({ 'go.mod': 'module example.test/demo\n\ngo 1.24\n' });
    const monoDir = await mkRepo({
      'backend/package.json': JSON.stringify({ scripts: { test: 'jest' }, devDependencies: { typescript: '^5.8.0' } }),
      'frontend/package.json': JSON.stringify({ scripts: { lint: 'eslint .', test: 'vitest run' } }),
    });
    dirs.push(pyDir, rsDir, goDir, monoDir);

    const pyBp = await formatDetectedVerifyBlueprint(pyDir);
    expect(pyBp).toContain('"test": "pytest"');
    expect(pyBp).toContain('"typecheck": "mypy ."');

    const rsBp = await formatDetectedVerifyBlueprint(rsDir);
    expect(rsBp).toContain('"typecheck": "cargo check"');
    expect(rsBp).toContain('"lint": "cargo clippy"');
    expect(rsBp).toContain('"test": "cargo test"');

    const goBp = await formatDetectedVerifyBlueprint(goDir);
    expect(goBp).toContain('"lint": "go vet ./..."');
    expect(goBp).toContain('"test": "go test ./..."');

    const monoBp = await formatDetectedVerifyBlueprint(monoDir);
    expect(monoBp).toContain('(cd backend && npm run test) && (cd frontend && npm run test)');
  });
});
