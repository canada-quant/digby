/**
 * Language servers for coding sessions (ENG-13): ONE server per (session,
 * language), started on the first lsp_* call that needs it, shared by the
 * session's run and its workers, and shut down when
 *   - it sits idle for LSP_IDLE_SHUTDOWN_MS (10 min),
 *   - the last run holding the session releases it (run end — the container's
 *     run-end reap would take the process anyway; a graceful shutdown first is
 *     cleaner),
 *   - the process-wide server cap (LSP_MAX_SERVERS) needs its slot (least
 *     recently used goes first),
 *   - or the backend exits.
 *
 * Startup is bounded (LSP_STARTUP_TIMEOUT_MS for `initialize`). A server that
 * cannot start — binary missing, crash at startup, timeout — marks the language
 * unavailable for LSP_UNAVAILABLE_RETRY_MS so every call answers at once with
 * "language server not available for <lang>" instead of re-spawning.
 *
 * Documents: a file is opened (`didOpen`) the first time a tool needs it, or
 * when the agent reads / edits it while the server runs; a later change sends
 * the full new text (`didChange`, full sync). Only a hash of each open text is
 * kept, at most LSP_MAX_OPEN_DOCUMENTS per server (the oldest is closed).
 *
 * Repo code: typescript-language-server prefers the repository's own
 * node_modules/typescript. That is the repo's code running, so a PLAN-mode run
 * (which never runs project code — tools.ts EXECUTES_CODE) pins the bundled
 * TypeScript instead, restarting a server that was using the repo's.
 *
 * No env reads outside the small knobs below; no prisma. The process transport
 * is injected (transport.ts builds the real one), so tests drive a fake server.
 */

import * as crypto from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import { LspClient, type LspDiagnostic, type LspProcessLike, type PublishedDiagnostics } from './client';
import {
  lspLanguageForPath, lspLanguageId, lspServerSpec, lspUnavailableText, lspWorkspaceConfiguration,
  LSP_LANGUAGE_LABEL, type LspLanguage, type LspServerSpec,
} from './languages';
import { lineStarts, lineText, utf16ToColumn } from './positions';
import { pathToFileUri } from './uri';
import { relativeInside } from './workspace-edit';

export const LSP_IDLE_SHUTDOWN_MS = 10 * 60_000;
export const LSP_STARTUP_TIMEOUT_MS = 20_000;
export const LSP_UNAVAILABLE_RETRY_MS = 5 * 60_000;
export const LSP_MAX_OPEN_DOCUMENTS = 100;
/** Documents larger than this are never sent to a server (the checkpoint / patch bound). */
export const LSP_MAX_DOCUMENT_BYTES = 2 * 1024 * 1024;
/** How long an edit waits for fresh diagnostics before returning without them. */
export const LSP_POST_EDIT_WAIT_MS = 1_500;
/** New errors shown in one edit result. */
export const LSP_POST_EDIT_MAX_ERRORS = 5;
const SHUTDOWN_GRACE_MS = 1_500;
const PID_MARKER = '__DIGBY_LSP_PID__';
const MISSING_MARKER = '__DIGBY_LSP_MISSING__';

const onFlag = (v: unknown) => ['1', 'true', 'on'].includes(String(v ?? '').trim().toLowerCase());
/** Kill switch: LSP_DISABLED=1 — every lsp_* tool answers "not available"; edits never consult a server. */
export function lspDisabled(env: NodeJS.ProcessEnv = process.env): boolean { return onFlag(env.LSP_DISABLED); }
/** Process-wide cap on running language servers (LSP_MAX_SERVERS, default 6). */
export function lspMaxServers(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.LSP_MAX_SERVERS);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 6;
}

export interface LspSpawnRequest { sessionId: string; worktree: string; spec: LspServerSpec }
export type LspSpawnResult = { ok: true; proc: LspProcessLike } | { ok: false; reason: string };
export type LspSpawner = (req: LspSpawnRequest) => Promise<LspSpawnResult>;

export interface LspEnvironment {
  sessionId: string;
  worktree: string;
  spawn: LspSpawner;
  /** The sandbox's bundled tsserver.js (pinned when repo code must not run); null = unknown. */
  bundledTsserverPath?: string | null;
  /** Kill a server's process tree INSIDE the sandbox by its in-sandbox pid (container mode). */
  killInside?: (pid: number) => Promise<void>;
  /** `initialize.processId`: this process in local mode (the server exits if we die); null across a container boundary. */
  clientProcessId?: number | null;
}

export interface LspSessionOptions {
  idleMs?: number;
  startupTimeoutMs?: number;
  requestTimeoutMs?: number;
  unavailableRetryMs?: number;
  log?: (line: string) => void;
}

export type EnsureResult = { ok: true; server: LspServer } | { ok: false; reason: string };

const sha1 = (s: string) => crypto.createHash('sha1').update(s).digest('hex');

/** Read a document for a server: null when missing, too large, or not text. Never throws. */
export async function readDocumentText(abs: string): Promise<string | null> {
  try {
    const st = await fs.stat(abs);
    if (!st.isFile() || st.size > LSP_MAX_DOCUMENT_BYTES) return null;
    const buf = await fs.readFile(abs);
    if (buf.subarray(0, 8192).includes(0)) return null;
    return buf.toString('utf8');
  } catch {
    return null;
  }
}

const SEVERITY: Record<number, string> = { 1: 'error', 2: 'warning', 3: 'info', 4: 'hint' };

/** One diagnostic as `path:line:col severity message [source code]` (1-based, code-point column). Pure. */
export function formatDiagnostic(rel: string, text: string | null, d: LspDiagnostic, maxChars = 300): string {
  const line0 = d.range?.start?.line ?? 0;
  const ch = d.range?.start?.character ?? 0;
  let col = ch + 1;
  if (text !== null) {
    const lt = lineText(text, lineStarts(text), line0);
    if (lt !== null) col = utf16ToColumn(lt, ch);
  }
  const code = d.code !== undefined && d.code !== null && String(d.code) ? ` [${d.source ? `${d.source} ` : ''}${d.code}]` : '';
  const msg = String(d.message ?? '').replace(/\s+/g, ' ').trim();
  const out = `${rel}:${line0 + 1}:${col} ${SEVERITY[d.severity ?? 1] ?? 'error'} ${msg}${code}`;
  return out.length > maxChars ? `${out.slice(0, maxChars - 1)}…` : out;
}

const isError = (d: LspDiagnostic) => (d.severity ?? 1) === 1;
const diagKey = (d: LspDiagnostic) => `${d.code ?? ''}|${String(d.message ?? '').trim()}`;

interface OpenDoc { uri: string; version: number; hash: string }

/** One running language server. */
export class LspServer {
  capabilities: Record<string, any> = {};
  lastUsed = Date.now();
  private readonly docs = new Map<string, OpenDoc>();
  private idleTimer: NodeJS.Timeout | null = null;
  private stopping: Promise<void> | null = null;
  private insidePid: number | null = null;
  private missing = false;

  constructor(
    readonly language: LspLanguage,
    readonly client: LspClient,
    private readonly proc: LspProcessLike,
    readonly usesRepoTypescript: boolean,
    private readonly env: LspEnvironment,
    private readonly idleMs: number,
    private readonly onIdle: (s: LspServer) => void,
  ) {
    proc.stderr?.on('data', (chunk: Buffer) => {
      if (this.insidePid !== null) return; // the markers come first; the rest is the server's own stderr
      const s = chunk.toString('utf8');
      const m = new RegExp(`${PID_MARKER} (\\d+)`).exec(s);
      if (m) this.insidePid = Number(m[1]);
      if (s.includes(MISSING_MARKER)) this.missing = true;
    });
  }

  get alive(): boolean { return !this.client.closed && !this.stopping; }
  /** The start script reported the binary missing (exit 127 path). */
  get binaryMissing(): boolean { return this.missing; }

  /** Mark use and push the idle shutdown out. */
  touch(): void {
    this.lastUsed = Date.now();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.onIdle(this), this.idleMs);
    this.idleTimer.unref?.();
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    this.touch();
    return this.client.request<T>(method, params, timeoutMs);
  }

  isOpen(abs: string): boolean { return this.docs.has(path.resolve(abs)); }
  openVersion(abs: string): number | undefined { return this.docs.get(path.resolve(abs))?.version; }
  /** Does the server hold exactly this text for the file? (false when the file is not open). */
  holds(abs: string, text: string): boolean { return this.docs.get(path.resolve(abs))?.hash === sha1(text); }

  /**
   * Bring the server's copy of a file up to `text`: didOpen the first time,
   * didChange (full text) when it differs, nothing when it is the same.
   * Synchronous after the caller's read, so concurrent callers never double-open.
   */
  syncText(abs: string, text: string): { uri: string; version: number; changed: boolean } {
    this.touch();
    const key = path.resolve(abs);
    const hash = sha1(text);
    const have = this.docs.get(key);
    if (have) {
      // Re-insert: Map order = recency for the open-document cap.
      this.docs.delete(key);
      this.docs.set(key, have);
      if (have.hash === hash) return { uri: have.uri, version: have.version, changed: false };
      have.version += 1;
      have.hash = hash;
      this.client.notify('textDocument/didChange', { textDocument: { uri: have.uri, version: have.version }, contentChanges: [{ text }] });
      return { uri: have.uri, version: have.version, changed: true };
    }
    const uri = pathToFileUri(key);
    const doc: OpenDoc = { uri, version: 1, hash };
    this.docs.set(key, doc);
    this.client.notify('textDocument/didOpen', { textDocument: { uri, languageId: lspLanguageId(key), version: 1, text } });
    while (this.docs.size > LSP_MAX_OPEN_DOCUMENTS) {
      const [oldKey, old] = this.docs.entries().next().value as [string, OpenDoc];
      this.docs.delete(oldKey);
      this.client.notify('textDocument/didClose', { textDocument: { uri: old.uri } });
      this.client.dropDiagnostics(old.uri);
    }
    return { uri, version: 1, changed: true };
  }

  /** Tell the server files it does not hold open changed on disk. */
  notifyChangedOnDisk(absPaths: string[]): void {
    const changes = absPaths.filter((p) => !this.isOpen(p)).map((p) => ({ uri: pathToFileUri(p), type: 2 }));
    if (changes.length) this.client.notify('workspace/didChangeWatchedFiles', { changes });
  }

  /** shutdown → exit → (grace) → kill. Idempotent; never throws. */
  shutdown(): Promise<void> {
    if (this.stopping) return this.stopping;
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    this.stopping = (async () => {
      if (!this.client.closed) {
        await this.client.request('shutdown', null, SHUTDOWN_GRACE_MS).catch(() => undefined);
        this.client.notify('exit', null);
        await new Promise<void>((res) => {
          if (this.client.closed) return res();
          const t = setTimeout(res, SHUTDOWN_GRACE_MS);
          t.unref?.();
          this.client.onExit(() => { clearTimeout(t); res(); });
        });
      }
      if (!this.client.closed || this.client.exit === null) {
        this.client.kill('SIGTERM');
        if (this.insidePid !== null && this.env.killInside) await this.env.killInside(this.insidePid).catch(() => undefined);
      }
    })();
    return this.stopping;
  }

  /** Synchronous last resort (backend exit). */
  killNow(): void {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    this.client.kill('SIGKILL');
  }
}

interface Slot { starting?: Promise<EnsureResult>; server?: LspServer; unavailable?: { reason: string; at: number } }

/** All language servers of ONE coding session. */
export class LspSession {
  private readonly slots = new Map<LspLanguage, Slot>();
  private readonly touched = new Set<string>();
  /** Runs (top-level + workers) currently holding the session. */
  leases = 0;
  private closed = false;

  constructor(readonly env: LspEnvironment, private readonly opts: LspSessionOptions = {}) {}

  get sessionId(): string { return this.env.sessionId; }
  get worktree(): string { return this.env.worktree; }

  /** The server for `language` if it is running now — never starts one. */
  running(language: LspLanguage): LspServer | null {
    const s = this.slots.get(language)?.server;
    return s && s.alive ? s : null;
  }

  /** Every running server of this session. */
  servers(): LspServer[] {
    return [...this.slots.values()].map((s) => s.server).filter((s): s is LspServer => !!s && s.alive);
  }

  /** Start (or reuse) the server for `language`. */
  async ensure(language: LspLanguage, o: { allowRepoCode: boolean }): Promise<EnsureResult> {
    if (lspDisabled()) return { ok: false, reason: lspUnavailableText(language, 'language servers are switched off on this deployment') };
    if (this.closed) return { ok: false, reason: lspUnavailableText(language, 'the session is shutting down') };
    let slot = this.slots.get(language);
    if (!slot) { slot = {}; this.slots.set(language, slot); }
    if (slot.starting) return slot.starting;
    const live = slot.server && slot.server.alive ? slot.server : null;
    // A server on the repository's own TypeScript is restarted for a run that may not run repo code (plan mode).
    const restart = live && live.usesRepoTypescript && !o.allowRepoCode ? live : null;
    if (live && !restart) {
      live.touch();
      return { ok: true, server: live };
    }
    if (!restart && slot.unavailable && Date.now() - slot.unavailable.at < (this.opts.unavailableRetryMs ?? LSP_UNAVAILABLE_RETRY_MS)) {
      return { ok: false, reason: slot.unavailable.reason };
    }
    const s = slot;
    if (restart) this.log(`lsp: restarting ${language} for ${this.sessionId} without the repository's TypeScript (plan mode)`);
    // Set synchronously, so concurrent callers share this start (a restart included) instead of racing it.
    s.starting = (async () => {
      if (restart) {
        await restart.shutdown();
        if (s.server === restart) s.server = undefined;
      }
      return this.start(language, o.allowRepoCode);
    })().then((r) => {
      s.starting = undefined;
      if (r.ok) { s.server = r.server; s.unavailable = undefined; } else { s.unavailable = { reason: r.reason, at: Date.now() }; }
      return r;
    });
    return s.starting;
  }

  /** Files edited this run (lsp_diagnostics' default scope), worktree-relative. */
  touchedFiles(): string[] { return [...this.touched]; }

  /** An edit tool changed `rel` (the diagnostics sink's noteEdit). */
  noteEdit(rel: string): void {
    const r = String(rel ?? '').replace(/^\.?\//, '');
    if (r && lspLanguageForPath(r)) this.touched.add(r);
  }

  /** read_file saw `rel`: keep a RUNNING server's copy current (never starts one). Fire and forget. */
  noteRead(rel: string, text: string): void {
    try {
      const lang = lspLanguageForPath(rel);
      const server = lang ? this.running(lang) : null;
      if (!server || Buffer.byteLength(text, 'utf8') > LSP_MAX_DOCUMENT_BYTES) return;
      const abs = path.resolve(this.worktree, rel);
      if (!relativeInside(this.worktree, abs)) return;
      server.syncText(abs, text);
    } catch { /* best effort */ }
  }

  /**
   * After edit_file / write_file / apply_patch / lsp_rename: when a server is
   * ALREADY running for an edited file's language, send it the new text, wait
   * up to `waitMs` for fresh diagnostics, and return the NEW errors (not
   * warnings; not errors the file already had) as a short note. '' when no
   * server runs, nothing new appeared, or nothing arrived in time.
   */
  async afterEdits(rels: readonly string[], waitMs = LSP_POST_EDIT_WAIT_MS): Promise<string> {
    if (lspDisabled() || this.closed) return '';
    const jobs: Array<{ rel: string; uri: string; text: string; server: LspServer; baseline?: LspDiagnostic[]; before: number; version: number; changed: boolean }> = [];
    for (const raw of new Set(rels)) {
      const rel = String(raw ?? '').replace(/^\.?\//, '');
      const lang = lspLanguageForPath(rel);
      const server = lang ? this.running(lang) : null;
      if (!server) continue;
      const abs = path.resolve(this.worktree, rel);
      if (!relativeInside(this.worktree, abs)) continue;
      const text = await readDocumentText(abs);
      if (text === null) continue;
      const wasOpen = server.isOpen(abs);
      const prior = wasOpen ? server.client.diagnosticsFor(pathToFileUri(abs)) : undefined;
      const before = server.client.publishSeq;
      const sync = server.syncText(abs, text);
      jobs.push({ rel, uri: sync.uri, text, server, baseline: prior?.diagnostics.filter(isError), before, version: sync.version, changed: sync.changed });
    }
    if (!jobs.length) return '';
    const results = await Promise.all(jobs.map((j) => (j.changed
      ? j.server.client.waitForDiagnostics(j.uri, j.before, waitMs, j.version)
      : Promise.resolve(j.server.client.diagnosticsFor(j.uri) ?? null))));
    const lines: string[] = [];
    let total = 0;
    jobs.forEach((j, i) => {
      const pub = results[i];
      if (!pub) return;
      const counts = new Map<string, number>();
      for (const d of j.baseline ?? []) counts.set(diagKey(d), (counts.get(diagKey(d)) ?? 0) + 1);
      for (const d of pub.diagnostics.filter(isError)) {
        const k = diagKey(d);
        const left = counts.get(k) ?? 0;
        if (left > 0) { counts.set(k, left - 1); continue; }
        total += 1;
        if (lines.length < LSP_POST_EDIT_MAX_ERRORS) lines.push(formatDiagnostic(j.rel, j.text, d, 220));
      }
    });
    if (!total) return '';
    const more = total > lines.length ? [`  … (+${total - lines.length} more — lsp_diagnostics lists them)`] : [];
    return [`[language server] ${total} new error${total === 1 ? '' : 's'} after this edit:`, ...lines.map((l) => `  ${l}`), ...more].join('\n');
  }

  /** Stop every server of this session. */
  async shutdown(): Promise<void> {
    const servers = [...this.slots.values()].map((s) => s.server).filter((s): s is LspServer => !!s);
    this.slots.clear();
    this.touched.clear();
    await Promise.all(servers.map((s) => s.shutdown()));
  }

  /** Mark closed (no new starts) and stop everything. */
  async close(): Promise<void> {
    this.closed = true;
    await this.shutdown();
  }

  killNow(): void {
    for (const s of this.slots.values()) s.server?.killNow();
  }

  /** Drop a server from its slot (it stopped by itself, idled out or was evicted). */
  forget(server: LspServer): void {
    for (const slot of this.slots.values()) if (slot.server === server) slot.server = undefined;
  }

  // ── internals ──

  private log(line: string): void { try { this.opts.log?.(line); } catch { /* never */ } }

  private async start(language: LspLanguage, allowRepoCode: boolean): Promise<EnsureResult> {
    const label = language;
    let tsserverPath: string | null = null;
    let usesRepoTypescript = false;
    if (language === 'typescript') {
      const repoTs = path.join(this.worktree, 'node_modules', 'typescript', 'lib', 'tsserver.js');
      const hasRepoTs = await fs.stat(repoTs).then((st) => st.isFile()).catch(() => false);
      if (hasRepoTs && allowRepoCode) {
        tsserverPath = repoTs;
        usesRepoTypescript = true;
      } else if (hasRepoTs) {
        if (!this.env.bundledTsserverPath) return { ok: false, reason: lspUnavailableText(label, 'plan mode: the repository\'s own TypeScript would run, and this sandbox has no bundled TypeScript to use instead') };
        tsserverPath = this.env.bundledTsserverPath;
      } else {
        tsserverPath = this.env.bundledTsserverPath ?? null;
      }
    }
    await evictForCapacity();
    const spec = lspServerSpec(language, { tsserverPath });
    const spawned = await this.env.spawn({ sessionId: this.sessionId, worktree: this.worktree, spec }).catch((err: any): { ok: false; reason: string } => ({ ok: false, reason: String(err?.message ?? err) }));
    if (!spawned.ok) return { ok: false, reason: lspUnavailableText(label, spawned.reason) };
    const rootUri = pathToFileUri(this.worktree);
    const client = new LspClient(spawned.proc, {
      name: label,
      requestTimeoutMs: this.opts.requestTimeoutMs,
      configuration: lspWorkspaceConfiguration,
      workspaceFolders: () => [{ uri: rootUri, name: path.basename(this.worktree) }],
      onProtocolError: (l) => this.log(`lsp ${label} ${this.sessionId}: ${l}`),
    });
    const server = new LspServer(language, client, spawned.proc, usesRepoTypescript, this.env, this.opts.idleMs ?? LSP_IDLE_SHUTDOWN_MS, (s) => {
      this.log(`lsp: ${label} for ${this.sessionId} idle ${Math.round((this.opts.idleMs ?? LSP_IDLE_SHUTDOWN_MS) / 1000)}s — shutting down`);
      this.forget(s);
      void s.shutdown();
    });
    client.onExit((info) => {
      this.forget(server);
      this.log(`lsp: ${label} for ${this.sessionId} exited (code ${info.code ?? '-'}${info.signal ? `, ${info.signal}` : ''})`);
    });
    registerServer(this, server);
    try {
      const init = await client.request<{ capabilities?: Record<string, any> }>('initialize', {
        processId: this.env.clientProcessId ?? null,
        clientInfo: { name: 'digby' },
        rootUri,
        rootPath: this.worktree,
        workspaceFolders: [{ uri: rootUri, name: path.basename(this.worktree) }],
        initializationOptions: spec.initializationOptions ?? null,
        capabilities: {
          general: { positionEncodings: ['utf-16'] },
          workspace: { workspaceFolders: true, configuration: true, didChangeWatchedFiles: { dynamicRegistration: false } },
          textDocument: {
            synchronization: { didSave: false, willSave: false, dynamicRegistration: false },
            publishDiagnostics: { relatedInformation: false, versionSupport: true },
            definition: { linkSupport: true },
            references: {},
            rename: { prepareSupport: true },
          },
        },
      }, this.opts.startupTimeoutMs ?? LSP_STARTUP_TIMEOUT_MS);
      server.capabilities = init?.capabilities ?? {};
      client.notify('initialized', {});
      server.touch();
      this.log(`lsp: ${label} started for ${this.sessionId}${tsserverPath ? ` (typescript: ${usesRepoTypescript ? 'repository' : 'bundled'})` : ''}`);
      return { ok: true, server };
    } catch (err: any) {
      // A missing binary exits 127 at once, and our initialize write can hit the closed pipe (EPIPE)
      // before the exit event lands: give the exit a moment so it is classified as "not installed".
      if (client.closed && client.exit === null) {
        await new Promise<void>((res) => {
          const t = setTimeout(res, 1_000);
          t.unref?.();
          client.onExit(() => { clearTimeout(t); res(); });
        });
      }
      const missing = server.binaryMissing || client.exit?.code === 127;
      void server.shutdown();
      this.forget(server);
      const why = missing
        ? `${spec.command} is not installed in this session's sandbox`
        : String(err?.message ?? err).replace(/\s+/g, ' ').slice(0, 300);
      return { ok: false, reason: lspUnavailableText(label, why) };
    }
  }
}

// ── The process-wide registry ────────────────────────────────────────────────

const sessions = new Map<string, LspSession>();
const allServers = new Map<LspServer, LspSession>();
let exitHookInstalled = false;

function registerServer(session: LspSession, server: LspServer): void {
  allServers.set(server, session);
  server.client.onExit(() => { allServers.delete(server); });
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => { for (const s of allServers.keys()) s.killNow(); });
  }
}

/** Make room under LSP_MAX_SERVERS by stopping the least recently used server (any session). */
async function evictForCapacity(): Promise<void> {
  const max = lspMaxServers();
  const live = [...allServers.entries()].filter(([s]) => s.alive);
  if (live.length < max) return;
  live.sort((a, b) => a[0].lastUsed - b[0].lastUsed);
  const victims = live.slice(0, live.length - max + 1);
  await Promise.all(victims.map(async ([s, owner]) => { owner.forget(s); allServers.delete(s); await s.shutdown(); }));
}

/**
 * Hold the session's language servers for one run (top-level or worker). The
 * first holder's environment is the one servers start in. release() at run end:
 * when the last holder lets go, every server of the session shuts down.
 */
export function acquireLspSession(env: LspEnvironment, opts?: LspSessionOptions): { session: LspSession; release: () => Promise<void> } {
  let session = sessions.get(env.sessionId);
  if (!session) {
    session = new LspSession(env, opts);
    sessions.set(env.sessionId, session);
  }
  session.leases += 1;
  const held = session;
  let released = false;
  return {
    session: held,
    release: async () => {
      if (released) return;
      released = true;
      held.leases = Math.max(0, held.leases - 1);
      if (held.leases > 0) return;
      if (sessions.get(held.sessionId) === held) sessions.delete(held.sessionId);
      await held.close();
    },
  };
}

/** The session's language servers, if any run is holding them. */
export function lspSessionFor(sessionId: string): LspSession | undefined {
  return sessions.get(sessionId);
}

/** Stop a session's servers regardless of holders (its container was removed). */
export async function shutdownLspSession(sessionId: string): Promise<void> {
  const s = sessions.get(sessionId);
  if (!s) return;
  sessions.delete(sessionId);
  await s.close();
}

/** Running servers process-wide (telemetry / tests). */
export function runningLspServerCount(): number {
  return [...allServers.keys()].filter((s) => s.alive).length;
}

/** Tests: stop everything and forget all sessions. */
export async function __resetLspSessionsForTests(): Promise<void> {
  const all = [...sessions.values()];
  sessions.clear();
  await Promise.all(all.map((s) => s.close()));
  for (const s of allServers.keys()) s.killNow();
  allServers.clear();
}

export { LSP_LANGUAGE_LABEL };
export type { PublishedDiagnostics };
