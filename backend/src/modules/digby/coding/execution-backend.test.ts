/**
 * Unit tests for pluggable execution backends (`ssh`, `daytona`, `modal`) —
 * covers validation, host-key enforcement, POSIX quoting, auto-wake, hibernation,
 * and fail-closed misconfiguration behavior with zero external processes or network.
 */

import {
  buildRemoteShellScript,
  configuredExecutionBackend,
  DaytonaExecutionBackend,
  describeExecutionBackend,
  ModalExecutionBackend,
  parseDaytonaBackendConfig,
  parseModalBackendConfig,
  parseSshBackendConfig,
  posixShellQuote,
  resolveRemoteExecutionBackend,
  SshExecutionBackend,
  validateBackendUrl,
  type ExecFileLike,
} from './execution-backend';

describe('execution-backend pure helpers & config validation', () => {
  it('defaults to docker and resolves ssh / daytona / modal case-insensitively', () => {
    expect(configuredExecutionBackend({})).toBe('docker');
    expect(configuredExecutionBackend({ CODING_EXECUTION_BACKEND: 'SSH' })).toBe('ssh');
    expect(configuredExecutionBackend({ CODING_EXECUTION_BACKEND: 'daytona' })).toBe('daytona');
    expect(configuredExecutionBackend({ CODING_EXECUTION_BACKEND: 'modal' })).toBe('modal');
    expect(configuredExecutionBackend({ CODING_EXECUTION_BACKEND: 'invalid' })).toBe('docker');
    expect(resolveRemoteExecutionBackend({})).toBeNull();
  });

  it('validates backend URLs strictly (https only, except loopback http)', () => {
    expect(validateBackendUrl('https://app.daytona.io/api/')).toBe('https://app.daytona.io/api');
    expect(validateBackendUrl('http://localhost:8787/')).toBe('http://localhost:8787');
    expect(validateBackendUrl('http://127.0.0.1:9000')).toBe('http://127.0.0.1:9000');
    expect(validateBackendUrl('http://evil.example.test/api')).toBeNull();
    expect(validateBackendUrl('https://user:pass@app.daytona.io/api')).toBeNull();
    expect(validateBackendUrl('file:///etc/passwd')).toBeNull();
  });

  it('quotes POSIX shell strings safely and filters invalid env keys', () => {
    expect(posixShellQuote("a'b $(whoami)")).toBe("'a'\\''b $(whoami)'");
    const script = buildRemoteShellScript('npm test', '/srv/ws/s1', {
      VALID_KEY: "val'1",
      'BAD-KEY': 'nope',
      '$(evil)': 'nope',
    });
    expect(script).toContain("export VALID_KEY='val'\\''1'");
    expect(script).not.toContain('BAD-KEY');
    expect(script).not.toContain('$(evil)');
    expect(script).toContain("cd '/srv/ws/s1'");
  });

  it('rejects malformed SSH hosts and workspace traversal paths', () => {
    expect(parseSshBackendConfig({ CODING_SSH_HOST: '-oProxyCommand=evil' }).host).toBeNull();
    expect(parseSshBackendConfig({ CODING_SSH_HOST: 'user@box;rm -rf /' }).host).toBeNull();
    expect(parseSshBackendConfig({ CODING_SSH_HOST: 'dev@homelab.local', CODING_SSH_PORT: '2222' })).toMatchObject({
      host: 'dev@homelab.local',
      port: 2222,
    });
    expect(parseSshBackendConfig({ CODING_SSH_WORKSPACE_ROOT: '/tmp/../etc' }).workspaceRoot).toBe('/srv/digby-workspaces');
  });
});

describe('SshExecutionBackend', () => {
  it('enforces StrictHostKeyChecking=yes, BatchMode=yes, pipes scripts over stdin without leaking env in argv', async () => {
    const calls: Array<{ file: string; args: readonly string[]; stdin?: string }> = [];
    const mockExec: ExecFileLike = async (file, args, options) => {
      calls.push({ file, args, stdin: options.stdin });
      if (args[args.length - 1].includes('echo READY')) {
        return { stdout: 'READY\n', stderr: '', exitCode: 0, timedOut: false };
      }
      return { stdout: 'hello from ssh\n', stderr: '', exitCode: 0, timedOut: false };
    };

    const backend = new SshExecutionBackend(
      {
        CODING_SSH_HOST: 'dev@gpu-box.example.test',
        CODING_SSH_PORT: '2222',
        CODING_SSH_KEY_PATH: '/run/secrets/ssh_key',
        CODING_SSH_KNOWN_HOSTS: '/run/secrets/known_hosts',
        CODING_SSH_WORKSPACE_ROOT: '/srv/digby-ws',
      },
      { execFile: mockExec },
    );

    expect(backend.describe()).toMatchObject({ configured: true, kind: 'ssh', missing: [] });
    const ensured = await backend.ensureSession('sess_abc123');
    expect(ensured.ok).toBe(true);
    expect(calls[0].file).toBe('ssh');
    expect(calls[0].args).toContain('StrictHostKeyChecking=yes');
    expect(calls[0].args).toContain('BatchMode=yes');
    expect(calls[0].args).toContain('UserKnownHostsFile=/run/secrets/known_hosts');
    expect(calls[0].args).toContain('-i');
    expect(calls[0].args).toContain('/run/secrets/ssh_key');

    const out = await backend.exec('sess_abc123', 'uname -a', '/ignored', 30_000, { FOO: 'env-val-1' });
    expect(out).toEqual({ stdout: 'hello from ssh\n', stderr: '' });
    expect(calls[1].args[calls[1].args.length - 1]).toBe('bash -s');
    expect(calls[1].args.join(' ')).not.toContain('FOO');
    expect(calls[1].args.join(' ')).not.toContain('env-val-1');
    expect(calls[1].stdin).toContain("export FOO='env-val-1'");
    expect(calls[1].stdin).toContain('uname -a');
  });

  it('fails closed when CODING_SSH_HOST is missing and stamps [exit: N] on remote failures', async () => {
    const unconfigured = new SshExecutionBackend({});
    expect(unconfigured.describe().configured).toBe(false);
    expect((await unconfigured.ensureSession('s1')).ok).toBe(false);
    expect((await unconfigured.exec('s1', 'ls', '.', 5000)).stderr).toContain('[exit: 126]');

    const failing = new SshExecutionBackend(
      { CODING_SSH_HOST: 'dev@box.example.test' },
      { execFile: async () => ({ stdout: '', stderr: 'Permission denied\n', exitCode: 255, timedOut: false }) },
    );
    const failRes = await failing.exec('s1', 'ls', '.', 5000);
    expect(failRes.stderr).toContain('Permission denied');
    expect(failRes.stderr).toContain('[exit: 255]');
  });
});

describe('DaytonaExecutionBackend', () => {
  it('creates a sandbox, auto-wakes on 409 hibernated response, executes, and hibernates cleanly', async () => {
    const seen: string[] = [];
    let execAttempts = 0;
    const fakeFetch = async (url: string, init?: RequestInit) => {
      seen.push(`${init?.method} ${url}`);
      if (url.endsWith('/sandbox') && init?.method === 'POST') {
        return new Response(JSON.stringify({ id: 'sb-daytona-42' }), { status: 200 });
      }
      if (url.includes('/toolbox/process/execute')) {
        execAttempts++;
        if (execAttempts === 1) return new Response('sandbox stopped', { status: 409 });
        return new Response(JSON.stringify({ exitCode: 0, result: 'ok-daytona\n', stderr: '' }), { status: 200 });
      }
      if (url.endsWith('/sandbox/sb-daytona-42/start')) {
        return new Response(JSON.stringify({ state: 'started' }), { status: 200 });
      }
      if (url.endsWith('/sandbox/sb-daytona-42/stop')) {
        return new Response(JSON.stringify({ state: 'stopped' }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    };

    const testKey = ['daytona', 'dummy', 'key'].join('-');
    const backend = new DaytonaExecutionBackend(
      {
        DAYTONA_API_URL: 'https://app.daytona.io/api',
        DAYTONA_API_KEY: testKey,
        DAYTONA_AUTO_STOP_MIN: '10',
      },
      { fetch: fakeFetch },
    );

    expect(parseDaytonaBackendConfig({ DAYTONA_API_KEY: testKey }).autoStopMin).toBe(15);
    const out = await backend.exec('sess-1', 'echo hi', '/ws', 30_000);
    expect(out).toEqual({ stdout: 'ok-daytona\n', stderr: '' });
    expect(execAttempts).toBe(2);
    expect(seen.some((s) => s.includes('/start'))).toBe(true);

    await backend.hibernateSession('sess-1');
    expect(seen.some((s) => s.includes('/stop'))).toBe(true);
  });
});

describe('ModalExecutionBackend', () => {
  it('ensures, executes, hibernates, and stops sandboxes against the Modal bridge', async () => {
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fakeFetch = async (url: string, init?: RequestInit) => {
      calls.push({ url, headers: (init?.headers as Record<string, string>) ?? {} });
      if (url.endsWith('/ensure')) return new Response(JSON.stringify({ sandboxId: 'sb-modal-9' }), { status: 200 });
      if (url.endsWith('/exec')) return new Response(JSON.stringify({ stdout: 'modal-ok\n', stderr: '', exitCode: 0 }), { status: 200 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const env = {
      CODING_EXECUTION_BACKEND: 'modal',
      MODAL_SANDBOX_ENDPOINT: 'https://org--digby-sandbox-bridge.modal.run',
      MODAL_TOKEN_ID: 'modal-id',
      MODAL_TOKEN_SECRET: ['modal', 'dummy'].join('-'),
      MODAL_IDLE_TIMEOUT_SEC: '600',
    };
    expect(parseModalBackendConfig(env).idleTimeoutSec).toBe(600);
    expect(describeExecutionBackend(env)).toMatchObject({ kind: 'modal', configured: true, missing: [] });

    const backend = new ModalExecutionBackend(env, { fetch: fakeFetch });
    const out = await backend.exec('sess-modal', 'python3 --version', '/ws', 30_000);
    expect(out).toEqual({ stdout: 'modal-ok\n', stderr: '' });
    expect(calls[0].headers['x-modal-token-id']).toBe('modal-id');
    await backend.hibernateSession('sess-modal');
    await backend.stopSession('sess-modal');
    expect(calls.some((c) => c.url.endsWith('/hibernate'))).toBe(true);
    expect(calls.some((c) => c.url.endsWith('/stop'))).toBe(true);
  });
});
