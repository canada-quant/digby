/**
 * `digby import [path]` — dry-run preview & safe migration of agent configs from
 * Hermes (`~/.hermes`), Claude Code (`.claude`), Cursor (`.cursor`), Codex (`.codex`),
 * or OpenClaw (`.openclaw`) into Digby.
 *
 * Security invariant: zero raw secrets ever leave the machine or print to stdout.
 * Every text file and config value is scrubbed locally before preview or `--apply`.
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ImportSource } from '../args';
import { DigbyApi, type FetchLike } from '../api';
import { EXIT, connect, type Io } from './common';

export interface LocalImportSkill {
  name: string;
  description: string;
  body: string;
  sourcePath: string;
}

export interface LocalImportSummary {
  source: Exclude<ImportSource, 'auto'>;
  rootDir: string;
  detected: boolean;
  instructions: Array<{ sourcePath: string; title: string; chars: number }>;
  memories: Array<{ sourcePath: string; kind: 'soul' | 'memory' | 'user'; chars: number }>;
  skills: LocalImportSkill[];
  mcpServerNames: string[];
  secretsScrubbed: number;
}

const MAX_READ_BYTES = 256 * 1024;
const SKILL_NAME_CLEAN_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|dgt_[A-Za-z0-9_-]{20,})\b/g,
  /-----BEGIN [A-Z0-9 ]+ PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+ PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/gi,
];

function scrubSecrets(raw: string): { text: string; count: number } {
  let count = 0;
  let text = raw;
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    text = text.replace(re, () => {
      count++;
      return '[REDACTED]';
    });
  }
  return { text, count };
}

function normalizeSkillName(raw: string): string {
  const slug = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return SKILL_NAME_CLEAN_RE.test(slug) ? slug : 'imported-skill';
}

function parseSkillFrontmatter(raw: string, fallbackName: string): { name: string; description: string; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  const meta: Record<string, string> = {};
  const body = (m ? m[2] : raw).trim();
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
      if (kv) meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, '');
    }
  }
  const name = normalizeSkillName(meta.name || fallbackName);
  const firstLine = body.split(/\r?\n/).find((l) => l.trim().length > 0)?.replace(/^#+\s*/, '').trim() ?? '';
  const description = (meta.description || firstLine || `Imported skill ${name}`).slice(0, 1024);
  return { name, description, body };
}

async function readFileLimited(absPath: string): Promise<string | null> {
  try {
    const st = await fs.lstat(absPath);
    if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_READ_BYTES) return null;
    return await fs.readFile(absPath, 'utf8');
  } catch {
    return null;
  }
}

async function scanSkillsDir(
  rootDir: string,
  relDir: string,
  maxDepth: number,
  out: LocalImportSkill[],
  secretCount: { n: number },
): Promise<void> {
  const full = path.join(rootDir, relDir);
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(full, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (ent.name.startsWith('.') || ent.isSymbolicLink() || !ent.isDirectory()) continue;
    const childRel = path.posix.join(relDir, ent.name);
    const mdRaw = await readFileLimited(path.join(rootDir, childRel, 'SKILL.md'));
    if (mdRaw !== null) {
      const scrubbed = scrubSecrets(mdRaw);
      secretCount.n += scrubbed.count;
      const parsed = parseSkillFrontmatter(scrubbed.text, ent.name);
      if (parsed.body.length > 0) {
        out.push({
          name: parsed.name,
          description: parsed.description,
          body: parsed.body,
          sourcePath: path.posix.join(childRel, 'SKILL.md'),
        });
      }
    }
    if (maxDepth > 1) {
      await scanSkillsDir(rootDir, childRel, maxDepth - 1, out, secretCount);
    }
  }
}

function extractYamlMcpNames(yaml: string): string[] {
  const names: string[] = [];
  let inMcp = false;
  let srvIndent = -1;
  for (const line of yaml.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      inMcp = /^mcp_?servers\s*:/i.test(trimmed);
      srvIndent = -1;
      continue;
    }
    if (!inMcp) continue;
    if (srvIndent === -1 || indent === srvIndent) {
      const m = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:\s*$/.exec(trimmed);
      if (m) {
        srvIndent = indent;
        names.push(m[1].replace(/^["']|["']$/g, ''));
      }
    }
  }
  return names;
}

function extractJsonMcpNames(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)) {
      return Object.keys(parsed.mcpServers);
    }
  } catch { /* ignore invalid json */ }
  return [];
}

function extractTomlMcpNames(raw: string): string[] {
  const names = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const m = /^\s*\[mcp_servers\.([A-Za-z0-9_.-]+|"[^"]+")(?:\.(?:env|headers|http_headers))?\]/.exec(line);
    if (m) names.add(m[1].replace(/^"|"$/g, ''));
  }
  return [...names];
}

export async function scanLocalImportSource(
  source: Exclude<ImportSource, 'auto'>,
  rootDir: string,
): Promise<LocalImportSummary> {
  const root = path.resolve(rootDir);
  const instructions: LocalImportSummary['instructions'] = [];
  const memories: LocalImportSummary['memories'] = [];
  const skills: LocalImportSkill[] = [];
  const mcpServerNames: string[] = [];
  const secretCount = { n: 0 };

  const addInstruction = async (rel: string, title: string) => {
    const raw = await readFileLimited(path.join(root, rel));
    if (raw === null) return;
    const sc = scrubSecrets(raw);
    secretCount.n += sc.count;
    if (sc.text.trim()) instructions.push({ sourcePath: rel, title, chars: sc.text.trim().length });
  };
  const addMemory = async (rel: string, kind: 'soul' | 'memory' | 'user') => {
    const raw = await readFileLimited(path.join(root, rel));
    if (raw === null) return;
    const sc = scrubSecrets(raw);
    secretCount.n += sc.count;
    if (sc.text.trim()) memories.push({ sourcePath: rel, kind, chars: sc.text.trim().length });
  };

  if (source === 'hermes') {
    for (const prefix of ['', '.hermes/']) {
      await addMemory(`${prefix}MEMORY.md`, 'memory');
      await addMemory(`${prefix}USER.md`, 'user');
      await addMemory(`${prefix}SOUL.md`, 'soul');
      await scanSkillsDir(root, `${prefix}skills`, 2, skills, secretCount);
      for (const cfg of [`${prefix}config.yaml`, `${prefix}config.yml`]) {
        const raw = await readFileLimited(path.join(root, cfg));
        if (raw !== null) {
          const sc = scrubSecrets(raw);
          secretCount.n += sc.count;
          mcpServerNames.push(...extractYamlMcpNames(sc.text));
        }
      }
      await addInstruction(`${prefix}cron/jobs.json`, 'Hermes Cron Jobs');
    }
  } else if (source === 'claude-code') {
    await addInstruction('.claude/CLAUDE.md', 'Claude Code Instructions');
    await addInstruction('CLAUDE.md', 'Claude Code Instructions');
    await scanSkillsDir(root, '.claude/skills', 1, skills, secretCount);
    for (const f of ['.claude/settings.json', '.mcp.json']) {
      const raw = await readFileLimited(path.join(root, f));
      if (raw !== null) {
        secretCount.n += scrubSecrets(raw).count;
        mcpServerNames.push(...extractJsonMcpNames(raw));
      }
    }
  } else if (source === 'cursor') {
    await addInstruction('.cursorrules', 'Cursor Rules');
    const raw = await readFileLimited(path.join(root, '.cursor/mcp.json'));
    if (raw !== null) {
      secretCount.n += scrubSecrets(raw).count;
      mcpServerNames.push(...extractJsonMcpNames(raw));
    }
  } else if (source === 'codex') {
    await addInstruction('.codex/AGENTS.md', 'Codex Instructions');
    await addInstruction('AGENTS.md', 'Codex Instructions');
    for (const f of ['.codex/config.toml', 'config.toml']) {
      const raw = await readFileLimited(path.join(root, f));
      if (raw !== null) {
        secretCount.n += scrubSecrets(raw).count;
        mcpServerNames.push(...extractTomlMcpNames(raw));
      }
    }
  } else if (source === 'openclaw') {
    for (const prefix of ['', '.openclaw/']) {
      await addMemory(`${prefix}SOUL.md`, 'soul');
      await addMemory(`${prefix}MEMORY.md`, 'memory');
      await addMemory(`${prefix}USER.md`, 'user');
      await scanSkillsDir(root, `${prefix}skills`, 1, skills, secretCount);
      const raw = await readFileLimited(path.join(root, `${prefix}openclaw.json`));
      if (raw !== null) {
        secretCount.n += scrubSecrets(raw).count;
        mcpServerNames.push(...extractJsonMcpNames(raw));
      }
    }
  }

  // Dedupe skills by normalized name (first wins)
  const seenSkills = new Set<string>();
  const uniqueSkills: LocalImportSkill[] = [];
  for (const s of skills) {
    if (seenSkills.has(s.name)) continue;
    seenSkills.add(s.name);
    uniqueSkills.push(s);
  }

  const uniqueMcp = [...new Set(mcpServerNames)];
  const detected = instructions.length > 0 || memories.length > 0 || uniqueSkills.length > 0 || uniqueMcp.length > 0;
  return {
    source,
    rootDir: root,
    detected,
    instructions,
    memories,
    skills: uniqueSkills,
    mcpServerNames: uniqueMcp,
    secretsScrubbed: secretCount.n,
  };
}

export async function importCommand(
  cmd: { source: ImportSource; targetPath?: string; apply: boolean; json: boolean; profile?: string },
  io: Io,
  opts: { fetch?: FetchLike } = {},
): Promise<number> {
  const defaultHermes = path.join(os.homedir(), '.hermes');
  const rootDir = cmd.targetPath
    ? path.resolve(io.cwd, cmd.targetPath)
    : cmd.source === 'hermes'
      ? defaultHermes
      : io.cwd;

  const sources: Array<Exclude<ImportSource, 'auto'>> = cmd.source === 'auto'
    ? ['hermes', 'claude-code', 'cursor', 'codex', 'openclaw']
    : [cmd.source];

  const scanned = await Promise.all(sources.map((s) => scanLocalImportSource(s, rootDir)));
  const found = scanned.filter((r) => r.detected);

  // If --source auto in cwd found nothing, also check ~/.hermes automatically
  if (cmd.source === 'auto' && !cmd.targetPath && found.length === 0) {
    const homeHermes = await scanLocalImportSource('hermes', defaultHermes);
    if (homeHermes.detected) found.push(homeHermes);
  }

  const appliedSkills: Array<{ name: string; status: 'created' | 'skipped' | 'error'; detail?: string }> = [];
  if (cmd.apply && found.length > 0) {
    const conn = await connect(opts.fetch ? { ...io, fetch: opts.fetch } : io, { profile: cmd.profile });
    const api: DigbyApi = conn.api;
    const existing = await api.listSkills().catch(() => ({ skills: [] }));
    const existingNames = new Set((existing.skills ?? []).map((s) => s.name.toLowerCase()));
    const allSkills = found.flatMap((f) => f.skills);
    const seen = new Set<string>();
    for (const sk of allSkills) {
      if (seen.has(sk.name)) continue;
      seen.add(sk.name);
      if (existingNames.has(sk.name)) {
        appliedSkills.push({ name: sk.name, status: 'skipped', detail: 'already exists on Digby' });
        continue;
      }
      try {
        await api.createSkill({ name: sk.name, description: sk.description, body: sk.body });
        appliedSkills.push({ name: sk.name, status: 'created' });
      } catch (err: any) {
        appliedSkills.push({ name: sk.name, status: 'error', detail: String(err?.message || err) });
      }
    }
  }

  if (cmd.json) {
    io.stdout.write(`${JSON.stringify({ dryRun: !cmd.apply, results: found, ...(cmd.apply ? { appliedSkills } : {}) }, null, 2)}\n`);
    return EXIT.ok;
  }

  if (found.length === 0) {
    io.stdout.write(`No supported agent configs found in ${rootDir} (checked ${sources.join(', ')}).\n`);
    io.stdout.write(`Tip: pass a directory explicitly, e.g. "digby import ~/.hermes --source hermes"\n`);
    return EXIT.ok;
  }

  for (const r of found) {
    io.stdout.write(`${r.source} (${r.rootDir}):\n`);
    io.stdout.write(`  instructions: ${r.instructions.length} · memories: ${r.memories.length} · skills: ${r.skills.length} · mcp servers: ${r.mcpServerNames.length}\n`);
    if (r.secretsScrubbed > 0) {
      io.stdout.write(`  secrets scrubbed: ${r.secretsScrubbed} (never imported)\n`);
    }
    for (const sk of r.skills) {
      io.stdout.write(`    skill  ${sk.name}  (${sk.sourcePath})\n`);
    }
    for (const m of r.memories) {
      io.stdout.write(`    memory ${m.kind}  (${m.sourcePath}, ${m.chars} chars)\n`);
    }
    for (const srv of r.mcpServerNames) {
      io.stdout.write(`    mcp    ${srv} (review & add in Account → Integrations → MCP servers)\n`);
    }
  }

  if (cmd.apply) {
    io.stdout.write(`\nSkill import results:\n`);
    for (const a of appliedSkills) {
      io.stdout.write(`  [${a.status}] ${a.name}${a.detail ? ` — ${a.detail}` : ''}\n`);
    }
  } else {
    io.stdout.write(`\nDry run only — nothing was uploaded. Re-run with --apply to import skills to your Digby account (requires account:write scope).\n`);
  }
  return EXIT.ok;
}
