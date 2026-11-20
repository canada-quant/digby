/**
 * ENG-11 — the `remote` workspace target: a small Digby runner on a machine
 * Digby cannot ssh into or schedule pods on (a DGX Spark, a B300 box, a
 * customer server), speaking the HTTP runner protocol `digby-runner/1`.
 * Reference implementation: scripts/digby-runner/digby-runner.mjs (Node, no
 * dependencies). Protocol (docs/WORKSPACES.md has the full text):
 *
 *   Every request: `Authorization: Bearer <token>`; TLS (https://) — plain
 *   http:// only to a loopback runner (an ssh tunnel / sidecar).
 *
 *   GET    /v1/info                      → { protocol:'digby-runner/1', name, version,
 *                                            capabilities:{ networkOff, runtimes[], persistentDisk, interactive } }
 *   POST   /v1/workspaces/:id            → { dir }   create / open the session checkout
 *   DELETE /v1/workspaces/:id[?purge=1]  → { ok }    stop its processes (purge: remove the checkout)
 *   POST   /v1/workspaces/:id/exec?timeoutMs=&network=on|off&runtime=
 *          body (application/vnd.digby.exec): 10-digit script length, the bash
 *          script, then the bytes for its stdin
 *          → 200 application/x-ndjson, one JSON object per line:
 *            {"t":"o","d":"<base64 stdout>"} {"t":"e","d":"<base64 stderr>"} …
 *            {"t":"x","code":<int|null>,"timedOut":<bool>}   (last line)
 *          → 409 { error } when network=off / the runtime cannot be enforced
 *   GET    /v1/workspaces/:id/files?path=<rel>   → the file's bytes (404 missing)
 *   PUT    /v1/workspaces/:id/files?path=<rel>   body = bytes → { ok }
 *
 * The exec script is the same one the ssh and kubernetes targets run
 * (remote-base.ts): sync up, command, trailer, so this target gets the same
 * host-authoritative sync. Language servers are not offered over v1.
 */

import * as http from 'http';
import * as https from 'https';
import { frameScript, SyncedRemoteWorkspace, type RemoteRunOptions, type RemoteRunResult, type RemoteTransport, type RemoteWorkspaceBaseOptions } from './remote-base';
import { RUNTIME_NAME_RE } from './shell-quote';

export const RUNNER_PROTOCOL = 'digby-runner/1';
export const RUNNER_EXEC_CONTENT_TYPE = 'application/vnd.digby.exec';

export interface RemoteRunnerConfig {
  url: string;
  /** PEM of a private CA that signed the runner's certificate (not a secret). */
  caCert?: string;
  maxFileMb?: number;
  maxTotalMb?: number;
  forwardCredentials?: boolean;
}
export interface RemoteRunnerSecrets { token?: string }

export interface RunnerInfo {
  protocol: string;
  name?: string;
  version?: string;
  capabilities: { networkOff: boolean; runtimes: string[]; persistentDisk: boolean; interactive: boolean };
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function validateRunnerConfig(c: Partial<RemoteRunnerConfig>): string[] {
  const errs: string[] = [];
  let u: URL | null = null;
  try { u = new URL(String(c.url || '')); } catch { errs.push('the runner URL is not a valid URL'); }
  if (u) {
    if (u.username || u.password) errs.push('the runner URL must not carry credentials');
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && LOOPBACK.has(u.hostname))) errs.push('the runner URL must be https:// (plain http:// only to a loopback runner)');
  }
  return errs;
}

export interface RunnerResponse { status: number; body: Buffer; headers: http.IncomingHttpHeaders }

/** One HTTP(S) call to the runner. Streams the response to `onData` when given. Never logs the token. */
export function runnerRequest(
  cfg: RemoteRunnerConfig, token: string, method: string, p: string,
  opts: { body?: Buffer; contentType?: string; timeoutMs?: number; onData?: (b: Buffer) => void } = {},
): Promise<RunnerResponse> {
  return new Promise((resolve, reject) => {
    const u = new URL(p, cfg.url.endsWith('/') ? cfg.url : `${cfg.url}/`);
    const isHttps = u.protocol === 'https:';
    const req = (isHttps ? https : http).request({
      method, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || (isHttps ? 443 : 80), path: `${u.pathname}${u.search}`,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json, application/x-ndjson',
        ...(opts.body ? { 'Content-Type': opts.contentType || 'application/octet-stream', 'Content-Length': String(opts.body.length) } : {}),
      },
      timeout: opts.timeoutMs ?? 30_000,
      agent: false, // one connection per call: nothing lingers in a keep-alive pool
      ...(isHttps ? { ca: cfg.caCert || undefined, rejectUnauthorized: true } : {}),
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => { if (opts.onData && (res.statusCode ?? 0) < 300) opts.onData(c); else chunks.push(c); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks), headers: res.headers }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('the runner did not answer in time')));
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

/** Incremental NDJSON parser for the exec stream. */
export function ndjsonDecoder(onObject: (o: any) => void): (b: Buffer) => void {
  let pending = '';
  return (b: Buffer) => {
    pending += b.toString('utf8');
    let nl: number;
    while ((nl = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, nl).trim();
      pending = pending.slice(nl + 1);
      if (!line) continue;
      try { onObject(JSON.parse(line)); } catch { /* a malformed line is skipped */ }
    }
  };
}

function errText(r: RunnerResponse): string {
  try { const j = JSON.parse(r.body.toString('utf8')); if (j?.error) return `HTTP ${r.status}: ${String(j.error).slice(0, 240)}`; } catch { /* */ }
  return `HTTP ${r.status}`;
}

export async function runnerInfo(cfg: RemoteRunnerConfig, token: string): Promise<RunnerInfo> {
  const r = await runnerRequest(cfg, token, 'GET', 'v1/info');
  if (r.status === 401 || r.status === 403) throw new Error('the runner refused the token');
  if (r.status !== 200) throw new Error(`the runner answered ${errText(r)}`);
  const j = JSON.parse(r.body.toString('utf8'));
  if (j?.protocol !== RUNNER_PROTOCOL) throw new Error(`the runner speaks "${j?.protocol}", not ${RUNNER_PROTOCOL}`);
  return {
    protocol: j.protocol, name: j.name, version: j.version,
    capabilities: {
      networkOff: j?.capabilities?.networkOff === true,
      runtimes: Array.isArray(j?.capabilities?.runtimes) ? j.capabilities.runtimes.filter((x: unknown) => typeof x === 'string') : [],
      persistentDisk: j?.capabilities?.persistentDisk !== false,
      interactive: false,
    },
  };
}

class RunnerTransport implements RemoteTransport {
  constructor(private readonly cfg: RemoteRunnerConfig, private readonly token: string, private readonly ws: string, private readonly posture: () => { network: 'on' | 'off'; runtime: string | null }) {}
  async run(script: string, data: Buffer | null, opts: RemoteRunOptions): Promise<RemoteRunResult> {
    const out: Buffer[] = []; const errb: Buffer[] = [];
    let exit: { code: number | null; timedOut: boolean } | null = null;
    const p = this.posture();
    const q = new URLSearchParams({ timeoutMs: String(opts.timeoutMs), network: p.network, ...(p.runtime ? { runtime: p.runtime } : {}) });
    const decode = ndjsonDecoder((o) => {
      if (o?.t === 'o' && typeof o.d === 'string') { const b = Buffer.from(o.d, 'base64'); out.push(b); opts.onStdout?.(b); }
      else if (o?.t === 'e' && typeof o.d === 'string') { const b = Buffer.from(o.d, 'base64'); errb.push(b); opts.onStderr?.(b); }
      else if (o?.t === 'x') exit = { code: Number.isInteger(o.code) ? o.code : null, timedOut: o.timedOut === true };
    });
    try {
      const r = await runnerRequest(this.cfg, this.token, 'POST', `v1/workspaces/${encodeURIComponent(this.ws)}/exec?${q}`, {
        body: frameScript(script, data), contentType: RUNNER_EXEC_CONTENT_TYPE, timeoutMs: opts.timeoutMs + 30_000, onData: decode,
      });
      if (r.status !== 200) return { code: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), timedOut: false, transportError: errText(r) };
    } catch (err: any) {
      return { code: null, stdout: Buffer.concat(out), stderr: Buffer.concat(errb), timedOut: false, transportError: String(err?.message ?? err).slice(0, 240) };
    }
    const x = exit as { code: number | null; timedOut: boolean } | null;
    if (!x) return { code: null, stdout: Buffer.concat(out), stderr: Buffer.concat(errb), timedOut: false, transportError: 'the runner stream ended without an exit record' };
    return { code: x.code, stdout: Buffer.concat(out), stderr: Buffer.concat(errb), timedOut: x.timedOut };
  }
}

export interface RemoteRunnerWorkspaceOptions extends Omit<RemoteWorkspaceBaseOptions, 'location'> {
  targetId: string;
  config: RemoteRunnerConfig;
  secrets: RemoteRunnerSecrets;
}

export class RemoteRunnerWorkspace extends SyncedRemoteWorkspace {
  readonly kind = 'remote' as const;
  private dir = '';
  private info: RunnerInfo | null = null;

  constructor(private readonly o: RemoteRunnerWorkspaceOptions) {
    super({
      ...o, location: `Digby runner ${safeOrigin(o.config.url)}`,
      maxFileMb: o.config.maxFileMb, maxTotalMb: o.config.maxTotalMb, forwardCredentials: o.config.forwardCredentials === true,
    });
  }

  protected remoteDir(): string { return this.dir; }
  protected commandDir(): string { return this.dir || this.worktree; }
  protected networkOffSupport(): 'enforced' | 'unsupported' { return this.info?.capabilities.networkOff ? 'enforced' : (this.info ? 'unsupported' : 'enforced'); }
  protected interactiveSupported(): boolean { return false; }
  protected syncKey(): string { return `remote:${this.o.targetId}:${this.sessionId}`; }
  protected transport(): RemoteTransport {
    return new RunnerTransport(this.o.config, this.o.secrets.token ?? '', this.sessionId, () => ({ network: this.network, runtime: this.runtime }));
  }

  /** The runner states what it enforces — checked before the base class's network-off gate. */
  async ensure(): Promise<boolean> {
    if (!this.info) {
      const errs = validateRunnerConfig(this.o.config);
      if (errs.length) { this.problem = `the runner target is misconfigured: ${errs.join('; ')}`; return false; }
      if (!this.o.secrets.token) { this.problem = 'the runner target has no token'; return false; }
      try { this.info = await runnerInfo(this.o.config, this.o.secrets.token); } catch (err: any) {
        this.problem = `the runner could not be reached: ${String(err?.message ?? err).slice(0, 240)}`;
        return false;
      }
    }
    return super.ensure();
  }

  protected async connect(): Promise<string | null> {
    const token = this.o.secrets.token ?? '';
    if (this.runtime) {
      if (!RUNTIME_NAME_RE.test(this.runtime)) return `"${this.runtime}" is not a valid runtime name`;
      if (!this.info?.capabilities.runtimes.includes(this.runtime)) return `the runner does not offer the sandbox runtime "${this.runtime}" (offers: ${this.info?.capabilities.runtimes.join(', ') || 'none'}) — refusing rather than run without it`;
    }
    const r = await runnerRequest(this.o.config, token, 'POST', `v1/workspaces/${encodeURIComponent(this.sessionId)}`).catch((err: any) => ({ status: 0, body: Buffer.from(JSON.stringify({ error: String(err?.message ?? err) })), headers: {} }) as RunnerResponse);
    if (r.status !== 200) return `the runner could not open the session checkout (${errText(r)})`;
    let dir = '';
    try { dir = String(JSON.parse(r.body.toString('utf8'))?.dir || ''); } catch { /* */ }
    if (!dir.startsWith('/')) return 'the runner did not report the checkout directory';
    this.dir = dir;
    const probe = await this.transport().run(
      `printf 'tar=%s\\nfind=%s\\ntimeout=%s\\n' "$(tar --version 2>/dev/null | head -1)" "$(find --version 2>/dev/null | head -1)" "$(command -v timeout)"; exit 0`,
      null, { timeoutMs: 60_000 },
    );
    if (probe.transportError) return `could not run a command on the runner: ${probe.transportError}`;
    const text = probe.stdout.toString('utf8');
    if (!/tar=.*GNU tar/.test(text)) return 'the runner host needs GNU tar';
    if (!/find=.*GNU findutils/.test(text)) return 'the runner host needs GNU find (findutils)';
    this.hasTimeout = /timeout=\S+/.test(text);
    return null;
  }

  protected async teardown(): Promise<void> {
    await runnerRequest(this.o.config, this.o.secrets.token ?? '', 'DELETE', `v1/workspaces/${encodeURIComponent(this.sessionId)}`).catch(() => undefined);
  }

  /** files endpoints (protocol parity; the sync itself rides exec). */
  async readRemoteFile(rel: string): Promise<Buffer | null> {
    const r = await runnerRequest(this.o.config, this.o.secrets.token ?? '', 'GET', `v1/workspaces/${encodeURIComponent(this.sessionId)}/files?${new URLSearchParams({ path: rel })}`);
    return r.status === 200 ? r.body : null;
  }
  async writeRemoteFile(rel: string, data: Buffer): Promise<boolean> {
    const r = await runnerRequest(this.o.config, this.o.secrets.token ?? '', 'PUT', `v1/workspaces/${encodeURIComponent(this.sessionId)}/files?${new URLSearchParams({ path: rel })}`, { body: data });
    return r.status === 200;
  }
}

function safeOrigin(url: string): string {
  try { return new URL(url).origin; } catch { return 'unknown'; }
}
