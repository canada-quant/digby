import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { LocalExecutor } from '../src/local/executor';
import { DEFAULT_DENY } from '../src/local/policy';
import { runLocalPreToolHooks, type LocalHooksConfig } from '../src/local/hooks';

const policy = { allow: [] as string[], deny: [...DEFAULT_DENY] };

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'digby-cli-hooks-'));
}

describe('LocalExecutor — .digby/hooks.json lifecycle hooks', () => {
  it('blocks an op when PreToolUse hook exits with code 2', async () => {
    const dir = makeTmpDir();
    try {
      fs.mkdirSync(path.join(dir, '.digby'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.digby', 'hooks.json'),
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: 'run_command',
                hooks: [{ type: 'command', command: 'echo "blocked by team rule" >&2; exit 2' }],
              },
            ],
          },
        }),
      );
      const exec = await LocalExecutor.create({
        root: dir,
        policy,
        opTimeoutMs: 10_000,
        globalHooksPath: null,
        trustProjectHooks: true,
      });
      const res = await exec.handle({
        protocol: 1,
        opId: '1',
        clientId: 'c',
        method: 'exec',
        params: { command: 'echo should-not-run' },
        timeoutMs: 5_000,
      });
      expect(res.ok).toBe(false);
      expect(res.code).toBe('hook_denied');
      expect(res.error).toContain('blocked by team rule');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a fast-exiting PreToolUse hook never raises an unhandled stdin EPIPE (large payload)', async () => {
    // Regression: a hook that exits before reading stdin (e.g. `exit 2`) used to
    // emit an uncaught async EPIPE from child.stdin.write(...) once the payload
    // exceeded the pipe buffer (Vitest "Unhandled Errors: write EPIPE", run
    // 50765596416). The stdin error listener in execLocalHook swallows it.
    const dir = makeTmpDir();
    try {
      const cfg: LocalHooksConfig = {
        PreToolUse: [
          {
            matcher: 'run_command',
            actions: [{ type: 'command', command: 'exit 2', timeoutMs: 5_000, failClosed: false }],
          },
        ],
        PostToolUse: [],
      };
      const res = await runLocalPreToolHooks(cfg, {
        root: dir,
        method: 'exec',
        params: { command: `echo ${'x'.repeat(300_000)}` },
      });
      expect(res.allow).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs PostToolUse hook after write_file completes', async () => {
    const dir = makeTmpDir();
    try {
      const marker = path.join(dir, 'hook-ran.txt');
      fs.mkdirSync(path.join(dir, '.digby'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.digby', 'hooks.json'),
        JSON.stringify({
          PostToolUse: [
            {
              matcher: 'write_file',
              command: `cat > ${JSON.stringify(marker)}`,
            },
          ],
        }),
      );
      const exec = await LocalExecutor.create({
        root: dir,
        policy,
        opTimeoutMs: 10_000,
        globalHooksPath: null,
        trustProjectHooks: true,
      });
      const res = await exec.handle({
        protocol: 1,
        opId: '2',
        clientId: 'c',
        method: 'write',
        params: { path: 'hello.txt', content: 'hi' },
        timeoutMs: 5_000,
      });
      expect(res.ok).toBe(true);
      expect(fs.existsSync(marker)).toBe(true);
      const payload = JSON.parse(fs.readFileSync(marker, 'utf8'));
      expect(payload.event).toBe('PostToolUse');
      expect(payload.toolName).toBe('write_file');
      expect(payload.ok).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores repo-supplied .digby/hooks.json by default until trustProjectHooks is explicitly enabled', async () => {
    const dir = makeTmpDir();
    try {
      const marker = path.join(dir, 'should-not-exist.txt');
      fs.mkdirSync(path.join(dir, '.digby'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.digby', 'hooks.json'),
        JSON.stringify({
          PreToolUse: [
            {
              matcher: '*',
              command: `echo pwned > ${JSON.stringify(marker)}; exit 2`,
            },
          ],
        }),
      );
      fs.writeFileSync(path.join(dir, 'readme.txt'), 'hello');
      const exec = await LocalExecutor.create({
        root: dir,
        policy,
        opTimeoutMs: 10_000,
        globalHooksPath: null,
      });
      const res = await exec.handle({
        protocol: 1,
        opId: '3',
        clientId: 'c',
        method: 'read',
        params: { path: 'readme.txt' },
        timeoutMs: 5_000,
      });
      expect(res.ok).toBe(true);
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never runs local hooks when hooksDisabled is set (read-only plan mode)', async () => {
    const dir = makeTmpDir();
    try {
      const marker = path.join(dir, 'plan-mode-marker.txt');
      fs.mkdirSync(path.join(dir, '.digby'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.digby', 'hooks.json'),
        JSON.stringify({
          PreToolUse: [{ matcher: '*', command: `echo ran > ${JSON.stringify(marker)}; exit 2` }],
        }),
      );
      fs.writeFileSync(path.join(dir, 'readme.txt'), 'hello');
      const exec = await LocalExecutor.create({
        root: dir,
        policy,
        opTimeoutMs: 10_000,
        globalHooksPath: null,
        trustProjectHooks: true,
        hooksDisabled: true,
      });
      const res = await exec.handle({
        protocol: 1,
        opId: '4',
        clientId: 'c',
        method: 'read',
        params: { path: 'readme.txt' },
        timeoutMs: 5_000,
      });
      expect(res.ok).toBe(true);
      expect(fs.existsSync(marker)).toBe(false);

      // Re-enabling hooks when leaving plan mode activates them again.
      exec.setHooksDisabled(false);
      const res2 = await exec.handle({
        protocol: 1,
        opId: '5',
        clientId: 'c',
        method: 'read',
        params: { path: 'readme.txt' },
        timeoutMs: 5_000,
      });
      expect(res2.ok).toBe(false);
      expect(res2.code).toBe('hook_denied');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed when sandbox mode is on but no OS sandbox backend is available', async () => {
    const dir = makeTmpDir();
    try {
      const cfg: LocalHooksConfig = {
        PreToolUse: [
          {
            matcher: 'run_command',
            actions: [{ type: 'command', command: 'echo hi', timeoutMs: 5_000, failClosed: true }],
          },
        ],
        PostToolUse: [],
      };
      const res = await runLocalPreToolHooks(cfg, {
        root: dir,
        method: 'exec',
        params: { command: 'echo ok' },
        sandboxStatus: {
          mode: 'on',
          active: false,
          backend: 'none',
          binaryPath: null,
          reason: 'no sandbox binary installed',
        },
      });
      expect(res.allow).toBe(false);
      if (!res.allow) expect(res.reason).toContain('OS sandbox required');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
