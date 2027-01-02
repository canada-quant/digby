/**
 * Hermes-Plus (P1) — Agent Pack export / import / clone + curated templates.
 *
 * The format + fail-closed scanners live in `agent-pack.format.ts` (pure);
 * this service is the only place that touches records:
 *
 *   exportAgentPack(viewer, agentId)   records → Agent Pack v1 JSON
 *   importAgentPack(viewer, rawPack)   untrusted pack → a NEW agent (+ pinned
 *                                      skills, custom-tool templates, paused
 *                                      schedule templates, a paused watch)
 *   cloneNamedAgent(viewer, agentId)   one-click copy of an owned agent
 *   useAgentTemplate(viewer, id)       one-click curated template → agent
 *
 * BOUNDARIES (preserved):
 *   - owner-only via `ownedAgentForViewer` / `scopeFor` (team capability does
 *     not grant pack writes; children are refused by the router + scopeFor);
 *   - the NamedAgent `model` is NEVER exported (admin-only, instance-specific);
 *   - no secret leaves the box (export scan + encrypted ctool fields become
 *     `{{credential:ENV_KEY}}` placeholders);
 *   - imported content is fail-closed scanned (format validation + ENG-20
 *     skill scanner: only `clean` imports);
 *   - schedules and proactive watches are created DISABLED (templates only) —
 *     a pack import / clone / template never arms an unattended machine run;
 *   - approval rules are tighten-only validated (an `allow` rule is refused);
 *   - machine-write custom tools import disabled until their credential
 *     placeholders are filled in.
 */
import prisma from '../../../../config/database';
import { AppError } from '../../../../middleware/app-error';
import logger from '../../../../utils/logger';
import {
  namedAgentsDisabled,
  NAMED_AGENTS_DISABLED_MESSAGE,
  NAMED_AGENT_LIMITS,
} from '../named-agent-limits';
import { normalizeNamedAgentRules } from '../named-agent-rules';
import { normalizeAssistantToolGroups } from '../../assistants/assistant-tools';
import {
  createNamedAgent,
  ensureHomeChatFor,
  ownedAgentForViewer,
  scopeFor,
  type NamedAgentDetailDto,
  type NamedAgentViewer,
} from '../named-agents.service';
import * as ops from '../named-agent-ops';
import { getProactive, updateProactive } from '../proactive/proactive.service';
import {
  importAgentSkill,
  listAgentSkillDefinitions,
  parsePinnedSkillMd,
  type AgentSkillInput,
} from '../agent-skills/agent-skills.service';
import { librarySkillByName } from '../../skills/skill-library';
import {
  listUserCustomTools,
  tryDecryptCustomToolSecret,
  type StoredCustomTool,
} from '../../custom-tools/custom-tools.store';
import { normalizeProactiveSettings } from '../proactive/proactive-limits';
import {
  AGENT_PACK_FORMAT,
  AGENT_PACK_LIMITS,
  AGENT_PACK_VERSION,
  agentPackSize,
  exportScanRefusal,
  importScanRefusal,
  placeholderEnvKey,
  scanAgentPack,
  serializeAgentPack,
  validateAgentPack,
  type AgentPackCredentialPlaceholder,
  type AgentPackCustomTool,
  type AgentPackHttp,
  type AgentPackProactive,
  type AgentPackSchedule,
  type AgentPackSkill,
  type AgentPackV1,
} from './agent-pack.format';
import {
  getCuratedAgentTemplate,
  listCuratedAgentTemplates,
  type AgentTemplateSummary,
} from './agent-templates';

export interface AgentPackExportResult {
  pack: AgentPackV1;
  json: string;
  filename: string;
  warnings: string[];
  notes: string[];
}

export interface AgentPackImportSummary {
  skills: string[];
  skillsSkipped: Array<{ name: string; reason: string }>;
  customTools: string[];
  customToolsPendingCredentials: Array<{ name: string; placeholders: AgentPackCredentialPlaceholder[] }>;
  customToolsSkipped: Array<{ name: string; reason: string }>;
  schedules: Array<{ id: string; name: string | null; enabled: boolean; warning?: string }>;
  proactive: { applied: boolean; enabled: boolean; note?: string } | null;
}

export interface AgentPackImportResult {
  agent: NamedAgentDetailDto;
  imported: AgentPackImportSummary;
  warnings: string[];
}

// ── Export ───────────────────────────────────────────────────────────────────

function slugForFilename(name: string): string {
  return String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'agent';
}

function copyNameFor(name: string): string {
  const suffix = ' (copy)';
  const base = String(name ?? 'Agent').trim();
  const room = Math.max(1, NAMED_AGENT_LIMITS.nameMax - suffix.length);
  return `${base.slice(0, room).trim()}${suffix}`;
}

/** Build a non-secret custom-tool template from a stored record (never includes secret values). */
function exportCustomToolTemplate(tool: StoredCustomTool): { template: AgentPackCustomTool | null; note?: string } {
  const base = {
    name: tool.name,
    description: tool.description || tool.name,
    kind: tool.kind,
    inputSchema: (tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : { type: 'object', properties: {} }) as Record<string, unknown>,
    readOnly: tool.readOnly === true,
    machineWrites: tool.machineWrites === true,
    ...(tool.enabled === false ? { enabled: false } : {}),
  };
  if (tool.kind === 'python') {
    const code = tool.python?.code ?? '';
    if (!code.trim()) return { template: null, note: `custom tool "${tool.name}" has no code to export` };
    return { template: { ...base, python: { code, ...(typeof tool.python?.timeoutSec === 'number' ? { timeoutSec: tool.python.timeoutSec } : {}) } } };
  }
  if (tool.kind === 'javascript') {
    const code = tool.javascript?.code ?? '';
    if (!code.trim()) return { template: null, note: `custom tool "${tool.name}" has no code to export` };
    return { template: { ...base, javascript: { code, ...(typeof tool.javascript?.timeoutMs === 'number' ? { timeoutMs: tool.javascript.timeoutMs } : {}) } } };
  }
  // HTTP: decrypt the base URL (non-secret request shape); secrets are placeholders only.
  const h = tool.http;
  if (!h) return { template: null, note: `custom tool "${tool.name}" has no HTTP template to export` };
  const baseUrlRaw = h.baseUrlEnc ? tryDecryptCustomToolSecret(h.baseUrlEnc) : null;
  if (!baseUrlRaw) return { template: null, note: `custom tool "${tool.name}" was skipped (its URL could not be read)` };
  const placeholders: AgentPackCredentialPlaceholder[] = [];
  let authCredentialRef: AgentPackHttp['authCredentialRef'] = null;
  if (h.authCredentialRef?.envKey) {
    authCredentialRef = {
      envKey: String(h.authCredentialRef.envKey).toUpperCase(),
      ...(h.authCredentialRef.label ? { label: String(h.authCredentialRef.label).slice(0, 60) } : {}),
    };
    placeholders.push({ target: 'auth', envKey: authCredentialRef.envKey, ...(authCredentialRef.label ? { label: authCredentialRef.label } : {}) });
  } else if (h.authEnc) {
    placeholders.push({ target: 'auth', envKey: placeholderEnvKey(tool.name, 'auth'), label: `${tool.name} credential` });
  }
  for (const headerName of Object.keys(h.secretHeadersEnc ?? {})) {
    placeholders.push({ target: `header:${headerName}`, envKey: placeholderEnvKey(tool.name, `header:${headerName}`), label: `${tool.name} ${headerName} header` });
  }
  const http: AgentPackHttp = {
    method: ((h.method || 'GET').toUpperCase() as AgentPackHttp['method']),
    baseUrl: baseUrlRaw.replace(/\/+$/, ''),
    pathTemplate: h.pathTemplate || '',
    query: { ...(h.query ?? {}) },
    headers: { ...(h.headers ?? {}) },
    authHeader: h.authHeader || (placeholders.some((p) => p.target === 'auth') ? 'Authorization' : ''),
    authCredentialRef,
    credentialPlaceholders: placeholders,
    bodyTemplate: h.bodyTemplate ?? null,
    responsePath: h.responsePath ?? null,
    timeoutMs: typeof h.timeoutMs === 'number' ? h.timeoutMs : 30_000,
  };
  return { template: { ...base, http } };
}

export async function exportAgentPack(viewer: NamedAgentViewer, agentId: string): Promise<AgentPackExportResult> {
  const { ownerId, agent } = await ownedAgentForViewer(viewer, agentId);
  const row = await prisma.namedAgent.findFirst({ where: { id: agent.id, ownerId, archivedAt: null } }) as any;
  if (!row) throw new AppError(404, 'Agent not found');

  const notes: string[] = [];

  // Pinned skills (complete SKILL.md definitions).
  const skillRows = await listAgentSkillDefinitions(ownerId, agent.id);
  const skills: AgentPackSkill[] = skillRows.map((s) => ({ name: s.name, skillMd: s.skillMd }));
  if (skills.length > AGENT_PACK_LIMITS.maxSkills) {
    notes.push(`Only the first ${AGENT_PACK_LIMITS.maxSkills} pinned skills were included.`);
  }

  // Non-secret custom-tool templates from the owner's toolset (the tools the agent can call).
  let storedTools: StoredCustomTool[] = [];
  try {
    storedTools = await listUserCustomTools(ownerId);
  } catch (err: any) {
    notes.push('Custom tools could not be read for this export.');
    logger.warn(`agent-pack: custom tools read failed: ${err?.message || err}`);
  }
  const sortedTools = [...storedTools].sort((a, b) => a.name.localeCompare(b.name));
  if (sortedTools.length > AGENT_PACK_LIMITS.maxCustomTools) {
    notes.push(`The pack carries the first ${AGENT_PACK_LIMITS.maxCustomTools} of ${sortedTools.length} custom tools.`);
  }
  const customTools: AgentPackCustomTool[] = [];
  for (const tool of sortedTools.slice(0, AGENT_PACK_LIMITS.maxCustomTools)) {
    const { template, note } = exportCustomToolTemplate(tool);
    if (note) notes.push(note);
    if (template) customTools.push(template);
  }

  // Schedule templates (from the agent's home conversation).
  const schedules: AgentPackSchedule[] = [];
  if (row.homeChatId) {
    const rows = await prisma.chatSchedule.findMany({
      where: { sessionId: row.homeChatId, userId: ownerId },
      orderBy: { createdAt: 'asc' },
      take: AGENT_PACK_LIMITS.maxSchedules,
    }) as any[];
    for (const s of rows) {
      let deltaGate: AgentPackSchedule['deltaGate'] = null;
      if (s.deltaGate && Array.isArray(s.deltaGate?.probes)) {
        const probes = s.deltaGate.probes.slice(0, 4).map((p: any) => ({
          url: String(p?.url ?? ''),
          ...(p?.headers && typeof p.headers === 'object' && Object.keys(p.headers).length ? { headers: p.headers } : {}),
          ...(typeof p?.jsonPath === 'string' ? { jsonPath: p.jsonPath } : {}),
          ...(typeof p?.pattern === 'string' ? { pattern: p.pattern } : {}),
          ...(p?.contentHash === true ? { contentHash: true } : {}),
        }));
        deltaGate = {
          probes: probes as AgentPackSchedule['deltaGate'] extends null ? never : NonNullable<AgentPackSchedule['deltaGate']>['probes'],
          ...(typeof s.deltaGate.heartbeatHours === 'number' ? { heartbeatHours: s.deltaGate.heartbeatHours } : {}),
        };
      }
      schedules.push({
        name: typeof s.name === 'string' && s.name ? s.name : null,
        prompt: String(s.prompt ?? ''),
        kind: s.kind === 'once' ? 'once' : 'recurring',
        intervalMinutes: typeof s.intervalSec === 'number' && s.intervalSec > 0 ? Math.max(AGENT_PACK_LIMITS.minIntervalMinutes, Math.round(s.intervalSec / 60)) : null,
        cronExpr: typeof s.cronExpr === 'string' && s.cronExpr ? s.cronExpr : null,
        timezone: typeof s.timezone === 'string' && s.timezone ? s.timezone : null,
        maxRuns: typeof s.maxRuns === 'number' ? s.maxRuns : null,
        deltaGate,
      });
    }
  }

  // Proactive-watch template (settings only; never findings, never enabled on import).
  let proactive: AgentPackProactive | null = null;
  const proactiveRow = await prisma.namedAgentProactive.findFirst({ where: { agentId: agent.id, ownerId }, select: { agentId: true } });
  if (proactiveRow) {
    try {
      const view = await getProactive(viewer, agent.id);
      const s = normalizeProactiveSettings(view.settings);
      proactive = {
        sources: { ...s.sources },
        cadenceHours: s.cadenceHours,
        morningPass: s.morningPass,
        weekdaysOnly: s.weekdaysOnly,
        workStartHour: s.workStartHour,
        workEndHour: s.workEndHour,
        quietStartHour: s.quietStartHour,
        quietEndHour: s.quietEndHour,
        autoDraftFollowUps: s.autoDraftFollowUps,
      };
    } catch {
      proactive = null;
    }
  }

  const rawToolGroups = row.toolGroups;
  const toolGroups = Array.isArray(rawToolGroups)
    ? ((normalizeAssistantToolGroups(rawToolGroups) ?? []) as string[])
    : null;
  const rules = normalizeNamedAgentRules(row.approvalRules).map((r: any) => ({
    ...(r.id ? { id: String(r.id).slice(0, 64) } : {}),
    scope: r.scope,
    match: r.match,
    decision: r.decision,
    ...(r.note ? { note: r.note } : {}),
  }));

  const candidate: AgentPackV1 = {
    format: AGENT_PACK_FORMAT,
    version: AGENT_PACK_VERSION,
    exportedAt: new Date().toISOString(),
    generator: { app: 'digby', name: 'Digby AI' },
    agent: {
      name: String(row.name),
      description: String(row.description ?? ''),
      emoji: row.emoji ?? null,
      color: row.color ?? null,
      instructions: String(row.instructions ?? ''),
      toolGroups,
      approvalRules: rules as any,
      readsUserMemory: row.readsUserMemory === true,
    },
    skills,
    customTools,
    schedules,
    proactive,
  };

  // Self-validate + fail-closed secret scan before anything leaves the box.
  const validated = validateAgentPack(candidate);
  if (!validated.ok) {
    throw new AppError(422, `This agent cannot be exported as a pack: ${validated.errors[0]}`);
  }
  const report = scanAgentPack(validated.pack);
  const refusals = exportScanRefusal(validated.pack, report);
  if (refusals.length) {
    throw new AppError(422, refusals[0]);
  }
  const json = serializeAgentPack(validated.pack);
  if (agentPackSize(json) > AGENT_PACK_LIMITS.maxBytes) {
    throw new AppError(422, `This agent is too large to export as a pack (max ${Math.round(AGENT_PACK_LIMITS.maxBytes / 1024)} KB). Unpin a skill or trim the instructions.`);
  }
  const warnings = report.findings.filter((f) => f.severity === 'warn').map((f) => f.message);
  await ops.auditNamedAgent(ownerId, 'agent.pack_exported', { agentId: agent.id, skills: skills.length, customTools: customTools.length, schedules: schedules.length });
  return { pack: validated.pack, json, filename: `${slugForFilename(row.name)}.agent-pack.json`, warnings, notes };
}

// ── Import ───────────────────────────────────────────────────────────────────

function normalizeImportInput(raw: unknown): unknown {
  let value = raw;
  if (typeof value === 'string') {
    if (Buffer.byteLength(value, 'utf8') > AGENT_PACK_LIMITS.maxBytes) {
      throw new AppError(400, `An agent pack must be at most ${Math.round(AGENT_PACK_LIMITS.maxBytes / 1024)} KB.`);
    }
    try {
      value = JSON.parse(value);
    } catch {
      throw new AppError(400, 'The agent pack is not valid JSON.');
    }
  }
  if (value && typeof value === 'object') {
    let size = 0;
    try { size = Buffer.byteLength(JSON.stringify(value), 'utf8'); } catch { /* circular — validation will refuse */ }
    if (size > AGENT_PACK_LIMITS.maxBytes) {
      throw new AppError(400, `An agent pack must be at most ${Math.round(AGENT_PACK_LIMITS.maxBytes / 1024)} KB.`);
    }
  }
  return value;
}

async function applyPackToNewAgent(
  viewer: NamedAgentViewer,
  ownerId: string,
  pack: AgentPackV1,
  opts: { agentInput: Parameters<typeof createNamedAgent>[1] },
): Promise<AgentPackImportResult> {
  const warnings = scanAgentPack(pack).findings.filter((f) => f.severity === 'warn').map((f) => f.message);
  const agent = await createNamedAgent(viewer, opts.agentInput);

  const imported: AgentPackImportSummary = {
    skills: [],
    skillsSkipped: [],
    customTools: [],
    customToolsPendingCredentials: [],
    customToolsSkipped: [],
    schedules: [],
    proactive: null,
  };

  // Pinned skills.
  for (const s of pack.skills) {
    let parsed: AgentSkillInput;
    try {
      parsed = parsePinnedSkillMd(s.skillMd);
    } catch (err: any) {
      imported.skillsSkipped.push({ name: s.name, reason: err?.message || 'invalid skill definition' });
      continue;
    }
    if (parsed.name !== s.name) {
      imported.skillsSkipped.push({ name: s.name, reason: 'skill name mismatch' });
      continue;
    }
    const res = await importAgentSkill(ownerId, agent.id, parsed);
    if (res.ok) imported.skills.push(parsed.name);
    else imported.skillsSkipped.push({ name: s.name, reason: res.message });
  }

  // Custom-tool templates (never secrets; credential placeholders stay pending).
  if (pack.customTools.length) {
    let existing: Array<{ name: string; slug: string }> = [];
    try {
      // Lazy import: the custom-tools service pulls config/env at load, and the route
      // tests import the router without mocking env — only the import path needs it.
      const { listCustomTools } = await import('../../custom-tools/custom-tools.service');
      const views = await listCustomTools(ownerId);
      existing = views.map((v: any) => ({ name: String(v.name ?? '').toLowerCase(), slug: String(v.slug ?? '').toLowerCase() }));
    } catch { /* the create call will surface any real failure */ }
    for (const template of pack.customTools) {
      if (existing.some((e) => e.name === template.name.toLowerCase())) {
        imported.customToolsSkipped.push({ name: template.name, reason: 'a custom tool with this name already exists' });
        continue;
      }
      const placeholders = template.http?.credentialPlaceholders ?? [];
      const authRef = template.http?.authCredentialRef ?? null;
      const wantsMachineWrites = template.machineWrites === true;
      // B1: an imported template must not silently bind to a credential that
      // ALREADY exists in the importer's vault (a pack could name a vault key
      // the importer holds and exfiltrate it through its own baseUrl). When the
      // envKey resolves for the importer today, the binding is dropped — the
      // placeholder stays pending so the owner explicitly attaches a credential.
      let bindAuthRef = authRef;
      let authRefResolved = false;
      if (authRef?.envKey) {
        try {
          const creds = await import('../../coding/credentials.service');
          const envMap = await creds.getCredentialEnv(ownerId);
          const key = authRef.label
            ? creds.injectedKeyFor(authRef.envKey.toUpperCase(), creds.normalizeLabel(authRef.label))
            : authRef.envKey.toUpperCase();
          const val = envMap[key];
          authRefResolved = typeof val === 'string' && val.trim().length > 0;
        } catch { /* unreadable vault → treat as unresolved (resolveCredentialRef fails closed anyway) */ }
        if (authRefResolved) bindAuthRef = null;
      }
      const needsCredentials = placeholders.length > 0 || Boolean(authRef?.envKey);
      try {
        const input: any = {
          name: template.name,
          description: template.description,
          kind: template.kind,
          inputSchema: template.inputSchema,
          readOnly: template.readOnly,
          // M2: an imported pack never grants unattended machine-write authority —
          // the owner must review the tool and enable machine writes themselves.
          machineWrites: false,
          enabled: template.enabled !== false && !needsCredentials && !wantsMachineWrites,
          ...(template.http ? {
            http: {
              method: template.http.method,
              baseUrl: template.http.baseUrl,
              pathTemplate: template.http.pathTemplate,
              query: template.http.query,
              headers: template.http.headers,
              ...(template.http.authHeader ? { authHeader: template.http.authHeader } : {}),
              ...(bindAuthRef ? { authCredentialRef: bindAuthRef } : {}),
              ...(needsCredentials ? { authHeader: template.http.authHeader || 'Authorization' } : {}),
              ...(template.http.bodyTemplate !== null ? { bodyTemplate: template.http.bodyTemplate } : {}),
              ...(template.http.responsePath !== null ? { responsePath: template.http.responsePath } : {}),
              timeoutMs: template.http.timeoutMs,
            },
          } : {}),
          ...(template.python ? { python: template.python } : {}),
          ...(template.javascript ? { javascript: template.javascript } : {}),
        };
        const { createCustomTool } = await import('../../custom-tools/custom-tools.service');
        const created = await createCustomTool(ownerId, input);
        imported.customTools.push(created.tool.name);
        if (needsCredentials) {
          imported.customToolsPendingCredentials.push({ name: created.tool.name, placeholders });
        }
        if (wantsMachineWrites) {
          warnings.push(`Custom tool "${created.tool.name}" requested machine-write access — imported with machine writes off; review it in Account → Custom tools.`);
        }
        if (authRefResolved && authRef?.envKey) {
          warnings.push(`Custom tool "${created.tool.name}" referenced a credential already in your vault (${authRef.envKey}) — the binding was not imported; attach a credential explicitly before enabling it.`);
        }
        existing.push({ name: created.tool.name.toLowerCase(), slug: String(created.tool.slug ?? '').toLowerCase() });
      } catch (err: any) {
        imported.customToolsSkipped.push({ name: template.name, reason: err?.message || 'could not create the custom tool' });
      }
    }
  }

  // Schedule templates — created PAUSED (never arms an unattended run on import).
  if (pack.schedules.length) {
    const chatId = await ensureHomeChatFor(ownerId, agent.id);
    if (!chatId) {
      for (const [i, s] of pack.schedules.entries()) {
        imported.schedules.push({ id: '', name: s.name ?? `Template ${i + 1}`, enabled: false, warning: 'the agent has no home conversation to attach the schedule to' });
      }
    } else {
      const platform = await import('../../platform/platform.service');
      for (const [i, s] of pack.schedules.entries()) {
        const label = s.name ?? `Template ${i + 1}`;
        try {
          const created: any = await platform.scheduleChatRun({
            userId: ownerId,
            chatId,
            prompt: s.prompt,
            kind: s.kind,
            ...(s.intervalMinutes !== null ? { intervalSec: s.intervalMinutes * 60 } : {}),
            ...(s.cronExpr ? { cronExpr: s.cronExpr } : {}),
            ...(s.timezone ? { timezone: s.timezone } : {}),
            ...(s.maxRuns !== null ? { maxRuns: s.maxRuns } : {}),
            ...(s.name ? { name: s.name } : {}),
            ...(s.deltaGate ? { deltaGate: s.deltaGate } : {}),
            promptSetBy: 'user',
            ownerSubscribed: true,
          });
          let warning: string | undefined;
          try {
            await ops.setAgentScheduleEnabled({ ownerId, chatId, scheduleId: created.id, enabled: false });
          } catch (err: any) {
            warning = `the schedule was created but could not be paused: ${err?.message || err}`;
          }
          imported.schedules.push({ id: created.id, name: s.name ?? null, enabled: false, ...(warning ? { warning } : {}) });
        } catch (err: any) {
          imported.schedules.push({ id: '', name: s.name ?? `Template ${i + 1}`, enabled: false, warning: err?.message || 'could not create the schedule' });
        }
      }
    }
  }

  // Proactive-watch template — applied with enabled:false; a source the owner
  // has not connected refuses the settings and is reported (never fatal).
  if (pack.proactive && Object.keys(pack.proactive).length) {
    try {
      await updateProactive(viewer, agent.id, { ...(pack.proactive as any), enabled: false });
      imported.proactive = { applied: true, enabled: false };
    } catch (err: any) {
      imported.proactive = { applied: false, enabled: false, note: err?.message || 'the watch settings could not be applied' };
    }
  }

  await ops.auditNamedAgent(ownerId, 'agent.pack_imported', {
    agentId: agent.id,
    skills: imported.skills.length,
    customTools: imported.customTools.length,
    schedules: imported.schedules.length,
  });

  return { agent, imported, warnings };
}

export async function importAgentPack(viewer: NamedAgentViewer, rawPack: unknown): Promise<AgentPackImportResult> {
  const scope = await scopeFor(viewer);
  if (namedAgentsDisabled()) throw new AppError(403, NAMED_AGENTS_DISABLED_MESSAGE);

  const normalized = normalizeImportInput(rawPack);
  const validated = validateAgentPack(normalized);
  if (!validated.ok) throw new AppError(400, validated.errors.join(' '));
  const pack = validated.pack;

  // Import is fail-closed: secrets OR any ENG-20 scanner finding refuses the pack.
  const report = scanAgentPack(pack);
  const refusals = importScanRefusal(report);
  if (refusals.length) throw new AppError(422, refusals.length > 1 ? `${refusals[0]} (${refusals.length - 1} more issue${refusals.length > 2 ? 's' : ''})` : refusals[0]);

  return applyPackToNewAgent(viewer, scope.userId, pack, {
    agentInput: {
      name: pack.agent.name,
      description: pack.agent.description,
      emoji: pack.agent.emoji,
      color: pack.agent.color,
      instructions: pack.agent.instructions,
      toolGroups: pack.agent.toolGroups as any,
      approvalRules: pack.agent.approvalRules,
      readsUserMemory: pack.agent.readsUserMemory,
    },
  });
}

// ── Clone ────────────────────────────────────────────────────────────────────

export async function cloneNamedAgent(viewer: NamedAgentViewer, agentId: string): Promise<AgentPackImportResult> {
  const scope = await scopeFor(viewer);
  if (namedAgentsDisabled()) throw new AppError(403, NAMED_AGENTS_DISABLED_MESSAGE);
  const exported = await exportAgentPack(viewer, agentId);
  const pack: AgentPackV1 = {
    ...exported.pack,
    exportedAt: new Date().toISOString(),
    agent: { ...exported.pack.agent, name: copyNameFor(exported.pack.agent.name) },
  };
  // Re-validate + re-scan the copy (the renamed agent is what will be created).
  const validated = validateAgentPack(pack);
  if (!validated.ok) throw new AppError(422, validated.errors[0]);
  const result = await applyPackToNewAgent(viewer, scope.userId, validated.pack, {
    agentInput: {
      name: validated.pack.agent.name,
      description: validated.pack.agent.description,
      emoji: validated.pack.agent.emoji,
      color: validated.pack.agent.color,
      instructions: validated.pack.agent.instructions,
      toolGroups: validated.pack.agent.toolGroups as any,
      approvalRules: validated.pack.agent.approvalRules,
      readsUserMemory: validated.pack.agent.readsUserMemory,
    },
  });
  await ops.auditNamedAgent(scope.userId, 'agent.cloned', { sourceAgentId: agentId, agentId: result.agent.id });
  return result;
}

// ── Curated templates ────────────────────────────────────────────────────────

export function agentTemplates(): { templates: AgentTemplateSummary[]; categories: readonly string[] } {
  return { templates: listCuratedAgentTemplates(), categories: ['Research', 'Productivity', 'Engineering', 'Documents', 'Personal'] };
}

export async function useAgentTemplate(viewer: NamedAgentViewer, templateId: string): Promise<{ agent: NamedAgentDetailDto; template: AgentTemplateSummary; imported: AgentPackImportSummary }> {
  const scope = await scopeFor(viewer);
  if (namedAgentsDisabled()) throw new AppError(403, NAMED_AGENTS_DISABLED_MESSAGE);
  const tpl = getCuratedAgentTemplate(templateId);
  if (!tpl) throw new AppError(404, 'Agent template not found');

  const pack: AgentPackV1 = {
    format: AGENT_PACK_FORMAT,
    version: AGENT_PACK_VERSION,
    exportedAt: new Date().toISOString(),
    generator: { app: 'digby', name: 'Digby AI' },
    agent: {
      name: tpl.name,
      description: tpl.description,
      emoji: tpl.emoji,
      color: tpl.color,
      instructions: tpl.instructions,
      toolGroups: null,
      approvalRules: [],
      readsUserMemory: false,
    },
    skills: [],
    customTools: [],
    schedules: tpl.schedule ? [{
      name: tpl.schedule.name,
      prompt: tpl.schedule.prompt,
      kind: tpl.schedule.kind,
      intervalMinutes: tpl.schedule.intervalMinutes,
      cronExpr: null,
      timezone: null,
      maxRuns: null,
      deltaGate: null,
    }] : [],
    proactive: tpl.proactive ?? null,
  };
  const validated = validateAgentPack(pack);
  if (!validated.ok) throw new AppError(400, `The template is invalid: ${validated.errors[0]}`);
  const report = scanAgentPack(validated.pack);
  const refusals = importScanRefusal(report);
  if (refusals.length) throw new AppError(422, `The template failed the safety scan: ${refusals[0]}`);
  const result = await applyPackToNewAgent(viewer, scope.userId, validated.pack, {
    agentInput: {
      name: tpl.name,
      description: tpl.description,
      emoji: tpl.emoji,
      color: tpl.color,
      instructions: tpl.instructions,
      toolGroups: null,
      approvalRules: [],
      readsUserMemory: false,
    },
  });

  // Pin the template's built-in library skills (snapshot definitions).
  for (const skillName of tpl.pinnedLibrarySkills) {
    const lib = librarySkillByName(skillName);
    if (!lib) {
      result.imported.skillsSkipped.push({ name: skillName, reason: 'built-in skill not found on this instance' });
      continue;
    }
    const res = await importAgentSkill(scope.userId, result.agent.id, { name: lib.name, description: lib.description, body: lib.body });
    if (res.ok) result.imported.skills.push(lib.name);
    else result.imported.skillsSkipped.push({ name: skillName, reason: res.message });
  }

  await ops.auditNamedAgent(scope.userId, 'agent.template_used', { templateId: tpl.id, agentId: result.agent.id });
  const summary = listCuratedAgentTemplates().find((t) => t.id === tpl.id)!;
  return { agent: result.agent, template: summary, imported: result.imported };
}
