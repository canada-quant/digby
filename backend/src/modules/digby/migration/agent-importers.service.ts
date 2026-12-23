/**
 * Agent Config Importers (`.claude` / `.cursor` / `.codex` / `.openclaw`) —
 * safe dry-run preview & parser with mandatory secret scrubbing and audit listing.
 *
 * Supported sources:
 *  - `claude-code`: `.claude/CLAUDE.md` (or `CLAUDE.md`), `.claude/skills/<name>/SKILL.md`,
 *                   `.claude/settings.json` / `.mcp.json` (`mcpServers`)
 *  - `cursor`:      `.cursorrules`, `.cursor/rules/*.mdc` (frontmatter + body),
 *                   `.cursor/mcp.json` (`mcpServers`)
 *  - `codex`:       `.codex/AGENTS.md` (or `AGENTS.md`), `.codex/config.toml`
 *                   (`[mcp_servers.<name>]` + `[mcp_servers.<name>.env]`)
 *  - `openclaw`:    `SOUL.md`, `MEMORY.md`, `USER.md`, `skills/<name>/SKILL.md`
 *                   (under root or `.openclaw/`), optional `openclaw.json`
 *
 * SECURITY INVARIANT: raw secrets / API keys are NEVER silently imported. Every
 * text surface and MCP env/header value passes through `secret-scan.ts` plus
 * sensitive-key detection; detected secrets are replaced with safe placeholders
 * (`[REDACTED]` / `${VAR_NAME}`) and itemized in `detectedSecrets[]` with masked
 * previews only.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { findSecretSpans, redactOutboundSecrets } from '../platform/secret-scan';

export type AgentImportSource = 'claude-code' | 'cursor' | 'codex' | 'openclaw';

export const AGENT_IMPORT_SOURCES: readonly AgentImportSource[] = [
  'claude-code',
  'cursor',
  'codex',
  'openclaw',
];

export interface ImportedInstruction {
  sourcePath: string;
  title: string;
  content: string;
  globs?: string[];
  alwaysApply?: boolean;
}

export interface ImportedMemory {
  sourcePath: string;
  kind: 'soul' | 'memory' | 'user';
  content: string;
}

export interface ImportedSkill {
  name: string;
  sourcePath: string;
  description?: string;
  content: string;
}

export interface ImportedMcpServer {
  name: string;
  sourcePath: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
}

export interface DetectedImportSecret {
  sourcePath: string;
  field: string;
  pattern: string;
  /** Masked non-secret preview (e.g. `sk-a…9z` or `[hidden]`), NEVER the raw value. */
  maskedPreview: string;
}

export interface AgentImportPreview {
  source: AgentImportSource;
  dryRun: true;
  detected: boolean;
  instructions: ImportedInstruction[];
  memories: ImportedMemory[];
  skills: ImportedSkill[];
  mcpServers: ImportedMcpServer[];
  detectedSecrets: DetectedImportSecret[];
  warnings: string[];
  summary: {
    instructions: number;
    memories: number;
    skills: number;
    mcpServers: number;
    secretsScrubbed: number;
  };
}

const SENSITIVE_KEY_RE = /(?:api[_-]?key|token|secret|password|passwd|pwd|auth(?:orization)?|credential|private[_-]?key|cookie|bearer|access[_-]?key)/i;
const PLACEHOLDER_VALUE_RE = /^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$|^<[A-Za-z0-9_.-]+>$|^\[REDACTED/;
const MAX_READ_BYTES = 512 * 1024;

function maskSecretPreview(raw: string): string {
  const s = String(raw || '').trim();
  if (s.length <= 8) return '[redacted]';
  return `${s.slice(0, 4)}…${s.slice(-2)}`;
}

function normRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.?\//, '');
}

/** Scrub freeform markdown/text via `secret-scan.ts` and record every detected secret without exposing its raw value. */
function scrubTextContent(
  text: string,
  sourcePath: string,
  field: string,
  detectedSecrets: DetectedImportSecret[],
): string {
  if (!text) return '';
  const spans = findSecretSpans(text);
  const redacted = redactOutboundSecrets(text);
  if (spans.length) {
    for (const sp of spans) {
      detectedSecrets.push({
        sourcePath,
        field,
        pattern: sp.name,
        maskedPreview: maskSecretPreview(sp.value),
      });
    }
  } else if (redacted.hits.length) {
    for (const h of redacted.hits) {
      detectedSecrets.push({
        sourcePath,
        field,
        pattern: h,
        maskedPreview: '[redacted]',
      });
    }
  }
  return redacted.text;
}

/** Scrub an MCP `env` or `headers` string map, replacing raw secrets with `${KEY}` / `[REDACTED]` placeholders. */
function scrubKeyValueMap(
  rawMap: unknown,
  sourcePath: string,
  sectionLabel: string,
  detectedSecrets: DetectedImportSecret[],
  asEnvPlaceholder: boolean,
): Record<string, string> | undefined {
  if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, rawV] of Object.entries(rawMap as Record<string, unknown>)) {
    if (typeof rawV !== 'string') continue;
    const trimmed = rawV.trim();
    if (!trimmed) {
      out[k] = '';
      continue;
    }
    if (PLACEHOLDER_VALUE_RE.test(trimmed)) {
      out[k] = trimmed;
      continue;
    }
    const spans = findSecretSpans(trimmed);
    const keyLooksSensitive = SENSITIVE_KEY_RE.test(k);
    if (spans.length > 0 || keyLooksSensitive) {
      detectedSecrets.push({
        sourcePath,
        field: `${sectionLabel}.${k}`,
        pattern: spans[0]?.name ?? 'sensitive_config_key',
        maskedPreview: maskSecretPreview(trimmed),
      });
      const envVar = k.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
      out[k] = asEnvPlaceholder ? `\${${envVar}}` : '[REDACTED]';
    } else {
      const red = redactOutboundSecrets(trimmed);
      if (red.hits.length) {
        detectedSecrets.push({
          sourcePath,
          field: `${sectionLabel}.${k}`,
          pattern: red.hits[0],
          maskedPreview: maskSecretPreview(trimmed),
        });
        const envVar = k.toUpperCase().replace(/[^A-Z0-9_]/g, '_');
        out[k] = asEnvPlaceholder ? `\${${envVar}}` : '[REDACTED]';
      } else {
        out[k] = trimmed;
      }
    }
  }
  return Object.keys(out).length ? out : undefined;
}

/** Parse YAML-ish frontmatter (`--- ... ---`) used by Cursor `.mdc` rules and `SKILL.md` files. Pure. */
function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!m) return { meta: {}, body: raw };
  const meta: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    meta[kv[1].toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, '');
  }
  return { meta, body: m[2] };
}

/** Extract MCP server definitions from standard `{ mcpServers: { ... } }` JSON objects. */
function parseMcpServersObject(
  mcpObj: unknown,
  sourcePath: string,
  detectedSecrets: DetectedImportSecret[],
): ImportedMcpServer[] {
  if (!mcpObj || typeof mcpObj !== 'object' || Array.isArray(mcpObj)) return [];
  const out: ImportedMcpServer[] = [];
  for (const [name, rawDef] of Object.entries(mcpObj as Record<string, unknown>)) {
    if (!rawDef || typeof rawDef !== 'object' || Array.isArray(rawDef)) continue;
    const def = rawDef as Record<string, unknown>;
    const command = typeof def.command === 'string' && def.command.trim() ? def.command.trim() : undefined;
    const urlRaw = typeof def.url === 'string' && def.url.trim()
      ? def.url.trim()
      : typeof def.serverUrl === 'string' && def.serverUrl.trim()
        ? def.serverUrl.trim()
        : undefined;
    if (!command && !urlRaw) continue;
    const args = Array.isArray(def.args)
      ? def.args.filter((a): a is string => typeof a === 'string').map((a, idx) =>
          scrubTextContent(a, sourcePath, `mcpServers.${name}.args[${idx}]`, detectedSecrets),
        )
      : undefined;
    const url = urlRaw ? scrubTextContent(urlRaw, sourcePath, `mcpServers.${name}.url`, detectedSecrets) : undefined;
    const env = scrubKeyValueMap(def.env, sourcePath, `mcpServers.${name}.env`, detectedSecrets, true);
    const headers = scrubKeyValueMap(def.headers, sourcePath, `mcpServers.${name}.headers`, detectedSecrets, false);
    out.push({
      name,
      sourcePath,
      transport: url && !command ? 'http' : 'stdio',
      ...(command ? { command } : {}),
      ...(args?.length ? { args } : {}),
      ...(url ? { url } : {}),
      ...(env ? { env } : {}),
      ...(headers ? { headers } : {}),
    });
  }
  return out;
}

/**
 * Lightweight zero-dependency TOML parser for Codex `.codex/config.toml`
 * supporting `[mcp_servers.<name>]` and `[mcp_servers.<name>.env]` tables,
 * string values, inline tables `{ k = "v" }`, and string arrays `["a", "b"]`.
 */
export function parseCodexConfigToml(
  tomlText: string,
  sourcePath: string,
  detectedSecrets: DetectedImportSecret[],
): { mcpServers: ImportedMcpServer[]; warnings: string[] } {
  const warnings: string[] = [];
  const servers: Record<string, { command?: string; args?: string[]; url?: string; env: Record<string, string>; headers: Record<string, string> }> = {};
  let currentServer: string | null = null;
  let currentSub: 'root' | 'env' | 'headers' = 'root';

  const ensureServer = (name: string) => {
    if (!servers[name]) servers[name] = { env: {}, headers: {} };
    return servers[name];
  };

  const unquote = (s: string): string => {
    const t = s.trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1);
    }
    return t;
  };

  const parseStringArray = (val: string): string[] => {
    const inner = val.trim().replace(/^\[/, '').replace(/\]$/, '');
    const items: string[] = [];
    const rx = /"((?:[^"\\]|\\.)*)"|'([^']*)'/g;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(inner)) !== null) {
      items.push(m[1] !== undefined ? m[1].replace(/\\"/g, '"') : m[2]);
    }
    return items;
  };

  const parseInlineTable = (val: string): Record<string, string> => {
    const inner = val.trim().replace(/^\{/, '').replace(/\}$/, '');
    const out: Record<string, string> = {};
    const rx = /([A-Za-z0-9_.-]+|"[^"]+")\s*=\s*("((?:[^"\\]|\\.)*)"|'([^']*)')/g;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(inner)) !== null) {
      const k = unquote(m[1]);
      const v = m[3] !== undefined ? m[3].replace(/\\"/g, '"') : m[4];
      out[k] = v;
    }
    return out;
  };

  for (const rawLine of tomlText.split(/\r?\n/)) {
    // Strip unquoted trailing comments
    const line = rawLine.replace(/^\s+|\s+$/g, '');
    if (!line || line.startsWith('#')) continue;

    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section) {
      const hdr = section[1].trim();
      const envMatch = /^mcp_servers\.([A-Za-z0-9_.-]+|"[^"]+")\.(env|http_headers|headers)$/.exec(hdr);
      if (envMatch) {
        currentServer = unquote(envMatch[1]);
        currentSub = envMatch[2] === 'env' ? 'env' : 'headers';
        ensureServer(currentServer);
        continue;
      }
      const srvMatch = /^mcp_servers\.([A-Za-z0-9_.-]+|"[^"]+")$/.exec(hdr);
      if (srvMatch) {
        currentServer = unquote(srvMatch[1]);
        currentSub = 'root';
        ensureServer(currentServer);
        continue;
      }
      currentServer = null;
      currentSub = 'root';
      continue;
    }

    if (!currentServer) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = unquote(line.slice(0, eq).trim());
    const valRaw = line.slice(eq + 1).trim();
    const srv = ensureServer(currentServer);

    if (currentSub === 'env') {
      srv.env[key] = unquote(valRaw);
    } else if (currentSub === 'headers') {
      srv.headers[key] = unquote(valRaw);
    } else if (key === 'command') {
      srv.command = unquote(valRaw);
    } else if (key === 'url') {
      srv.url = unquote(valRaw);
    } else if (key === 'args' && valRaw.startsWith('[')) {
      srv.args = parseStringArray(valRaw);
    } else if (key === 'env' && valRaw.startsWith('{')) {
      Object.assign(srv.env, parseInlineTable(valRaw));
    } else if ((key === 'http_headers' || key === 'headers') && valRaw.startsWith('{')) {
      Object.assign(srv.headers, parseInlineTable(valRaw));
    }
  }

  const mcpServers = parseMcpServersObject(servers, sourcePath, detectedSecrets);
  return { mcpServers, warnings };
}

/**
 * Pure parser over an in-memory `{ [relativePath]: fileContent }` bundle.
 * Never touches the filesystem or database; automatically scrubs and reports
 * every detected secret or sensitive MCP credential.
 */
export function parseAgentImportBundle(
  source: AgentImportSource,
  rawFiles: Record<string, string>,
): AgentImportPreview {
  const files = new Map<string, string>();
  for (const [k, v] of Object.entries(rawFiles)) {
    if (typeof v === 'string') files.set(normRel(k), v);
  }

  const instructions: ImportedInstruction[] = [];
  const memories: ImportedMemory[] = [];
  const skills: ImportedSkill[] = [];
  const mcpServers: ImportedMcpServer[] = [];
  const detectedSecrets: DetectedImportSecret[] = [];
  const warnings: string[] = [];

  const addSkill = (rel: string, name: string, raw: string) => {
    const { meta, body } = parseFrontmatter(raw);
    const cleaned = scrubTextContent(body.trim(), rel, `skill:${name}`, detectedSecrets);
    const desc = meta.description ? scrubTextContent(meta.description, rel, `skill:${name}.description`, detectedSecrets) : undefined;
    skills.push({ name: meta.name || name, sourcePath: rel, ...(desc ? { description: desc } : {}), content: cleaned });
  };

  const tryParseJson = (rel: string, raw: string): any | null => {
    try {
      return JSON.parse(raw);
    } catch (err: any) {
      warnings.push(`${rel}: invalid JSON (${err?.message ?? err})`);
      return null;
    }
  };

  if (source === 'claude-code') {
    for (const candidate of ['.claude/CLAUDE.md', 'CLAUDE.md']) {
      const content = files.get(candidate);
      if (content !== undefined) {
        instructions.push({
          sourcePath: candidate,
          title: 'Claude Code Instructions',
          content: scrubTextContent(content.trim(), candidate, 'instructions', detectedSecrets),
          alwaysApply: true,
        });
      }
    }
    for (const [rel, raw] of files.entries()) {
      const m = /^(?:\.claude\/)?skills\/([^/]+)\/SKILL\.md$/i.exec(rel);
      if (m) addSkill(rel, m[1], raw);
    }
    for (const candidate of ['.claude/settings.json', '.mcp.json', 'settings.json']) {
      const raw = files.get(candidate);
      if (raw === undefined) continue;
      const parsed = tryParseJson(candidate, raw);
      if (parsed && typeof parsed === 'object') {
        mcpServers.push(...parseMcpServersObject(parsed.mcpServers, candidate, detectedSecrets));
        if (parsed.env && typeof parsed.env === 'object') {
          // Scrub and report any top-level secrets in Claude settings.json `env` without importing raw secrets!
          scrubKeyValueMap(parsed.env, candidate, 'settings.env', detectedSecrets, true);
        }
      }
    }
  } else if (source === 'cursor') {
    const legacy = files.get('.cursorrules');
    if (legacy !== undefined) {
      instructions.push({
        sourcePath: '.cursorrules',
        title: 'Cursor Rules',
        content: scrubTextContent(legacy.trim(), '.cursorrules', 'instructions', detectedSecrets),
        alwaysApply: true,
      });
    }
    for (const [rel, raw] of files.entries()) {
      const m = /^\.cursor\/rules\/(.+)\.mdc$/i.exec(rel);
      if (m) {
        const { meta, body } = parseFrontmatter(raw);
        const globs = meta.globs ? meta.globs.split(',').map((g) => g.trim()).filter(Boolean) : undefined;
        instructions.push({
          sourcePath: rel,
          title: meta.description || m[1],
          content: scrubTextContent(body.trim(), rel, 'rule', detectedSecrets),
          ...(globs?.length ? { globs } : {}),
          alwaysApply: meta.alwaysapply === 'true',
        });
      }
    }
    for (const candidate of ['.cursor/mcp.json', 'mcp.json']) {
      const raw = files.get(candidate);
      if (raw === undefined) continue;
      const parsed = tryParseJson(candidate, raw);
      if (parsed && typeof parsed === 'object') {
        mcpServers.push(...parseMcpServersObject(parsed.mcpServers, candidate, detectedSecrets));
      }
    }
  } else if (source === 'codex') {
    for (const candidate of ['.codex/AGENTS.md', 'AGENTS.md']) {
      const raw = files.get(candidate);
      if (raw !== undefined) {
        instructions.push({
          sourcePath: candidate,
          title: 'Codex Instructions',
          content: scrubTextContent(raw.trim(), candidate, 'instructions', detectedSecrets),
          alwaysApply: true,
        });
      }
    }
    for (const candidate of ['.codex/config.toml', 'config.toml']) {
      const raw = files.get(candidate);
      if (raw === undefined) continue;
      const parsed = parseCodexConfigToml(raw, candidate, detectedSecrets);
      mcpServers.push(...parsed.mcpServers);
      warnings.push(...parsed.warnings);
    }
  } else if (source === 'openclaw') {
    const memoryFiles: Array<{ names: string[]; kind: ImportedMemory['kind'] }> = [
      { names: ['.openclaw/SOUL.md', 'SOUL.md'], kind: 'soul' },
      { names: ['.openclaw/MEMORY.md', 'MEMORY.md'], kind: 'memory' },
      { names: ['.openclaw/USER.md', 'USER.md'], kind: 'user' },
    ];
    for (const spec of memoryFiles) {
      for (const candidate of spec.names) {
        const raw = files.get(candidate);
        if (raw !== undefined) {
          memories.push({
            sourcePath: candidate,
            kind: spec.kind,
            content: scrubTextContent(raw.trim(), candidate, `openclaw.${spec.kind}`, detectedSecrets),
          });
        }
      }
    }
    for (const [rel, raw] of files.entries()) {
      const m = /^(?:\.openclaw\/)?skills\/([^/]+)\/SKILL\.md$/i.exec(rel);
      if (m) addSkill(rel, m[1], raw);
    }
    for (const candidate of ['.openclaw/openclaw.json', 'openclaw.json']) {
      const raw = files.get(candidate);
      if (raw === undefined) continue;
      const parsed = tryParseJson(candidate, raw);
      if (parsed && typeof parsed === 'object') {
        mcpServers.push(...parseMcpServersObject(parsed.mcpServers, candidate, detectedSecrets));
      }
    }
  }

  const detected = instructions.length > 0 || memories.length > 0 || skills.length > 0 || mcpServers.length > 0;
  return {
    source,
    dryRun: true,
    detected,
    instructions,
    memories,
    skills,
    mcpServers,
    detectedSecrets,
    warnings,
    summary: {
      instructions: instructions.length,
      memories: memories.length,
      skills: skills.length,
      mcpServers: mcpServers.length,
      secretsScrubbed: detectedSecrets.length,
    },
  };
}

async function readIfFile(rootDir: string, rel: string, out: Record<string, string>): Promise<void> {
  const full = path.join(rootDir, rel);
  try {
    const st = await fs.stat(full);
    if (st.isFile() && st.size <= MAX_READ_BYTES) {
      out[normRel(rel)] = await fs.readFile(full, 'utf8');
    }
  } catch { /* absent */ }
}

async function readSkillsDir(rootDir: string, relSkillsDir: string, out: Record<string, string>): Promise<void> {
  const fullDir = path.join(rootDir, relSkillsDir);
  try {
    const entries = await fs.readdir(fullDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      await readIfFile(rootDir, path.posix.join(relSkillsDir, ent.name, 'SKILL.md'), out);
    }
  } catch { /* absent */ }
}

/**
 * Dry-run preview of an agent configuration directory on disk (`claude-code`,
 * `cursor`, `codex`, or `openclaw`). Read-only: never writes files or imports
 * raw secrets.
 */
export async function previewAgentImport(source: AgentImportSource, rootDir: string): Promise<AgentImportPreview> {
  const root = path.resolve(rootDir);
  const files: Record<string, string> = {};

  if (source === 'claude-code') {
    await Promise.all([
      readIfFile(root, '.claude/CLAUDE.md', files),
      readIfFile(root, 'CLAUDE.md', files),
      readIfFile(root, '.claude/settings.json', files),
      readIfFile(root, '.mcp.json', files),
      readSkillsDir(root, '.claude/skills', files),
      readSkillsDir(root, 'skills', files),
    ]);
  } else if (source === 'cursor') {
    await Promise.all([
      readIfFile(root, '.cursorrules', files),
      readIfFile(root, '.cursor/mcp.json', files),
      readIfFile(root, 'mcp.json', files),
    ]);
    try {
      const rulesDir = path.join(root, '.cursor', 'rules');
      const entries = await fs.readdir(rulesDir, { withFileTypes: true });
      for (const ent of entries) {
        if (ent.isFile() && ent.name.toLowerCase().endsWith('.mdc')) {
          await readIfFile(root, path.posix.join('.cursor/rules', ent.name), files);
        }
      }
    } catch { /* absent */ }
  } else if (source === 'codex') {
    await Promise.all([
      readIfFile(root, '.codex/AGENTS.md', files),
      readIfFile(root, 'AGENTS.md', files),
      readIfFile(root, '.codex/config.toml', files),
      readIfFile(root, 'config.toml', files),
    ]);
  } else if (source === 'openclaw') {
    await Promise.all([
      readIfFile(root, 'SOUL.md', files),
      readIfFile(root, 'MEMORY.md', files),
      readIfFile(root, 'USER.md', files),
      readIfFile(root, '.openclaw/SOUL.md', files),
      readIfFile(root, '.openclaw/MEMORY.md', files),
      readIfFile(root, '.openclaw/USER.md', files),
      readIfFile(root, 'openclaw.json', files),
      readIfFile(root, '.openclaw/openclaw.json', files),
      readSkillsDir(root, 'skills', files),
      readSkillsDir(root, '.openclaw/skills', files),
    ]);
  }

  return parseAgentImportBundle(source, files);
}

/** Auto-detect which external agent config ecosystems are present under `rootDir`. */
export async function detectAgentConfigs(rootDir: string): Promise<AgentImportPreview[]> {
  const previews = await Promise.all(AGENT_IMPORT_SOURCES.map((src) => previewAgentImport(src, rootDir)));
  return previews.filter((p) => p.detected);
}
