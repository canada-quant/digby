import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { doctorCommand, runDoctorChecks } from '../src/commands/doctor';
import { loginCommand, logoutCommand } from '../src/commands/login';
import { loadConfig, saveConfig } from '../src/config';
import { PROTOCOL } from '../src/version';
import type { Io } from '../src/commands/common';

const posix = process.platform !== 'win32';
let tmp: string;
let cwd: string;
let tmpSnapDir: string;

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'digby-doctor-'));
  cwd = path.join(tmp, 'repo');
  tmpSnapDir = path.join(tmp, 'snaps');
  await fsp.mkdir(cwd, { recursive: true });
  await fsp.mkdir(tmpSnapDir, { recursive: true });
});

afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true });
});

function makeIo(overrides: Partial<Io> = {}): { io: Io; out: () => string; err: () => string } {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let outBuf = '';
  let errBuf = '';
  stdout.on('data', (c) => { outBuf += String(c); });
  stderr.on('data', (c) => { errBuf += String(c); });
  const io: Io = {
    stdin: stdin as any,
    stdout: stdout as any,
    stderr: stderr as any,
    env: { NO_COLOR: '1' },
    cwd,
    configFile: path.join(tmp, 'config.json'),
    ...overrides,
  };
  return { io, out: () => outBuf, err: () => errBuf };
}

const okFetch = async (): Promise<Response> =>
  new Response(JSON.stringify({ ok: true, protocol: PROTOCOL, user: { id: 'u1', email: 'dev@example.test' }, auth: 'agent_token', scopes: ['code:run'], serverTime: new Date().toISOString() }), { status: 200 });

describe('digby doctor [--fix]', () => {
  it.runIf(posix)('detects world-readable config and stale snapshots, and --fix auto-remediates both', async () => {
    const cfgFile = path.join(tmp, 'config.json');
    await saveConfig({ url: 'https://digby.test', token: 'dgt_secret_token_1234' }, cfgFile);
    await fsp.chmod(cfgFile, 0o644);

    // Plant one stale (>24h) and one fresh snapshot temp index
    const stale = path.join(tmpSnapDir, 'digby-snap-idx-stale');
    const fresh = path.join(tmpSnapDir, 'digby-snap-idx-fresh');
    await fsp.writeFile(stale, 'old');
    await fsp.writeFile(fresh, 'new');
    const now = Date.now();
    const oldTime = new Date(now - 36 * 60 * 60 * 1000);
    await fsp.utimes(stale, oldTime, oldTime);

    const deps = {
      findBinary: (name: string) => `/usr/bin/${name}`,
      detectSandbox: () => ({ mode: 'auto' as const, backend: 'bwrap' as const, binaryPath: '/usr/bin/bwrap', active: true, reason: 'Linux bubblewrap (bwrap)' }),
      tmpDir: tmpSnapDir,
      nowMs: () => now,
      platform: 'linux' as NodeJS.Platform,
    };

    const m1 = makeIo({ fetch: okFetch });
    const code1 = await doctorCommand({ fix: false, json: true, noColor: true, verbose: false }, m1.io, deps);
    expect(code1).toBe(1); // fail due to 0644 config permissions
    const r1 = JSON.parse(m1.out());
    expect(r1.ok).toBe(false);
    expect(r1.checks.find((c: any) => c.id === 'config_perms').status).toBe('fail');
    expect(r1.checks.find((c: any) => c.id === 'stale_snapshots').status).toBe('warn');

    const m2 = makeIo({ fetch: okFetch });
    const code2 = await doctorCommand({ fix: true, json: true, noColor: true, verbose: false }, m2.io, deps);
    expect(code2).toBe(0);
    const r2 = JSON.parse(m2.out());
    expect(r2.ok).toBe(true);
    expect(r2.fixed).toBe(2);
    expect(r2.checks.find((c: any) => c.id === 'config_perms').status).toBe('fixed');
    expect(r2.checks.find((c: any) => c.id === 'stale_snapshots').status).toBe('fixed');
    expect((await fsp.stat(cfgFile)).mode & 0o777).toBe(0o600);
    await expect(fsp.access(stale)).rejects.toThrow();
    await expect(fsp.access(fresh)).resolves.toBeUndefined();
  });

  it('validates .digby/hooks.json syntax & trust state', async () => {
    const cfgFile = path.join(tmp, 'config.json');
    await saveConfig({ url: 'https://digby.test', token: 'dgt_secret_token_1234' }, cfgFile);
    await fsp.mkdir(path.join(cwd, '.digby'), { recursive: true });
    await fsp.writeFile(path.join(cwd, '.digby', 'hooks.json'), '{not-valid-json');

    const m = makeIo({ fetch: okFetch });
    const rep = await runDoctorChecks({ fix: false }, m.io, {
      findBinary: () => '/usr/bin/tool',
      detectSandbox: () => ({ mode: 'auto', backend: 'none', binaryPath: null, active: false, reason: 'none' }),
      tmpDir: tmpSnapDir,
    });
    expect(rep.ok).toBe(false);
    expect(rep.checks.find((c) => c.id === 'project_hooks')?.status).toBe('fail');

    // Valid hooks JSON, untrusted → warn; trusted → ok
    await fsp.writeFile(path.join(cwd, '.digby', 'hooks.json'), JSON.stringify({ PreToolUse: [{ matcher: '*', command: 'echo ok' }] }));
    const rep2 = await runDoctorChecks({ fix: false }, m.io, {
      findBinary: () => '/usr/bin/tool',
      detectSandbox: () => ({ mode: 'auto', backend: 'bwrap', binaryPath: '/usr/bin/bwrap', active: true, reason: 'bwrap' }),
      tmpDir: tmpSnapDir,
    });
    expect(rep2.checks.find((c) => c.id === 'project_hooks')?.status).toBe('warn');

    const realCwd = await fsp.realpath(cwd);
    await saveConfig({ url: 'https://digby.test', token: 'dgt_secret_token_1234', local: { trustedProjectHookRoots: [realCwd] } }, cfgFile);
    const rep3 = await runDoctorChecks({ fix: false }, m.io, {
      findBinary: () => '/usr/bin/tool',
      detectSandbox: () => ({ mode: 'auto', backend: 'bwrap', binaryPath: '/usr/bin/bwrap', active: true, reason: 'bwrap' }),
      tmpDir: tmpSnapDir,
    });
    expect(rep3.ok).toBe(true);
    expect(rep3.checks.find((c) => c.id === 'project_hooks')?.status).toBe('ok');
  });
});

describe('digby login --browser & --profile', () => {
  it('opens <origin>/account?tab=developer with --browser, accepts --token -, and isolates named profiles', async () => {
    const opened: string[] = [];
    const cfgFile = path.join(tmp, 'config.json');
    const m = makeIo({
      configFile: cfgFile,
      fetch: okFetch,
      openUrl: async (u) => { opened.push(u); return true; },
    });
    (m.io.stdin as PassThrough).end('dgt_work_token_123456\n');

    const code = await loginCommand(
      { url: 'work.digby.test', token: '-', browser: true, profile: 'work', json: true, noColor: true, verbose: false },
      m.io,
    );
    expect(code).toBe(0);
    expect(opened).toEqual(['https://work.digby.test/account?tab=developer']);
    const parsed = JSON.parse(m.out());
    expect(parsed).toMatchObject({ ok: true, profile: 'work', browserUrl: 'https://work.digby.test/account?tab=developer', openedBrowser: true });

    const saved = await loadConfig(cfgFile);
    expect(saved.token).toBeUndefined();
    expect(saved.profiles?.work).toEqual({ url: 'https://work.digby.test', token: 'dgt_work_token_123456' });

    // Logout removes only the named profile's token
    const m2 = makeIo({ configFile: cfgFile });
    const outCode = await logoutCommand({ profile: 'work', json: true, noColor: true }, m2.io);
    expect(outCode).toBe(0);
    const afterLogout = await loadConfig(cfgFile);
    expect(afterLogout.profiles?.work?.token).toBeUndefined();
    expect(afterLogout.profiles?.work?.url).toBe('https://work.digby.test');
  });
});
