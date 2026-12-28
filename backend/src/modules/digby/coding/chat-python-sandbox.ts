/**
 * CHAT-10 — the chat code interpreter's sandbox (the run_python chat tool,
 * crossmodel/code-interpreter.ts).
 *
 * One container per CHAT, keyed by the session id `chat-py-<chatId>`, so it
 * never shares a container (or a name, or a label) with a coding session:
 * coding containers are `digby-code-<sid12>` labelled `digby.code.session`, and
 * the coding reaper only ever lists that label. This one is
 * `digby-chat-py-<chatId>` labelled `digby.chat.python`.
 *
 * Reuses the coding plane's container machinery from container.service.ts: the
 * Docker probe (isDockerAvailable — the memoized probe that fails closed, never
 * an in-process fallback), the hardened create flags (HARDENED_CREATE_ARGS'
 * cap-drop + no-new-privileges, with a tighter pid ceiling), the daemon-reason
 * extractor and the "container is gone" classifier. What it does NOT reuse is
 * ensureSessionContainer's mount plan: a chat sandbox mounts nothing at all —
 * not the workspace volume, not a HOME, not a worktree. It sees only what the
 * tool copies into it.
 *
 * THE CONTAINER (chatPythonCreateArgs, pinned by the tests):
 *   --network none                 no network, no DNS, no egress of any kind
 *   --user 1001:1001               the runner image's unprivileged session uid
 *   --read-only                    the image's root filesystem cannot be written
 *   --tmpfs /work (1 GB, uid 1001) the only writable working space; persists for
 *                                  the container's life — i.e. for the chat until
 *                                  the idle reap — and nothing else sees it
 *   --tmpfs /tmp (256 MB)          scratch (matplotlib's config/cache dirs)
 *   --memory 2g, no swap           tmpfs pages count against the same 2 GB
 *   --cpus 1, --pids-limit 256     fork bombs and busy loops stay inside
 *   --cap-drop ALL, no-new-privileges, --init (tini reaps zombies)
 *
 * LIFECYCLE: created on the first run_python of a chat; every call writes the
 * epoch second into /tmp/.digby-last-used; the reaper (every 5 minutes, per web
 * process — blue/green safe because a remove is idempotent) removes a sandbox
 * idle for CHAT_PYTHON_IDLE_MS (30 min), older than CHAT_PYTHON_MAX_AGE_MS, not
 * running, or whose chat no longer exists. Deleting a chat removes its sandbox
 * (digby.service deleteChat), and a ghost chat's sandbox is removed at the
 * end of every turn (code-interpreter settleChatPythonTurn).
 *
 * The Docker CLI is driven with spawn (stdin for file copies and the program
 * text — `docker cp` cannot write into a tmpfs mount), through ONE injectable
 * runner so the tests mock the container layer without a daemon.
 */

import { spawn } from 'child_process';
import logger from '../../../utils/logger';
import { isDockerAvailable, isContainerMode, dockerFailureReason, isContainerGoneError, HARDENED_CREATE_ARGS } from './container.service';

/** Label every chat sandbox carries (value: its session id). Never `digby.code.session`. */
export const CHAT_PYTHON_LABEL = 'digby.chat.python';
/** Second label: the chat id itself (the reaper's "does the chat still exist" check). */
export const CHAT_PYTHON_CHAT_LABEL = 'digby.chat.python.chat';

/** The sandbox session id for a chat — distinct from every coding session id. */
export function chatPythonSessionId(chatId: string): string {
  return `chat-py-${chatId}`;
}

/** The deterministic container name (Docker names: [a-zA-Z0-9][a-zA-Z0-9_.-]*). */
export function chatPythonContainerName(chatId: string): string {
  const safe = String(chatId ?? '').toLowerCase().replace(/[^a-z0-9_.-]/g, '-').slice(0, 64) || 'unknown';
  return `digby-${chatPythonSessionId(safe)}`;
}

/** The published Digby runner image (docker/images/coding-runner) — the one with the data libraries. */
export const DIGBY_RUNNER_IMAGE_DEFAULT = 'ghcr.io/canada-quant/digby-coding-runner:latest';

/**
 * The image a chat sandbox runs. The data-analysis libraries live only in the
 * Digby-built coding runner, so this does NOT follow the coding default
 * (CODING_RUNNER_IMAGE falls back to node:20, which has none of them):
 * CHAT_PYTHON_IMAGE wins, then a CODING_RUNNER_IMAGE that IS the Digby runner,
 * then the published runner.
 */
export function chatPythonImage(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = String(env.CHAT_PYTHON_IMAGE ?? '').trim();
  if (explicit) return explicit;
  const coding = String(env.CODING_RUNNER_IMAGE ?? '').trim();
  if (/digby-coding-runner/.test(coding)) return coding;
  return DIGBY_RUNNER_IMAGE_DEFAULT;
}

/** Resource limits (pinned by the tests; documented in docs/CODE_INTERPRETER.md). */
export const CHAT_PYTHON_LIMITS = Object.freeze({
  memory: '2g',
  cpus: '1',
  pids: 256,
  workTmpfs: '1g',
  tmpTmpfs: '256m',
});

/** A sandbox unused this long is removed (its /work goes with it). */
export const CHAT_PYTHON_IDLE_MS = 30 * 60_000;
/** A sandbox is recycled after this long even when it never idles. */
export const CHAT_PYTHON_MAX_AGE_MS = 24 * 3600_000;
/** Reaper cadence. */
export const CHAT_PYTHON_REAP_INTERVAL_MS = 5 * 60_000;
/** Ceiling on live chat sandboxes per Docker host (an idle reap runs before a create is refused). */
export const CHAT_PYTHON_MAX_CONTAINERS = 24;
/** The image pull on a first create can take minutes. */
const CREATE_TIMEOUT_MS = 10 * 60_000;
const QUICK_TIMEOUT_MS = 30_000;

/** Environment of every sandbox: no display (matplotlib renders to files), writable caches in /tmp, one BLAS thread per CPU. */
const SANDBOX_ENV: ReadonlyArray<string> = [
  'HOME=/work',
  'MPLBACKEND=Agg',
  'MPLCONFIGDIR=/tmp/matplotlib',
  'XDG_CACHE_HOME=/tmp/.cache',
  'PYTHONDONTWRITEBYTECODE=1',
  'PYTHONUNBUFFERED=1',
  'OPENBLAS_NUM_THREADS=1',
  'OMP_NUM_THREADS=1',
];

/**
 * The `docker run` arguments of a chat sandbox. Pure. The hardening flags are
 * HARDENED_CREATE_ARGS (container.service) with the pid ceiling tightened from
 * a coding container's 4096 to CHAT_PYTHON_LIMITS.pids.
 */
export function chatPythonCreateArgs(chatId: string, image: string = chatPythonImage()): string[] {
  const hardening: string[] = [];
  for (let i = 0; i < HARDENED_CREATE_ARGS.length; i++) {
    if (HARDENED_CREATE_ARGS[i] === '--pids-limit') { i++; continue; }
    hardening.push(HARDENED_CREATE_ARGS[i]);
  }
  const L = CHAT_PYTHON_LIMITS;
  return [
    'run', '-d', '--name', chatPythonContainerName(chatId),
    '--label', `${CHAT_PYTHON_LABEL}=${chatPythonSessionId(chatId)}`,
    '--label', `${CHAT_PYTHON_CHAT_LABEL}=${chatId}`,
    '--init',
    '--user', '1001:1001',
    '--network', 'none',
    '--read-only',
    '--tmpfs', `/work:rw,nosuid,nodev,size=${L.workTmpfs},uid=1001,gid=1001,mode=0700`,
    '--tmpfs', `/tmp:rw,nosuid,nodev,size=${L.tmpTmpfs},mode=1777`,
    '--memory', L.memory, '--memory-swap', L.memory,
    '--cpus', L.cpus,
    '--pids-limit', String(L.pids),
    ...hardening,
    '--hostname', 'sandbox',
    '-w', '/work',
    ...SANDBOX_ENV.flatMap((e) => ['-e', e]),
    image, 'sleep', 'infinity',
  ];
}

/** Libraries the sandbox image must provide for the capability probe to pass. */
export const CHAT_PYTHON_REQUIRED_MODULES: ReadonlyArray<string> = [
  'numpy', 'pandas', 'matplotlib', 'scipy', 'PIL', 'openpyxl',
];

/** Docker args for a one-shot capability probe of the Python sandbox image. */
export function chatPythonProbeArgs(image: string = chatPythonImage()): string[] {
  const L = CHAT_PYTHON_LIMITS;
  const hardening: string[] = [];
  for (let i = 0; i < HARDENED_CREATE_ARGS.length; i++) {
    if (HARDENED_CREATE_ARGS[i] === '--pids-limit') { i++; continue; }
    hardening.push(HARDENED_CREATE_ARGS[i]);
  }
  return [
    'run', '--rm', '--init', '--user', '1001:1001', '--network', 'none', '--read-only',
    '--tmpfs', `/tmp:rw,nosuid,nodev,size=${L.tmpTmpfs},mode=1777`,
    '--memory', L.memory, '--memory-swap', L.memory, '--cpus', L.cpus, '--pids-limit', String(L.pids),
    ...hardening,
    ...SANDBOX_ENV.flatMap((e) => ['-e', e]),
    image, 'python3', '-c', `import ${CHAT_PYTHON_REQUIRED_MODULES.join(', ')}; print("ok")`,
  ];
}

/** Probe whether Docker + sandbox image + required data libraries are available. Never throws. */
export async function probeChatPythonImage(): Promise<{ ok: true } | { ok: false; detail: string }> {
  try {
    if (!(await chatPythonSandboxAvailable())) return { ok: false, detail: 'docker unavailable' };
    const r = await runDocker(chatPythonProbeArgs(), { timeoutMs: CREATE_TIMEOUT_MS, maxBytes: 64 * 1024 });
    if (r.code === 0 && r.stdout.toString('utf8').trim().endsWith('ok')) return { ok: true };
    return { ok: false, detail: dockerFailureReason({ stderr: r.stderr.toString('utf8'), message: r.timedOut ? 'probe timed out' : `exit ${r.code}` }) };
  } catch (err: any) {
    return { ok: false, detail: dockerFailureReason(err) };
  }
}

// ── The Docker runner (the ONE seam the tests replace) ──────────────────────

export interface DockerRunOptions {
  /** Written to the process's stdin, then stdin is closed. */
  input?: Buffer | string;
  /** Hard wall-clock limit for the docker CLI process (SIGKILL on expiry). */
  timeoutMs: number;
  /** Full capture: stdout beyond this many bytes kills the process (overflow flagged). Default 64 MB. */
  maxBytes?: number;
  /** Head+tail capture for program output: keep the first `head` and the last `tail` bytes of each stream. */
  headTail?: { head: number; tail: number };
}

export interface DockerRunResult {
  /** Process exit code (null when killed by a signal). */
  code: number | null;
  stdout: Buffer;
  stderr: Buffer;
  /** Total bytes the stream produced (more than `stdout.length` when head+tail dropped the middle). */
  stdoutBytes: number;
  stderrBytes: number;
  /** True when head+tail capture dropped bytes from the middle of the stream. */
  stdoutClipped: boolean;
  stderrClipped: boolean;
  /** The runner's own timeout fired (the CLI process was killed). */
  timedOut: boolean;
  /** Full capture exceeded maxBytes (the process was killed). */
  overflow: boolean;
}

export type DockerRunner = (args: string[], opts: DockerRunOptions) => Promise<DockerRunResult>;

/** A bounded collector: full (with a byte ceiling) or head+tail. */
class StreamCollector {
  private head: Buffer[] = [];
  private headLen = 0;
  private tail: Buffer = Buffer.alloc(0);
  total = 0;
  clipped = false;
  constructor(private readonly mode: { full: number } | { head: number; tail: number }) {}
  /** Returns false when a full capture overflowed. */
  push(chunk: Buffer): boolean {
    this.total += chunk.length;
    if ('full' in this.mode) {
      if (this.total > this.mode.full) return false;
      this.head.push(chunk);
      this.headLen += chunk.length;
      return true;
    }
    const room = this.mode.head - this.headLen;
    if (room > 0) {
      const take = chunk.subarray(0, room);
      this.head.push(take);
      this.headLen += take.length;
      chunk = chunk.subarray(take.length);
    }
    if (chunk.length) {
      const joined = Buffer.concat([this.tail, chunk]);
      const keep = this.mode.tail;
      if (joined.length > keep) this.clipped = true;
      this.tail = joined.length > keep ? joined.subarray(joined.length - keep) : joined;
    }
    return true;
  }
  value(): Buffer {
    return this.tail.length ? Buffer.concat([...this.head, this.tail]) : Buffer.concat(this.head);
  }
}

/** The real runner: spawn('docker', …). Never throws — a spawn failure is a non-zero result. */
export const spawnDockerRunner: DockerRunner = (args, opts) => new Promise<DockerRunResult>((resolve) => {
  const mode = opts.headTail ? opts.headTail : { full: opts.maxBytes ?? 64 * 1024 * 1024 };
  const out = new StreamCollector(mode);
  const err = new StreamCollector(opts.headTail ? opts.headTail : { full: 1024 * 1024 });
  let timedOut = false;
  let overflow = false;
  let settled = false;
  let child: ReturnType<typeof spawn>;
  const finish = (code: number | null, extraErr?: string) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    const stderr = extraErr ? Buffer.concat([err.value(), Buffer.from(extraErr)]) : err.value();
    resolve({
      code, stdout: out.value(), stderr, stdoutBytes: out.total, stderrBytes: err.total,
      stdoutClipped: out.clipped, stderrClipped: err.clipped, timedOut, overflow,
    });
  };
  try {
    child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (e: any) {
    resolve({ code: 127, stdout: Buffer.alloc(0), stderr: Buffer.from(String(e?.message ?? e)), stdoutBytes: 0, stderrBytes: 0, stdoutClipped: false, stderrClipped: false, timedOut: false, overflow: false });
    return;
  }
  const timer = setTimeout(() => { timedOut = true; try { child.kill('SIGKILL'); } catch { /* already gone */ } }, opts.timeoutMs);
  (timer as any).unref?.();
  child.stdout?.on('data', (c: Buffer) => {
    if (!out.push(c)) { overflow = true; try { child.kill('SIGKILL'); } catch { /* already gone */ } }
  });
  child.stderr?.on('data', (c: Buffer) => { err.push(c); });
  child.on('error', (e: any) => finish(127, `\n${String(e?.message ?? e)}`));
  child.on('close', (code) => finish(typeof code === 'number' ? code : null));
  child.stdin?.on('error', () => { /* the process exited before reading all of stdin */ });
  if (opts.input !== undefined) child.stdin?.end(opts.input);
  else child.stdin?.end();
});

let runner: DockerRunner = spawnDockerRunner;
/** Test seam: replace the Docker runner (null restores the real one). */
export function __setChatPythonDockerRunnerForTest(fn: DockerRunner | null): void {
  runner = fn ?? spawnDockerRunner;
}
/** Test seam: forget the in-process memos (last use, in-flight ensures, reaper timer). */
export function __resetChatPythonSandboxForTest(): void {
  lastUsed.clear();
  inflight.clear();
  if (reaperTimer) { clearInterval(reaperTimer); reaperTimer = null; }
}

/** Run the docker CLI through the current runner. */
export function runDocker(args: string[], opts: DockerRunOptions): Promise<DockerRunResult> {
  return runner(args, opts);
}

// ── Availability, ensure, exec, remove ───────────────────────────────────────

/** Can a chat sandbox run on this process? The coding plane's own probe: container mode on AND the daemon answering. */
export async function chatPythonSandboxAvailable(): Promise<boolean> {
  try { return await isDockerAvailable(); } catch { return false; }
}

/** chatId → last time this process used its sandbox (the reaper also reads the in-container stamp). */
const lastUsed = new Map<string, number>();
const inflight = new Map<string, Promise<EnsureChatPythonResult>>();

export type EnsureChatPythonResult =
  | { ok: true; created: boolean; name: string }
  | { ok: false; reason: 'unavailable' | 'capacity' | 'create_failed'; detail?: string };

/** Record a use (in-process memo; the exec path also stamps the container). */
export function noteChatPythonUse(chatId: string, at = Date.now()): void {
  lastUsed.set(chatId, at);
}

async function liveChatPythonCount(): Promise<number> {
  const r = await runDocker(['ps', '-q', '--filter', `label=${CHAT_PYTHON_LABEL}`], { timeoutMs: QUICK_TIMEOUT_MS });
  if (r.code !== 0) return 0;
  return r.stdout.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean).length;
}

/**
 * Make sure the chat's sandbox exists and is running. A stopped one is removed
 * and recreated (its tmpfs /work died with it anyway). Concurrent callers for
 * the same chat share one attempt. Never throws.
 */
export function ensureChatPythonContainer(chatId: string): Promise<EnsureChatPythonResult> {
  const pending = inflight.get(chatId);
  if (pending) return pending;
  const p = ensureOnce(chatId).finally(() => { inflight.delete(chatId); });
  inflight.set(chatId, p);
  return p;
}

async function ensureOnce(chatId: string): Promise<EnsureChatPythonResult> {
  try {
    if (!(await chatPythonSandboxAvailable())) return { ok: false, reason: 'unavailable' };
    startChatPythonReaper();
    const name = chatPythonContainerName(chatId);
    const ps = await runDocker(['ps', '-a', '--filter', `name=^${name}$`, '--format', '{{.Names}}\t{{.State}}'], { timeoutMs: QUICK_TIMEOUT_MS });
    const row = ps.stdout.toString('utf8').split('\n').map((l) => l.trim()).find((l) => l.split('\t')[0] === name);
    if (row) {
      if (row.split('\t')[1] === 'running') { noteChatPythonUse(chatId); return { ok: true, created: false, name }; }
      await runDocker(['rm', '-f', name], { timeoutMs: QUICK_TIMEOUT_MS });
    }
    if ((await liveChatPythonCount()) >= CHAT_PYTHON_MAX_CONTAINERS) {
      await reapIdleChatPythonSandboxes();
      if ((await liveChatPythonCount()) >= CHAT_PYTHON_MAX_CONTAINERS) return { ok: false, reason: 'capacity' };
    }
    const created = await runDocker(chatPythonCreateArgs(chatId), { timeoutMs: CREATE_TIMEOUT_MS });
    if (created.code !== 0) {
      const detail = dockerFailureReason({ stderr: created.stderr.toString('utf8'), message: created.timedOut ? 'docker run timed out' : '' });
      logger.warn(`chat python sandbox: create failed for chat ${chatId} (${detail})`);
      await runDocker(['rm', '-f', name], { timeoutMs: QUICK_TIMEOUT_MS }).catch(() => undefined);
      return { ok: false, reason: 'create_failed', detail };
    }
    const prep = await runDocker(['exec', name, 'mkdir', '-p', '/work/input', '/work/output'], { timeoutMs: QUICK_TIMEOUT_MS });
    if (prep.code !== 0) {
      const detail = dockerFailureReason({ stderr: prep.stderr.toString('utf8') });
      await runDocker(['rm', '-f', name], { timeoutMs: QUICK_TIMEOUT_MS }).catch(() => undefined);
      return { ok: false, reason: 'create_failed', detail };
    }
    noteChatPythonUse(chatId);
    logger.info(`chat python sandbox: started ${name} (no network, ${CHAT_PYTHON_LIMITS.memory} memory, ${CHAT_PYTHON_LIMITS.cpus} cpu)`);
    return { ok: true, created: true, name };
  } catch (err: any) {
    return { ok: false, reason: 'create_failed', detail: dockerFailureReason(err) };
  }
}

/** `docker exec` into the chat's sandbox (working dir /work). `-i` is added when stdin carries input. */
export function chatPythonExec(chatId: string, argv: string[], opts: DockerRunOptions): Promise<DockerRunResult> {
  const name = chatPythonContainerName(chatId);
  const args = ['exec', ...(opts.input !== undefined ? ['-i'] : []), '-w', '/work', name, ...argv];
  return runDocker(args, opts);
}

/** True when an exec failed because the container itself is gone (reaped / removed under the call). */
export function chatPythonContainerGone(r: Pick<DockerRunResult, 'code' | 'stderr'>): boolean {
  return r.code !== 0 && isContainerGoneError(r.stderr.toString('utf8'), r.code ?? undefined);
}

/**
 * Is the chat's sandbox running right now? The program's own stderr can carry
 * the daemon's wording, so a "gone" verdict on a program run is confirmed here
 * before the run is retried (a retry must never re-run code that DID run).
 */
export async function chatPythonContainerRunning(chatId: string): Promise<boolean> {
  try {
    const name = chatPythonContainerName(chatId);
    const r = await runDocker(['ps', '--filter', `name=^${name}$`, '--filter', 'status=running', '--format', '{{.Names}}'], { timeoutMs: QUICK_TIMEOUT_MS });
    return r.code === 0 && r.stdout.toString('utf8').split('\n').map((l) => l.trim()).includes(name);
  } catch {
    return false;
  }
}

/** Remove the chat's sandbox (idempotent, never throws). */
export async function removeChatPythonSandbox(chatId: string): Promise<boolean> {
  lastUsed.delete(chatId);
  try {
    if (!isContainerMode()) return false;
    const r = await runDocker(['rm', '-f', chatPythonContainerName(chatId)], { timeoutMs: QUICK_TIMEOUT_MS });
    return r.code === 0;
  } catch {
    return false;
  }
}

// ── The idle reaper ──────────────────────────────────────────────────────────

/** Containers this reaper owns: name, chat id, state. */
async function listChatPythonContainers(): Promise<Array<{ name: string; chatId: string; state: string }>> {
  const r = await runDocker(
    ['ps', '-a', '--filter', `label=${CHAT_PYTHON_LABEL}`, '--format', `{{.Names}}\t{{.Label "${CHAT_PYTHON_CHAT_LABEL}"}}\t{{.State}}`],
    { timeoutMs: QUICK_TIMEOUT_MS },
  );
  if (r.code !== 0) return [];
  return r.stdout.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [name, chatId, state] = l.split('\t');
    return { name: name || '', chatId: chatId || '', state: state || '' };
  }).filter((c) => c.name.startsWith('digby-chat-py-'));
}

/** When was this sandbox last used? The in-process memo, the in-container stamp, or its creation time. */
async function lastUseOf(c: { name: string; chatId: string }): Promise<number | null> {
  const memo = c.chatId ? lastUsed.get(c.chatId) : undefined;
  const stamp = await runDocker(['exec', c.name, 'cat', '/tmp/.digby-last-used'], { timeoutMs: QUICK_TIMEOUT_MS, maxBytes: 64 });
  const sec = stamp.code === 0 ? Number(stamp.stdout.toString('utf8').trim()) : NaN;
  const fromStamp = Number.isFinite(sec) && sec > 0 ? sec * 1000 : null;
  const best = Math.max(memo ?? 0, fromStamp ?? 0);
  if (best > 0) return best;
  const created = await runDocker(['inspect', '-f', '{{.Created}}', c.name], { timeoutMs: QUICK_TIMEOUT_MS });
  const t = created.code === 0 ? Date.parse(created.stdout.toString('utf8').trim()) : NaN;
  return Number.isFinite(t) ? t : null;
}

async function createdAtOf(name: string): Promise<number | null> {
  const r = await runDocker(['inspect', '-f', '{{.Created}}', name], { timeoutMs: QUICK_TIMEOUT_MS });
  const t = r.code === 0 ? Date.parse(r.stdout.toString('utf8').trim()) : NaN;
  return Number.isFinite(t) ? t : null;
}

/** Which of these chat ids still exist (fail open: on a DB error every id is treated as existing). */
async function existingChatIds(ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  try {
    const prisma: any = (await import('../../../config/database')).default;
    const rows: Array<{ id: string }> = await prisma.crossModelChat.findMany({ where: { id: { in: ids } }, select: { id: true } });
    return new Set(rows.map((r) => r.id));
  } catch {
    return new Set(ids);
  }
}

/**
 * Remove every chat sandbox that is idle past `idleMs`, older than the max age,
 * not running, or whose chat is gone. Returns how many were removed. Never throws.
 */
export async function reapIdleChatPythonSandboxes(opts: { now?: number; idleMs?: number } = {}): Promise<number> {
  try {
    if (!(await chatPythonSandboxAvailable())) return 0;
    const now = opts.now ?? Date.now();
    const idleMs = opts.idleMs ?? CHAT_PYTHON_IDLE_MS;
    const rows = await listChatPythonContainers();
    if (!rows.length) return 0;
    const alive = await existingChatIds([...new Set(rows.map((r) => r.chatId).filter(Boolean))]);
    let removed = 0;
    for (const c of rows) {
      let why = '';
      if (c.state !== 'running') why = `not running (${c.state || 'unknown'})`;
      else if (c.chatId && !alive.has(c.chatId)) why = 'chat deleted';
      else {
        const created = await createdAtOf(c.name);
        if (created !== null && now - created > CHAT_PYTHON_MAX_AGE_MS) why = 'max age';
        else {
          const last = await lastUseOf(c);
          if (last === null || now - last > idleMs) why = `idle ${last === null ? '(unknown)' : `${Math.round((now - last) / 60_000)} min`}`;
        }
      }
      if (!why) continue;
      const r = await runDocker(['rm', '-f', c.name], { timeoutMs: QUICK_TIMEOUT_MS });
      if (r.code === 0) {
        removed++;
        if (c.chatId) lastUsed.delete(c.chatId);
        logger.info(`chat python sandbox: removed ${c.name} — ${why}`);
      }
    }
    return removed;
  } catch (err: any) {
    logger.warn(`chat python sandbox: reap pass failed (non-fatal): ${String(err?.message ?? err).slice(0, 160)}`);
    return 0;
  }
}

let reaperTimer: ReturnType<typeof setInterval> | null = null;

/** Start this process's reaper (idempotent; a no-op unless container mode is on). */
export function startChatPythonReaper(): void {
  if (!isContainerMode() || reaperTimer) return;
  reaperTimer = setInterval(() => { void reapIdleChatPythonSandboxes(); }, CHAT_PYTHON_REAP_INTERVAL_MS);
  (reaperTimer as any).unref?.();
}
