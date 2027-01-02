/**
 * Hermes-Plus (P1) — versioned portable AGENT PACKS (format v1).
 *
 * An Agent Pack is a portable, secret-free JSON document describing ONE Named
 * Agent so an owner can export it, import it on another account, or clone it:
 *
 *   {
 *     "format": "digby-agent-pack",
 *     "version": 1,
 *     "exportedAt": "2026-12-31T22:00:00.000Z",
 *     "agent":   { name, description, emoji, color, instructions, toolGroups,
 *                  approvalRules, readsUserMemory },          // model NEVER exported
 *     "skills":  [ { name, skillMd } ],                        // pinned SKILL.md definitions
 *     "customTools": [ { name, description, kind, inputSchema, readOnly,
 *                        machineWrites, http?|python?|javascript?,
 *                        credentialPlaceholders } ],          // non-secret templates only
 *     "schedules": [ { name, prompt, kind, intervalMinutes|cronExpr, timezone,
 *                      maxRuns, deltaGate } ],                // schedule templates
 *     "proactive": { sources, cadenceHours, ... } | null       // watch template (never enabled on import)
 *   }
 *
 * SECURITY MODEL (fail-closed):
 *   - The format module is a PURE LEAF (no database, no env, no I/O).
 *   - Export: every text field is secret-scanned (platform/secret-scan
 *     findSecretSpans + the shared SECRET_PATTERNS); any hit refuses the export
 *     ("no secret export"). HTTP custom tools export their non-secret request
 *     template; the encrypted auth value / secret headers become
 *     `credentialPlaceholders` (`{{credential:ENV_KEY}}`) — the value NEVER
 *     leaves the box. A base URL that redacts (it carries a token) or has
 *     userinfo refuses the export.
 *   - Import: the same secret scan runs, AND every instruction-bearing field
 *     (agent instructions, each pinned SKILL.md, each schedule prompt, each
 *     custom-tool code/body template) goes through the ENG-20 skill scanner
 *     (`scanSkill`). Anything other than `clean` refuses the import — a pack
 *     is untrusted input. Approval rules are validated with the same
 *     tighten-only validator as the API (an `allow` rule is refused).
 *   - Schedules and proactive watches are TEMPLATES: the service creates them
 *     disabled and never auto-enables a machine run from an imported pack.
 *
 * The service (`agent-pack.service.ts`) turns records → pack and pack →
 * records; this file owns the schema, validation and the scanners so both
 * directions share one contract and one test surface.
 */

import { NAMED_AGENT_COLORS, NAMED_AGENT_LIMITS } from '../named-agent-limits';
import {
  validateNamedAgentRules,
  type NamedAgentRuleInput,
} from '../named-agent-rules';
import {
  PROACTIVE_CADENCE_HOURS,
  PROACTIVE_SOURCES,
  type ProactiveCadence,
  type ProactiveSource,
} from '../proactive/proactive-limits';
import { ASSISTANT_TOOL_GROUP_IDS } from '../../assistants/assistant-tools';
import { parseSkillMd, SKILL_LIMITS, SKILL_NAME_RE } from '../../skills/skill-md';
import {
  maskSecret,
  scanSkill,
  type ScanFinding,
  type ScanResult,
} from '../../skills/skill-scan';
import { findSecretSpans } from '../../platform/secret-scan';

export const AGENT_PACK_FORMAT = 'digby-agent-pack';
export const AGENT_PACK_VERSION = 1;

export const AGENT_PACK_LIMITS = Object.freeze({
  /** Serialized pack size cap (UTF-8 bytes). */
  maxBytes: 256 * 1024,
  /** Pinned SKILL.md definitions on one agent. */
  maxSkills: 20,
  /** Custom-tool templates on one agent. */
  maxCustomTools: 10,
  /** Schedule templates on one agent (the NamedAgent active-schedule cap). */
  maxSchedules: NAMED_AGENT_LIMITS.schedulesMax,
  /** Credential placeholders on one custom-tool template. */
  maxPlaceholders: 12,
  /** Custom tool code (python/javascript) chars — matches custom-tools.service. */
  codeMaxChars: 50_000,
  /** Schedule prompt chars (the schedule bound). */
  promptMaxChars: 8_000,
  /** Pack schedule cadence floor: 15 minutes (schedule.service MIN_INTERVAL_SEC). */
  minIntervalMinutes: 15,
});

/** The ONLY credential shape a pack may carry: a vault placeholder, never a value. */
export const CREDENTIAL_PLACEHOLDER_RE = /^\{\{\s*credential:([A-Z][A-Z0-9_]{1,63})\s*\}\}$/;
const CREDENTIAL_PLACEHOLDER_ALL_RE = /\{\{\s*credential:[A-Z][A-Z0-9_]{1,63}\s*\}\}/g;

/** Build the canonical placeholder text for an env key. Pure. */
export function credentialPlaceholder(envKey: string): string {
  return `{{credential:${String(envKey).trim().toUpperCase()}}}`;
}

/** Derive a stable UPPER_SNAKE placeholder env key from a custom-tool name + target. Pure. */
export function placeholderEnvKey(toolName: string, target: string): string {
  const slug = String(toolName ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32) || 'TOOL';
  const tail = target === 'auth'
    ? 'AUTH'
    : `HEADER_${target.replace(/^header:/, '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').slice(0, 24)}`;
  const key = `${slug}_${tail}`.replace(/_+/g, '_').slice(0, 64);
  return /^[A-Z]/.test(key) ? key : `T_${key}`.slice(0, 64);
}

// ── Pack types (format v1) ───────────────────────────────────────────────────

export interface AgentPackCredentialPlaceholder {
  /** 'auth' for the primary auth header, 'header:<Name>' for a secret header. */
  target: string;
  /** The vault env key the owner fills (Account → Coding → Credentials). */
  envKey: string;
  label?: string;
}

export interface AgentPackHttp {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Non-secret base URL (the origin + static path). Token-bearing URLs refuse export. */
  baseUrl: string;
  pathTemplate: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  authHeader: string;
  authCredentialRef: { envKey: string; label?: string } | null;
  credentialPlaceholders: AgentPackCredentialPlaceholder[];
  bodyTemplate: string | null;
  responsePath: string | null;
  timeoutMs: number;
}

export interface AgentPackCustomTool {
  name: string;
  description: string;
  kind: 'http' | 'python' | 'javascript';
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  machineWrites: boolean;
  enabled?: boolean;
  http?: AgentPackHttp | null;
  python?: { code: string; timeoutSec?: number } | null;
  javascript?: { code: string; timeoutMs?: number } | null;
}

export interface AgentPackSkill {
  name: string;
  /** The complete SKILL.md (front-matter + body), the pinned definition. */
  skillMd: string;
}

export interface AgentPackDeltaGateProbe {
  url: string;
  jsonPath?: string;
  pattern?: string;
  contentHash?: boolean;
}

export interface AgentPackSchedule {
  name: string | null;
  prompt: string;
  kind: 'recurring' | 'once';
  intervalMinutes: number | null;
  cronExpr: string | null;
  timezone: string | null;
  maxRuns: number | null;
  deltaGate: { probes: AgentPackDeltaGateProbe[]; heartbeatHours?: number } | null;
}

export interface AgentPackProactive {
  sources?: Partial<Record<ProactiveSource, boolean>>;
  cadenceHours?: ProactiveCadence;
  morningPass?: boolean;
  weekdaysOnly?: boolean;
  workStartHour?: number;
  workEndHour?: number;
  quietStartHour?: number;
  quietEndHour?: number;
  autoDraftFollowUps?: boolean;
}

export interface AgentPackAgent {
  name: string;
  description: string;
  emoji: string | null;
  color: string | null;
  instructions: string;
  toolGroups: string[] | null;
  approvalRules: NamedAgentRuleInput[];
  readsUserMemory: boolean;
}

export interface AgentPackV1 {
  format: typeof AGENT_PACK_FORMAT;
  version: typeof AGENT_PACK_VERSION;
  exportedAt: string;
  generator?: { app: string; name?: string };
  agent: AgentPackAgent;
  skills: AgentPackSkill[];
  customTools: AgentPackCustomTool[];
  schedules: AgentPackSchedule[];
  proactive: AgentPackProactive | null;
}

export type AgentPackValidation =
  | { ok: true; pack: AgentPackV1 }
  | { ok: false; errors: string[] }

// ── Small pure helpers ───────────────────────────────────────────────────────

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const HEADER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const RESERVED_HEADERS = new Set([
  'host', 'content-length', 'connection', 'transfer-encoding', 'upgrade', 'te', 'trailer',
  'keep-alive', 'cookie', 'proxy-authorization', 'forwarded', 'x-forwarded-for', 'x-forwarded-host',
]);
const ENV_KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const NUL_RE = /\u0000/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function singleLine(v: unknown, max: number, label: string, errors: string[]): string {
  if (typeof v !== 'string') { errors.push(`${label} must be text.`); return ''; }
  if (NUL_RE.test(v)) { errors.push(`${label} contains a NUL character.`); return ''; }
  const s = v.replace(/\s+/g, ' ').trim();
  if (s.length > max) errors.push(`${label} is too long (max ${max} characters).`);
  return s;
}

function optionalSingleLine(v: unknown, max: number, label: string, errors: string[]): string | null {
  if (v === null || v === undefined || v === '') return null;
  return singleLine(v, max, label, errors) || null;
}

function boundedText(v: unknown, max: number, label: string, errors: string[], allowNewlines = true): string {
  if (typeof v !== 'string') { errors.push(`${label} must be text.`); return ''; }
  if (NUL_RE.test(v)) { errors.push(`${label} contains a NUL character.`); return ''; }
  if (v.length > max) errors.push(`${label} is too long (max ${max} characters).`);
  if (!allowNewlines && /[\r\n]/.test(v)) errors.push(`${label} must be a single line.`);
  return v;
}

function stringMap(v: unknown, max: number, maxEntries: number, label: string, errors: string[]): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (!isRecord(v)) { errors.push(`${label} must be an object of text values.`); return {}; }
  const entries = Object.entries(v);
  if (entries.length > maxEntries) errors.push(`${label} has too many entries (max ${maxEntries}).`);
  const out: Record<string, string> = {};
  for (const [rawK, rawV] of entries.slice(0, maxEntries)) {
    const k = String(rawK).trim();
    if (!k || k.length > 100) { errors.push(`${label} has an invalid key.`); continue; }
    if (typeof rawV !== 'string') { errors.push(`${label}["${k}"] must be text.`); continue; }
    if (rawV.length > max) { errors.push(`${label}["${k}"] is too long (max ${max} characters).`); continue; }
    if (/[\r\n]/.test(rawV)) { errors.push(`${label}["${k}"] must be a single line.`); continue; }
    out[k] = rawV;
  }
  return out;
}

function headerMap(v: unknown, label: string, errors: string[]): Record<string, string> {
  if (v === undefined || v === null) return {};
  if (!isRecord(v)) { errors.push(`${label} must be an object of header values.`); return {}; }
  const entries = Object.entries(v);
  if (entries.length > 12) errors.push(`${label} has too many headers (max 12).`);
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [rawName, rawVal] of entries.slice(0, 12)) {
    const name = String(rawName).trim();
    if (!HEADER_NAME_RE.test(name)) { errors.push(`${label} has an invalid header name "${name.slice(0, 40)}".`); continue; }
    if (RESERVED_HEADERS.has(name.toLowerCase())) { errors.push(`${label} header "${name}" is reserved.`); continue; }
    if (seen.has(name.toLowerCase())) { errors.push(`${label} lists header "${name}" twice.`); continue; }
    seen.add(name.toLowerCase());
    if (typeof rawVal !== 'string' || !rawVal.trim()) { errors.push(`${label}["${name}"] must be a non-empty string.`); continue; }
    if (rawVal.length > 4096 || /[\r\n]/.test(rawVal)) { errors.push(`${label}["${name}"] is invalid or too long.`); continue; }
    out[name] = rawVal;
  }
  return out;
}

function pendingEnvKeys(text: string): string[] {
  return [...String(text ?? '').matchAll(CREDENTIAL_PLACEHOLDER_ALL_RE)].map((m) => m[0]);
}

const INPUT_SCHEMA_MAX_DEPTH = 8;
const INPUT_SCHEMA_MAX_VALUES = 2_000;
const INPUT_SCHEMA_MAX_STRING = 4_000;

/** Deep-check an untrusted inputSchema: JSON values only, bounded depth/size. Pure. */
function validateSchemaTree(schema: Record<string, unknown>, label: string, errors: string[]): void {
  let values = 0;
  const walk = (value: unknown, depth: number): void => {
    values += 1;
    if (values > INPUT_SCHEMA_MAX_VALUES) {
      if (values === INPUT_SCHEMA_MAX_VALUES + 1) errors.push(`${label} is too large (max ${INPUT_SCHEMA_MAX_VALUES} values).`);
      return;
    }
    if (depth > INPUT_SCHEMA_MAX_DEPTH) { errors.push(`${label} is nested too deeply (max depth ${INPUT_SCHEMA_MAX_DEPTH}).`); return; }
    if (value === null || typeof value === 'boolean') return;
    if (typeof value === 'number') { if (!Number.isFinite(value)) errors.push(`${label} contains a non-finite number.`); return; }
    if (typeof value === 'string') { if (value.length > INPUT_SCHEMA_MAX_STRING) errors.push(`${label} contains a string longer than ${INPUT_SCHEMA_MAX_STRING} characters.`); return; }
    if (Array.isArray(value)) { for (const item of value) walk(item, depth + 1); return; }
    if (isRecord(value)) {
      for (const [k, v] of Object.entries(value)) {
        if (k.length > 100) { errors.push(`${label} has a key longer than 100 characters.`); continue; }
        walk(v, depth + 1);
      }
      return;
    }
    errors.push(`${label} must contain only JSON values (text, number, boolean, null, list or object).`);
  };
  walk(schema, 0);
}

/** Every string leaf of an inputSchema (secret/skill scan surface — M1). Pure. */
function* schemaTextLeaves(value: unknown, field: string, depth = 0): Generator<{ field: string; value: string }> {
  if (depth > INPUT_SCHEMA_MAX_DEPTH + 2) return;
  if (typeof value === 'string') { if (value) yield { field, value }; return; }
  if (Array.isArray(value)) { for (let i = 0; i < value.length; i++) yield* schemaTextLeaves(value[i], `${field}[${i}]`, depth + 1); return; }
  if (isRecord(value)) { for (const [k, v] of Object.entries(value)) yield* schemaTextLeaves(v, `${field}.${k}`, depth + 1); }
}

// ── Validation ───────────────────────────────────────────────────────────────

/**
 * Validate an untrusted value as an Agent Pack v1. Pure; never throws.
 * Collects human-readable errors (the API answers 400 with them).
 */
function rejectUnknownKeys(obj: Record<string, unknown>, allowed: readonly string[], label: string, errors: string[]): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) errors.push(`${label} has an unsupported field "${k.slice(0, 40)}".`);
  }
}

export function validateAgentPack(raw: unknown): AgentPackValidation {
  const errors: string[] = [];
  if (!isRecord(raw)) return { ok: false, errors: ['An agent pack must be a JSON object.'] };
  if (raw.format !== AGENT_PACK_FORMAT) {
    return { ok: false, errors: [`This is not a Digby Agent Pack (format must be "${AGENT_PACK_FORMAT}").`] };
  }
  rejectUnknownKeys(raw, ['format', 'version', 'exportedAt', 'generator', 'agent', 'skills', 'customTools', 'schedules', 'proactive'], 'The agent pack', errors);
  const version = raw.version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return { ok: false, errors: ['The agent pack has no valid version (expected 1).'] };
  }
  if (version > AGENT_PACK_VERSION) {
    return { ok: false, errors: [`This agent pack uses version ${version}; this Digby understands version ${AGENT_PACK_VERSION}.`] };
  }
  if (version !== AGENT_PACK_VERSION) {
    return { ok: false, errors: [`Unsupported agent pack version ${version}.`] };
  }

  // ── agent ──
  const a = raw.agent;
  if (!isRecord(a)) return { ok: false, errors: ['The agent pack has no "agent" object.'] };
  rejectUnknownKeys(a, ['name', 'description', 'emoji', 'color', 'instructions', 'toolGroups', 'approvalRules', 'readsUserMemory'], 'The agent object', errors);
  const name = singleLine(a.name, NAMED_AGENT_LIMITS.nameMax, 'Agent name', errors);
  if (!name) errors.push('Agent name is required.');
  const description = a.description === undefined ? '' : singleLine(a.description, NAMED_AGENT_LIMITS.descriptionMax, 'Agent description', errors);
  const instructions = a.instructions === undefined ? '' : boundedText(a.instructions, NAMED_AGENT_LIMITS.instructionsMax, 'Agent instructions', errors);
  let emoji: string | null = null;
  if (a.emoji !== null && a.emoji !== undefined && a.emoji !== '') {
    if (typeof a.emoji !== 'string') errors.push('Agent emoji must be text.');
    else if (a.emoji.length > 16) errors.push('Agent emoji is too long.');
    else emoji = a.emoji.trim() || null;
  }
  let color: string | null = null;
  if (a.color !== null && a.color !== undefined && a.color !== '') {
    if (typeof a.color !== 'string' || !(NAMED_AGENT_COLORS as readonly string[]).includes(a.color)) {
      errors.push(`Agent color must be one of: ${NAMED_AGENT_COLORS.join(', ')}.`);
    } else color = a.color;
  }
  let toolGroups: string[] | null = null;
  if (a.toolGroups !== null && a.toolGroups !== undefined) {
    if (!Array.isArray(a.toolGroups)) errors.push('Agent toolGroups must be a list or null.');
    else {
      const ids: string[] = [];
      for (const g of a.toolGroups) {
        if (typeof g !== 'string' || !(ASSISTANT_TOOL_GROUP_IDS as readonly string[]).includes(g)) {
          errors.push(`Unknown tool group "${String(g).slice(0, 40)}".`);
        } else if (!ids.includes(g)) ids.push(g);
      }
      if (a.toolGroups.length > ASSISTANT_TOOL_GROUP_IDS.length) errors.push('Agent toolGroups lists too many entries.');
      toolGroups = ids;
    }
  }
  const approvalRules: NamedAgentRuleInput[] = [];
  if (a.approvalRules !== null && a.approvalRules !== undefined) {
    if (!Array.isArray(a.approvalRules)) errors.push('Agent approvalRules must be a list.');
    else if (a.approvalRules.length > NAMED_AGENT_LIMITS.rulesMax) {
      errors.push(`An agent can have up to ${NAMED_AGENT_LIMITS.rulesMax} approval rules.`);
    } else {
      let n = 0;
      for (const r of a.approvalRules) {
        if (!isRecord(r)) { errors.push('Each approval rule must be an object.'); continue; }
        const v = validateNamedAgentRules([{
          id: typeof r.id === 'string' ? r.id : undefined,
          scope: r.scope as any,
          match: String(r.match ?? ''),
          decision: String(r.decision ?? ''),
          note: r.note == null ? null : String(r.note),
        }], () => `pack${++n}`);
        if (!v.ok) errors.push(`Approval rule: ${v.error}.`);
        else approvalRules.push(...v.rules.map((rule) => ({ id: rule.id, scope: rule.scope, match: rule.match, decision: rule.decision, note: rule.note })));
      }
    }
  }
  if (a.readsUserMemory !== undefined && typeof a.readsUserMemory !== 'boolean') {
    errors.push('Agent readsUserMemory must be true or false.');
  }

  // ── skills ──
  const skills: AgentPackSkill[] = [];
  const skillNames = new Set<string>();
  if (raw.skills !== undefined && raw.skills !== null) {
    if (!Array.isArray(raw.skills)) errors.push('"skills" must be a list.');
    else if (raw.skills.length > AGENT_PACK_LIMITS.maxSkills) errors.push(`An agent pack can carry up to ${AGENT_PACK_LIMITS.maxSkills} pinned skills.`);
    else {
      for (const s of raw.skills) {
        if (!isRecord(s)) { errors.push('Each pinned skill must be an object.'); continue; }
        rejectUnknownKeys(s, ['name', 'skillMd'], 'Each pinned skill', errors);
        const sName = typeof s.name === 'string' ? s.name.trim() : '';
        if (!SKILL_NAME_RE.test(sName)) { errors.push(`Pinned skill name "${sName.slice(0, 40)}" is invalid.`); continue; }
        if (skillNames.has(sName)) { errors.push(`Pinned skill "${sName}" is listed twice.`); continue; }
        if (typeof s.skillMd !== 'string') { errors.push(`Pinned skill "${sName}" needs its skillMd definition.`); continue; }
        if (Buffer.byteLength(s.skillMd, 'utf8') > SKILL_LIMITS.fileMaxBytes) {
          errors.push(`Pinned skill "${sName}" is too large (max 64 KB).`);
          continue;
        }
        const parsed = parseSkillMd(s.skillMd, { fallbackName: sName });
        if (!parsed.ok) { errors.push(`Pinned skill "${sName}": ${parsed.error}.`); continue; }
        if (parsed.skill.name !== sName) { errors.push(`Pinned skill "${sName}" front-matter name is "${parsed.skill.name}".`); continue; }
        // OSS adaptation: this tree has no HSP-2 requirements parser — requirement-shaped
        // front-matter keys surface in ignoredKeys and are refused here.
        if (parsed.skill.ignoredKeys.some((k) => /^(?:requires|fallback_for)_/.test(k))) {
          errors.push(`Pinned skill "${sName}" declares capability requirements; pinned skills must be plain SKILL.md definitions.`);
          continue;
        }
        skillNames.add(sName);
        skills.push({ name: sName, skillMd: s.skillMd });
      }
    }
  }

  // ── customTools ──
  const customTools: AgentPackCustomTool[] = [];
  const toolNames = new Set<string>();
  if (raw.customTools !== undefined && raw.customTools !== null) {
    if (!Array.isArray(raw.customTools)) errors.push('"customTools" must be a list.');
    else if (raw.customTools.length > AGENT_PACK_LIMITS.maxCustomTools) errors.push(`An agent pack can carry up to ${AGENT_PACK_LIMITS.maxCustomTools} custom-tool templates.`);
    else {
      for (const t of raw.customTools) {
        if (!isRecord(t)) { errors.push('Each custom-tool template must be an object.'); continue; }
        rejectUnknownKeys(t, ['name', 'description', 'kind', 'inputSchema', 'readOnly', 'machineWrites', 'enabled', 'http', 'python', 'javascript'], 'Each custom-tool template', errors);
        const tName = singleLine(t.name, 60, 'Custom tool name', errors);
        if (!tName) errors.push('Each custom-tool template needs a name.');
        if (toolNames.has(tName.toLowerCase())) { errors.push(`Custom tool "${tName}" is listed twice.`); continue; }
        const tDesc = t.description === undefined ? '' : singleLine(t.description, 800, `Custom tool "${tName}" description`, errors);
        if (!tDesc) errors.push(`Custom tool "${tName}" needs a short description.`);
        const kind = t.kind;
        if (kind !== 'http' && kind !== 'python' && kind !== 'javascript') {
          errors.push(`Custom tool "${tName}" kind must be http, python or javascript.`);
          continue;
        }
        let inputSchema: Record<string, unknown> = { type: 'object', properties: {} };
        if (t.inputSchema !== undefined && t.inputSchema !== null) {
          if (!isRecord(t.inputSchema)) errors.push(`Custom tool "${tName}" inputSchema must be a JSON object.`);
          else {
            validateSchemaTree(t.inputSchema, `Custom tool "${tName}" inputSchema`, errors);
            inputSchema = t.inputSchema;
          }
        }
        const readOnly = t.readOnly === true;
        const machineWrites = t.machineWrites === true;
        const enabled = t.enabled === undefined ? undefined : t.enabled === true;
        const out: AgentPackCustomTool = { name: tName, description: tDesc, kind, inputSchema, readOnly, machineWrites, ...(enabled !== undefined ? { enabled } : {}) };
        if (kind === 'http') {
          const h = t.http;
          if (!isRecord(h)) { errors.push(`HTTP custom tool "${tName}" needs an "http" template.`); continue; }
          if ('authValue' in h || 'secretHeaders' in h) {
            errors.push(`Custom tool "${tName}" HTTP template must not carry secret fields (authValue / secretHeaders) — use credentialPlaceholders instead.`);
          }
          rejectUnknownKeys(h, ['method', 'baseUrl', 'pathTemplate', 'query', 'headers', 'authHeader', 'authCredentialRef', 'credentialPlaceholders', 'bodyTemplate', 'responsePath', 'timeoutMs'], `Custom tool "${tName}" HTTP template`, errors);
          const method = String(h.method ?? 'GET').toUpperCase();
          if (!(HTTP_METHODS as readonly string[]).includes(method)) errors.push(`Custom tool "${tName}" method must be one of ${HTTP_METHODS.join(', ')}.`);
          const baseUrl = typeof h.baseUrl === 'string' ? h.baseUrl.trim() : '';
          let url: URL | null = null;
          try { url = new URL(baseUrl); } catch { /* invalid */ }
          if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) errors.push(`Custom tool "${tName}" baseUrl must be an http(s) URL.`);
          else if (url.username || url.password) errors.push(`Custom tool "${tName}" baseUrl must not carry credentials.`);
          if (/\{\{|\}\}/.test(baseUrl)) errors.push(`Custom tool "${tName}" baseUrl must not contain {{placeholders}}.`);
          const pathTemplate = typeof h.pathTemplate === 'string' ? h.pathTemplate.trim() : '';
          if (pathTemplate && (!pathTemplate.startsWith('/') || /^\/\//.test(pathTemplate) || /[\r\n]/.test(pathTemplate))) {
            errors.push(`Custom tool "${tName}" pathTemplate must start with "/" and stay on one line.`);
          } else if (pathTemplate.length > 512) errors.push(`Custom tool "${tName}" pathTemplate is too long.`);
          const query = stringMap(h.query, 4096, 25, `Custom tool "${tName}" query`, errors);
          const headers = headerMap(h.headers, `Custom tool "${tName}" headers`, errors);
          if (Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) {
            errors.push(`Custom tool "${tName}" headers must not include Authorization — use authHeader + authCredentialRef instead.`);
          }
          let authHeader = '';
          if (h.authHeader !== undefined && h.authHeader !== null && h.authHeader !== '') {
            authHeader = String(h.authHeader).trim();
            if (!HEADER_NAME_RE.test(authHeader) || RESERVED_HEADERS.has(authHeader.toLowerCase())) errors.push(`Custom tool "${tName}" authHeader is invalid.`);
          }
          let authCredentialRef: { envKey: string; label?: string } | null = null;
          if (isRecord(h.authCredentialRef) && h.authCredentialRef.envKey !== undefined) {
            const envKey = String(h.authCredentialRef.envKey ?? '').trim().toUpperCase();
            if (!ENV_KEY_RE.test(envKey)) errors.push(`Custom tool "${tName}" authCredentialRef envKey is invalid.`);
            else authCredentialRef = {
              envKey,
              ...(typeof h.authCredentialRef.label === 'string' && h.authCredentialRef.label.trim() ? { label: h.authCredentialRef.label.trim().slice(0, 60) } : {}),
            };
          }
          const credentialPlaceholders: AgentPackCredentialPlaceholder[] = [];
          if (h.credentialPlaceholders !== undefined && h.credentialPlaceholders !== null) {
            if (!Array.isArray(h.credentialPlaceholders)) errors.push(`Custom tool "${tName}" credentialPlaceholders must be a list.`);
            else if (h.credentialPlaceholders.length > AGENT_PACK_LIMITS.maxPlaceholders) errors.push(`Custom tool "${tName}" has too many credential placeholders.`);
            else {
              for (const p of h.credentialPlaceholders) {
                if (!isRecord(p)) { errors.push(`Custom tool "${tName}" placeholder must be an object.`); continue; }
                rejectUnknownKeys(p, ['target', 'envKey', 'label'], `Custom tool "${tName}" placeholder`, errors);
                const target = String(p.target ?? '').trim();
                const envKey = String(p.envKey ?? '').trim().toUpperCase();
                const targetOk = target === 'auth' || (/^header:[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(target));
                if (!targetOk) errors.push(`Custom tool "${tName}" placeholder target must be "auth" or "header:<Name>".`);
                if (!ENV_KEY_RE.test(envKey)) errors.push(`Custom tool "${tName}" placeholder envKey is invalid.`);
                if (targetOk && ENV_KEY_RE.test(envKey)) {
                  credentialPlaceholders.push({
                    target,
                    envKey,
                    ...(typeof p.label === 'string' && p.label.trim() ? { label: p.label.trim().slice(0, 60) } : {}),
                  });
                }
              }
            }
          }
          // B1: an authCredentialRef must be declared as an "auth" credential
          // placeholder for the same envKey — an imported pack cannot name an
          // existing vault key without also surfacing it as a placeholder.
          if (authCredentialRef) {
            const refEnvKey = authCredentialRef.envKey;
            if (!credentialPlaceholders.some((p) => p.target === 'auth' && p.envKey === refEnvKey)) {
              errors.push(`Custom tool "${tName}" authCredentialRef must also appear in credentialPlaceholders with target "auth" and the same envKey.`);
            }
          }
          let bodyTemplate: string | null = null;
          if (h.bodyTemplate !== null && h.bodyTemplate !== undefined && h.bodyTemplate !== '') {
            if (typeof h.bodyTemplate !== 'string') errors.push(`Custom tool "${tName}" bodyTemplate must be text.`);
            else if (h.bodyTemplate.length > 16_000) errors.push(`Custom tool "${tName}" bodyTemplate is too long.`);
            else bodyTemplate = h.bodyTemplate;
          }
          let responsePath: string | null = null;
          if (h.responsePath !== null && h.responsePath !== undefined && h.responsePath !== '') {
            if (typeof h.responsePath !== 'string' || h.responsePath.length > 200) errors.push(`Custom tool "${tName}" responsePath is invalid.`);
            else responsePath = h.responsePath.trim();
          }
          const timeoutRaw = Number(h.timeoutMs ?? 30_000);
          const timeoutMs = Number.isFinite(timeoutRaw) ? Math.max(1_000, Math.min(60_000, Math.floor(timeoutRaw))) : 30_000;
          out.http = {
            method: method as AgentPackHttp['method'],
            baseUrl: baseUrl.replace(/\/+$/, ''),
            pathTemplate,
            query,
            headers,
            authHeader,
            authCredentialRef,
            credentialPlaceholders,
            bodyTemplate,
            responsePath,
            timeoutMs,
          };
        } else if (kind === 'python') {
          const p = t.python;
          if (!isRecord(p) || typeof p.code !== 'string' || !p.code.trim()) { errors.push(`Python custom tool "${tName}" needs "python.code".`); continue; }
          if (p.code.length > AGENT_PACK_LIMITS.codeMaxChars) { errors.push(`Python custom tool "${tName}" code is too long.`); continue; }
          const secRaw = Number(p.timeoutSec ?? 30);
          out.python = { code: p.code, timeoutSec: Number.isFinite(secRaw) ? Math.max(1, Math.min(300, Math.floor(secRaw))) : 30 };
        } else {
          const j = t.javascript;
          if (!isRecord(j) || typeof j.code !== 'string' || !j.code.trim()) { errors.push(`JavaScript custom tool "${tName}" needs "javascript.code".`); continue; }
          if (j.code.length > AGENT_PACK_LIMITS.codeMaxChars) { errors.push(`JavaScript custom tool "${tName}" code is too long.`); continue; }
          const msRaw = Number(j.timeoutMs ?? 3_000);
          out.javascript = { code: j.code, timeoutMs: Number.isFinite(msRaw) ? Math.max(100, Math.min(30_000, Math.floor(msRaw))) : 3_000 };
        }
        toolNames.add(tName.toLowerCase());
        customTools.push(out);
      }
    }
  }

  // ── schedules ──
  const schedules: AgentPackSchedule[] = [];
  if (raw.schedules !== undefined && raw.schedules !== null) {
    if (!Array.isArray(raw.schedules)) errors.push('"schedules" must be a list.');
    else if (raw.schedules.length > AGENT_PACK_LIMITS.maxSchedules) errors.push(`An agent pack can carry up to ${AGENT_PACK_LIMITS.maxSchedules} schedule templates.`);
    else {
      let i = 0;
      for (const s of raw.schedules) {
        i += 1;
        if (!isRecord(s)) { errors.push(`Schedule template #${i} must be an object.`); continue; }
        rejectUnknownKeys(s, ['name', 'prompt', 'kind', 'intervalMinutes', 'cronExpr', 'timezone', 'maxRuns', 'deltaGate'], `Schedule template #${i}`, errors);
        const prompt = boundedText(s.prompt, AGENT_PACK_LIMITS.promptMaxChars, `Schedule template #${i} prompt`, errors);
        if (!prompt.trim()) errors.push(`Schedule template #${i} needs a prompt.`);
        const kind = s.kind === 'once' ? 'once' : s.kind === 'recurring' ? 'recurring' : null;
        if (!kind) { errors.push(`Schedule template #${i} kind must be recurring or once.`); continue; }
        let intervalMinutes: number | null = null;
        if (s.intervalMinutes !== null && s.intervalMinutes !== undefined) {
          const n = Number(s.intervalMinutes);
          if (!Number.isFinite(n) || n < AGENT_PACK_LIMITS.minIntervalMinutes) errors.push(`Schedule template #${i} intervalMinutes must be at least ${AGENT_PACK_LIMITS.minIntervalMinutes}.`);
          else intervalMinutes = Math.floor(n);
        }
        let cronExpr: string | null = null;
        if (s.cronExpr !== null && s.cronExpr !== undefined && s.cronExpr !== '') {
          if (typeof s.cronExpr !== 'string' || s.cronExpr.length > 120 || /[\r\n]/.test(s.cronExpr)) errors.push(`Schedule template #${i} cronExpr is invalid.`);
          else cronExpr = s.cronExpr.trim();
        }
        if (intervalMinutes === null && !cronExpr) {
          errors.push(`Schedule template #${i} needs intervalMinutes or cronExpr.`);
        }
        if (intervalMinutes !== null && cronExpr) errors.push(`Schedule template #${i} sets both intervalMinutes and cronExpr; choose one.`);
        let timezone: string | null = null;
        if (s.timezone !== null && s.timezone !== undefined && s.timezone !== '') {
          if (typeof s.timezone !== 'string' || s.timezone.length > 64) errors.push(`Schedule template #${i} timezone is invalid.`);
          else timezone = s.timezone.trim();
        }
        let maxRuns: number | null = null;
        if (s.maxRuns !== null && s.maxRuns !== undefined) {
          const n = Number(s.maxRuns);
          if (!Number.isInteger(n) || n < 1 || n > 10_000) errors.push(`Schedule template #${i} maxRuns must be a positive integer.`);
          else maxRuns = n;
        }
        let deltaGate: AgentPackSchedule['deltaGate'] = null;
        if (s.deltaGate !== null && s.deltaGate !== undefined) {
          const dg = s.deltaGate;
          if (isRecord(dg)) rejectUnknownKeys(dg, ['probes', 'heartbeatHours'], `Schedule template #${i} deltaGate`, errors);
          if (!isRecord(dg) || !Array.isArray(dg.probes) || dg.probes.length < 1 || dg.probes.length > 4) {
            errors.push(`Schedule template #${i} deltaGate needs 1–4 probes.`);
          } else if (kind !== 'recurring') {
            errors.push(`Schedule template #${i} deltaGate is only allowed on recurring schedules.`);
          } else {
            const probes: AgentPackDeltaGateProbe[] = [];
            for (const p of dg.probes) {
              if (!isRecord(p) || typeof p.url !== 'string') { errors.push(`Schedule template #${i} deltaGate probe needs a url.`); continue; }
              rejectUnknownKeys(p, ['url', 'headers', 'jsonPath', 'pattern', 'contentHash'], `Schedule template #${i} deltaGate probe`, errors);
              if (!/^https:\/\//i.test(p.url)) { errors.push(`Schedule template #${i} deltaGate probe url must be https.`); continue; }
              if (isRecord(p.headers) && Object.keys(p.headers).length) {
                errors.push(`Schedule template #${i} deltaGate probe headers are not exported — remove secret headers from the watch before exporting.`);
                continue;
              }
              const probe: AgentPackDeltaGateProbe = { url: p.url };
              if (typeof p.jsonPath === 'string' && p.jsonPath.trim()) probe.jsonPath = p.jsonPath.trim();
              if (typeof p.pattern === 'string' && p.pattern.trim()) probe.pattern = p.pattern;
              if (p.contentHash === true) probe.contentHash = true;
              const selectors = (probe.jsonPath ? 1 : 0) + (probe.pattern ? 1 : 0) + (probe.contentHash ? 1 : 0);
              if (selectors > 1) errors.push(`Schedule template #${i} deltaGate probe sets more than one selector.`);
              probes.push(probe);
            }
            const hb = dg.heartbeatHours === undefined ? undefined : Number(dg.heartbeatHours);
            if (hb !== undefined && (!Number.isFinite(hb) || hb < 1 || hb > 168)) errors.push(`Schedule template #${i} deltaGate heartbeatHours must be 1–168.`);
            deltaGate = { probes, ...(hb !== undefined ? { heartbeatHours: Math.max(1, Math.min(168, Math.floor(hb))) } : {}) };
          }
        }
        schedules.push({
          name: optionalSingleLine(s.name, 120, `Schedule template #${i} name`, errors),
          prompt: prompt.trim(),
          kind,
          intervalMinutes,
          cronExpr,
          timezone,
          maxRuns,
          deltaGate,
        });
      }
    }
  }

  // ── proactive ──
  let proactive: AgentPackProactive | null = null;
  if (raw.proactive !== undefined && raw.proactive !== null) {
    const p = raw.proactive;
    if (!isRecord(p)) errors.push('"proactive" must be an object or null.');
    else {
      rejectUnknownKeys(p, ['sources', 'cadenceHours', 'morningPass', 'weekdaysOnly', 'workStartHour', 'workEndHour', 'quietStartHour', 'quietEndHour', 'autoDraftFollowUps'], 'proactive', errors);
      const out: AgentPackProactive = {};
      if (p.sources !== undefined && p.sources !== null) {
        if (!isRecord(p.sources)) errors.push('proactive.sources must be an object.');
        else {
          const sources: Partial<Record<ProactiveSource, boolean>> = {};
          for (const [k, v] of Object.entries(p.sources)) {
            if (!(PROACTIVE_SOURCES as readonly string[]).includes(k)) { errors.push(`Unknown proactive source "${k.slice(0, 30)}".`); continue; }
            if (typeof v !== 'boolean') { errors.push(`proactive.sources.${k} must be true or false.`); continue; }
            sources[k as ProactiveSource] = v;
          }
          out.sources = sources;
        }
      }
      if (p.cadenceHours !== undefined && p.cadenceHours !== null) {
        const n = Number(p.cadenceHours);
        if (!(PROACTIVE_CADENCE_HOURS as readonly number[]).includes(n)) errors.push(`proactive.cadenceHours must be one of ${PROACTIVE_CADENCE_HOURS.join(', ')}.`);
        else out.cadenceHours = n as ProactiveCadence;
      }
      for (const key of ['morningPass', 'weekdaysOnly', 'autoDraftFollowUps'] as const) {
        if (p[key] !== undefined) {
          if (typeof p[key] !== 'boolean') errors.push(`proactive.${key} must be true or false.`);
          else out[key] = p[key] as boolean;
        }
      }
      if (p.workStartHour !== undefined) {
        const n = Number(p.workStartHour);
        if (!Number.isInteger(n) || n < 0 || n > 23) errors.push('proactive.workStartHour must be 0–23.');
        else out.workStartHour = n;
      }
      if (p.workEndHour !== undefined) {
        const n = Number(p.workEndHour);
        if (!Number.isInteger(n) || n < 1 || n > 24) errors.push('proactive.workEndHour must be 1–24.');
        else out.workEndHour = n;
      }
      if (p.quietStartHour !== undefined) {
        const n = Number(p.quietStartHour);
        if (!Number.isInteger(n) || n < 0 || n > 23) errors.push('proactive.quietStartHour must be 0–23.');
        else out.quietStartHour = n;
      }
      if (p.quietEndHour !== undefined) {
        const n = Number(p.quietEndHour);
        if (!Number.isInteger(n) || n < 0 || n > 23) errors.push('proactive.quietEndHour must be 0–23.');
        else out.quietEndHour = n;
      }
      proactive = out;
    }
  }

  const exportedAt = typeof raw.exportedAt === 'string' && raw.exportedAt ? raw.exportedAt : new Date(0).toISOString();
  const generator = isRecord(raw.generator) && typeof raw.generator.app === 'string'
    ? { app: raw.generator.app, ...(typeof raw.generator.name === 'string' ? { name: raw.generator.name } : {}) }
    : undefined;

  if (errors.length) return { ok: false, errors: [...new Set(errors)].slice(0, 25) };

  return {
    ok: true,
    pack: {
      format: AGENT_PACK_FORMAT,
      version: AGENT_PACK_VERSION,
      exportedAt,
      ...(generator ? { generator } : {}),
      agent: {
        name,
        description,
        emoji,
        color,
        instructions,
        toolGroups,
        approvalRules,
        readsUserMemory: a.readsUserMemory === true,
      },
      skills,
      customTools,
      schedules,
      proactive,
    },
  };
}

// ── Secret scanning (fail-closed both ways) ──────────────────────────────────

export interface AgentPackScanFinding {
  /** Where in the pack (e.g. "agent.instructions", "skills[0].skillMd"). */
  field: string;
  rule: string;
  severity: 'block' | 'warn';
  message: string;
}

export interface AgentPackScanReport {
  /** True when nothing was found across secrets + instruction scans. */
  clean: boolean;
  /** Hard secret hits (always a refusal). */
  secrets: AgentPackScanFinding[];
  /** ENG-20 scanner findings (block or warn). */
  findings: AgentPackScanFinding[];
}

/** Every text-bearing string a pack carries, with its field path. Pure. */
function* packTextFields(pack: AgentPackV1): Generator<{ field: string; value: string }> {
  yield { field: 'agent.name', value: pack.agent.name };
  yield { field: 'agent.description', value: pack.agent.description };
  yield { field: 'agent.instructions', value: pack.agent.instructions };
  for (const r of pack.agent.approvalRules) {
    yield { field: 'agent.approvalRules.match', value: String(r.match ?? '') };
    if (r.note) yield { field: 'agent.approvalRules.note', value: String(r.note) };
  }
  for (let i = 0; i < pack.skills.length; i++) {
    yield { field: `skills[${i}].skillMd`, value: pack.skills[i].skillMd };
  }
  for (let i = 0; i < pack.customTools.length; i++) {
    const t = pack.customTools[i];
    yield { field: `customTools[${i}].name`, value: t.name };
    yield { field: `customTools[${i}].description`, value: t.description };
    for (const leaf of schemaTextLeaves(t.inputSchema, `customTools[${i}].inputSchema`)) yield leaf;
    if (t.http) {
      yield { field: `customTools[${i}].http.baseUrl`, value: t.http.baseUrl };
      yield { field: `customTools[${i}].http.pathTemplate`, value: t.http.pathTemplate };
      for (const [k, v] of Object.entries(t.http.query)) yield { field: `customTools[${i}].http.query.${k}`, value: v };
      for (const [k, v] of Object.entries(t.http.headers)) yield { field: `customTools[${i}].http.headers.${k}`, value: v };
      if (t.http.bodyTemplate) yield { field: `customTools[${i}].http.bodyTemplate`, value: t.http.bodyTemplate };
      if (t.http.responsePath) yield { field: `customTools[${i}].http.responsePath`, value: t.http.responsePath };
    }
    if (t.python) yield { field: `customTools[${i}].python.code`, value: t.python.code };
    if (t.javascript) yield { field: `customTools[${i}].javascript.code`, value: t.javascript.code };
  }
  for (let i = 0; i < pack.schedules.length; i++) {
    const s = pack.schedules[i];
    if (s.name) yield { field: `schedules[${i}].name`, value: s.name };
    yield { field: `schedules[${i}].prompt`, value: s.prompt };
    if (s.deltaGate) {
      for (const p of s.deltaGate.probes) {
        yield { field: `schedules[${i}].deltaGate.url`, value: p.url };
        if (p.pattern) yield { field: `schedules[${i}].deltaGate.pattern`, value: p.pattern };
      }
    }
  }
}

function scanFindingsFor(field: string, result: ScanResult, categoryFilter?: (f: ScanFinding) => boolean): AgentPackScanFinding[] {
  return result.findings
    .filter((f) => (categoryFilter ? categoryFilter(f) : true))
    .map((f) => ({
      field,
      rule: f.rule,
      severity: f.severity,
      message: `${f.message} (${field}:${f.line})`,
    }));
}

/**
 * Scan a validated pack for secrets and for instruction-level abuse
 * (injection / exfiltration / safety bypass / hidden unicode / remote code).
 * Pure. `secrets` are always hard; `findings` are the ENG-20 verdict items.
 */
export function scanAgentPack(pack: AgentPackV1): AgentPackScanReport {
  const secrets: AgentPackScanFinding[] = [];
  const findings: AgentPackScanFinding[] = [];

  for (const { field, value } of packTextFields(pack)) {
    if (!value) continue;
    const scrubbed = value.replace(CREDENTIAL_PLACEHOLDER_ALL_RE, '');
    const spans = findSecretSpans(scrubbed);
    // The placeholder scrub above could hide a secret-shaped env key inside
    // `{{credential:AKIA…}}` — scan the env key text itself too.
    for (const m of value.matchAll(CREDENTIAL_PLACEHOLDER_ALL_RE)) {
      const envKey = m[0].replace(/^\{\{\s*credential:/, '').replace(/\s*\}\}$/, '');
      spans.push(...findSecretSpans(envKey));
    }
    for (const span of spans) {
      secrets.push({
        field,
        rule: `secret.${span.name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`,
        severity: 'block',
        message: `A ${span.name} value was found in ${field} (${maskSecret(span.value)}).`,
      });
    }
  }

  // Instruction-bearing artifacts through the shared ENG-20 scanner.
  const scanArtifact = (field: string, name: string, description: string, body: string) => {
    const result = scanSkill({ name, description, body });
    for (const f of scanFindingsFor(field, result)) findings.push(f);
  };
  scanArtifact('agent.instructions', pack.agent.name || 'agent', pack.agent.description || 'agent', pack.agent.instructions);
  for (let i = 0; i < pack.skills.length; i++) {
    const s = pack.skills[i];
    const parsed = parseSkillMd(s.skillMd, { fallbackName: s.name });
    if (parsed.ok) scanArtifact(`skills[${i}].skillMd`, parsed.skill.name, parsed.skill.description, parsed.skill.body);
    else findings.push({ field: `skills[${i}].skillMd`, rule: 'skill_md.parse', severity: 'block', message: parsed.error });
  }
  for (let i = 0; i < pack.customTools.length; i++) {
    const t = pack.customTools[i];
    const schemaText = [...schemaTextLeaves(t.inputSchema, '')].map((s) => s.value).join('\n');
    const body = [t.http?.bodyTemplate ?? '', t.python?.code ?? '', t.javascript?.code ?? '', schemaText].filter(Boolean).join('\n');
    if (body) scanArtifact(`customTools[${i}]`, t.name, t.description, body);
  }
  for (let i = 0; i < pack.schedules.length; i++) {
    const s = pack.schedules[i];
    scanArtifact(`schedules[${i}].prompt`, s.name || 'schedule', 'scheduled prompt', s.prompt);
  }

  // Deduplicate findings by field+rule+severity (a line repeated across artifacts).
  const dedupe = (list: AgentPackScanFinding[]) => {
    const seen = new Set<string>();
    return list.filter((f) => {
      const key = `${f.field}|${f.rule}|${f.severity}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const dedupedSecrets = dedupe(secrets);
  const dedupedFindings = dedupe(findings).filter((f) => !dedupedSecrets.some((s) => s.field === f.field && s.rule.startsWith('secret.')));
  return {
    clean: dedupedSecrets.length === 0 && dedupedFindings.length === 0,
    secrets: dedupedSecrets,
    findings: dedupedFindings,
  };
}

/**
 * EXPORT gate: refuse when ANY secret-shaped value (or a secret-bearing base
 * URL / placeholder-free credential) is present. Non-secret scan warnings do
 * not block an owner exporting their own agent (they are reported).
 */
export function exportScanRefusal(pack: AgentPackV1, report: AgentPackScanReport = scanAgentPack(pack)): string[] {
  const errors: string[] = [];
  for (const s of report.secrets) errors.push(`The agent pack contains a secret and cannot leave Digby: ${s.message}`);
  for (let i = 0; i < pack.customTools.length; i++) {
    const h = pack.customTools[i].http;
    if (h?.baseUrl) {
      // A URL whose redacted form differs carries a token in its path/query.
      const segs = new URL(h.baseUrl).pathname.split('/').map((seg) => {
        if (!seg) return seg;
        const tokenLike = seg.length >= 16 && /[a-z]/i.test(seg) && /\d/.test(seg);
        const longOpaque = seg.length >= 24 && /^[A-Za-z0-9_\-.~%+=]+$/.test(seg) && !/^[a-z]+(?:-[a-z]+)*$/.test(seg);
        return tokenLike || longOpaque ? '••••' : seg;
      });
      const params = [...new URL(h.baseUrl).searchParams.keys()];
      if (params.length || segs.some((s) => s === '••••')) {
        errors.push(`Custom tool "${pack.customTools[i].name}" has a base URL that looks like it carries a token. Remove the token from the URL and use a credential placeholder before exporting.`);
      }
    }
  }
  return errors;
}

/**
 * IMPORT gate: fail-closed. Anything not clean (a secret, a block OR a warn
 * finding from the ENG-20 scanner) refuses the import.
 */
export function importScanRefusal(report: AgentPackScanReport): string[] {
  const errors: string[] = [];
  for (const s of report.secrets) errors.push(`Refused: the agent pack contains a secret — ${s.field} (${s.rule}).`);
  for (const f of report.findings) {
    errors.push(`Refused: ${f.field} failed the safety scan (${f.rule}, ${f.severity}): ${f.message}`);
  }
  return errors;
}

/** Serialize a pack deterministically (stable key order) for download. */
export function serializeAgentPack(pack: AgentPackV1): string {
  return `${JSON.stringify(pack, null, 2)}\n`;
}

/** Byte size of a serialized pack (UTF-8). */
export function agentPackSize(json: string): number {
  return Buffer.byteLength(json, 'utf8');
}
