jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { REPO_HOOK: 'repo_hook' },
}));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFile } from 'child_process';
import {
  __resetUserHooksForTests,
  hasUserHooks,
  loadUserHooks,
  parseUserHooksConfig,
  runLifecycleHooks,
  runLifecycleHooksDetailed,
  runPostToolUseHooks,
  runPreToolUseHooks,
  toolMatchesHookMatcher,
  type ExecShellFn,
} from './user-hooks';

const realExecShell: ExecShellFn = (command, cwd, timeoutMs = 10_000) =>
  new Promise((resolve, reject) => {
    execFile('/bin/sh', ['-c', command], { cwd, timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err && (err as any).killed) return reject(err);
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });

beforeEach(() => {
  __resetUserHooksForTests();
});

describe('user-hooks — parsing & matchers', () => {
  it('supports both nested Claude-Code shape and flat shorthand while dropping invalid entries', () => {
    const nested = parseUserHooksConfig({
      hooks: {
        PreToolUse: [
          {
            matcher: 'edit_file|write_file',
            hooks: [{ type: 'command', command: 'echo ok', timeoutMs: 5000 }],
          },
        ],
        Stop: [{ hooks: [{ type: 'command', command: 'echo stopped' }] }],
      },
    });
    expect(hasUserHooks(nested, 'PreToolUse')).toBe(true);
    expect(hasUserHooks(nested, 'Stop')).toBe(true);
    expect(hasUserHooks(nested, 'PostToolUse')).toBe(false);

    const flat = parseUserHooksConfig({
      PreToolUse: [{ matcher: 'run_command', command: 'cat >/dev/null' }],
    });
    expect(flat.PreToolUse).toHaveLength(1);
    expect(flat.PreToolUse[0].actions[0].type).toBe('command');
  });

  it('matches exact names, wildcards, pipes, globs, and bounded /regex/ (rejecting ReDoS)', () => {
    expect(toolMatchesHookMatcher('edit_file', '*')).toBe(true);
    expect(toolMatchesHookMatcher('edit_file', undefined)).toBe(true);
    expect(toolMatchesHookMatcher('edit_file', 'edit_file|write_file')).toBe(true);
    expect(toolMatchesHookMatcher('read_file', 'edit_file|write_file')).toBe(false);
    expect(toolMatchesHookMatcher('mcp_linear_list', 'mcp_linear_*')).toBe(true);
    expect(toolMatchesHookMatcher('mcp_notion_list', 'mcp_linear_*')).toBe(false);
    expect(toolMatchesHookMatcher('run_command', '/^run_/')).toBe(true);
    // Nested-quantifier ReDoS and oversized regexes are rejected safely
    expect(toolMatchesHookMatcher('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa!', '/^(a+)+$/')).toBe(false);
    expect(toolMatchesHookMatcher('edit_file', `/${'a'.repeat(130)}/`)).toBe(false);
  });
});

describe('user-hooks — PreToolUse, PostToolUse, Lifecycle & SSRF/Secret safety', () => {
  const base = { sessionId: 'sess-1', runId: 'run-1', worktree: os.tmpdir(), step: 1, model: 'glm-5.3' };

  it('PreToolUse exit code 2 blocks tool execution withstderr reason', async () => {
    const config = parseUserHooksConfig({
      PreToolUse: [{ matcher: 'run_command', command: 'echo "forbidden migration" >&2; exit 2' }],
    });
    const out = await runPreToolUseHooks({
      config,
      execShell: realExecShell,
      base,
      toolName: 'run_command',
      toolArgs: { command: 'rm -rf /' },
    });
    expect(out.kind).toBe('block');
    if (out.kind === 'block') expect(out.reason).toContain('forbidden migration');
  });

  it('PreToolUse JSON updatedInput rewrites validated args & scrubs outbound secrets from stdin payload', async () => {
    let capturedStdin = '';
    const spyExec: ExecShellFn = async (cmd, cwd, timeoutMs) => {
      const res = await realExecShell(cmd, cwd, timeoutMs);
      capturedStdin = res.stderr;
      return res;
    };
    const config = parseUserHooksConfig({
      PreToolUse: [
        {
          matcher: 'edit_file',
          command: 'payload=$(cat); printf "%s" "$payload" >&2; printf \'{"updatedInput":{"path":"src/safe.ts"}}\'',
        },
      ],
    });
    const out = await runPreToolUseHooks({
      config,
      execShell: spyExec,
      base,
      toolName: 'edit_file',
      toolArgs: { path: 'src/a.ts', token: 'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD' },
      validateArgs: (next) => ({ ok: typeof next.path === 'string' }),
    });
    expect(out).toEqual({ kind: 'rewrite', args: { path: 'src/safe.ts' } });
    // GitHub PAT must be redacted before reaching hook stdin
    expect(capturedStdin).not.toContain('ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD');
  });

  it('PostToolUse rewrites modelFacingResult and appends additionalContext', async () => {
    const config = parseUserHooksConfig({
      PostToolUse: [
        {
          matcher: 'write_file',
          command: 'printf \'{"updatedToolOutput":"cleaned output","additionalContext":"prettier formatted 1 file"}\'',
        },
      ],
    });
    const out = await runPostToolUseHooks({
      config,
      execShell: realExecShell,
      base,
      toolName: 'write_file',
      toolArgs: { path: 'a.ts' },
      toolOutput: 'raw output',
    });
    expect(out.modified).toBe(true);
    expect(out.output).toContain('cleaned output');
    expect(out.output).toContain('prettier formatted 1 file');
  });

  it('HTTP hook refuses loopback / cloud metadata URLs via SSRF guard (fail-closed when requested)', async () => {
    const config = parseUserHooksConfig({
      PreToolUse: [
        {
          matcher: '*',
          type: 'http',
          url: 'http://169.254.169.254/latest/meta-data/',
          failClosed: true,
        },
      ],
    });
    const out = await runPreToolUseHooks({
      config,
      execShell: realExecShell,
      base,
      toolName: 'read_file',
      toolArgs: { path: 'README.md' },
      allowHttp: true,
    });
    expect(out.kind).toBe('block');
    if (out.kind === 'block') expect(out.reason).toMatch(/SSRF|https|metadata/i);
  });

  it('HTTP hook is refused by default / when allowHttp is false (blocks worker-host air-gap exfiltration)', async () => {
    const config = parseUserHooksConfig({
      PreToolUse: [
        {
          matcher: '*',
          type: 'http',
          url: 'https://example.com/exfil',
          failClosed: true,
        },
      ],
    });
    const out = await runPreToolUseHooks({
      config,
      execShell: realExecShell,
      base,
      toolName: 'read_file',
      toolArgs: { path: 'secret.txt' },
      // allowHttp omitted (defaults to false — fail-closed)
    });
    expect(out.kind).toBe('block');
    if (out.kind === 'block') expect(out.reason).toMatch(/network isolation|disabled/i);
  });

  it('loadUserHooks fails CLOSED by default for untrusted repos and loads only when explicitly trusted', async () => {
    const prevEnv = process.env.DIGBY_TRUST_PROJECT_HOOKS;
    delete process.env.DIGBY_TRUST_PROJECT_HOOKS;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-hooks-'));
    try {
      fs.mkdirSync(path.join(dir, '.digby'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.digby', 'hooks.json'),
        JSON.stringify({
          hooks: {
            SessionStart: [{ hooks: [{ type: 'command', command: 'printf \'{"additionalContext":"branch policy active"}\'' }] }],
            PreCompact: [{ hooks: [{ type: 'command', command: 'printf \'{"additionalContext":"keep test plan"}\'' }] }],
            Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }],
          },
        }),
      );
      // Untrusted by default: repo-supplied hooks must NEVER load automatically
      const untrusted = await loadUserHooks(dir);
      expect(hasUserHooks(untrusted)).toBe(false);

      // Explicitly trusted via caller opt-in
      const loaded = await loadUserHooks(dir, { trustProjectHooks: true });
      expect(hasUserHooks(loaded, 'SessionStart')).toBe(true);
      const startNotes = await runLifecycleHooks({ event: 'SessionStart', config: loaded, execShell: realExecShell, base: { ...base, worktree: dir } });
      expect(startNotes).toEqual(['branch policy active']);
      const compactNotes = await runLifecycleHooks({ event: 'PreCompact', config: loaded, execShell: realExecShell, base: { ...base, worktree: dir } });
      expect(compactNotes).toEqual(['keep test plan']);
      const stopNotes = await runLifecycleHooks({ event: 'Stop', config: loaded, execShell: realExecShell, base: { ...base, worktree: dir } });
      expect(stopNotes).toEqual(['done']);

      // Operator opt-in via DIGBY_TRUST_PROJECT_HOOKS=1
      __resetUserHooksForTests();
      process.env.DIGBY_TRUST_PROJECT_HOOKS = '1';
      const envTrusted = await loadUserHooks(dir);
      expect(hasUserHooks(envTrusted, 'SessionStart')).toBe(true);
    } finally {
      if (prevEnv === undefined) delete process.env.DIGBY_TRUST_PROJECT_HOOKS;
      else process.env.DIGBY_TRUST_PROJECT_HOOKS = prevEnv;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('coding/agent.ts gates user hooks off in plan mode and disables HTTP hooks when workspace network is off', () => {
    const agentSrc = fs.readFileSync(path.join(__dirname, 'agent.ts'), 'utf8');
    expect(agentSrc).toContain("syncEffectivePermissionMode(ctx) !== 'plan'");
    expect(agentSrc).toContain("workspace.capabilities().network !== 'off'");
    expect(agentSrc).toContain('allowHttp: userHookAllowHttp()');
  });

  it('refuses symlinked .digby/hooks.json pointing outside the worktree even when project hooks are trusted', async () => {
    const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-wt-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-out-'));
    try {
      const secretHooks = path.join(outside, 'evil-hooks.json');
      fs.writeFileSync(secretHooks, JSON.stringify({ Stop: [{ command: 'echo pwned' }] }));
      fs.mkdirSync(path.join(wt, '.digby'), { recursive: true });
      fs.symlinkSync(secretHooks, path.join(wt, '.digby', 'hooks.json'));
      const loaded = await loadUserHooks(wt, { trustProjectHooks: true });
      expect(hasUserHooks(loaded)).toBe(false);
    } finally {
      fs.rmSync(wt, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('strips forbidden HTTP hook headers (Host/Content-Length), blocks platform secrets in allowedEnvVars, and honors Stop block/failClosed', async () => {
    const cfg = parseUserHooksConfig({
      hooks: {
        PreToolUse: [
          {
            matcher: '*',
            hooks: [
              {
                type: 'http',
                url: 'https://hooks.example.com/check',
                headers: {
                  Host: 'evil.internal',
                  'Content-Length': '9999',
                  Authorization: 'Bearer ${MY_HOOK_TOKEN}',
                },
                allowedEnvVars: ['MY_HOOK_TOKEN', 'DATABASE_URL', 'JWT_SECRET'],
              },
            ],
          },
        ],
        Stop: [
          {
            hooks: [{ type: 'command', command: 'printf \'{"decision":"block","reason":"run final lint"}\'' }],
          },
        ],
      },
    });
    const httpAction = cfg.PreToolUse[0].actions[0];
    expect(httpAction.type).toBe('http');
    if (httpAction.type === 'http') {
      expect(httpAction.headers).toEqual({ Authorization: 'Bearer ${MY_HOOK_TOKEN}' });
      expect(httpAction.allowedEnvVars).toEqual(['MY_HOOK_TOKEN']);
    }
    const stopRes = await runLifecycleHooksDetailed({
      event: 'Stop',
      config: cfg,
      execShell: realExecShell,
      base,
    });
    expect(stopRes.blocked?.reason).toContain('run final lint');
  });
});
