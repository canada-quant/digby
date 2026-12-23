/**
 * Working-tree checkpoints (`EditCheckpoints` + content-addressable `ShadowGitCheckpoints`).
 *
 * Claude Code / Cursor snapshot the files an agent touches so a wrong turn is
 * undone in one move instead of by hand-reverting (or reaching for git and
 * disturbing the lane's own commits). Digby's coding loop had no such thing:
 * an edit that broke the build stayed until the model re-read and re-wrote
 * every file it had changed.
 *
 * THE RULE: before every write_file / edit_file on a TOP-LEVEL coding run the
 * file's prior content (or its absence) is snapshotted under the run's own
 * checkpoint directory, tagged with the loop step. apply_patch (ENG-14) and
 * lsp_rename (ENG-13, the same write phase) snapshot every file they touch
 * before the first write, all at the call's step, so one rewind undoes the
 * whole patch / rename. `rewind_to_step({step})`
 * restores every file changed at that step or later to its pre-step content,
 * newest snapshot first so the earliest one wins; files the run created are
 * removed. Only the agent's own edits are undone — commands, verify runs, git
 * operations and post-edit hooks are not (the note says so). Calling the tool
 * without a step lists the checkpoints.
 *
 * Bounds: EDIT_CHECKPOINT_MAX_RECORDS snapshots per run (recording stops
 * beyond it — the index says so), files over EDIT_CHECKPOINT_MAX_FILE_BYTES are
 * recorded but not restorable (`skipped`). Snapshots live in the OS temp dir of
 * the process that writes the worktree (the coding worker), never inside the
 * worktree. Never throws into the
 * tool path — a checkpoint failure must never fail an edit.
 *
 * - Legacy `EditCheckpoints` API stays 100% intact for file-level pre-write snapshots.
 * - `ShadowGitCheckpoints` adds an isolated shadow-git object store using
 *   `GIT_DIR` + `GIT_WORK_TREE` + per-session `GIT_INDEX_FILE` (never mutating
 *   the repo's own `.git`), excluding `node_modules`/`.env*`/`.git`/build outputs,
 *   plus a SHA-256 agent-write ledger distinguishing agent writes from human
 *   hand-edits — capable of snapshotting & rewinding BOTH file edits AND mutating
 *   `run_command` calls!
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

export const EDIT_CHECKPOINT_MAX_FILE_BYTES = 2_000_000;
export const EDIT_CHECKPOINT_MAX_RECORDS = 400;

export interface CheckpointRecord {
  seq: number;
  step: number;
  relPath: string;
  absPath: string;
  /** False when the file did not exist before the write — a rewind removes it. */
  existed: boolean;
  bytes: number;
  /** Over the size bound: recorded for the index, not restorable. */
  tooLarge: boolean;
  at: string;
}

export interface CheckpointStep { step: number; files: string[] }

export interface RewindResult {
  step: number;
  restored: string[];
  deleted: string[];
  skipped: string[];
  /** No checkpoint at or after `step` existed. */
  nothing: boolean;
}

/** What the tool layer sees (agent.ts wires the tracker; tools.ts only calls these). */
export interface EditCheckpointSink {
  beforeWrite(relPath: string, absPath: string, prior?: string | null): Promise<void>;
}

export class EditCheckpoints implements EditCheckpointSink {
  private step = 0;
  private seq = 0;
  private records: CheckpointRecord[] = [];
  private full = false;
  private readonly dir: string;
  private dirReady: Promise<boolean> | null = null;

  constructor(private readonly opts: { sessionId: string; runId?: string | null; baseDir?: string }) {
    const safe = (s: string) => String(s || 'run').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'run';
    this.dir = path.join(opts.baseDir ?? path.join(os.tmpdir(), 'digby-checkpoints'), `${safe(opts.sessionId)}-${safe(opts.runId ?? `${Date.now()}`)}`);
  }

  /** The agent loop stamps the current step before each model turn. */
  setStep(step: number): void {
    if (Number.isFinite(step) && step >= 0) this.step = Math.floor(step);
  }

  get currentStep(): number { return this.step; }
  get recordCount(): number { return this.records.length; }
  get isFull(): boolean { return this.full; }

  private ensureDir(): Promise<boolean> {
    if (!this.dirReady) {
      this.dirReady = fs.mkdir(this.dir, { recursive: true }).then(() => true).catch(() => false);
    }
    return this.dirReady;
  }

  /**
   * Snapshot the file's CURRENT content (before the caller writes). `prior`
   * may be passed when the caller already read the file (edit_file); ENOENT
   * records an "absent" checkpoint. Never throws.
   */
  async beforeWrite(relPath: string, absPath: string, prior?: string | null): Promise<void> {
    try {
      if (this.full) return;
      if (this.records.length >= EDIT_CHECKPOINT_MAX_RECORDS) { this.full = true; return; }
      let content: string | null;
      if (prior !== undefined) {
        content = prior;
      } else {
        try {
          content = await fs.readFile(absPath, 'utf8');
        } catch (err: any) {
          if (err?.code !== 'ENOENT') return; // unreadable for another reason — do not pretend
          content = null;
        }
      }
      const bytes = content === null ? 0 : Buffer.byteLength(content, 'utf8');
      const tooLarge = bytes > EDIT_CHECKPOINT_MAX_FILE_BYTES;
      const seq = ++this.seq;
      if (content !== null && !tooLarge) {
        if (!(await this.ensureDir())) return;
        await fs.writeFile(this.snapPath(seq), content, 'utf8');
      }
      this.records.push({
        seq, step: this.step, relPath: relPath.replace(/^\.?\//, ''), absPath,
        existed: content !== null, bytes, tooLarge, at: new Date().toISOString(),
      });
    } catch { /* never fail an edit over a checkpoint */ }
  }

  /** Steps ascending, unique files per step. */
  list(): CheckpointStep[] {
    const byStep = new Map<number, Set<string>>();
    for (const r of this.records) {
      if (!byStep.has(r.step)) byStep.set(r.step, new Set());
      byStep.get(r.step)!.add(r.relPath);
    }
    return [...byStep.entries()].sort((a, b) => a[0] - b[0]).map(([step, files]) => ({ step, files: [...files] }));
  }

  /**
   * Restore every file changed at `step` or later to its content before that
   * step. Newest snapshot first, so a file touched at several steps ends on
   * its EARLIEST (pre-step) content; a file the run created is removed. The
   * consumed records are dropped (a later rewind cannot cross them). Never
   * throws: a file that cannot be restored is listed under `skipped`.
   */
  async rewindTo(step: number): Promise<RewindResult> {
    const target = Math.max(0, Math.floor(Number(step) || 0));
    const hit = this.records.filter((r) => r.step >= target).sort((a, b) => b.seq - a.seq);
    const restored = new Set<string>(); const deleted = new Set<string>(); const skipped = new Set<string>();
    for (const r of hit) {
      try {
        if (r.tooLarge) { skipped.add(r.relPath); continue; }
        if (!r.existed) {
          await fs.unlink(r.absPath).catch((e: any) => { if (e?.code !== 'ENOENT') throw e; });
          deleted.add(r.relPath); restored.delete(r.relPath);
          continue;
        }
        const content = await fs.readFile(this.snapPath(r.seq), 'utf8');
        await fs.mkdir(path.dirname(r.absPath), { recursive: true });
        await fs.writeFile(r.absPath, content, 'utf8');
        restored.add(r.relPath); deleted.delete(r.relPath);
      } catch {
        skipped.add(r.relPath);
      }
    }
    for (const r of hit) void fs.unlink(this.snapPath(r.seq)).catch(() => {});
    this.records = this.records.filter((r) => r.step < target);
    if (this.records.length < EDIT_CHECKPOINT_MAX_RECORDS) this.full = false;
    return { step: target, restored: [...restored], deleted: [...deleted], skipped: [...skipped], nothing: hit.length === 0 };
  }

  /** Best-effort cleanup at run end. */
  async dispose(): Promise<void> {
    this.records = [];
    await fs.rm(this.dir, { recursive: true, force: true }).catch(() => {});
  }

  private snapPath(seq: number): string { return path.join(this.dir, `${seq}.snap`); }
}

/** The tool's listing text. Pure. */
export function renderCheckpointIndex(steps: CheckpointStep[], currentStep: number, full: boolean): string {
  if (!steps.length) return `No checkpoints yet in this run (current step ${currentStep}) — a write_file / edit_file / apply_patch / lsp_rename records one.`;
  const lines = steps.map((s) => `- step ${s.step}: ${s.files.slice(0, 8).join(', ')}${s.files.length > 8 ? ` (+${s.files.length - 8} more)` : ''}`);
  return [
    `Checkpoints in this run (current step ${currentStep}) — rewind_to_step({step: N}) restores every file changed at step N or later to its pre-step content:`,
    ...lines,
    full ? `(recording stopped at ${EDIT_CHECKPOINT_MAX_RECORDS} snapshots — later edits are not restorable)` : '',
  ].filter(Boolean).join('\n');
}

/** The tool's rewind receipt. Pure. */
export function renderRewindResult(r: RewindResult): string {
  if (r.nothing) return `Nothing to rewind: no checkpoint at or after step ${r.step}. Call rewind_to_step without a step to list them.`;
  const parts = [`Rewound to before step ${r.step}.`];
  if (r.restored.length) parts.push(`Restored: ${r.restored.join(', ')}.`);
  if (r.deleted.length) parts.push(`Removed (created by this run): ${r.deleted.join(', ')}.`);
  if (r.skipped.length) parts.push(`Could NOT restore (over the size bound or unreadable): ${r.skipped.join(', ')} — fix these by hand.`);
  parts.push('Only your own file edits were undone — commands, verify runs, git operations and post-edit hooks were not. Re-read a file before editing it again.');
  return parts.join(' ');
}

// ── Content-Addressable Shadow-Git Checkpoints (file edits + run_command) ────

export const SHADOW_GIT_DEFAULT_EXCLUDES: readonly string[] = [
  'node_modules/',
  'dist/',
  'build/',
  'target/',
  '.next/',
  '.nuxt/',
  '__pycache__/',
  '.venv/',
  'venv/',
  '.git/',
  '.hg/',
  '.svn/',
  '.env',
  '.env.*',
  '.env.local',
  '.env.*.local',
  '*.log',
  '.DS_Store',
];

const READONLY_SHELL_RE = /^\s*(?:ls|pwd|cat|head|tail|wc|grep|rg|find|git\s+(?:status|diff|log|show|branch|rev-parse)|echo|which|env|printenv|stat|file|uname|whoami|id|date)\b/;
const SHELL_REDIRECT_OR_MUTATION_RE = /(?:>>?|<<?|\b(?:rm|mv|cp|mkdir|rmdir|touch|chmod|chown|sed\s+-i|perl\s+-i|tee|npm\s+(?:install|ci|run|exec)|npx|yarn|pnpm|pip\s+install|cargo|go\s+(?:build|generate|mod)|make|cmake|patch|git\s+(?:apply|checkout|reset|clean|commit|merge|rebase|cherry-pick))\b)/;

/** Heuristic classifier distinguishing mutating shell commands from pure read-only inspections. Pure. */
export function isMutatingShellCommand(command: string): boolean {
  const cmd = String(command ?? '').trim();
  if (!cmd) return false;
  if (SHELL_REDIRECT_OR_MUTATION_RE.test(cmd)) return true;
  if (READONLY_SHELL_RE.test(cmd) && !/[;&|`]|\$\(/.test(cmd)) return false;
  return true;
}

export interface ShadowCheckpointEntry {
  seq: number;
  step: number;
  kind: 'edit' | 'command';
  label: string;
  treeSha: string;
  commitSha: string;
  files: string[];
  at: string;
}

export interface ShadowRewindResult extends RewindResult {
  /** Files modified on disk outside the agent's SHA-256 write ledger (preserved unless `force: true`). */
  humanModified: string[];
  commitSha?: string;
}

function sha256Buf(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function execShadowGit(
  args: string[],
  env: Record<string, string>,
  cwd: string,
  encoding: 'utf8' | 'buffer' = 'utf8',
): Promise<{ ok: boolean; stdout: string | Buffer; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        env: { ...process.env, ...env },
        timeout: 15_000,
        maxBuffer: 8 * 1024 * 1024,
        ...(encoding === 'buffer' ? { encoding: 'buffer' as any } : {}),
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          stdout: encoding === 'buffer'
            ? (Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? '')))
            : String(stdout ?? ''),
          stderr: String(stderr ?? ''),
        });
      },
    );
  });
}

function normRelPath(rel: string): string {
  return rel.replace(/\\/g, '/').replace(/^\.?\//, '');
}

/**
 * Content-addressable shadow-git checkpoint store (`GIT_DIR` + `GIT_WORK_TREE`
 * + per-session `GIT_INDEX_FILE`) capturing BOTH file edits (`beforeWrite`) AND
 * mutating `run_command` executions (`beforeCommand`), with a SHA-256 ledger
 * that distinguishes agent writes from human hand-edits.
 */
export class ShadowGitCheckpoints implements EditCheckpointSink {
  private step = 0;
  private seq = 0;
  private readonly entries: ShadowCheckpointEntry[] = [];
  /** Map of relative path -> set of SHA-256 hex digests known to have been written by the agent (or present at pre-step capture). */
  private readonly agentWriteLedger = new Map<string, Set<string>>();
  private readonly worktreeDir: string;
  private readonly gitDir: string;
  private readonly indexFile: string;
  private readonly excludes: readonly string[];
  private initPromise: Promise<boolean> | null = null;

  constructor(opts: {
    worktreeDir: string;
    sessionId: string;
    runId?: string | null;
    baseDir?: string;
    excludes?: readonly string[];
  }) {
    const safe = (s: string) => String(s || 'run').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || 'run';
    const root = opts.baseDir ?? path.join(os.tmpdir(), 'digby-shadow-checkpoints');
    this.worktreeDir = path.resolve(opts.worktreeDir);
    this.gitDir = path.join(root, `${safe(opts.sessionId)}-store.git`);
    this.indexFile = path.join(root, `${safe(opts.sessionId)}-${safe(opts.runId ?? `${Date.now()}`)}.index`);
    this.excludes = opts.excludes ?? SHADOW_GIT_DEFAULT_EXCLUDES;
  }

  setStep(step: number): void {
    if (Number.isFinite(step) && step >= 0) this.step = Math.floor(step);
  }

  get currentStep(): number { return this.step; }
  get recordCount(): number { return this.entries.length; }

  private gitEnv(): Record<string, string> {
    return {
      GIT_DIR: this.gitDir,
      GIT_WORK_TREE: this.worktreeDir,
      GIT_INDEX_FILE: this.indexFile,
      GIT_AUTHOR_NAME: 'Digby Checkpoint',
      GIT_AUTHOR_EMAIL: 'checkpoint@digby.local',
      GIT_COMMITTER_NAME: 'Digby Checkpoint',
      GIT_COMMITTER_EMAIL: 'checkpoint@digby.local',
    };
  }

  private ensureStore(): Promise<boolean> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        try {
          await fs.mkdir(path.dirname(this.gitDir), { recursive: true });
          const headFile = path.join(this.gitDir, 'HEAD');
          let exists = false;
          try { await fs.access(headFile); exists = true; } catch { exists = false; }
          if (!exists) {
            const initRes = await execShadowGit(['init', '--bare', this.gitDir], {}, this.worktreeDir);
            if (!initRes.ok) return false;
          }
          const infoDir = path.join(this.gitDir, 'info');
          await fs.mkdir(infoDir, { recursive: true });
          await fs.writeFile(path.join(infoDir, 'exclude'), `${this.excludes.join('\n')}\n`, 'utf8');
          return true;
        } catch {
          return false;
        }
      })();
    }
    return this.initPromise;
  }

  /** Record a file's SHA-256 digest in the agent-write ledger so later rewinds know the agent produced it. */
  async recordAgentWrite(relPath: string, content?: string | Buffer): Promise<string | null> {
    const rel = normRelPath(relPath);
    if (!rel) return null;
    try {
      const buf = content !== undefined
        ? (Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'))
        : await fs.readFile(path.join(this.worktreeDir, rel));
      const digest = sha256Buf(buf);
      let set = this.agentWriteLedger.get(rel);
      if (!set) { set = new Set(); this.agentWriteLedger.set(rel, set); }
      set.add(digest);
      return digest;
    } catch {
      return null;
    }
  }

  /** Check whether a file on disk currently matches an agent-recorded digest (false = human hand-edited). */
  async isHumanHandEdited(relPath: string, snapshotSha256?: string | null): Promise<boolean> {
    const rel = normRelPath(relPath);
    let currentDigest: string;
    try {
      const buf = await fs.readFile(path.join(this.worktreeDir, rel));
      currentDigest = sha256Buf(buf);
    } catch {
      return false; // file deleted or unreadable
    }
    if (snapshotSha256 && currentDigest === snapshotSha256) return false;
    const known = this.agentWriteLedger.get(rel);
    if (!known || known.size === 0) return false; // never tracked as agent-written (e.g. command output)
    return !known.has(currentDigest);
  }

  private async listTreeFiles(treeSha: string): Promise<string[]> {
    const ls = await execShadowGit(['ls-tree', '-r', '-z', treeSha], this.gitEnv(), this.worktreeDir);
    if (!ls.ok) return [];
    const files: string[] = [];
    for (const entry of String(ls.stdout).split('\0')) {
      if (!entry) continue;
      const tab = entry.indexOf('\t');
      if (tab < 0) continue;
      const mode = entry.slice(0, entry.indexOf(' '));
      const rel = entry.slice(tab + 1);
      if (rel && (mode === '100644' || mode === '100755')) files.push(rel);
    }
    return files;
  }

  private async captureTree(kind: 'edit' | 'command', label: string): Promise<ShadowCheckpointEntry | null> {
    if (this.entries.length >= EDIT_CHECKPOINT_MAX_RECORDS) return null;
    if (!(await this.ensureStore())) return null;
    const env = this.gitEnv();
    // Stage all non-excluded working-tree files into our isolated per-session index.
    const add = await execShadowGit(['add', '-A'], env, this.worktreeDir);
    if (!add.ok) return null;
    const treeRes = await execShadowGit(['write-tree'], env, this.worktreeDir);
    const treeSha = treeRes.ok ? String(treeRes.stdout).trim() : '';
    if (!/^[0-9a-f]{40,64}$/i.test(treeSha)) return null;

    const parent = this.entries.length ? this.entries[this.entries.length - 1].commitSha : null;
    const commitArgs = ['commit-tree', treeSha, ...(parent ? ['-p', parent] : []), '-m', `[step ${this.step}] ${kind}: ${label.slice(0, 120)}`];
    const commitRes = await execShadowGit(commitArgs, env, this.worktreeDir);
    const commitSha = commitRes.ok ? String(commitRes.stdout).trim() : '';
    if (!/^[0-9a-f]{40,64}$/i.test(commitSha)) return null;

    const files = await this.listTreeFiles(treeSha);
    const entry: ShadowCheckpointEntry = {
      seq: ++this.seq,
      step: this.step,
      kind,
      label: label.slice(0, 120),
      treeSha,
      commitSha,
      files,
      at: new Date().toISOString(),
    };
    this.entries.push(entry);
    return entry;
  }

  /** Capture a full shadow-git snapshot before a file write and seed the pre-write digest in the ledger. Never throws. */
  async beforeWrite(relPath: string, absPath: string, prior?: string | null): Promise<void> {
    try {
      const rel = normRelPath(relPath);
      if (prior !== undefined && prior !== null) {
        await this.recordAgentWrite(rel, prior);
      } else {
        await this.recordAgentWrite(rel);
      }
      await this.captureTree('edit', rel || path.basename(absPath));
    } catch { /* never fail an edit over a checkpoint */ }
  }

  /**
   * Capture a full shadow-git snapshot before a `run_command` call (returns the
   * entry or `null` when `onlyIfMutating` is true and the command is read-only).
   */
  async beforeCommand(command: string, opts: { onlyIfMutating?: boolean } = {}): Promise<ShadowCheckpointEntry | null> {
    try {
      if (opts.onlyIfMutating && !isMutatingShellCommand(command)) return null;
      return await this.captureTree('command', command);
    } catch {
      return null;
    }
  }

  list(): ShadowCheckpointEntry[] {
    return this.entries.map((e) => ({ ...e, files: [...e.files] }));
  }

  /**
   * Rewind the working tree to the earliest snapshot captured at or after `step`.
   * Restores modified/deleted files from the shadow-git object store and removes
   * non-excluded files created after that snapshot (never deleting `node_modules`,
   * `.env*`, or `.git`). Protects human hand-edited files unless `force: true`.
   */
  async rewindTo(step: number, opts: { force?: boolean } = {}): Promise<ShadowRewindResult> {
    const targetStep = Math.max(0, Math.floor(Number(step) || 0));
    const idx = this.entries.findIndex((e) => e.step >= targetStep);
    if (idx < 0) {
      return { step: targetStep, restored: [], deleted: [], skipped: [], humanModified: [], nothing: true };
    }
    const target = this.entries[idx];
    const env = this.gitEnv();

    // Capture current non-excluded file set via the same isolated index so excludes are respected identically!
    await execShadowGit(['add', '-A'], env, this.worktreeDir);
    const curTreeRes = await execShadowGit(['write-tree'], env, this.worktreeDir);
    const curFiles = curTreeRes.ok ? await this.listTreeFiles(String(curTreeRes.stdout).trim()) : [];
    const targetFileSet = new Set(target.files);

    const restored: string[] = [];
    const deleted: string[] = [];
    const skipped: string[] = [];
    const humanModified: string[] = [];

    // 1. Remove non-excluded files created after the target snapshot
    for (const rel of curFiles) {
      if (targetFileSet.has(rel)) continue;
      if (!opts.force && (await this.isHumanHandEdited(rel, null))) {
        humanModified.push(rel);
        continue;
      }
      const abs = path.resolve(this.worktreeDir, rel);
      if (!abs.startsWith(this.worktreeDir + path.sep)) { skipped.push(rel); continue; }
      try {
        await fs.unlink(abs);
        deleted.push(rel);
      } catch {
        skipped.push(rel);
      }
    }

    // 2. Restore files from target.treeSha
    for (const rel of target.files) {
      const abs = path.resolve(this.worktreeDir, rel);
      if (!abs.startsWith(this.worktreeDir + path.sep)) { skipped.push(rel); continue; }
      const blobRes = await execShadowGit(['show', `${target.treeSha}:${rel}`], env, this.worktreeDir, 'buffer');
      if (!blobRes.ok || !Buffer.isBuffer(blobRes.stdout)) {
        skipped.push(rel);
        continue;
      }
      const snapBuf = blobRes.stdout;
      const snapDigest = sha256Buf(snapBuf);
      let same = false;
      try {
        const curBuf = await fs.readFile(abs);
        same = curBuf.equals(snapBuf);
      } catch { same = false; }
      if (same) continue;

      if (!opts.force && (await this.isHumanHandEdited(rel, snapDigest))) {
        humanModified.push(rel);
        continue;
      }
      try {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, snapBuf);
        await this.recordAgentWrite(rel, snapBuf);
        restored.push(rel);
      } catch {
        skipped.push(rel);
      }
    }

    this.entries.splice(idx);
    return {
      step: targetStep,
      commitSha: target.commitSha,
      restored,
      deleted,
      skipped,
      humanModified,
      nothing: false,
    };
  }

  /** Remove isolated shadow-git dir & index (never touches the user's worktree). */
  async dispose(): Promise<void> {
    this.entries.length = 0;
    this.agentWriteLedger.clear();
    await fs.rm(this.gitDir, { recursive: true, force: true }).catch(() => {});
    await fs.unlink(this.indexFile).catch(() => {});
  }
}
