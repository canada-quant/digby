/**
 * Hermes-Plus (P1) — Agent Packs, pinned skills and the curated template
 * gallery for the mobile app. Mirrors the web client's named-agents routes
 * (backend/src/modules/digby/named-agents/agent-pack/agent-pack.controller.ts):
 *
 *   GET    /templates                    → { templates, categories }
 *   POST   /templates/:templateId/use    → { agent, template, imported } (201)
 *   POST   /import                       → { agent, imported, warnings } (201; { pack })
 *   GET    /:id/pack                     → raw Agent Pack v1 JSON (no envelope)
 *   POST   /:id/clone                    → { agent, imported, warnings } (201)
 *   GET    /:id/skills                   → { skills, limit }
 *   POST   /:id/skills                   → { skill, scan } (201)
 *   PATCH  /:id/skills/:name             → { skill, scan }
 *   DELETE /:id/skills/:name             → { removed: true, name }
 *
 * `@digby/api` is shared with the web client and is not ours to edit here, so
 * this module rides the same DigbyApiClient (Bearer + refresh loop) and keeps
 * the pack types local.
 */

import type { ApiEnvelope, DigbyApiClient } from '@digby/api';

const BASE = '/api/digby/named-agents';
const enc = encodeURIComponent;

export interface AgentTemplateSummary {
  id: string;
  name: string;
  emoji: string;
  color: string;
  category: string;
  description: string;
  instructions: string;
  pinnedLibrarySkills: string[];
  schedule: { name: string; prompt: string; intervalMinutes: number } | null;
  proactive: Record<string, unknown> | null;
}

export interface AgentTemplateGallery {
  templates: AgentTemplateSummary[];
  categories: string[];
}

export interface AgentPackCredentialPlaceholder {
  target: string;
  envKey: string;
  label?: string;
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

export interface AgentPackAgent {
  id: string;
  name: string;
  emoji: string | null;
  description?: string;
  homeChatId?: string | null;
}

export interface AgentPackImportResult {
  agent: AgentPackAgent;
  imported: AgentPackImportSummary;
  warnings: string[];
}

export interface AgentTemplateUseResult {
  agent: AgentPackAgent;
  template: AgentTemplateSummary;
  imported: AgentPackImportSummary;
}

export interface AgentPackExport {
  /** The parsed pack (format v1). */
  pack: Record<string, unknown>;
  /** Pretty-printed JSON text, ready for Share / saving. */
  text: string;
  filename: string;
}

export interface AgentSkillDto {
  id: string;
  agentId: string;
  name: string;
  description: string;
  body: string;
  skillMd: string;
  createdAt: string;
  updatedAt: string;
}

export interface AgentSkillScan {
  verdict: string;
  warnings: number;
  blocks: number;
  summary: string;
}

export interface AgentSkillResult {
  skill: AgentSkillDto;
  scan: AgentSkillScan;
}

export type AgentSkillPinInput =
  | { librarySkill: string }
  | { skillMd: string }
  | { name: string; description: string; body: string };

/** `<slug>.agent-pack.json` for an agent name (the pack's download filename). */
export function agentPackFilename(name?: string | null): string {
  const slug = String(name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'agent';
  return `${slug}.agent-pack.json`;
}

/**
 * The server's own refusal sentence out of an ApiError (its message is the raw
 * response body — JSON like `{"error":"…"}`), else the fallback.
 */
export function agentPackErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) {
    try {
      const body = JSON.parse(err.message) as { error?: unknown; message?: unknown };
      if (typeof body?.error === 'string' && body.error.trim()) return body.error;
      if (typeof body?.message === 'string' && body.message.trim()) return body.message;
    } catch {
      /* not JSON — fall through to the fallback */
    }
  }
  return fallback;
}

/** i18n keys for one line of the import/clone summary (agents namespace). */
export type PackSummaryLineKey =
  | 'packSummarySkills'
  | 'packSummaryTools'
  | 'packSummarySkipped'
  | 'packSummaryPendingCredentials'
  | 'packSummaryToolsSkipped'
  | 'packSummarySchedules'
  | 'packSummaryScheduleWarning'
  | 'packSummaryProactive'
  | 'packSummaryProactiveNote'
  | 'packSummaryWarnings'
  | 'packSummaryPaused';

export interface PackSummaryLine {
  key: PackSummaryLineKey;
  params?: Record<string, string>;
}

/** Turn an import summary + warnings into displayable lines (data only, no copy). */
export function packSummaryLines(imported: AgentPackImportSummary, warnings: string[] = []): PackSummaryLine[] {
  const lines: PackSummaryLine[] = [];
  if (imported.skills.length) lines.push({ key: 'packSummarySkills', params: { skills: imported.skills.join(', ') } });
  if (imported.skillsSkipped.length) {
    lines.push({ key: 'packSummarySkipped', params: { items: imported.skillsSkipped.map((s) => `${s.name} (${s.reason})`).join('; ') } });
  }
  if (imported.customTools.length) lines.push({ key: 'packSummaryTools', params: { tools: imported.customTools.join(', ') } });
  if (imported.customToolsPendingCredentials.length) {
    lines.push({
      key: 'packSummaryPendingCredentials',
      params: {
        items: imported.customToolsPendingCredentials
          .map((c) => `${c.name} (${c.placeholders.map((p) => p.envKey).join(', ')})`)
          .join('; '),
      },
    });
  }
  if (imported.customToolsSkipped.length) {
    lines.push({ key: 'packSummaryToolsSkipped', params: { items: imported.customToolsSkipped.map((c) => `${c.name} (${c.reason})`).join('; ') } });
  }
  const scheduleNames = imported.schedules.map((s) => s.name).filter((n): n is string => Boolean(n));
  if (scheduleNames.length) lines.push({ key: 'packSummarySchedules', params: { names: scheduleNames.join(', ') } });
  for (const s of imported.schedules) {
    if (s.warning && s.name) lines.push({ key: 'packSummaryScheduleWarning', params: { name: s.name, warning: s.warning } });
  }
  if (imported.proactive) {
    if (imported.proactive.note) lines.push({ key: 'packSummaryProactiveNote', params: { note: imported.proactive.note } });
    else if (imported.proactive.applied) lines.push({ key: 'packSummaryProactive' });
  }
  if (warnings.length) lines.push({ key: 'packSummaryWarnings', params: { items: warnings.join('; ') } });
  if (imported.schedules.length > 0 || imported.proactive?.applied) lines.push({ key: 'packSummaryPaused' });
  return lines;
}

export function agentPacksApi(client: DigbyApiClient) {
  const envelope = <T,>(path: string, init?: { method?: string; body?: unknown }) =>
    client.request<ApiEnvelope<T>>(path, init).then((res) => res.data);

  return {
    templates: (): Promise<AgentTemplateGallery> => envelope<AgentTemplateGallery>(`${BASE}/templates`),

    useTemplate: (templateId: string): Promise<AgentTemplateUseResult> =>
      envelope<AgentTemplateUseResult>(`${BASE}/templates/${enc(templateId)}/use`, { method: 'POST' }),

    importPack: (pack: string | Record<string, unknown>): Promise<AgentPackImportResult> =>
      envelope<AgentPackImportResult>(`${BASE}/import`, { method: 'POST', body: { pack } }),

    clone: (id: string): Promise<AgentPackImportResult> =>
      envelope<AgentPackImportResult>(`${BASE}/${enc(id)}/clone`, { method: 'POST' }),

    /** GET /pack — the endpoint answers the raw pack JSON (NO envelope). */
    exportPack: async (id: string, fallbackName?: string | null): Promise<AgentPackExport> => {
      const pack = await client.request<Record<string, unknown>>(`${BASE}/${enc(id)}/pack`);
      const name = typeof pack?.agent === 'object' && pack.agent !== null && typeof (pack.agent as { name?: unknown }).name === 'string'
        ? (pack.agent as { name: string }).name
        : fallbackName;
      return { pack, text: JSON.stringify(pack, null, 2), filename: agentPackFilename(name) };
    },

    skills: (id: string): Promise<{ skills: AgentSkillDto[]; limit: number }> =>
      envelope<{ skills: AgentSkillDto[]; limit: number }>(`${BASE}/${enc(id)}/skills`),

    pinSkill: (id: string, input: AgentSkillPinInput): Promise<AgentSkillResult> =>
      envelope<AgentSkillResult>(`${BASE}/${enc(id)}/skills`, { method: 'POST', body: input }),

    updateSkill: (id: string, name: string, patch: { description?: string; body?: string }): Promise<AgentSkillResult> =>
      envelope<AgentSkillResult>(`${BASE}/${enc(id)}/skills/${enc(name)}`, { method: 'PATCH', body: patch }),

    unpinSkill: (id: string, name: string): Promise<{ removed: true; name: string }> =>
      envelope<{ removed: true; name: string }>(`${BASE}/${enc(id)}/skills/${enc(name)}`, { method: 'DELETE' }),
  };
}

export type AgentPacksApi = ReturnType<typeof agentPacksApi>;
