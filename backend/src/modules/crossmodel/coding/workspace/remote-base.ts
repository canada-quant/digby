/**
 * ENG-11 — what the three REMOTE targets (ssh, kubernetes, remote runner)
 * share: one command = one script run on the target that
 *   1. moves the target's git repository to the host HEAD (a bundle on stdin),
 *   2. extracts the host changes (a tar on stdin) and applies host deletions,
 *   3. runs the command (stdin /dev/null, the session env exported in the
 *      script — never on a command line),
 *   4. folds a commit made on the target back onto the host HEAD,
 *   5. prints a trailer: an unguessable per-run marker, the exit code, and the
 *      checkout listing the down-sync diffs against the manifest;
 * then, when the command changed files, a second script tars them back.
 *
 * Each target only supplies a RemoteTransport (run a bash script with bytes on
 * its stdin) and how the command itself is wrapped (plain `bash -lc` in the
 * checkout, or `docker exec` into a container on an ssh host).
 *
 * The script reaches the target through the target's stdin behind a 10-digit
 * length header, read by a CONSTANT program (HEADER_READER), so no session data
 * ever appears in a remote command line (process lists, API audit logs) and no
 * argument-length limit applies.
 */

import * as crypto from 'crypto';
import { runCommandExitVerdict, TIMED_OUT_EXIT_MARKER } from '../exit-marker';
import { HOST_WORKTREE_FILES } from './host-files';
import { isolationEnvironmentNote, networkOffShellPrefix } from './isolation';
import { replaceAllLiteral, shq } from './shell-quote';
import {
  applyDown, commitUp, gitFoldFragment, gitUpdateFragment, hostBundle, hostHead, listingCommand,
  parseListing, planDown, planUp, pullListBytes, syncLimits, syncNote, treeSyncState,
  type DownResult, type SyncLimits, type TreeSyncState, type UpPlan,
} from './tree-sync';
import type {
  InteractiveSpawnRequest, InteractiveSpawnResult, Workspace, WorkspaceCapabilities, WorkspaceDescription,
  WorkspaceExecOptions, WorkspaceExecResult, WorkspaceKind, WorkspaceSpec,
} from './types';

/** The constant program every remote exec starts: read a 10-digit length, then that many bytes of script, and eval it. */
export const HEADER_READER = 'n=$(head -c 10); s=$(head -c $((10#$n))); eval "$s"';

/** Frame a script (+ trailing data) for HEADER_READER. Pure. */
export function frameScript(script: string, data?: Buffer | null): Buffer {
  const body = Buffer.from(script, 'utf8');
  if (body.length > 9_999_999_999) throw new Error('script too large');
  const head = Buffer.from(String(body.length).padStart(10, '0'), 'ascii');
  return data && data.length ? Buffer.concat([head, body, data]) : Buffer.concat([head, body]);
}

export interface RemoteRunResult {
  code: number | null;
  stdout: Buffer;
  stderr: Buffer;
  timedOut: boolean;
  /** The transport itself failed (connection refused, auth, websocket error) — the script may not have run. */
  transportError?: string;
}

export interface RemoteRunOptions {
  timeoutMs: number;
  onStdout?: (b: Buffer) => void;
  onStderr?: (b: Buffer) => void;
}

export interface RemoteTransport {
  /** Run `script` with bash on the target; `data` follows the script on its stdin. Never throws. */
  run(script: string, data: Buffer | null, opts: RemoteRunOptions): Promise<RemoteRunResult>;
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** `export K='v';` lines for the session env (invalid names dropped). Pure. */
export function envExports(env: Record<string, string> | undefined): { text: string; names: string[] } {
  const names: string[] = [];
  let text = '';
  for (const [k, v] of Object.entries(env || {})) {
    if (!ENV_NAME_RE.test(k) || typeof v !== 'string' || v.includes('\0')) continue;
    names.push(k);
    text += `export ${k}=${shq(v)}; `;
  }
  return { text, names };
}

export interface ParsedTrailer { body: Buffer; rc: number; folded: boolean; remoteHead: string | null; listing: Buffer }

/** Split a remote exec's stdout at the LAST trailer marker. null = no trailer (the script died first). Pure. */
export function parseTrailer(stdout: Buffer, marker: string): ParsedTrailer | null {
  const needle = Buffer.from(`\n${marker} `, 'utf8');
  const at = stdout.lastIndexOf(needle);
  if (at < 0) return null;
  const lineEnd = stdout.indexOf(0x0a, at + needle.length);
  if (lineEnd < 0) return null;
  const fields = stdout.subarray(at + needle.length, lineEnd).toString('utf8').trim().split(/\s+/);
  const rc = Number(fields[0]);
  if (!Number.isInteger(rc)) return null;
  return {
    body: stdout.subarray(0, at),
    rc,
    folded: fields[1] === '1',
    remoteHead: fields[2] && fields[2] !== '-' ? fields[2] : null,
    listing: stdout.subarray(lineEnd + 1),
  };
}

/** A streamed-output filter that withholds the trailer (and anything after it). */
export function trailerFilter(marker: string, sink?: (s: string) => void): (b: Buffer) => void {
  if (!sink) return () => {};
  const needle = `\n${marker} `;
  let pending = '';
  let done = false;
  return (b: Buffer) => {
    if (done) return;
    pending += b.toString('utf8');
    const at = pending.indexOf(needle);
    if (at >= 0) { if (at > 0) sink(pending.slice(0, at)); pending = ''; done = true; return; }
    const keep = needle.length;
    if (pending.length > keep) { sink(pending.slice(0, pending.length - keep)); pending = pending.slice(-keep); }
  };
}

export interface RemoteWorkspaceBaseOptions {
  sessionId: string;
  worktree: string;
  spec: WorkspaceSpec;
  /** Secret-free location text for the UI / note. */
  location: string;
  maxFileMb?: number | null;
  maxTotalMb?: number | null;
  /** Forward the user's connected-integration credentials to the target (admin opt-in per target). */
  forwardCredentials?: boolean;
}

export abstract class SyncedRemoteWorkspace implements Workspace {
  abstract readonly kind: WorkspaceKind;
  readonly files = HOST_WORKTREE_FILES;
  readonly failClosed = true;
  readonly sessionId: string;
  readonly worktree: string;
  protected bound = false;
  protected problem: string | null = null;
  protected readonly limits: SyncLimits;
  protected readonly maxFileMb: number;
  /** Does the target have GNU `timeout` (set by connect()). */
  protected hasTimeout = false;

  constructor(protected readonly base: RemoteWorkspaceBaseOptions) {
    this.sessionId = base.sessionId;
    this.worktree = base.worktree;
    this.limits = syncLimits(base.maxFileMb, base.maxTotalMb);
    this.maxFileMb = Math.round(this.limits.maxFileBytes / 1048576);
  }

  // ── what a target supplies ──
  protected abstract transport(): RemoteTransport;
  /** The checkout root on the target, as the sync script sees it. */
  protected abstract remoteDir(): string;
  /** The worktree path as the COMMAND sees it (== this.worktree when the target has path parity). */
  protected abstract commandDir(): string;
  /** Bring the transport up and probe the target (GNU tar/find, timeout, network posture, runtime). Returns a refusal reason or null. */
  protected abstract connect(): Promise<string | null>;
  /** The network posture the target ENFORCES for this session ('unsupported' = it cannot cut the network). */
  protected abstract networkOffSupport(): 'enforced' | 'unsupported';
  protected abstract interactiveSupported(): boolean;
  protected abstract syncKey(): string;
  /** The shell fragment that runs the command: cwd + optional timeout + the command (plain bash or docker exec). */
  protected wrapCommand(cmdQ: string, cwdQ: string, _envNames: string[], timeoutSecs: number): string {
    const to = this.hasTimeout ? `timeout -k 5 ${timeoutSecs} ` : '';
    return `cd -- ${cwdQ} 2>/dev/null || { mkdir -p -- ${cwdQ} 2>/dev/null && cd -- ${cwdQ}; } || cd "$__D"; ${to}bash -lc ${cmdQ}`;
  }
  protected async spawnInteractiveImpl(_req: InteractiveSpawnRequest): Promise<InteractiveSpawnResult> {
    return { ok: false, reason: `language servers are not available on the ${this.kind} workspace target` };
  }
  protected async teardown(): Promise<void> { /* target-specific */ }

  protected get network() { return this.base.spec.network; }
  protected get runtime() { return this.base.spec.runtime; }
  protected get pathParity(): boolean { return this.commandDir() === this.worktree; }
  protected state(): TreeSyncState { return treeSyncState(this.syncKey()); }

  capabilities(): WorkspaceCapabilities {
    return {
      networkOff: this.networkOffSupport(), network: this.network, runtime: this.runtime,
      persistentDisk: true, interactive: this.interactiveSupported(), pathParity: this.pathParity, synced: true,
    };
  }

  describe(): WorkspaceDescription {
    const name = this.base.spec.targetName ?? this.kind;
    const flags = [this.network === 'off' ? 'network off' : '', this.runtime ? `runtime ${this.runtime}` : ''].filter(Boolean).join(' · ');
    return {
      kind: this.kind, targetId: this.base.spec.targetId, name, location: this.base.location,
      network: this.network, networkEnforced: this.network === 'on' || this.networkOffSupport() === 'enforced', runtime: this.runtime,
      summary: `${name} — ${this.base.location}${flags ? ` · ${flags}` : ''}`,
    };
  }

  async ensure(): Promise<boolean> {
    this.problem = null;
    if (this.network === 'off' && this.networkOffSupport() !== 'enforced') {
      this.problem = `network access is OFF for this session, and the workspace target "${this.base.spec.targetName ?? this.kind}" cannot enforce network-off — refusing to run there with the network on. Pick a target that enforces it (docker, kubernetes, ssh with docker), or turn network on for this session`;
      this.bound = false;
      return false;
    }
    try {
      const why = await this.connect();
      if (why) { this.problem = why; this.bound = false; return false; }
      // Initial sync (cold push + git bootstrap) through the ordinary path.
      this.bound = true;
      const r = await this.exec('true', { timeoutMs: 600_000 });
      if (runCommandExitVerdict(r.stderr).failed) {
        this.problem = `the initial sync to the target failed: ${r.stderr.split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300)}`;
        this.bound = false;
      }
    } catch (err: any) {
      this.problem = `the workspace target could not be reached: ${String(err?.message ?? err).slice(0, 300)}`;
      this.bound = false;
    }
    return this.bound;
  }

  async recover(): Promise<boolean> { return this.ensure(); }
  ready(): boolean { return this.bound; }
  async release(): Promise<void> { this.bound = false; await this.teardown().catch(() => {}); }
  unavailableReason(): string | null { return this.problem; }
  shellPrefix(): string { return this.network === 'off' ? networkOffShellPrefix() : ''; }
  exposure() { return null; }
  async reapOrphans(): Promise<number> { return 0; }

  environmentNote(): string {
    return isolationEnvironmentNote({
      kind: this.kind, targetName: this.base.spec.targetName ?? null, location: this.base.location,
      network: this.network, networkSource: this.base.spec.networkSource, runtime: this.runtime,
      synced: true, syncMaxFileMb: this.maxFileMb, pathParity: this.pathParity, remoteDir: this.commandDir(),
      interactive: this.interactiveSupported(),
    });
  }

  async spawnInteractive(req: InteractiveSpawnRequest): Promise<InteractiveSpawnResult> {
    if (!this.bound) return { ok: false, reason: this.problem ?? 'the workspace target is not connected' };
    if (!this.interactiveSupported()) return { ok: false, reason: `language servers are not available on the ${this.kind} workspace target` };
    // The server reads the tree from the target's disk: bring it up to date first.
    await this.exec('true', { timeoutMs: 120_000 }).catch(() => undefined);
    return this.spawnInteractiveImpl(req);
  }

  /** Host path → the path the command sees. */
  protected toCommandPath(p: string): string { return this.pathParity ? p : replaceAllLiteral(p, this.worktree, this.commandDir()); }
  protected fromCommandText(t: string): string { return this.pathParity ? t : replaceAllLiteral(t, this.commandDir(), this.worktree); }

  async exec(command: string, opts: WorkspaceExecOptions = {}): Promise<WorkspaceExecResult> {
    if (!this.bound) {
      return { stdout: '', stderr: `Isolated execution is unavailable: ${this.problem ?? 'the workspace target is not connected'} — the command was not run.\n[exit: 126]` };
    }
    const timeoutMs = opts.timeoutMs ?? 300_000;
    const state = this.state();
    const marker = `__DIGBY_${crypto.randomBytes(12).toString('hex')}__`;
    // ── plan the up-sync + the git move (serialized per checkout) ──
    let up: UpPlan;
    let bundle: Buffer | null = null;
    let head: string | null = null;
    try {
      ({ up, bundle, head } = await state.locked(async () => {
        const plan = await planUp(this.worktree, state, this.limits);
        const h = await hostHead(this.worktree);
        let b: Buffer | null = null;
        if (h && h !== state.remoteHead && state.gitMode !== 'plain') b = await hostBundle(this.worktree, h, state.remoteHead);
        return { up: plan, bundle: b, head: h };
      }));
    } catch (err: any) {
      return { stdout: '', stderr: `[workspace sync: ${String(err?.message ?? err).slice(0, 400)} — the command was not run.]\n[exit: 126]` };
    }
    const expectedHead = bundle ? head : state.remoteHead;
    const env = this.base.forwardCredentials ? opts.env : undefined;
    const { text: exports, names } = envExports(env);
    const cmd = this.toCommandPath(command);
    const cwd = this.toCommandPath(opts.cwd || this.worktree);
    const timeoutSecs = Math.max(1, Math.ceil(timeoutMs / 1000));
    const dataParts: Buffer[] = [];
    let script = `__D=${shq(this.remoteDir())}; mkdir -p "$__D/.digby-sync" 2>/dev/null; cd "$__D" || { printf '%s\\n' '[workspace: cannot enter the checkout on the target]' >&2; exit 125; }; `;
    if (bundle) { script += gitUpdateFragment(bundle.length, head); dataParts.push(bundle); }
    else script += gitUpdateFragment(0, null);
    if (up.tar) {
      script += ` head -c ${up.tar.length} | tar -xf - || echo __DIGBY_SYNC_UP_FAILED__ >&2; if [ -s .digby-sync/delete ]; then xargs -0 rm -f -- < .digby-sync/delete; fi; rm -f .digby-sync/delete; `;
      dataParts.push(up.tar);
    }
    script += ` exec </dev/null; ${exports}`;
    script += this.wrapCommand(shq(cmd), shq(cwd), names, timeoutSecs);
    script += `; __digby_rc=$?; cd "$__D"; __digby_folded=0; ${gitFoldFragment(expectedHead)} `;
    script += `printf '\\n%s %s %s %s\\n' '${marker}' "$__digby_rc" "$__digby_folded" "$(git rev-parse -q --verify HEAD 2>/dev/null || echo -)"; `;
    script += `${listingCommand()} 2>/dev/null; exit 0`;

    const started = Date.now();
    const res = await this.transport().run(script, dataParts.length ? Buffer.concat(dataParts) : null, {
      timeoutMs: timeoutMs + 60_000,
      onStdout: trailerFilter(marker, opts.onStdout ? (s) => opts.onStdout!(this.fromCommandText(s)) : undefined),
      onStderr: opts.onStderr ? (b) => opts.onStderr!(this.fromCommandText(b.toString('utf8'))) : undefined,
    });
    let stderr = res.stderr.toString('utf8');
    const trailer = parseTrailer(res.stdout, marker);
    if (!trailer) {
      const why = res.transportError ? ` (${res.transportError})` : '';
      const out = this.fromCommandText(res.stdout.toString('utf8'));
      // No trailer = the command's own exit code is lost. A timeout is stamped
      // 124; otherwise only a NON-ZERO transport code is carried — a transport
      // that exited 0 without delivering the trailer must never read as a
      // clean exit (exit-marker.ts: a lost code is FAILED).
      const lostCode = typeof res.code === 'number' && res.code !== 0 ? res.code : 'error';
      stderr = this.fromCommandText(stderr) + `\n[workspace: the ${this.kind} target did not complete the command${why}; its result is unknown and nothing was synced back.]` +
        `\n${res.timedOut ? TIMED_OUT_EXIT_MARKER : `[exit: ${lostCode}]`}`;
      return { stdout: out, stderr };
    }
    const upFailed = stderr.includes('__DIGBY_SYNC_UP_FAILED__');
    const gitFailed = stderr.includes('__DIGBY_GIT_BUNDLE_FAILED__');
    stderr = stderr.replace(/__DIGBY_SYNC_UP_FAILED__\n?/g, '').replace(/__DIGBY_GIT_BUNDLE_FAILED__\n?/g, '');

    // ── down-sync (serialized per checkout) ──
    let down: DownResult | null = null;
    let syncProblem = '';
    await state.locked(async () => {
      if (!upFailed) commitUp(state, up);
      if (bundle) {
        if (!gitFailed && trailer.remoteHead === head) { state.remoteHead = head; state.gitMode = 'history'; }
        else if (gitFailed) state.gitMode = 'plain';
      }
      const listing = parseListing(trailer.listing);
      const plan = planDown(state, listing, this.limits);
      if (!plan.pull.length && !plan.remoteDeleted.length && !plan.tooLarge.length) return;
      let tarBuf: Buffer | null = null;
      if (plan.pull.length) {
        const list = pullListBytes(plan.pull);
        const pullScript = `cd ${shq(this.remoteDir())} || exit 125; head -c ${list.length} > .digby-sync/pull.list; tar --null --no-unquote --no-recursion -cf - -T .digby-sync/pull.list 2>/dev/null; __r=$?; rm -f .digby-sync/pull.list; exit $__r`;
        const pr = await this.transport().run(pullScript, list, { timeoutMs: 600_000 });
        if (pr.transportError || (pr.code !== 0 && pr.code !== 1 && pr.code !== 2) || !pr.stdout.length) {
          syncProblem = `the files the command changed could not be copied back (${pr.transportError ?? `exit ${pr.code}`}) — they are still on the target`;
          plan.pull = [];
        } else tarBuf = pr.stdout;
      }
      down = await applyDown(this.worktree, state, plan, tarBuf, listing);
    }).catch((err: any) => { syncProblem = `sync back failed: ${String(err?.message ?? err).slice(0, 200)}`; });

    const stdout = this.fromCommandText(trailer.body.toString('utf8'));
    stderr = this.fromCommandText(stderr);
    const timedOut = res.timedOut || (this.hasTimeout && trailer.rc === 124 && Date.now() - started >= timeoutMs);
    const note = [
      syncNote(up, down, { maxFileMb: this.maxFileMb, folded: trailer.folded, gitPlain: bundle !== null && gitFailed }),
      upFailed ? '[workspace sync: the host changes could not be extracted on the target before this command — it ran on the previous copy]' : '',
      syncProblem ? `[workspace sync: ${syncProblem}]` : '',
    ].filter(Boolean).join('\n');
    if (note) stderr = stderr ? `${stderr}\n${note}` : note;
    if (trailer.rc !== 0 || timedOut) stderr += `\n${timedOut ? TIMED_OUT_EXIT_MARKER : `[exit: ${trailer.rc}]`}`;
    return { stdout, stderr };
  }
}
