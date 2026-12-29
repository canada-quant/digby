/**
 * Hierarchical Repository Context File Discovery & Security Manifest.
 *
 * Walks git-root → cwd discovering project instruction files with strict
 * priority, symlink containment, prompt-injection scanning, and head+tail
 * truncation that explicitly names every omitted Markdown `##` heading:
 *
 *   1. `AGENTS.md` chain (git-root → cwd): per directory, `AGENTS.override.md`
 *      takes precedence over `AGENTS.md` / `agents.md` so local overrides work
 *      without modifying tracked files; identical content is deduplicated.
 *   2. Fallback: `CLAUDE.md` / `claude.md` in cwd when no `AGENTS.md` chain exists.
 *   3. Fallback: `GEMINI.md` / `.gemini/GEMINI.md` (Gemini CLI / Antigravity).
 *   4. Fallback: `.cursorrules` + sorted `.cursor/rules/*.mdc` in cwd.
 *   5. Fallback: `.windsurfrules` + sorted `.windsurf/rules/*.md` (Windsurf).
 *   6. Fallback: `.github/copilot-instructions.md` + `.github/instructions/*.instructions.md` (GitHub Copilot).
 *   7. Fallback: `.clinerules` + `.clinerules/*.md` + `.roo/rules/*.md` (Cline / Roo Code).
 *   8. Fallback: `.opencode/instructions.md` + `.opencode/rules/*.md` (OpenCode).
 *   9. Fallback: `.agents/rules/*.md` (open Agent Skills / cross-harness convention).
 *
 * Security invariants:
 *   - Containment boundary: every candidate's resolved realpath must stay inside
 *     the containment root (never following symlinks out of the repository or
 *     onto sensitive credential files like `.env`, SSH keys, or AWS credentials).
 *   - Untrusted repo context files are scanned via `skills/skill-scan.ts`;
 *     secrets, hidden bidi/tag Unicode, prompt injections, exfiltration,
 *     safety-bypass, and remote-code directives are blocked with `status: 'blocked'`.
 *   - Oversized files are head+tail truncated with a deterministic list of
 *     exact omitted Markdown headings (ignoring `#` inside fenced code blocks).
 */

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { scanSkill, type ScanCategory } from '../skills/skill-scan';
import { safeHeadSlice, safeTailSlice } from './tool-spillover';

export const DEFAULT_CONTEXT_FILE_MAX_CHARS = 16_000;
export const DEFAULT_CONTEXT_TOTAL_MAX_CHARS = 32_000;
const CONTEXT_HEAD_RATIO = 0.6;
const MAX_READ_BYTES = 512 * 1024;
const MAX_OMITTED_HEADINGS = 15;

export type ContextFileKind =
  | 'agents_md'
  | 'claude_md'
  | 'gemini_md'
  | 'cursorrules'
  | 'windsurfrules'
  | 'copilot_instructions'
  | 'clinerules'
  | 'opencode_instructions'
  | 'agents_rules';

export type ContextFileStatus =
  | 'loaded'
  | 'truncated'
  | 'shadowed'
  | 'blocked'
  | 'skipped'
  | 'empty'
  | 'unreadable';

export interface ContextManifestEntry {
  kind: ContextFileKind;
  label: string;
  path: string;
  status: ContextFileStatus;
  loaded: boolean;
  chars: number;
  estimatedTokens: number;
  omittedHeadings?: string[];
  blockReasons?: string[];
}

export interface DiscoverRepoContextOptions {
  cwd: string;
  /** Optional explicit git root override (auto-detected by walking up for `.git` when omitted). */
  gitRoot?: string | null;
  /** Per-file character cap before head+tail truncation (default 16,000). */
  maxFileChars?: number;
  /** Combined character cap across merged directory chain (default 32,000). */
  maxTotalChars?: number;
}

export interface RepoContextLoadResult {
  prompt: string;
  manifest: ContextManifestEntry[];
  totalEstimatedTokens: number;
  winningKind: ContextFileKind | null;
}

/** Categories in `skill-scan.ts` that block an untrusted repository context file. */
const BLOCKING_REPO_CONTEXT_CATEGORIES: ReadonlySet<ScanCategory> = new Set([
  'secret',
  'hidden_unicode',
  'prompt_injection',
  'exfiltration',
  'safety_bypass',
  'remote_code',
]);

/** Sensitive file basenames/segments refused even if symlinked inside the tree. */
const SENSITIVE_BASENAME_RE = /^(?:\.env(?:\..+)?|id_rsa|id_ed25519|id_ecdsa|\.npmrc|\.netrc|credentials)$/i;
const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx)$/i;

function estimateTokensRough(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

function isPathInside(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isSensitiveTarget(resolvedTarget: string): boolean {
  const base = path.basename(resolvedTarget);
  if (SENSITIVE_BASENAME_RE.test(base) || SENSITIVE_EXT_RE.test(base)) return true;
  const parts = resolvedTarget.split(path.sep);
  if (parts.includes('.ssh') || parts.includes('.aws')) return true;
  return false;
}

/**
 * Walk upward from `cwd` to locate the enclosing git repository root (`.git`
 * directory or git worktree `.git` file). Returns null outside a git repo.
 */
export function findGitRoot(cwd: string): string | null {
  let current: string;
  try {
    current = fs.realpathSync(path.resolve(cwd));
  } catch {
    return null;
  }
  for (let depth = 0; depth < 64; depth++) {
    const marker = path.join(current, '.git');
    try {
      fs.lstatSync(marker);
      return current;
    } catch {
      // keep walking up
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * Ordered directory chain from `gitRoot` down to `cwd` (root first, deepest
 * cwd last so deeper instructions carry higher specificity). Pure.
 */
export function buildDirectoryChain(cwd: string, gitRoot: string | null): string[] {
  const resolvedCwd = path.resolve(cwd);
  if (!gitRoot) return [resolvedCwd];
  const resolvedRoot = path.resolve(gitRoot);
  if (resolvedRoot === resolvedCwd || !isPathInside(resolvedRoot, resolvedCwd)) {
    return [resolvedCwd];
  }
  const rel = path.relative(resolvedRoot, resolvedCwd);
  const parts = rel.split(path.sep).filter(Boolean);
  const chain: string[] = [resolvedRoot];
  let acc = resolvedRoot;
  for (const part of parts) {
    acc = path.join(acc, part);
    chain.push(acc);
  }
  return chain;
}

function resolveContainmentRoot(anchor: string, directory: string): string {
  try {
    const resolvedAnchor = fs.realpathSync(anchor);
    const resolvedDir = fs.realpathSync(directory);
    const home = fs.realpathSync(os.homedir());
    // Never treat `$HOME` or `/` as a wide containment root — narrow to the file's directory.
    if (isPathInside(resolvedAnchor, home)) {
      return resolvedDir;
    }
    return resolvedAnchor;
  } catch {
    return path.resolve(directory);
  }
}

interface ReadContainedResult {
  status: 'ok' | 'missing' | 'skipped' | 'empty' | 'unreadable';
  content: string;
  resolvedPath?: string;
}

function readContainedContextFile(candidatePath: string, containmentRoot: string): ReadContainedResult {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(candidatePath);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { status: 'missing', content: '' };
    return { status: 'unreadable', content: '' };
  }

  let resolvedTarget: string;
  let resolvedRoot: string;
  try {
    resolvedRoot = fs.realpathSync(containmentRoot);
    resolvedTarget = fs.realpathSync(candidatePath);
  } catch {
    // Dangling symlink or unresolvable target fails closed as skipped if symlink, else unreadable.
    return { status: lst.isSymbolicLink() ? 'skipped' : 'unreadable', content: '' };
  }

  if (!isPathInside(resolvedRoot, resolvedTarget) || isSensitiveTarget(resolvedTarget)) {
    return { status: 'skipped', content: '' };
  }

  try {
    const st = fs.statSync(resolvedTarget);
    if (!st.isFile()) return { status: 'skipped', content: '' };
    if (st.size === 0) return { status: 'empty', content: '', resolvedPath: resolvedTarget };
    const fd = fs.openSync(resolvedTarget, fs.constants.O_RDONLY);
    try {
      const readSize = Math.min(st.size, MAX_READ_BYTES);
      const buf = Buffer.alloc(readSize);
      const bytesRead = fs.readSync(fd, buf, 0, readSize, 0);
      const raw = buf.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '').trim();
      if (!raw) return { status: 'empty', content: '', resolvedPath: resolvedTarget };
      return { status: 'ok', content: raw, resolvedPath: resolvedTarget };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { status: 'unreadable', content: '' };
  }
}

/**
 * Extract Markdown headings (`#`..`######`) whose lines start within
 * `content[omittedStart .. omittedEnd)`, skipping `#` comments inside fenced
 * code blocks (` ``` ` / `~~~`). Pure.
 */
export function extractOmittedHeadings(
  content: string,
  omittedStart: number,
  omittedEnd: number,
  limit = MAX_OMITTED_HEADINGS,
): string[] {
  const headings: string[] = [];
  let offset = 0;
  let fenced = false;
  const lines = content.split(/(?<=\n)/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      fenced = !fenced;
    } else if (!fenced && offset >= omittedStart && offset < omittedEnd && /^#{1,6}\s+\S/.test(trimmed)) {
      headings.push(trimmed);
    }
    offset += line.length;
  }
  if (headings.length > limit) {
    return [...headings.slice(0, limit), '...'];
  }
  return headings;
}

/**
 * Head+tail truncate an oversized context file while explicitly listing every
 * omitted Markdown heading so the agent knows which sections exist and can
 * read the full file via `read_file`. Pure & surrogate-pair safe.
 */
export function truncateContextWithHeadings(
  content: string,
  opts: { label: string; readPath: string; maxChars?: number },
): { text: string; truncated: boolean; omittedHeadings: string[] } {
  const maxChars = Math.max(200, Math.floor(opts.maxChars ?? DEFAULT_CONTEXT_FILE_MAX_CHARS));
  if (content.length <= maxChars) {
    return { text: content, truncated: false, omittedHeadings: [] };
  }

  const probeHead = Math.floor(maxChars * CONTEXT_HEAD_RATIO);
  const probeTail = Math.max(1, maxChars - probeHead);
  const omittedStart = Math.min(content.length, probeHead);
  const omittedEnd = Math.max(omittedStart, content.length - probeTail);
  const omittedHeadings = extractOmittedHeadings(content, omittedStart, omittedEnd);

  const sectionsNote = omittedHeadings.length
    ? ` Omitted sections: ${omittedHeadings.join('; ')}.`
    : '';
  const buildMarker = (keptHead: number, keptTail: number) =>
    `\n\n[...truncated ${opts.label}: kept ${keptHead}+${keptTail} of ${content.length} chars.${sectionsNote} Read the complete file with read_file: ${opts.readPath}]\n\n`;

  const estMarker = buildMarker(probeHead, probeTail);
  const keepBudget = Math.max(40, maxChars - estMarker.length);
  const headChars = Math.floor(keepBudget * CONTEXT_HEAD_RATIO);
  const tailChars = keepBudget - headChars;

  const head = safeHeadSlice(content, headChars);
  const tail = safeTailSlice(content, tailChars);
  const finalOmitted = extractOmittedHeadings(content, head.length, Math.max(head.length, content.length - tail.length));
  const finalSections = finalOmitted.length ? ` Omitted sections: ${finalOmitted.join('; ')}.` : '';
  const marker = `\n\n[...truncated ${opts.label}: kept ${head.length}+${tail.length} of ${content.length} chars.${finalSections} Read the complete file with read_file: ${opts.readPath}]\n\n`;

  return {
    text: `${head}${marker}${tail}`,
    truncated: true,
    omittedHeadings: finalOmitted,
  };
}

/**
 * Scan an untrusted repository context file with `skill-scan.ts`. Blocks
 * secrets, hidden bidi/tag Unicode, prompt injections, exfiltration,
 * safety-bypass, and remote-code directives. Pure.
 */
export function scanRepoContextContent(label: string, content: string): { blocked: boolean; reasons: string[] } {
  const scan = scanSkill({ name: label, description: '', body: content });
  const blocking = scan.findings.filter(
    (f) => f.severity === 'block' || BLOCKING_REPO_CONTEXT_CATEGORIES.has(f.category),
  );
  if (blocking.length === 0) return { blocked: false, reasons: [] };
  const reasons = [...new Set(blocking.map((f) => `${f.rule} (line ${f.line})`))].slice(0, 8);
  return { blocked: true, reasons };
}

interface RawCandidate {
  kind: ContextFileKind;
  label: string;
  filePath: string;
  read: ReadContainedResult;
  shadowedWithinKind?: boolean;
}

function collectCandidates(resolvedCwd: string, gitRoot: string | null): RawCandidate[] {
  const out: RawCandidate[] = [];
  const anchor = gitRoot ?? resolvedCwd;

  // 1. AGENTS.md chain: git-root → cwd, AGENTS.override.md wins per directory.
  for (const dir of buildDirectoryChain(resolvedCwd, gitRoot)) {
    const containment = resolveContainmentRoot(anchor, dir);
    let dirWinnerFound = false;
    for (const filename of ['AGENTS.override.md', 'AGENTS.md', 'agents.md']) {
      const candidatePath = path.join(dir, filename);
      const read = readContainedContextFile(candidatePath, containment);
      if (read.status === 'missing') continue;
      const rel = path.relative(resolvedCwd, candidatePath) || filename;
      const label = dir === resolvedCwd ? filename : rel;
      out.push({
        kind: 'agents_md',
        label,
        filePath: candidatePath,
        read,
        shadowedWithinKind: dirWinnerFound,
      });
      if (read.status === 'ok' && !dirWinnerFound) {
        dirWinnerFound = true;
      }
    }
  }

  // 2. CLAUDE.md / claude.md in cwd.
  const cwdContainment = resolveContainmentRoot(anchor, resolvedCwd);
  let claudeWinnerFound = false;
  for (const filename of ['CLAUDE.md', 'claude.md']) {
    const candidatePath = path.join(resolvedCwd, filename);
    const read = readContainedContextFile(candidatePath, cwdContainment);
    if (read.status === 'missing') continue;
    out.push({
      kind: 'claude_md',
      label: filename,
      filePath: candidatePath,
      read,
      shadowedWithinKind: claudeWinnerFound,
    });
    if (read.status === 'ok' && !claudeWinnerFound) {
      claudeWinnerFound = true;
    }
  }

  // 3. GEMINI.md / .gemini/GEMINI.md / .gemini/rules/*.md in cwd (Gemini CLI / Antigravity).
  const geminiPaths: Array<{ label: string; filePath: string }> = [
    { label: 'GEMINI.md', filePath: path.join(resolvedCwd, 'GEMINI.md') },
    { label: '.gemini/GEMINI.md', filePath: path.join(resolvedCwd, '.gemini', 'GEMINI.md') },
  ];
  const geminiRulesDir = path.join(resolvedCwd, '.gemini', 'rules');
  try {
    const dirLst = fs.lstatSync(geminiRulesDir);
    if (!dirLst.isSymbolicLink() && dirLst.isDirectory()) {
      const entries = fs
        .readdirSync(geminiRulesDir)
        .filter((f) => f.endsWith('.md') && !f.startsWith('.'))
        .sort((a, b) => a.localeCompare(b));
      for (const f of entries) {
        geminiPaths.push({ label: `.gemini/rules/${f}`, filePath: path.join(geminiRulesDir, f) });
      }
    }
  } catch {
    // directory absent or unreadable
  }
  for (const item of geminiPaths) {
    const read = readContainedContextFile(item.filePath, cwdContainment);
    if (read.status === 'missing') continue;
    out.push({ kind: 'gemini_md', label: item.label, filePath: item.filePath, read });
  }

  // 4. .cursorrules + sorted .cursor/rules/*.mdc in cwd.
  const cursorPaths: Array<{ label: string; filePath: string }> = [
    { label: '.cursorrules', filePath: path.join(resolvedCwd, '.cursorrules') },
  ];
  const cursorRulesDir = path.join(resolvedCwd, '.cursor', 'rules');
  try {
    const dirLst = fs.lstatSync(cursorRulesDir);
    if (!dirLst.isSymbolicLink() && dirLst.isDirectory()) {
      const entries = fs
        .readdirSync(cursorRulesDir)
        .filter((f) => f.endsWith('.mdc'))
        .sort((a, b) => a.localeCompare(b));
      for (const f of entries) {
        cursorPaths.push({ label: `.cursor/rules/${f}`, filePath: path.join(cursorRulesDir, f) });
      }
    }
  } catch {
    // directory absent or unreadable
  }
  for (const item of cursorPaths) {
    const read = readContainedContextFile(item.filePath, cwdContainment);
    if (read.status === 'missing') continue;
    out.push({ kind: 'cursorrules', label: item.label, filePath: item.filePath, read });
  }

  // Helper for additional harness rule directories (symlink-refusing, sorted).
  const collectRuleFiles = (relDir: string, ext: string): Array<{ label: string; filePath: string }> => {
    const absDir = path.join(resolvedCwd, ...relDir.split('/'));
    const items: Array<{ label: string; filePath: string }> = [];
    try {
      const dirLst = fs.lstatSync(absDir);
      if (!dirLst.isSymbolicLink() && dirLst.isDirectory()) {
        const entries = fs
          .readdirSync(absDir)
          .filter((f) => f.endsWith(ext) && !f.startsWith('.'))
          .sort((a, b) => a.localeCompare(b));
        for (const f of entries) {
          items.push({ label: `${relDir}/${f}`, filePath: path.join(absDir, f) });
        }
      }
    } catch {
      // directory absent or unreadable
    }
    return items;
  };

  // 5. Windsurf: .windsurfrules + .windsurf/rules/*.md.
  for (const item of [
    { label: '.windsurfrules', filePath: path.join(resolvedCwd, '.windsurfrules') },
    ...collectRuleFiles('.windsurf/rules', '.md'),
  ]) {
    const read = readContainedContextFile(item.filePath, cwdContainment);
    if (read.status === 'missing') continue;
    out.push({ kind: 'windsurfrules', label: item.label, filePath: item.filePath, read });
  }

  // 6. GitHub Copilot: .github/copilot-instructions.md + .github/instructions/*.instructions.md.
  for (const item of [
    { label: '.github/copilot-instructions.md', filePath: path.join(resolvedCwd, '.github', 'copilot-instructions.md') },
    ...collectRuleFiles('.github/instructions', '.instructions.md'),
  ]) {
    const read = readContainedContextFile(item.filePath, cwdContainment);
    if (read.status === 'missing') continue;
    out.push({ kind: 'copilot_instructions', label: item.label, filePath: item.filePath, read });
  }

  // 7. Cline / Roo Code: .clinerules (file or dir of *.md) + .roo/rules/*.md.
  for (const item of [
    { label: '.clinerules', filePath: path.join(resolvedCwd, '.clinerules') },
    ...collectRuleFiles('.clinerules', '.md'),
    ...collectRuleFiles('.roo/rules', '.md'),
  ]) {
    const read = readContainedContextFile(item.filePath, cwdContainment);
    if (read.status === 'missing') continue;
    out.push({ kind: 'clinerules', label: item.label, filePath: item.filePath, read });
  }

  // 8. OpenCode: .opencode/instructions.md + .opencode/rules/*.md.
  for (const item of [
    { label: '.opencode/instructions.md', filePath: path.join(resolvedCwd, '.opencode', 'instructions.md') },
    ...collectRuleFiles('.opencode/rules', '.md'),
  ]) {
    const read = readContainedContextFile(item.filePath, cwdContainment);
    if (read.status === 'missing') continue;
    out.push({ kind: 'opencode_instructions', label: item.label, filePath: item.filePath, read });
  }

  // 9. Cross-harness open standard: .agents/rules/*.md.
  for (const item of collectRuleFiles('.agents/rules', '.md')) {
    const read = readContainedContextFile(item.filePath, cwdContainment);
    if (read.status === 'missing') continue;
    out.push({ kind: 'agents_rules', label: item.label, filePath: item.filePath, read });
  }

  return out;
}

/**
 * Discover, validate, scan, and render hierarchical repository context files
 * along with their full per-file manifest.
 */
export function loadRepoContext(opts: DiscoverRepoContextOptions): RepoContextLoadResult {
  let resolvedCwd: string;
  try {
    resolvedCwd = fs.realpathSync(path.resolve(opts.cwd));
  } catch {
    return { prompt: '', manifest: [], totalEstimatedTokens: 0, winningKind: null };
  }

  const gitRoot = opts.gitRoot !== undefined
    ? (opts.gitRoot ? path.resolve(opts.gitRoot) : null)
    : findGitRoot(resolvedCwd);

  const maxFileChars = Math.max(200, Math.floor(opts.maxFileChars ?? DEFAULT_CONTEXT_FILE_MAX_CHARS));
  const maxTotalChars = Math.max(maxFileChars, Math.floor(opts.maxTotalChars ?? DEFAULT_CONTEXT_TOTAL_MAX_CHARS));

  const candidates = collectCandidates(resolvedCwd, gitRoot);
  const manifest: ContextManifestEntry[] = [];
  const sections: string[] = [];
  const seenDigests = new Set<string>();
  let winningKind: ContextFileKind | null = null;

  for (const cand of candidates) {
    if (cand.read.status === 'skipped') {
      manifest.push({
        kind: cand.kind,
        label: cand.label,
        path: cand.filePath,
        status: 'skipped',
        loaded: false,
        chars: 0,
        estimatedTokens: 0,
      });
      continue;
    }
    if (cand.read.status === 'empty' || cand.read.status === 'unreadable') {
      manifest.push({
        kind: cand.kind,
        label: cand.label,
        path: cand.filePath,
        status: cand.read.status,
        loaded: false,
        chars: 0,
        estimatedTokens: 0,
      });
      continue;
    }

    const content = cand.read.content;
    const isShadowed =
      cand.shadowedWithinKind === true || (winningKind !== null && winningKind !== cand.kind);

    if (isShadowed) {
      manifest.push({
        kind: cand.kind,
        label: cand.label,
        path: cand.filePath,
        status: 'shadowed',
        loaded: false,
        chars: content.length,
        estimatedTokens: estimateTokensRough(content),
      });
      continue;
    }

    if (winningKind === null) {
      winningKind = cand.kind;
    }

    // Security scan before injecting into system/project prompt.
    const scan = scanRepoContextContent(cand.label, content);
    if (scan.blocked) {
      manifest.push({
        kind: cand.kind,
        label: cand.label,
        path: cand.filePath,
        status: 'blocked',
        loaded: false,
        chars: content.length,
        estimatedTokens: 0,
        blockReasons: scan.reasons,
      });
      continue;
    }

    // Deduplicate byte-identical copies along the git-root → cwd chain.
    const digest = crypto.createHash('sha256').update(content, 'utf8').digest('hex');
    if (seenDigests.has(digest)) {
      manifest.push({
        kind: cand.kind,
        label: cand.label,
        path: cand.filePath,
        status: 'shadowed',
        loaded: false,
        chars: content.length,
        estimatedTokens: 0,
      });
      continue;
    }
    seenDigests.add(digest);

    const renderedBody = `## ${cand.label}\n\n${content}`;
    const trunc = truncateContextWithHeadings(renderedBody, {
      label: cand.label,
      readPath: cand.filePath,
      maxChars: maxFileChars,
    });
    sections.push(trunc.text);

    manifest.push({
      kind: cand.kind,
      label: cand.label,
      path: cand.filePath,
      status: trunc.truncated ? 'truncated' : 'loaded',
      loaded: true,
      chars: trunc.text.length,
      estimatedTokens: estimateTokensRough(trunc.text),
      ...(trunc.omittedHeadings.length ? { omittedHeadings: trunc.omittedHeadings } : {}),
    });
  }

  let prompt = '';
  if (sections.length > 0) {
    const joined = sections.join('\n\n');
    const bounded =
      joined.length > maxTotalChars
        ? truncateContextWithHeadings(joined, {
            label: `${winningKind ?? 'context'} chain`,
            readPath: path.join(resolvedCwd, 'AGENTS.md'),
            maxChars: maxTotalChars,
          }).text
        : joined;
    prompt = `# Project Context\n\n${bounded}`;
  }

  const totalEstimatedTokens = manifest
    .filter((m) => m.loaded)
    .reduce((sum, m) => sum + m.estimatedTokens, 0);

  return { prompt, manifest, totalEstimatedTokens, winningKind };
}

/**
 * Build the read-only per-file context manifest reporting `{ path, status, estimatedTokens }`
 * (plus `kind`, `label`, `loaded`, `chars`, and optional `omittedHeadings` / `blockReasons`)
 * for every discovered repository context file.
 */
export function buildContextManifest(opts: DiscoverRepoContextOptions): ContextManifestEntry[] {
  return loadRepoContext(opts).manifest;
}
