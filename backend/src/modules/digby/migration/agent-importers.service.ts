/**
 * Agent Config Importers (`.claude` / `.cursor` / `.codex` / `.openclaw` / `.hermes`) —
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
 *  - `hermes`:      `MEMORY.md`, `USER.md`, `SOUL.md`, `skills/<name>/SKILL.md` &
 *                   `skills/<category>/<name>/SKILL.md`, `config.yaml` / `config.yml`
 *                   (`mcp_servers`, `custom_instructions`), and `cron/jobs.json`
 *                   (under root or `.hermes/`)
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

export type AgentImportSource = 'claude-code' | 'cursor' | 'codex' | 'openclaw' | 'hermes';

export const AGENT_IMPORT_SOURCES: readonly AgentImportSource[] = [
  'claude-code',
  'cursor',
  'codex',
  'openclaw',
  'hermes',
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
 * Lightweight zero-dependency YAML extractor for Hermes Agent `~/.hermes/config.yaml`
 * supporting `mcp_servers:` (stdio `command`/`args`/`env` and HTTP `url`/`headers`)
 * and top-level `custom_instructions` / `system_prompt` scalars. Every secret or
 * sensitive credential key is scrubbed and itemized in `detectedSecrets`.
 */
export function parseHermesConfigYaml(
  yamlText: string,
  sourcePath: string,
  detectedSecrets: DetectedImportSecret[],
): { mcpServers: ImportedMcpServer[]; instructions: ImportedInstruction[]; warnings: string[] } {
  const warnings: string[] = [];
  const instructions: ImportedInstruction[] = [];
  const servers: Record<string, { command?: string; args?: string[]; url?: string; env: Record<string, string>; headers: Record<string, string> }> = {};

  const unquote = (s: string): string => {
    const t = s.trim();
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
      return t.slice(1, -1);
    }
    return t;
  };

  const parseFlowArray = (raw: string): string[] => {
    const inner = raw.trim().replace(/^\[/, '').replace(/\]$/, '').trim();
    if (!inner) return [];
    const items: string[] = [];
    let buf = '';
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (quote) {
        if (ch === '\\' && quote === '"' && i + 1 < inner.length) { buf += inner[++i]; continue; }
        if (ch === quote) { quote = null; continue; }
        buf += ch;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ',') {
        if (buf.trim()) items.push(buf.trim());
        buf = '';
      } else {
        buf += ch;
      }
    }
    if (buf.trim()) items.push(buf.trim());
    return items;
  };

  const lines = yamlText.split(/\r?\n/);
  let section: 'root' | 'mcp_servers' | 'block_scalar' = 'root';
  let mcpIndent = -1;
  let serverIndent = -1;
  let currentServer: string | null = null;
  let serverSub: 'root' | 'args' | 'env' | 'headers' = 'root';
  let subIndent = -1;
  let blockKey = '';
  let blockIndent = -1;
  let blockLines: string[] = [];

  const flushBlock = () => {
    if (!blockKey) return;
    const text = blockLines.join('\n').trim();
    if (text) {
      instructions.push({
        sourcePath,
        title: `Hermes ${blockKey}`,
        content: scrubTextContent(text, sourcePath, blockKey, detectedSecrets),
        alwaysApply: true,
      });
    }
    blockKey = '';
    blockIndent = -1;
    blockLines = [];
  };

  const ensureServer = (name: string) => {
    if (!servers[name]) servers[name] = { env: {}, headers: {} };
    return servers[name];
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const indent = rawLine.length - rawLine.trimStart().length;

    if (section === 'block_scalar') {
      if (!trimmed) { blockLines.push(''); continue; }
      if (indent > blockIndent) {
        blockLines.push(rawLine.slice(Math.min(indent, blockIndent + 2)));
        continue;
      }
      flushBlock();
      section = 'root';
    }

    if (!trimmed || trimmed.startsWith('#')) continue;

    if (indent === 0) {
      currentServer = null;
      serverSub = 'root';
      serverIndent = -1;
      subIndent = -1;
      const topKv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
      if (!topKv) { section = 'root'; continue; }
      const key = topKv[1];
      const val = topKv[2].replace(/\s+#.*$/, '').trim();
      if (key === 'mcp_servers' || key === 'mcpServers') {
        section = 'mcp_servers';
        mcpIndent = 0;
        continue;
      }
      if (key === 'custom_instructions' || key === 'system_prompt') {
        if (val === '|' || val === '>' || val === '|-' || val === '>-') {
          section = 'block_scalar';
          blockKey = key;
          blockIndent = 0;
          blockLines = [];
        } else if (val) {
          instructions.push({
            sourcePath,
            title: `Hermes ${key}`,
            content: scrubTextContent(unquote(val), sourcePath, key, detectedSecrets),
            alwaysApply: true,
          });
        }
        continue;
      }
      // Scrub top-level API keys / tokens if present so detectedSecrets audits them.
      if (val && SENSITIVE_KEY_RE.test(key)) {
        scrubKeyValueMap({ [key]: unquote(val) }, sourcePath, 'config', detectedSecrets, true);
      }
      section = 'root';
      continue;
    }

    if (section !== 'mcp_servers') continue;

    if (serverIndent === -1 || indent <= serverIndent) {
      const srvMatch = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:\s*$/.exec(trimmed);
      if (srvMatch && indent > mcpIndent) {
        serverIndent = indent;
        currentServer = unquote(srvMatch[1]);
        serverSub = 'root';
        subIndent = -1;
        ensureServer(currentServer);
        continue;
      }
    }

    if (!currentServer) continue;
    const srv = ensureServer(currentServer);

    if (serverSub !== 'root' && subIndent >= 0 && indent <= subIndent) {
      serverSub = 'root';
      subIndent = -1;
    }

    if (serverSub === 'args' && trimmed.startsWith('- ')) {
      srv.args = srv.args ?? [];
      srv.args.push(unquote(trimmed.slice(2).replace(/\s+#.*$/, '').trim()));
      continue;
    }

    if (serverSub === 'env' || serverSub === 'headers') {
      const kv = /^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+')\s*:\s*(.*)$/.exec(trimmed);
      if (kv) {
        const k = unquote(kv[1]);
        const v = unquote(kv[2].replace(/\s+#.*$/, '').trim());
        if (serverSub === 'env') srv.env[k] = v;
        else srv.headers[k] = v;
      }
      continue;
    }

    const prop = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
    if (!prop) continue;
    const propKey = prop[1];
    const propVal = prop[2].replace(/\s+#.*$/, '').trim();
    if (propKey === 'command' && propVal) {
      srv.command = unquote(propVal);
    } else if ((propKey === 'url' || propKey === 'serverUrl') && propVal) {
      srv.url = unquote(propVal);
    } else if (propKey === 'args') {
      if (propVal.startsWith('[')) {
        srv.args = parseFlowArray(propVal);
      } else {
        serverSub = 'args';
        subIndent = indent;
        srv.args = srv.args ?? [];
      }
    } else if (propKey === 'env') {
      serverSub = 'env';
      subIndent = indent;
    } else if (propKey === 'headers' || propKey === 'http_headers') {
      serverSub = 'headers';
      subIndent = indent;
    }
  }
  flushBlock();

  const mcpServers = parseMcpServersObject(servers, sourcePath, detectedSecrets);
  return { mcpServers, instructions, warnings };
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
  } else if (source === 'hermes') {
    const hasHermesSpecific =
      files.has('.hermes/SOUL.md') ||
      files.has('.hermes/MEMORY.md') ||
      files.has('.hermes/USER.md') ||
      files.has('MEMORY.md') ||
      files.has('USER.md') ||
      files.has('.hermes/config.yaml') ||
      files.has('.hermes/config.yml') ||
      files.has('config.yaml') ||
      files.has('config.yml') ||
      files.has('.hermes/cron/jobs.json') ||
      files.has('cron/jobs.json') ||
      [...files.keys()].some((rel) => /^(?:\.hermes\/)?skills\/.+\/SKILL\.md$/i.test(rel));

    const memoryFiles: Array<{ names: string[]; kind: ImportedMemory['kind'] }> = [
      { names: hasHermesSpecific ? ['.hermes/SOUL.md', 'SOUL.md'] : ['.hermes/SOUL.md'], kind: 'soul' },
      { names: ['.hermes/MEMORY.md', 'MEMORY.md'], kind: 'memory' },
      { names: ['.hermes/USER.md', 'USER.md'], kind: 'user' },
    ];
    for (const spec of memoryFiles) {
      for (const candidate of spec.names) {
        const raw = files.get(candidate);
        if (raw !== undefined) {
          memories.push({
            sourcePath: candidate,
            kind: spec.kind,
            content: scrubTextContent(raw.trim(), candidate, `hermes.${spec.kind}`, detectedSecrets),
          });
        }
      }
    }
    for (const [rel, raw] of files.entries()) {
      // Hermes supports flat `skills/<name>/SKILL.md` AND categorized `skills/<category>/<name>/SKILL.md`
      const nested = /^(?:\.hermes\/)?skills\/([^/]+)\/([^/]+)\/SKILL\.md$/i.exec(rel);
      if (nested) {
        addSkill(rel, nested[2], raw);
        continue;
      }
      const flat = /^(?:\.hermes\/)?skills\/([^/]+)\/SKILL\.md$/i.exec(rel);
      if (flat) addSkill(rel, flat[1], raw);
    }
    for (const candidate of ['.hermes/config.yaml', '.hermes/config.yml', 'config.yaml', 'config.yml']) {
      const raw = files.get(candidate);
      if (raw === undefined) continue;
      const parsed = parseHermesConfigYaml(raw, candidate, detectedSecrets);
      mcpServers.push(...parsed.mcpServers);
      instructions.push(...parsed.instructions);
      warnings.push(...parsed.warnings);
    }
    for (const candidate of ['.hermes/cron/jobs.json', 'cron/jobs.json']) {
      const raw = files.get(candidate);
      if (raw === undefined) continue;
      const parsed = tryParseJson(candidate, raw);
      const jobs = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.jobs) ? parsed.jobs : null;
      if (jobs && jobs.length > 0) {
        const lines = jobs.slice(0, 50).map((j: any, idx: number) => {
          const name = String(j?.name || j?.id || `job-${idx + 1}`).trim();
          const sched = String(j?.schedule || j?.cron || j?.interval || 'unspecified').trim();
          const prompt = String(j?.prompt || j?.message || '').trim().slice(0, 240);
          return `- ${name} (${sched})${prompt ? `: ${prompt}` : ''}`;
        });
        instructions.push({
          sourcePath: candidate,
          title: `Hermes Cron Jobs (${jobs.length})`,
          content: scrubTextContent(lines.join('\n'), candidate, 'hermes.cron', detectedSecrets),
          alwaysApply: false,
        });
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

async function readSkillsDir(rootDir: string, relSkillsDir: string, out: Record<string, string>, maxDepth = 1): Promise<void> {
  const fullDir = path.join(rootDir, relSkillsDir);
  try {
    const entries = await fs.readdir(fullDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      const childRel = path.posix.join(relSkillsDir, ent.name);
      await readIfFile(rootDir, path.posix.join(childRel, 'SKILL.md'), out);
      if (maxDepth > 1) {
        await readSkillsDir(rootDir, childRel, out, maxDepth - 1);
      }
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
  } else if (source === 'hermes') {
    await Promise.all([
      readIfFile(root, 'SOUL.md', files),
      readIfFile(root, 'MEMORY.md', files),
      readIfFile(root, 'USER.md', files),
      readIfFile(root, '.hermes/SOUL.md', files),
      readIfFile(root, '.hermes/MEMORY.md', files),
      readIfFile(root, '.hermes/USER.md', files),
      readIfFile(root, 'config.yaml', files),
      readIfFile(root, 'config.yml', files),
      readIfFile(root, '.hermes/config.yaml', files),
      readIfFile(root, '.hermes/config.yml', files),
      readIfFile(root, 'cron/jobs.json', files),
      readIfFile(root, '.hermes/cron/jobs.json', files),
      readSkillsDir(root, 'skills', files, 2),
      readSkillsDir(root, '.hermes/skills', files, 2),
    ]);
  }

  return parseAgentImportBundle(source, files);
}

/** Auto-detect which external agent config ecosystems are present under `rootDir`. */
export async function detectAgentConfigs(rootDir: string): Promise<AgentImportPreview[]> {
  const previews = await Promise.all(AGENT_IMPORT_SOURCES.map((src) => previewAgentImport(src, rootDir)));
  return previews.filter((p) => p.detected);
}
