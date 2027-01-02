/**
 * Hermes-Plus (P1) — HTTP handlers for Agent Packs, per-agent pinned skills
 * and the curated agent-template gallery.
 *
 * Mounted on the named-agents router (app-level auth, rejectChild per route).
 * Every handler maps a service result to the house envelope
 * `{ success: true, data }` (201 on creates; the pack download is the raw JSON
 * document with a Content-Disposition attachment so browsers/mobile save it).
 */
import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../../middleware/auth';
import type { NamedAgentViewer } from '../named-agents.service';
import {
  cloneNamedAgent,
  exportAgentPack,
  agentTemplates,
  importAgentPack,
  useAgentTemplate,
} from './agent-pack.service';
import {
  listAgentSkills,
  pinAgentSkill,
  unpinAgentSkill,
  updateAgentSkill,
} from '../agent-skills/agent-skills.service';

const viewerOf = (req: AuthRequest): NamedAgentViewer => ({
  id: req.user!.id,
  role: (req.user as any)?.role ?? null,
  email: (req.user as any)?.email ?? null,
  isChild: (req.user as any)?.isChild === true,
});

type Handler = (req: AuthRequest, res: Response) => Promise<unknown>;
const handle = (fn: Handler) => async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await fn(req, res);
  } catch (error) {
    next(error);
  }
};

const id = (req: AuthRequest) => String(req.params.id);
const skillName = (req: AuthRequest) => String(req.params.name);

/** GET /named-agents/templates — the curated reusable-agent gallery. */
export const templates = handle(async (req, res) => {
  res.json({ success: true, data: agentTemplates() });
});

/** POST /named-agents/templates/:templateId/use — 201 with the new agent. */
export const useTemplate = handle(async (req, res) => {
  res.status(201).json({ success: true, data: await useAgentTemplate(viewerOf(req), String(req.params.templateId)) });
});

/** POST /named-agents/import — 201 with the new agent + an import summary. */
export const importPack = handle(async (req, res) => {
  const body = (req.body ?? {}) as { pack?: unknown };
  res.status(201).json({ success: true, data: await importAgentPack(viewerOf(req), body.pack) });
});

/** GET /named-agents/:id/pack — download the agent as a versioned Agent Pack (JSON). */
export const exportPack = handle(async (req, res) => {
  const result = await exportAgentPack(viewerOf(req), id(req));
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${result.filename}"`);
  res.setHeader('X-Digby-Agent-Pack', `v${result.pack.version}`);
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).send(result.json);
});

/** POST /named-agents/:id/clone — 201 with the copied agent. */
export const clone = handle(async (req, res) => {
  res.status(201).json({ success: true, data: await cloneNamedAgent(viewerOf(req), id(req)) });
});

/** GET /named-agents/:id/skills — the agent's pinned SKILL.md definitions. */
export const listSkills = handle(async (req, res) => {
  res.json({ success: true, data: await listAgentSkills(viewerOf(req), id(req)) });
});

/** POST /named-agents/:id/skills — 201: pin a SKILL.md definition (or a built-in library skill by name). */
export const pinSkill = handle(async (req, res) => {
  res.status(201).json({ success: true, data: await pinAgentSkill(viewerOf(req), id(req), req.body ?? {}) });
});

/** PATCH /named-agents/:id/skills/:name — edit a pinned skill's description/body. */
export const updateSkill = handle(async (req, res) => {
  res.json({ success: true, data: await updateAgentSkill(viewerOf(req), id(req), skillName(req), req.body ?? {}) });
});

/** DELETE /named-agents/:id/skills/:name — unpin a skill from the agent. */
export const unpinSkill = handle(async (req, res) => {
  res.json({ success: true, data: await unpinAgentSkill(viewerOf(req), id(req), skillName(req)) });
});
