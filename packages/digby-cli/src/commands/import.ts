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
    const lines = m[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) continue;
      const key = kv[1].toLowerCase();
      let val = kv[2].trim();
      if (val === '>' || val === '>-' || val === '|' || val === '|-' || val === '') {
        const parts: string[] = [];
        while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1])) {
          i++;
          parts.push(lines[i].trim());
        }
        val = parts.join(' ').trim();
      } else {
        const parts = [val.replace(/^["']|["']$/g, '')];
        while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1])) {
          i++;
          parts.push(lines[i].trim());
        }
        val = parts.join(' ').trim();
      }
      if (val) meta[key] = val;
    }
  }
  const name = normalizeSkillName(meta.name || fallbackName);
  const firstLine = body.split(/\r?\n/).find((l) => l.trim().length > 0)?.replace(/^#+\s*/, '').trim() ?? '';
  const description = (meta.description || firstLine || `Imported skill ${name}`).replace(/[\r\n]+/g, ' ').trim().slice(0, 1024);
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
    const obj = parsed?.mcpServers ?? parsed?.mcp_servers ?? parsed?.mcp;
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      return Object.keys(obj);
    }
  } catch { /* ignore invalid json */ }
  return [];
}

async function scanRulesDir(
  rootDir: string,
  relDir: string,
  ext: string,
  titlePrefix: string,
  out: LocalImportSummary['instructions'],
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
    if (ent.name.startsWith('.') || ent.isSymbolicLink() || !ent.isFile() || !ent.name.toLowerCase().endsWith(ext)) continue;
    const rel = path.posix.join(relDir, ent.name);
    const raw = await readFileLimited(path.join(rootDir, rel));
    if (raw === null) continue;
    const sc = scrubSecrets(raw);
    secretCount.n += sc.count;
    if (sc.text.trim()) out.push({ sourcePath: rel, title: `${titlePrefix}: ${ent.name}`, chars: sc.text.trim().length });
  }
}

async function scanPluginsDir(
  rootDir: string,
  relPluginsDir: string,
  skillsOut: LocalImportSkill[],
  instOut: LocalImportSummary['instructions'],
  secretCount: { n: number },
): Promise<void> {
  const full = path.join(rootDir, relPluginsDir);
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(full, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (ent.name.startsWith('.') || ent.isSymbolicLink() || !ent.isDirectory()) continue;
    const pluginRel = path.posix.join(relPluginsDir, ent.name);
    await scanSkillsDir(rootDir, path.posix.join(pluginRel, 'skills'), 1, skillsOut, secretCount);
    await scanRulesDir(rootDir, path.posix.join(pluginRel, 'rules'), '.md', `Plugin ${ent.name}`, instOut, secretCount);
  }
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
    await scanRulesDir(root, '.cursor/rules', '.mdc', 'Cursor Rule', instructions, secretCount);
    await scanSkillsDir(root, '.cursor/skills', 1, skills, secretCount);
    const raw = await readFileLimited(path.join(root, '.cursor/mcp.json'));
    if (raw !== null) {
      secretCount.n += scrubSecrets(raw).count;
      mcpServerNames.push(...extractJsonMcpNames(raw));
    }
  } else if (source === 'codex') {
    await addInstruction('.codex/AGENTS.md', 'Codex Instructions');
    await addInstruction('AGENTS.md', 'Codex Instructions');
    await scanSkillsDir(root, '.codex/skills', 1, skills, secretCount);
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
  } else if (source === 'gemini') {
    await addInstruction('GEMINI.md', 'Gemini / Antigravity Global Rules');
    await addInstruction('.gemini/GEMINI.md', 'Gemini / Antigravity Global Rules');
    await addInstruction('.gemini/config/GEMINI.md', 'Gemini / Antigravity Global Rules');
    const hasGeminiSpecific = instructions.length > 0;
    await scanSkillsDir(root, '.gemini/skills', 1, skills, secretCount);
    await scanSkillsDir(root, '.gemini/config/skills', 1, skills, secretCount);
    await scanRulesDir(root, '.gemini/rules', '.md', 'Gemini Rule', instructions, secretCount);
    await scanRulesDir(root, '.gemini/config/rules', '.md', 'Gemini Rule', instructions, secretCount);
    await scanPluginsDir(root, '.gemini/plugins', skills, instructions, secretCount);
    await scanPluginsDir(root, '.gemini/config/plugins', skills, instructions, secretCount);
    await scanPluginsDir(root, 'plugins', skills, instructions, secretCount);
    if (hasGeminiSpecific || skills.length > 0) {
      await scanSkillsDir(root, 'skills', 1, skills, secretCount);
      await scanRulesDir(root, 'rules', '.md', 'Gemini Rule', instructions, secretCount);
    }
    for (const f of ['.gemini/settings.json', '.gemini/mcp_config.json', '.gemini/antigravity/mcp_config.json', 'antigravity/mcp_config.json', ...(hasGeminiSpecific ? ['settings.json', 'mcp_config.json'] : [])]) {
      const raw = await readFileLimited(path.join(root, f));
      if (raw !== null) {
        secretCount.n += scrubSecrets(raw).count;
        mcpServerNames.push(...extractJsonMcpNames(raw));
      }
    }
  } else if (source === 'windsurf') {
    await addInstruction('.windsurfrules', 'Windsurf Rules');
    await scanRulesDir(root, '.windsurf/rules', '.md', 'Windsurf Rule', instructions, secretCount);
    await scanSkillsDir(root, '.windsurf/skills', 1, skills, secretCount);
    const raw = await readFileLimited(path.join(root, '.windsurf/mcp_config.json'));
    if (raw !== null) {
      secretCount.n += scrubSecrets(raw).count;
      mcpServerNames.push(...extractJsonMcpNames(raw));
    }
  } else if (source === 'opencode') {
    await addInstruction('.opencode/instructions.md', 'OpenCode Instructions');
    await scanRulesDir(root, '.opencode/rules', '.md', 'OpenCode Rule', instructions, secretCount);
    await scanSkillsDir(root, '.opencode/skills', 1, skills, secretCount);
    for (const f of ['opencode.json', '.opencode/opencode.json']) {
      const raw = await readFileLimited(path.join(root, f));
      if (raw !== null) {
        secretCount.n += scrubSecrets(raw).count;
        mcpServerNames.push(...extractJsonMcpNames(raw));
      }
    }
  } else if (source === 'copilot') {
    await addInstruction('.github/copilot-instructions.md', 'GitHub Copilot Instructions');
    await scanRulesDir(root, '.github/instructions', '.instructions.md', 'Copilot Instruction', instructions, secretCount);
    await scanSkillsDir(root, '.github/skills', 1, skills, secretCount);
  } else if (source === 'cline') {
    await addInstruction('.clinerules', 'Cline Rules');
    await scanRulesDir(root, '.clinerules', '.md', 'Cline Rule', instructions, secretCount);
    await scanRulesDir(root, '.roo/rules', '.md', 'Roo Rule', instructions, secretCount);
    await scanSkillsDir(root, '.roo/skills', 1, skills, secretCount);
  } else if (source === 'aider') {
    await addInstruction('CONVENTIONS.md', 'Aider Conventions');
    await addInstruction('.aider.conf.yml', 'Aider Config');
  } else if (source === 'generic') {
    await addInstruction('AGENTS.override.md', 'Agent Instructions (override)');
    await addInstruction('AGENTS.md', 'Agent Instructions');
    await addInstruction('INSTRUCTIONS.md', 'Agent Instructions');
    await addInstruction('RULES.md', 'Agent Rules');
    await addInstruction('.agents/AGENTS.md', 'Agent Instructions (.agents)');
    await scanRulesDir(root, '.agents/rules', '.md', 'Agent Rule', instructions, secretCount);
    await scanRulesDir(root, 'rules', '.md', 'Rule', instructions, secretCount);
    await scanRulesDir(root, 'rules', '.mdc', 'Rule', instructions, secretCount);
    await scanSkillsDir(root, '.agents/skills', 2, skills, secretCount);
    await scanSkillsDir(root, 'skills', 2, skills, secretCount);
    for (const f of ['.agents/mcp.json', 'mcp_config.json', 'mcp.json']) {
      const raw = await readFileLimited(path.join(root, f));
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

const NAMED_LOCAL_SOURCES: readonly Array<Exclude<ImportSource, 'auto' | 'generic'>>[number][] = [
  'gemini',
  'hermes',
  'claude-code',
  'cursor',
  'codex',
  'openclaw',
  'windsurf',
  'opencode',
  'copilot',
  'cline',
  'aider',
];

async function dirExists(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    return st.isDirectory();
  } catch {
    return false;
  }
}

export async function importCommand(
  cmd: { source: ImportSource; targetPath?: string; apply: boolean; update?: boolean; json: boolean; profile?: string },
  io: Io,
  opts: { fetch?: FetchLike } = {},
): Promise<number> {
  const home = os.homedir();
  const defaultHermes = path.join(home, '.hermes');
  const defaultGeminiConfig = path.join(home, '.gemini', 'config');
  const defaultGemini = (await dirExists(defaultGeminiConfig)) ? defaultGeminiConfig : path.join(home, '.gemini');
  const rootDir = cmd.targetPath
    ? path.resolve(io.cwd, cmd.targetPath)
    : cmd.source === 'hermes'
      ? defaultHermes
      : cmd.source === 'gemini'
        ? defaultGemini
        : io.cwd;

  const found: LocalImportSummary[] = [];
  if (cmd.source === 'auto') {
    const scanned = await Promise.all(NAMED_LOCAL_SOURCES.map((s) => scanLocalImportSource(s, rootDir)));
    found.push(...scanned.filter((r) => r.detected));
    const gen = await scanLocalImportSource('generic', rootDir);
    if (gen.detected) {
      const claimedPaths = new Set<string>();
      for (const r of found) {
        for (const i of r.instructions) claimedPaths.add(i.sourcePath);
        for (const s of r.skills) claimedPaths.add(s.sourcePath);
      }
      const hasUnclaimed =
        gen.skills.some((s) => !claimedPaths.has(s.sourcePath)) ||
        gen.instructions.some((i) => !claimedPaths.has(i.sourcePath));
      if (found.length === 0 || hasUnclaimed) found.push(gen);
    }
    // If --source auto in cwd found nothing, probe standard home harness directories automatically.
    if (!cmd.targetPath && found.length === 0) {
      const homeCandidates: Array<{ source: Exclude<ImportSource, 'auto'>; dir: string }> = [
        { source: 'gemini', dir: defaultGemini },
        { source: 'hermes', dir: defaultHermes },
        { source: 'claude-code', dir: path.join(home, '.claude') },
        { source: 'codex', dir: path.join(home, '.codex') },
        { source: 'cursor', dir: path.join(home, '.cursor') },
        { source: 'opencode', dir: path.join(home, '.config', 'opencode') },
        { source: 'generic', dir: path.join(home, '.agents') },
      ];
      const homeScanned = await Promise.all(homeCandidates.map((c) => scanLocalImportSource(c.source, c.dir)));
      found.push(...homeScanned.filter((r) => r.detected));
    }
  } else {
    const single = await scanLocalImportSource(cmd.source, rootDir);
    if (single.detected) found.push(single);
  }

  const appliedSkills: Array<{ name: string; status: 'created' | 'updated' | 'skipped' | 'error'; detail?: string }> = [];
  if (cmd.apply && found.length > 0) {
    const conn = await connect(opts.fetch ? { ...io, fetch: opts.fetch } : io, { profile: cmd.profile });
    const api: DigbyApi = conn.api;
    const existing = await api.listSkills().catch(() => ({ skills: [] }));
    const existingByName = new Map((existing.skills ?? []).map((s) => [s.name.toLowerCase(), s]));
    const allSkills = found.flatMap((f) => f.skills);
    const seen = new Set<string>();
    for (const sk of allSkills) {
      if (seen.has(sk.name)) continue;
      seen.add(sk.name);
      const existingRow = existingByName.get(sk.name);
      if (existingRow) {
        if (cmd.update) {
          try {
            await api.updateSkill(existingRow.id, { description: sk.description, body: sk.body });
            appliedSkills.push({ name: sk.name, status: 'updated' });
          } catch (err: any) {
            appliedSkills.push({ name: sk.name, status: 'error', detail: String(err?.message || err) });
          }
        } else {
          appliedSkills.push({ name: sk.name, status: 'skipped', detail: 'already exists on Digby (pass --update to refresh)' });
        }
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
    io.stdout.write(`No supported agent configs found in ${rootDir}.\n`);
    io.stdout.write(`Tip: pass a directory explicitly, e.g. "digby import ~/.gemini/config --source gemini" or "digby import ~/.hermes --source hermes"\n`);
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
