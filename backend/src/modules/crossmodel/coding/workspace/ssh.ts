/**
 * ENG-11 — the `ssh` workspace target: a remote host reached with the SYSTEM
 * ssh binary (no npm dependency).
 *
 * SECURITY CHOICES
 *  - Hermetic client: `-F /dev/null` (no user ssh config, so no ProxyCommand /
 *    LocalCommand / agent from the backend's home), BatchMode, no password or
 *    keyboard-interactive auth, no agent / X11 / port forwarding.
 *  - Pinned host key: StrictHostKeyChecking=yes against a known_hosts file
 *    written from the target row (one line, keyed by HostKeyAlias
 *    `digby-target-<id>`), GlobalKnownHostsFile=/dev/null, UpdateHostKeys=no —
 *    the key an admin confirmed by fingerprint is the ONLY key accepted, and
 *    ssh never learns or rewrites one. No confirmed key ⇒ no connection.
 *  - Private key from the encrypted target secret, written 0600 into a 0700
 *    per-target directory under the OS temp dir (never the worktree volume),
 *    IdentitiesOnly + IdentityAgent=none.
 *  - ControlMaster multiplexing (ControlPath <dir>/cm-%C, ControlPersist 10 min)
 *    so a command costs one channel, not one TCP+auth handshake.
 *  - Nothing session-specific on the remote command line: the command line is
 *    the constant HEADER_READER; the script (env, command) travels on stdin.
 *    Host, user and remote root are validated against strict character sets
 *    and the destination follows `--`, so no field can become an option.
 *
 * EXECUTION: commands run in `<remoteRoot>/<sessionId>`, a checkout synced
 * from the host copy (tree-sync.ts; paths translated both ways). With
 * `useDocker`, each session gets a container on the remote host that mounts
 * that checkout AT THE HOST WORKTREE PATH (path parity: language servers work)
 * and carries the session's posture: `--network none` for network-off, the
 * sandbox `--runtime` (detected with `docker info`, refused when missing), the
 * hardened flags, and an optional `--gpus`. Without docker the target cannot
 * enforce network-off or a runtime, and says so.
 */

import { spawn, execFile } from 'child_process';
import { promisify } from 'util';
import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
  HEADER_READER, SyncedRemoteWorkspace, frameScript,
  type RemoteRunOptions, type RemoteRunResult, type RemoteTransport, type RemoteWorkspaceBaseOptions,
} from './remote-base';
import { isolationSignature, missingRuntimeMessage, parseDockerRuntimes } from './isolation';
import { IMAGE_RE, isValidHost, isValidPort, isValidRemotePath, isValidSshUser, RUNTIME_NAME_RE, shq } from './shell-quote';
import type { InteractiveSpawnRequest, InteractiveSpawnResult, InteractiveProcess } from './types';

const execFileAsync = promisify(execFile);

export interface SshTargetConfig {
  host: string;
  port?: number;
  user: string;
  /** Absolute directory on the remote host; each session's checkout is <remoteRoot>/<sessionId>. */
  remoteRoot: string;
  /** Run commands in a per-session docker container on the remote host (enforces network-off / runtime). */
  useDocker?: boolean;
  image?: string;
  dockerMemory?: string;
  dockerCpus?: number;
  /** `--gpus` value: 'all', a count, or 'device=0,1'. */
  dockerGpus?: string;
  maxFileMb?: number;
  maxTotalMb?: number;
  forwardCredentials?: boolean;
  connectTimeoutSec?: number;
}

export interface SshTargetSecrets { privateKey?: string }

export const SSH_CONTAINER_MAX_AGE_SECS = 86_400;
const MEMORY_RE = /^\d{1,6}[kmgKMG]?$/;
const GPUS_RE = /^(all|\d{1,3}|device=[0-9,]{1,64})$/;

/** Validate a target's ssh config; returns the list of problems (empty = valid). Pure. */
export function validateSshConfig(c: Partial<SshTargetConfig>): string[] {
  const errs: string[] = [];
  if (!isValidHost(c.host)) errs.push('host must be a hostname or IP address');
  if (c.port !== undefined && !isValidPort(c.port)) errs.push('port must be 1–65535');
  if (!isValidSshUser(c.user)) errs.push('user must be a plain login name');
  if (!isValidRemotePath(c.remoteRoot)) errs.push('remote root must be an absolute path of letters, digits, ".", "_", "-" and "/"');
  if (c.image !== undefined && c.image !== '' && !IMAGE_RE.test(String(c.image))) errs.push('image is not a valid image reference');
  if (c.dockerMemory !== undefined && c.dockerMemory !== '' && !MEMORY_RE.test(String(c.dockerMemory))) errs.push('docker memory must look like 8g');
  if (c.dockerCpus !== undefined && !(Number(c.dockerCpus) > 0 && Number(c.dockerCpus) <= 512)) errs.push('docker cpus must be a positive number');
  if (c.dockerGpus !== undefined && c.dockerGpus !== '' && !GPUS_RE.test(String(c.dockerGpus))) errs.push('docker gpus must be "all", a count, or device=0,1');
  return errs;
}

export function hostKeyAlias(targetId: string): string {
  return `digby-target-${String(targetId).replace(/[^A-Za-z0-9-]/g, '').slice(0, 40)}`;
}

/** The per-target client directory (0700) under the OS temp dir. */
export function sshClientDir(targetId: string, baseDir = path.join(os.tmpdir(), 'digby-ssh')): string {
  return path.join(baseDir, crypto.createHash('sha256').update(String(targetId)).digest('hex').slice(0, 16));
}

export interface SshArgsInput {
  host: string; port: number; user: string; alias: string;
  keyFile: string; knownHostsFile: string; controlDir: string; connectTimeoutSec: number;
}

/** The ssh client options (before `--`). Pure — pinned by the tests. */
export function sshClientArgs(p: SshArgsInput): string[] {
  return [
    '-F', '/dev/null',
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${p.knownHostsFile}`,
    '-o', 'GlobalKnownHostsFile=/dev/null',
    '-o', `HostKeyAlias=${p.alias}`,
    '-o', 'CheckHostIP=no',
    '-o', 'UpdateHostKeys=no',
    '-o', 'IdentitiesOnly=yes',
    '-o', 'IdentityAgent=none',
    '-i', p.keyFile,
    '-o', 'PasswordAuthentication=no',
    '-o', 'KbdInteractiveAuthentication=no',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'ClearAllForwardings=yes',
    '-o', 'PermitLocalCommand=no',
    '-o', 'ProxyCommand=none',
    '-o', 'ControlMaster=auto',
    '-o', `ControlPath=${p.controlDir}/cm-%C`,
    '-o', 'ControlPersist=600',
    '-o', `ConnectTimeout=${p.connectTimeoutSec}`,
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'LogLevel=ERROR',
    '-p', String(p.port),
    '-l', p.user,
    '-T',
  ];
}

/** Full argv: options, `--`, destination, ONE remote command string. Pure. */
export function sshArgv(p: SshArgsInput, remoteCommand: string): string[] {
  return [...sshClientArgs(p), '--', p.host, remoteCommand];
}

/** The constant remote command every exec runs. */
export const SSH_REMOTE_COMMAND = `exec bash -c ${shq(HEADER_READER)}`;

/** `docker run` argv (as shell words) for the session's container on the remote host. Pure. */
export function remoteDockerRunScript(o: {
  container: string; sessionId: string; hostDir: string; worktree: string; uid: string; gid: string;
  image: string; memory: string; cpus: number; gpus?: string; network: 'on' | 'off'; runtime: string | null;
}): string {
  const iso = { network: o.network, runtime: o.runtime };
  const args = [
    'docker', 'run', '-d', '--rm', '--name', o.container,
    '--label', `digby.workspace.session=${o.sessionId}`,
    '--label', `digby.code.isolation=${isolationSignature(iso)}`,
    '--init', '--user', `${o.uid}:${o.gid}`, '-e', 'HOME=/tmp',
    '-v', `${o.hostDir}:${o.worktree}`, '-w', o.worktree,
    '--memory', o.memory, '--cpus', String(o.cpus),
    ...(o.gpus ? ['--gpus', o.gpus] : []),
    '--network', o.network === 'off' ? 'none' : 'bridge',
    ...(o.runtime ? ['--runtime', o.runtime] : []),
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--pids-limit', '4096',
    o.image, 'sleep', String(SSH_CONTAINER_MAX_AGE_SECS),
  ];
  return args.map(shq).join(' ');
}

export interface SshWorkspaceOptions extends Omit<RemoteWorkspaceBaseOptions, 'location'> {
  targetId: string;
  config: SshTargetConfig;
  secrets: SshTargetSecrets;
  /** The confirmed known_hosts line (host field = hostKeyAlias(targetId)); null = not confirmed. */
  knownHosts: string | null;
  /** Override the client directory (tests). */
  clientDir?: string;
  sshBinary?: string;
}

/** The ssh client's environment: PATH and a private HOME only — never the backend's secrets. */
export function sshClientEnv(home: string): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8' };
}

class SshTransport implements RemoteTransport {
  constructor(private readonly argvFor: (remoteCommand: string) => string[], private readonly bin: string, private readonly home: string) {}
  run(script: string, data: Buffer | null, opts: RemoteRunOptions): Promise<RemoteRunResult> {
    return new Promise((resolve) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(this.bin, this.argvFor(SSH_REMOTE_COMMAND), { stdio: ['pipe', 'pipe', 'pipe'], env: sshClientEnv(this.home) });
      } catch (err: any) {
        resolve({ code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, transportError: `ssh could not start (${err?.message ?? err})` });
        return;
      }
      const out: Buffer[] = []; const errb: Buffer[] = [];
      let timedOut = false; let spawnError: string | null = null;
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, opts.timeoutMs);
      child.stdout!.on('data', (b: Buffer) => { out.push(b); opts.onStdout?.(b); });
      child.stderr!.on('data', (b: Buffer) => { errb.push(b); opts.onStderr?.(b); });
      child.stdin!.on('error', () => { /* the remote closed stdin early — the exit code tells */ });
      child.on('error', (err) => { spawnError = `ssh could not start (${err.message})`; });
      child.on('close', (code) => {
        clearTimeout(timer);
        const stderr = Buffer.concat(errb);
        // 255 = ssh itself failed (connection, host key, auth) — the script did not run.
        const transportError = spawnError ?? (code === 255 ? (stderr.toString('utf8').split('\n').find((l) => l.trim()) || 'ssh failed (exit 255)').trim().slice(0, 300) : undefined);
        resolve({ code, stdout: Buffer.concat(out), stderr, timedOut, ...(transportError ? { transportError } : {}) });
      });
      child.stdin!.end(frameScript(script, data));
    });
  }
}

export class SshWorkspace extends SyncedRemoteWorkspace {
  readonly kind = 'ssh' as const;
  private readonly cfg: SshTargetConfig;
  private readonly dir: string;
  private readonly bin: string;
  private uid = '';
  private gid = '';

  constructor(private readonly o: SshWorkspaceOptions) {
    super({
      ...o,
      location: `ssh ${o.config.user}@${o.config.host}:${o.config.port ?? 22} → ${o.config.remoteRoot}${o.config.useDocker ? ' (docker)' : ''}`,
      maxFileMb: o.config.maxFileMb, maxTotalMb: o.config.maxTotalMb, forwardCredentials: o.config.forwardCredentials === true,
    });
    this.cfg = o.config;
    this.dir = o.clientDir ?? sshClientDir(o.targetId);
    this.bin = o.sshBinary ?? 'ssh';
  }

  get containerName(): string { return `digby-ws-${this.sessionId.slice(0, 12)}`; }
  protected remoteDir(): string { return `${this.cfg.remoteRoot.replace(/\/+$/, '')}/${this.sessionId}`; }
  protected commandDir(): string { return this.cfg.useDocker ? this.worktree : this.remoteDir(); }
  protected networkOffSupport(): 'enforced' | 'unsupported' { return this.cfg.useDocker ? 'enforced' : 'unsupported'; }
  protected interactiveSupported(): boolean { return !!this.cfg.useDocker; }
  protected syncKey(): string { return `ssh:${this.o.targetId}:${this.sessionId}`; }

  private args(): SshArgsInput {
    return {
      host: this.cfg.host, port: this.cfg.port ?? 22, user: this.cfg.user, alias: hostKeyAlias(this.o.targetId),
      keyFile: path.join(this.dir, 'id'), knownHostsFile: path.join(this.dir, 'known_hosts'), controlDir: this.dir,
      connectTimeoutSec: Math.min(60, Math.max(3, this.cfg.connectTimeoutSec ?? 10)),
    };
  }

  protected transport(): RemoteTransport { return new SshTransport((cmd) => sshArgv(this.args(), cmd), this.bin, this.dir); }

  /** Write the key + pinned known_hosts into the 0700 client dir (0600 files). */
  private async writeClientFiles(): Promise<string | null> {
    const key = this.o.secrets.privateKey;
    if (!key || !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(key)) return 'the target has no SSH private key — add one in Admin → Settings → Workspaces';
    if (!this.o.knownHosts) return `the host key of ${this.cfg.host} is not confirmed — an admin must scan it and confirm its fingerprint in Admin → Settings → Workspaces before Digby connects (StrictHostKeyChecking)`;
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await fs.chmod(this.dir, 0o700);
    const a = this.args();
    // Atomic (tmp + rename): parallel workers of one run share these files while an ssh may be reading them.
    const put = async (file: string, content: string) => {
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
      await fs.writeFile(tmp, content, { mode: 0o600 });
      await fs.chmod(tmp, 0o600);
      await fs.rename(tmp, file);
    };
    await put(a.keyFile, key.endsWith('\n') ? key : `${key}\n`);
    await put(a.knownHostsFile, `${this.o.knownHosts.trim()}\n`);
    return null;
  }

  protected async connect(): Promise<string | null> {
    const errs = validateSshConfig(this.cfg);
    if (errs.length) return `the ssh target is misconfigured: ${errs.join('; ')}`;
    if (this.runtime && !this.cfg.useDocker) return `a sandbox runtime ("${this.runtime}") needs docker on the ssh host — enable "run in docker" on the target or clear the runtime`;
    if (this.runtime && !RUNTIME_NAME_RE.test(this.runtime)) return `"${this.runtime}" is not a valid runtime name`;
    const fileErr = await this.writeClientFiles();
    if (fileErr) return fileErr;
    const probe = await this.transport().run(
      `printf 'tar=%s\\n' "$(tar --version 2>/dev/null | head -1)"; printf 'find=%s\\n' "$(find --version 2>/dev/null | head -1)"; ` +
      `printf 'git=%s\\n' "$(command -v git)"; printf 'timeout=%s\\n' "$(command -v timeout)"; printf 'uid=%s\\ngid=%s\\n' "$(id -u)" "$(id -g)"; ` +
      `mkdir -p ${shq(this.remoteDir())} && printf 'dir=ok\\n'; ` +
      (this.cfg.useDocker ? `printf 'runtimes=%s\\n' "$(docker info --format '{{json .Runtimes}}' 2>/dev/null)"; ` : '') + 'exit 0',
      null, { timeoutMs: 60_000 },
    );
    if (probe.transportError) return `ssh to ${this.cfg.host} failed: ${probe.transportError}`;
    const kv = Object.fromEntries(probe.stdout.toString('utf8').split('\n').map((l) => { const i = l.indexOf('='); return i > 0 ? [l.slice(0, i), l.slice(i + 1)] : null; }).filter(Boolean) as Array<[string, string]>);
    if (!/GNU tar/.test(kv.tar || '')) return 'the ssh target needs GNU tar (not found)';
    if (!/GNU findutils/.test(kv.find || '')) return 'the ssh target needs GNU find (findutils)';
    if (kv.dir !== 'ok') return `the remote root ${this.cfg.remoteRoot} is not writable by ${this.cfg.user}`;
    this.hasTimeout = !!(kv.timeout || '').trim();
    this.uid = /^\d+$/.test(kv.uid || '') ? kv.uid : '';
    this.gid = /^\d+$/.test(kv.gid || '') ? kv.gid : '';
    if (this.cfg.useDocker) {
      if (!kv.runtimes) return `docker is not usable by ${this.cfg.user} on ${this.cfg.host}`;
      const available = parseDockerRuntimes(kv.runtimes);
      if (this.runtime && !available.includes(this.runtime)) return missingRuntimeMessage(this.runtime, available, `the docker host ${this.cfg.host}`);
      const why = await this.ensureContainer();
      if (why) return why;
    }
    return null;
  }

  /** Create (or reuse when its posture matches) the session's container on the remote host. */
  private async ensureContainer(): Promise<string | null> {
    if (!this.uid || !this.gid) return 'could not read the remote user id';
    const sig = isolationSignature({ network: this.network, runtime: this.runtime });
    const name = this.containerName;
    const run = remoteDockerRunScript({
      container: name, sessionId: this.sessionId, hostDir: this.remoteDir(), worktree: this.worktree, uid: this.uid, gid: this.gid,
      image: this.cfg.image || 'node:24', memory: this.cfg.dockerMemory || '8g', cpus: this.cfg.dockerCpus ?? 4,
      gpus: this.cfg.dockerGpus || undefined, network: this.network, runtime: this.runtime,
    });
    const script = `st=$(docker inspect -f '{{.State.Running}} {{index .Config.Labels "digby.code.isolation"}}' ${shq(name)} 2>/dev/null || true); ` +
      `if [ "$st" = ${shq(`true ${sig}`)} ]; then echo reuse; exit 0; fi; ` +
      `docker rm -f ${shq(name)} >/dev/null 2>&1; ${run} >/dev/null && echo created`;
    const r = await this.transport().run(script, null, { timeoutMs: 300_000 });
    const out = r.stdout.toString('utf8');
    if (r.transportError) return `ssh to ${this.cfg.host} failed: ${r.transportError}`;
    if (!/reuse|created/.test(out)) return `could not start the session container on ${this.cfg.host}: ${r.stderr.toString('utf8').split('\n').find((l) => l.trim())?.slice(0, 240) ?? 'unknown error'}`;
    return null;
  }

  protected wrapCommand(cmdQ: string, cwdQ: string, envNames: string[], timeoutSecs: number): string {
    if (!this.cfg.useDocker) return super.wrapCommand(cmdQ, cwdQ, envNames, timeoutSecs);
    const to = this.hasTimeout ? `timeout -k 5 ${timeoutSecs} ` : '';
    const envFlags = envNames.map((n) => `-e ${n}`).join(' ');
    return `${to}docker exec -w ${cwdQ} ${envFlags} ${shq(this.containerName)} bash -lc ${cmdQ}`;
  }

  protected async spawnInteractiveImpl(req: InteractiveSpawnRequest): Promise<InteractiveSpawnResult> {
    const remote = `exec docker exec -i -w ${shq(req.cwd)} ${shq(this.containerName)} bash -c ${shq(req.script)}`;
    const child = spawn(this.bin, sshArgv(this.args(), remote), { stdio: ['pipe', 'pipe', 'pipe'], env: sshClientEnv(this.dir) });
    return { ok: true, proc: child as unknown as InteractiveProcess };
  }

  protected async teardown(): Promise<void> {
    if (this.cfg.useDocker) await this.transport().run(`docker rm -f ${shq(this.containerName)} >/dev/null 2>&1; exit 0`, null, { timeoutMs: 60_000 }).catch(() => undefined);
    await execFileAsync(this.bin, [...sshClientArgs(this.args()), '-O', 'exit', '--', this.cfg.host], { timeout: 15_000, env: sshClientEnv(this.dir) }).catch(() => undefined);
  }
}

/** Remove a target's client directory (key, known_hosts, control sockets) — on target update / delete. */
export async function forgetSshClient(targetId: string): Promise<void> {
  await fs.rm(sshClientDir(targetId), { recursive: true, force: true }).catch(() => {});
}

// ── Host-key scanning + fingerprints (the admin confirm step) ────────────────

export interface ScannedHostKey { type: string; key: string; fingerprint: string }

/** OpenSSH SHA256 fingerprint of a base64 public-key blob: `SHA256:<unpadded base64>`. Pure. */
export function sshFingerprint(keyB64: string): string {
  const digest = crypto.createHash('sha256').update(Buffer.from(keyB64, 'base64')).digest('base64');
  return `SHA256:${digest.replace(/=+$/, '')}`;
}

const KEY_TYPE_RE = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)$/;

/** Parse `ssh-keyscan` output / a pasted known_hosts or .pub line(s). Pure. */
export function parseHostKeys(text: string): ScannedHostKey[] {
  const out: ScannedHostKey[] = [];
  const seen = new Set<string>();
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\s+/);
    const i = parts.findIndex((p) => KEY_TYPE_RE.test(p));
    if (i < 0 || !parts[i + 1] || !/^[A-Za-z0-9+/]+={0,3}$/.test(parts[i + 1])) continue;
    const key = parts[i + 1];
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ type: parts[i], key, fingerprint: sshFingerprint(key) });
  }
  return out;
}

/** The known_hosts line Digby writes for a confirmed key. Pure. */
export function knownHostsLine(targetId: string, k: Pick<ScannedHostKey, 'type' | 'key'>): string {
  return `${hostKeyAlias(targetId)} ${k.type} ${k.key}`;
}

/** Scan a host's keys with ssh-keyscan (UNTRUSTED until an admin confirms a fingerprint). */
export async function scanHostKeys(host: string, port: number, opts: { bin?: string; timeoutSec?: number } = {}): Promise<ScannedHostKey[]> {
  if (!isValidHost(host) || !isValidPort(port)) throw new Error('invalid host or port');
  const { stdout } = await execFileAsync(opts.bin ?? 'ssh-keyscan', ['-T', String(opts.timeoutSec ?? 8), '-p', String(port), '-t', 'ed25519,ecdsa,rsa', '--', host], { timeout: 30_000, env: sshClientEnv(os.tmpdir()) });
  return parseHostKeys(stdout.toString());
}
