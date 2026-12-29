/**
 * ENG-11 — the ssh target. No remote host here: a FAKE `ssh` binary on PATH
 * logs its argv, skips the client options and runs the remote command string
 * through `sh -c` locally — exactly how a real sshd hands the joined command
 * to the login shell. So the quoting, the HEADER_READER stdin protocol, the
 * GNU tar / find sync and the git bundle all run for real; only the network
 * hop and sshd are fake.
 */

import { execFileSync } from 'child_process';
import { generateKeyPairSync } from 'crypto';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import {
  SshWorkspace, sshArgv, sshClientArgs, validateSshConfig, hostKeyAlias, sshFingerprint, parseHostKeys,
  knownHostsLine, remoteDockerRunScript, SSH_REMOTE_COMMAND,
} from './ssh';
import { shq } from './shell-quote';
import { forgetTreeSyncState } from './tree-sync';

// The ssh client runs with a minimal env (PATH + a private HOME): the fake logs next to itself.
const FAKE_SSH = `#!/usr/bin/env bash
{ for a in "$@"; do printf '%s\\x1f' "$a"; done; printf '\\n'; } >> "$(dirname "$0")/../ssh.log"
while [ $# -gt 0 ]; do
  case "$1" in
    -O) exit 0;;
    -F|-o|-i|-p|-l) shift 2;;
    -T) shift;;
    --) shift; break;;
    *) break;;
  esac
done
shift
exec sh -c "$*"
`;

// A throwaway key generated per run (never a committed key); the fake ssh never reads it.
const FAKE_KEY = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

/** A fresh ssh-ed25519 public key blob (base64), generated per run — the shape ssh-keyscan reports. */
function sshEd25519PublicBlob(): string {
  const raw = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const str = (b: Buffer) => { const n = Buffer.alloc(4); n.writeUInt32BE(b.length); return Buffer.concat([n, b]); };
  return Buffer.concat([str(Buffer.from('ssh-ed25519')), str(raw)]).toString('base64');
}
const HOST_PUBKEY = sshEd25519PublicBlob();

let tmp: string;
let binDir: string;
let host: string;
let remoteRoot: string;
let logFile: string;
let clientDir: string;
const oldPath = process.env.PATH;

function git(args: string[], cwd: string) {
  return execFileSync('git', args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString();
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'eng11-ssh-'));
  binDir = path.join(tmp, 'bin');
  host = path.join(tmp, 'host-worktree');
  remoteRoot = path.join(tmp, 'remote-root');
  clientDir = path.join(tmp, 'client');
  logFile = path.join(tmp, 'ssh.log');
  await fs.mkdir(binDir);
  await fs.mkdir(host);
  await fs.mkdir(remoteRoot);
  await fs.writeFile(path.join(binDir, 'ssh'), FAKE_SSH, { mode: 0o755 });
  process.env.PATH = `${binDir}:${oldPath}`;
  process.env.FAKE_SSH_LOG = logFile;
  git(['init', '-q', '-b', 'main'], host);
  await fs.writeFile(path.join(host, 'README.md'), '# hello\n');
  git(['add', '-A'], host);
  git(['commit', '-qm', 'init'], host);
});
afterEach(async () => {
  process.env.PATH = oldPath;
  delete process.env.FAKE_SSH_LOG;
  await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const SESSION = '11111111-2222-4333-8444-555555555555';
const makeWs = (over: Partial<ConstructorParameters<typeof SshWorkspace>[0]> = {}) => {
  forgetTreeSyncState(`ssh:t1:${SESSION}`);
  return new SshWorkspace({
    sessionId: SESSION, worktree: host, targetId: 't1', clientDir,
    spec: { kind: 'ssh', targetId: 't1', targetName: 'Spark', network: 'on', runtime: null },
    config: { host: 'spark.lan', port: 2222, user: 'digby', remoteRoot },
    secrets: { privateKey: FAKE_KEY },
    knownHosts: knownHostsLine('t1', { type: 'ssh-ed25519', key: HOST_PUBKEY }),
    ...over,
  });
};
const sshLog = async () => (await fs.readFile(logFile, 'utf8')).split('\n').filter(Boolean).map((l) => l.split('\x1f').filter((x, i, a) => i < a.length - 1 || x));

describe('ssh client argv', () => {
  const args = sshClientArgs({ host: 'spark.lan', port: 2222, user: 'digby', alias: hostKeyAlias('t1'), keyFile: '/k/id', knownHostsFile: '/k/known_hosts', controlDir: '/k', connectTimeoutSec: 10 });
  const opt = (name: string) => { const i = args.findIndex((a, j) => args[j - 1] === '-o' && a.startsWith(`${name}=`)); return i >= 0 ? args[i].slice(name.length + 1) : undefined; };

  it('pins the host key, multiplexes, and ignores every ambient ssh config', () => {
    expect(args.slice(0, 2)).toEqual(['-F', '/dev/null']);
    expect(opt('StrictHostKeyChecking')).toBe('yes');
    expect(opt('UserKnownHostsFile')).toBe('/k/known_hosts');
    expect(opt('GlobalKnownHostsFile')).toBe('/dev/null');
    expect(opt('HostKeyAlias')).toBe('digby-target-t1');
    expect(opt('UpdateHostKeys')).toBe('no');
    expect(opt('ControlMaster')).toBe('auto');
    expect(opt('ControlPath')).toBe('/k/cm-%C');
    expect(opt('ControlPersist')).toBe('600');
    expect(opt('BatchMode')).toBe('yes');
    expect(opt('IdentitiesOnly')).toBe('yes');
    expect(opt('IdentityAgent')).toBe('none');
    expect(opt('PasswordAuthentication')).toBe('no');
    expect(opt('ForwardAgent')).toBe('no');
    expect(opt('ProxyCommand')).toBe('none');
    expect(opt('PermitLocalCommand')).toBe('no');
    expect(args).toEqual(expect.arrayContaining(['-i', '/k/id', '-p', '2222', '-l', 'digby', '-T']));
  });

  it('the destination follows `--` and the remote command is the constant header reader', () => {
    const argv = sshArgv({ host: 'spark.lan', port: 22, user: 'u', alias: 'a', keyFile: 'k', knownHostsFile: 'h', controlDir: 'd', connectTimeoutSec: 5 }, SSH_REMOTE_COMMAND);
    expect(argv.slice(-3)).toEqual(['--', 'spark.lan', SSH_REMOTE_COMMAND]);
    expect(SSH_REMOTE_COMMAND).toBe(`exec bash -c 'n=$(head -c 10); s=$(head -c $((10#$n))); eval "$s"'`);
  });

  it.each([
    [{ host: '-oProxyCommand=touch /tmp/pwn' }, 'host'],
    [{ host: 'spark.lan;rm -rf /' }, 'host'],
    [{ host: 'spark lan' }, 'host'],
    [{ user: '-l root' }, 'user'],
    [{ user: 'a;b' }, 'user'],
    [{ remoteRoot: 'relative/dir' }, 'remote root'],
    [{ remoteRoot: '/srv/../etc' }, 'remote root'],
    [{ remoteRoot: "/srv/it's" }, 'remote root'],
    [{ remoteRoot: '/srv/$(id)' }, 'remote root'],
    [{ port: 70000 }, 'port'],
    [{ dockerGpus: 'all;reboot' }, 'gpus'],
  ])('refuses hostile config %j', (bad, field) => {
    const errs = validateSshConfig({ host: 'spark.lan', user: 'digby', remoteRoot: '/srv/digby', ...bad } as any);
    expect(errs.join(' ')).toContain(field);
  });

  it('accepts a sane config', () => {
    expect(validateSshConfig({ host: 'b300-01.corp.example', port: 22, user: 'digby', remoteRoot: '/srv/digby-workspaces', useDocker: true, dockerGpus: 'all' })).toEqual([]);
  });
});

describe('host keys', () => {
  it('fingerprints like ssh-keygen -l (SHA256, unpadded base64) and parses keyscan / known_hosts / .pub lines', () => {
    const key = HOST_PUBKEY;
    const fp = sshFingerprint(key);
    expect(fp).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    const parsed = parseHostKeys(`# spark.lan:2222 SSH-2.0\n[spark.lan]:2222 ssh-ed25519 ${key}\nssh-ed25519 ${key} root@spark\ngarbage line\n`);
    expect(parsed).toEqual([{ type: 'ssh-ed25519', key, fingerprint: fp }]);
    expect(knownHostsLine('t1', parsed[0])).toBe(`digby-target-t1 ssh-ed25519 ${key}`);
  });
});

describe('SshWorkspace over a fake ssh', () => {
  it('refuses without a confirmed host key, and refuses network-off without docker', async () => {
    const noKey = makeWs({ knownHosts: null });
    expect(await noKey.ensure()).toBe(false);
    expect(noKey.unavailableReason()).toMatch(/host key of spark\.lan is not confirmed/);
    const netOff = makeWs({ spec: { kind: 'ssh', targetId: 't1', targetName: 'Spark', network: 'off', runtime: null } });
    expect(await netOff.ensure()).toBe(false);
    expect(netOff.unavailableReason()).toMatch(/cannot enforce network-off/);
    expect(netOff.capabilities().networkOff).toBe('unsupported');
    const exec = await netOff.exec('echo hi');
    expect(exec.stderr).toMatch(/Isolated execution is unavailable: network access is OFF/);
  });

  it('writes the key 0600 and the pinned known_hosts into a 0700 dir; syncs, runs hostile commands literally, syncs back', async () => {
    const ws = makeWs();
    const up = await ws.ensure();
    expect(ws.unavailableReason()).toBeNull();
    expect(up).toBe(true);
    expect((await fs.stat(clientDir)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(path.join(clientDir, 'id'))).mode & 0o777).toBe(0o600);
    expect(await fs.readFile(path.join(clientDir, 'known_hosts'), 'utf8')).toMatch(/^digby-target-t1 ssh-ed25519 /);
    const remote = path.join(remoteRoot, SESSION);
    // cold sync + git history from a bundle
    expect(await fs.readFile(path.join(remote, 'README.md'), 'utf8')).toBe('# hello\n');
    expect(execFileSync('git', ['log', '--format=%s'], { cwd: remote }).toString().trim()).toBe('init');

    // a hostile command: quotes, $(…), backticks, a file name with spaces and quotes
    const hostile = `printf '%s\\n' "it's \`date\` and $(echo sub)" > "a file 'q' $(echo x).txt"; echo done`;
    const r = await ws.exec(hostile, { timeoutMs: 30_000 });
    expect(r.stdout).toBe('done\n');
    const names = await fs.readdir(host);
    expect(names).toContain("a file 'q' x.txt");
    expect(await fs.readFile(path.join(host, "a file 'q' x.txt"), 'utf8')).toMatch(/^it's .+ and sub\n$/);

    // the cwd and output are translated between the host path and the remote checkout
    await fs.mkdir(path.join(host, 'sub dir'));
    const pwd = await ws.exec('pwd', { cwd: path.join(host, 'sub dir') });
    expect(pwd.stdout.trim()).toBe(path.join(host, 'sub dir'));

    // non-zero exit → the [exit: N] contract
    const fail = await ws.exec('echo oops >&2; exit 3');
    expect(fail.stderr).toBe('oops\n\n[exit: 3]');

    // a host edit reaches the remote; a remote delete reaches the host
    await fs.writeFile(path.join(host, 'README.md'), '# changed\n');
    await ws.exec('cat README.md && rm -f "a file \'q\' x.txt"');
    expect(await fs.readFile(path.join(remote, 'README.md'), 'utf8')).toBe('# changed\n');
    await expect(fs.access(path.join(host, "a file 'q' x.txt"))).rejects.toThrow();
  });

  it('a commit made on the target is folded back; the host HEAD moves the target along', async () => {
    const ws = makeWs();
    const up = await ws.ensure();
    expect(ws.unavailableReason()).toBeNull();
    expect(up).toBe(true);
    const r = await ws.exec('echo new > n.txt && git -c user.name=x -c user.email=x@x add -A && git -c user.name=x -c user.email=x@x commit -qm remote');
    expect(r.stderr).toContain('a commit made on the target was folded back');
    expect(await fs.readFile(path.join(host, 'n.txt'), 'utf8')).toBe('new\n');
    git(['add', '-A'], host);
    git(['commit', '-qm', 'host commit'], host);
    await ws.exec('true');
    const remote = path.join(remoteRoot, SESSION);
    expect(execFileSync('git', ['log', '-1', '--format=%s'], { cwd: remote }).toString().trim()).toBe('host commit');
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: remote }).toString().trim()).toBe('');
  });

  it('credentials travel only on stdin — never in an ssh argument — and only when the target forwards them', async () => {
    const SECRET = `forwarded-${Date.now()}-value-for-this-test`;
    const off = makeWs();
    await off.ensure();
    const r1 = await off.exec('printf "[%s]" "${GITHUB_TOKEN:-unset}"', { env: { GITHUB_TOKEN: SECRET } });
    expect(r1.stdout).toBe('[unset]');
    const on = makeWs({ config: { host: 'spark.lan', port: 2222, user: 'digby', remoteRoot, forwardCredentials: true } });
    await on.ensure();
    const r2 = await on.exec('printf "[%s]" "$GITHUB_TOKEN"', { env: { GITHUB_TOKEN: SECRET } });
    expect(r2.stdout).toBe(`[${SECRET}]`);
    const log = await fs.readFile(logFile, 'utf8');
    expect(log).not.toContain(SECRET);
    for (const argv of await sshLog()) {
      expect(argv[argv.length - 1]).toBe(SSH_REMOTE_COMMAND);
      expect(argv.includes('--')).toBe(true);
    }
  });

  it('builds the remote docker run with the session posture (network none, runtime, hardened, path parity)', () => {
    const s = remoteDockerRunScript({
      container: 'digby-ws-111111112222', sessionId: SESSION, hostDir: '/srv/digby/x', worktree: '/app/coding-workspaces/worktrees/x',
      uid: '1000', gid: '1000', image: 'nvcr.io/nvidia/pytorch:24.08-py3', memory: '64g', cpus: 16, gpus: 'all', network: 'off', runtime: 'runsc',
    });
    const words = execFileSync('bash', ['-c', `for w in ${s}; do printf '%s\\n' "$w"; done`]).toString().trim().split('\n');
    expect(words.slice(0, 3)).toEqual(['docker', 'run', '-d']);
    expect(words).toEqual(expect.arrayContaining(['--network', 'none', '--runtime', 'runsc', '--gpus', 'all', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '-v', '/srv/digby/x:/app/coding-workspaces/worktrees/x']));
    expect(words).toContain('digby.code.isolation=net=off;rt=runsc');
  });

  it('shq survives hostile strings through a real shell', () => {
    for (const s of ["it's", '$(rm -rf /)', '`id`', 'a\nb', '"; exit 1; "', '\\', "'''"]) {
      expect(execFileSync('sh', ['-c', `printf '%s' ${shq(s)}`]).toString()).toBe(s);
    }
    expect(() => shq('a\0b')).toThrow(/NUL/);
  });
});
