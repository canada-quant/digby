#!/usr/bin/env node
/**
 * Multi-harness knowledge sync helper for Digby repositories and live instances.
 *
 * Reads SKILL.md files from any AI coding harness directory (Antigravity/Gemini
 * `~/.gemini/config`, Claude Code `.claude`, Codex `.codex`, Cursor `.cursor`,
 * Hermes `~/.hermes`, OpenCode, Windsurf, Copilot, Cline/Roo, or open-standard
 * `.agents/skills` / `skills/`), validates UTF-8 size & secret hygiene, and:
 *   1. Syncs selected skills into `<repo>/.digby/skills/<name>/SKILL.md` (`--to-repo`)
 *   2. Optionally validates agent-guide byte budgets (`--check-budgets`)
 *   3. Optionally pushes/upserts skills to a Digby instance Platform API (`--push-url`, `--update`)
 *
 * Usage:
 *   node scripts/ops/sync-harness-knowledge.mjs --from ~/.gemini/config --to-repo . --include audit-digby-chat,ship-and-verify-prod --write
 *   node scripts/ops/sync-harness-knowledge.mjs --to-repo . --check-budgets
 *   DIGBY_URL=https://digby.example.test DIGBY_TOKEN=dgt_... node scripts/ops/sync-harness-knowledge.mjs --from ~/.gemini/config --push --update
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SKILL_MAX_BYTES = 64 * 1024;
export const DESCRIPTION_MAX_CHARS = 1024;
export const AGENTS_BRIEF_MAX_CHARS = 8000;
export const RULE_FILE_MAX_BYTES = 6000;

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PEM_LABEL = ['PRIVATE', 'KEY'].join(' ');
const SECRET_PATTERNS = [
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|dgt_[A-Za-z0-9_-]{20,})\b/g,
  new RegExp(`-----BEGIN [A-Z0-9 ]+ ${PEM_LABEL}-----[\\s\\S]*?-----END [A-Z0-9 ]+ ${PEM_LABEL}-----`, 'g'),
];
const BIDI_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F]/;

export function scrubSecrets(text) {
  let scrubbed = 0;
  let out = text;
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, () => {
      scrubbed += 1;
      return '[REDACTED]';
    });
  }
  return { text: out, scrubbed };
}

export function parseSkillFrontmatter(raw, fallbackName) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  const meta = {};
  const body = (m ? m[2] : raw).trim();
  if (m) {
    const lines = m[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i]);
      if (!kv) continue;
      const key = kv[1].toLowerCase();
      let val = kv[2].trim();
      if (val === '>' || val === '>-' || val === '|' || val === '|-' || val === '') {
        const parts = [];
        while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1])) {
          i += 1;
          parts.push(lines[i].trim());
        }
        val = parts.join(' ').trim();
      } else {
        const parts = [val.replace(/^["']|["']$/g, '')];
        while (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1])) {
          i += 1;
          parts.push(lines[i].trim());
        }
        val = parts.join(' ').trim();
      }
      if (val) meta[key] = val;
    }
  }
  const slug = String(meta.name || fallbackName || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  const name = SKILL_NAME_RE.test(slug) ? slug : 'imported-skill';
  const firstLine = body.split(/\r?\n/).find((l) => l.trim().length > 0)?.replace(/^#+\s*/, '').trim() ?? '';
  const description = (meta.description || firstLine || `Skill ${name}`).replace(/[\r\n]+/g, ' ').trim().slice(0, DESCRIPTION_MAX_CHARS);
  return { name, description, body, raw };
}

async function readRegularUtf8(filePath) {
  let st;
  try {
    st = await fs.lstat(filePath);
  } catch {
    return null;
  }
  if (!st.isFile() || st.isSymbolicLink()) return null;
  if (st.size > SKILL_MAX_BYTES) {
    throw new Error(`${filePath} exceeds 64 KB limit (${st.size} bytes)`);
  }
  const content = await fs.readFile(filePath, 'utf8');
  if (content.includes('\u0000') || BIDI_RE.test(content)) {
    throw new Error(`${filePath} contains NUL or hidden bidi control characters`);
  }
  return content;
}

const DEFAULT_SKILL_SUBDIRS = [
  'skills',
  '.digby/skills',
  '.claude/skills',
  '.agents/skills',
  '.gemini/skills',
  '.gemini/config/skills',
  '.cursor/skills',
  '.codex/skills',
  '.opencode/skills',
  '.windsurf/skills',
  '.github/skills',
  '.hermes/skills',
  '.openclaw/skills',
  '.roo/skills',
];

async function walkSkills(rootDir, relDir, depth, out) {
  const full = path.join(rootDir, relDir);
  let entries;
  try {
    entries = await fs.readdir(full, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (ent.name.startsWith('.') || ent.isSymbolicLink() || !ent.isDirectory()) continue;
    const childRel = path.posix.join(relDir, ent.name);
    const md = await readRegularUtf8(path.join(rootDir, childRel, 'SKILL.md'));
    if (md !== null) {
      const sc = scrubSecrets(md);
      const parsed = parseSkillFrontmatter(sc.text, ent.name);
      if (parsed.body.length > 0) {
        out.push({
          ...parsed,
          sourcePath: path.posix.join(childRel, 'SKILL.md'),
          secretsScrubbed: sc.scrubbed,
          bytes: Buffer.byteLength(sc.text, 'utf8'),
        });
      }
    }
    if (depth > 1) {
      await walkSkills(rootDir, childRel, depth - 1, out);
    }
  }
}

export async function discoverHarnessSkills(fromDir, includePlugins = false) {
  const root = path.resolve(fromDir);
  const found = [];
  for (const sub of DEFAULT_SKILL_SUBDIRS) {
    await walkSkills(root, sub, 2, found);
  }
  if (includePlugins) {
    for (const pRoot of ['plugins', '.gemini/plugins', '.gemini/config/plugins']) {
      const full = path.join(root, pRoot);
      let entries;
      try {
        entries = await fs.readdir(full, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (ent.name.startsWith('.') || ent.isSymbolicLink() || !ent.isDirectory()) continue;
        await walkSkills(root, path.posix.join(pRoot, ent.name, 'skills'), 1, found);
      }
    }
  }
  const byName = new Map();
  for (const sk of found) {
    if (!byName.has(sk.name)) byName.set(sk.name, sk);
  }
  return [...byName.values()];
}

export async function syncRepoSkills({ fromDir, repoDir, include, exclude, includePlugins = false, write = false }) {
  const all = await discoverHarnessSkills(fromDir, includePlugins);
  const inc = include?.length ? new Set(include.map((s) => s.toLowerCase())) : null;
  const exc = exclude?.length ? new Set(exclude.map((s) => s.toLowerCase())) : new Set();
  const selected = all.filter((s) => (!inc || inc.has(s.name)) && !exc.has(s.name));
  const results = [];
  for (const sk of selected) {
    const dest = path.join(path.resolve(repoDir), '.digby', 'skills', sk.name, 'SKILL.md');
    let prev = null;
    try {
      prev = await fs.readFile(dest, 'utf8');
    } catch { /* new skill */ }
    const changed = prev !== sk.raw;
    if (write && changed) {
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, sk.raw, 'utf8');
    }
    results.push({
      name: sk.name,
      dest: path.relative(path.resolve(repoDir), dest),
      bytes: sk.bytes,
      secretsScrubbed: sk.secretsScrubbed,
      status: prev === null ? (write ? 'created' : 'would-create') : changed ? (write ? 'updated' : 'would-update') : 'unchanged',
    });
  }
  return results;
}

export async function checkGuideBudgets(repoDir) {
  const root = path.resolve(repoDir);
  const violations = [];
  const summary = { agentsBriefChars: null, rules: [] };
  try {
    const agents = await fs.readFile(path.join(root, 'AGENTS.md'), 'utf8');
    const idx = agents.indexOf('\n## Commands');
    const briefChars = idx > 0 ? idx : agents.length;
    summary.agentsBriefChars = briefChars;
    if (briefChars > AGENTS_BRIEF_MAX_CHARS) {
      violations.push(`AGENTS.md executive brief is ${briefChars} chars (limit ${AGENTS_BRIEF_MAX_CHARS})`);
    }
  } catch { /* no AGENTS.md */ }
  try {
    const rulesDir = path.join(root, '.digby', 'rules');
    const files = (await fs.readdir(rulesDir)).filter((f) => f.endsWith('.md')).sort();
    for (const f of files) {
      const content = await fs.readFile(path.join(rulesDir, f), 'utf8');
      const bytes = Buffer.byteLength(content, 'utf8');
      summary.rules.push({ file: f, bytes });
      if (bytes > RULE_FILE_MAX_BYTES) {
        violations.push(`.digby/rules/${f} is ${bytes} bytes (limit ${RULE_FILE_MAX_BYTES})`);
      }
    }
  } catch { /* no .digby/rules */ }
  return { ok: violations.length === 0, violations, summary };
}

export async function pushSkillsToPlatform({ skills, url, token, update = false, apiPrefix = '/api/digby/platform', fetchImpl = globalThis.fetch }) {
  const base = `${url.replace(/\/+$/, '')}${apiPrefix}`;
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const listRes = await fetchImpl(`${base}/skills`, { method: 'GET', headers });
  if (!listRes.ok) throw new Error(`GET ${base}/skills failed: ${listRes.status}`);
  const listBody = await listRes.json();
  const byName = new Map((listBody.skills || []).map((s) => [String(s.name).toLowerCase(), s]));
  const out = [];
  for (const sk of skills) {
    const existing = byName.get(sk.name);
    if (existing) {
      if (!update) {
        out.push({ name: sk.name, status: 'skipped' });
        continue;
      }
      const res = await fetchImpl(`${base}/skills/${encodeURIComponent(existing.id)}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ description: sk.description, body: sk.body }),
      });
      if (!res.ok) {
        out.push({ name: sk.name, status: 'error', detail: `HTTP ${res.status}` });
      } else {
        out.push({ name: sk.name, status: 'updated' });
      }
    } else {
      const res = await fetchImpl(`${base}/skills`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: sk.name, description: sk.description, body: sk.body }),
      });
      if (!res.ok) {
        out.push({ name: sk.name, status: 'error', detail: `HTTP ${res.status}` });
      } else {
        out.push({ name: sk.name, status: 'created' });
      }
    }
  }
  return out;
}

function parseCliArgs(argv) {
  const opts = {
    fromDir: path.join(os.homedir(), '.gemini', 'config'),
    repoDir: null,
    include: null,
    exclude: null,
    includePlugins: false,
    write: false,
    checkBudgets: false,
    push: false,
    update: false,
    pushUrl: process.env.DIGBY_URL || null,
    token: process.env.DIGBY_TOKEN || null,
    apiPrefix: '/api/digby/platform',
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--from') opts.fromDir = argv[++i];
    else if (a === '--to-repo') opts.repoDir = argv[++i];
    else if (a === '--include') opts.include = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--exclude') opts.exclude = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--include-plugins') opts.includePlugins = true;
    else if (a === '--write') opts.write = true;
    else if (a === '--check-budgets') opts.checkBudgets = true;
    else if (a === '--push') opts.push = true;
    else if (a === '--push-url') { opts.push = true; opts.pushUrl = argv[++i]; }
    else if (a === '--token') opts.token = argv[++i];
    else if (a === '--api-prefix') opts.apiPrefix = argv[++i];
    else if (a === '--update') opts.update = true;
    else if (a === '--json') opts.json = true;
  }
  return opts;
}

async function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));
  const report = {};
  if (opts.repoDir && !opts.checkBudgets) {
    report.repoSync = await syncRepoSkills(opts);
  }
  if (opts.repoDir && opts.checkBudgets) {
    report.budgets = await checkGuideBudgets(opts.repoDir);
    if (!report.budgets.ok) process.exitCode = 1;
  }
  if (opts.push) {
    if (!opts.pushUrl || !opts.token) {
      throw new Error('--push requires --push-url (or DIGBY_URL) and --token (or DIGBY_TOKEN)');
    }
    const all = await discoverHarnessSkills(opts.fromDir, opts.includePlugins);
    const inc = opts.include?.length ? new Set(opts.include.map((s) => s.toLowerCase())) : null;
    const exc = opts.exclude?.length ? new Set(opts.exclude.map((s) => s.toLowerCase())) : new Set();
    const selected = all.filter((s) => (!inc || inc.has(s.name)) && !exc.has(s.name));
    report.pushed = await pushSkillsToPlatform({
      skills: selected,
      url: opts.pushUrl,
      token: opts.token,
      update: opts.update,
      apiPrefix: opts.apiPrefix,
    });
  }
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    if (report.repoSync) {
      for (const r of report.repoSync) {
        process.stdout.write(`[${r.status}] ${r.name} -> ${r.dest} (${r.bytes} B)\n`);
      }
    }
    if (report.budgets) {
      process.stdout.write(`Budgets: ${report.budgets.ok ? 'OK' : 'FAIL'} (AGENTS brief=${report.budgets.summary.agentsBriefChars} chars, rules=${report.budgets.summary.rules.map((r) => `${r.file}:${r.bytes}B`).join(', ')})\n`);
      for (const v of report.budgets.violations) process.stderr.write(`  VIOLATION: ${v}\n`);
    }
    if (report.pushed) {
      for (const r of report.pushed) {
        process.stdout.write(`[push:${r.status}] ${r.name}${r.detail ? ` (${r.detail})` : ''}\n`);
      }
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli().catch((err) => {
    process.stderr.write(`sync-harness-knowledge: ${err?.message || err}\n`);
    process.exitCode = 1;
  });
}
