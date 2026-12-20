/**
 * ENG-20 — HTTP handlers for the skill registry, the suggestion review, and the
 * registry admin. Thin transport over skill-registry.service.ts and
 * skill-suggestions.service.ts.
 *
 * User routes are scoped to the caller (the services key every query on the
 * user id). Admin handlers answer 403 { error } before touching anything when
 * the caller is not an ADMIN — the plugins / worker-roles idiom. A save the
 * scan refuses answers 422 with the findings (sendScanError); every other
 * error rides next(error) to the global errorHandler.
 */

import { NextFunction, Response } from 'express';
import prisma from '../../../config/database';
import { AuthRequest } from '../../../middleware/auth';
import { sendScanError } from './skill-scan-records';
import { skillInputFromSkillMd } from './user-skills.service';
import {
  exportRegistryBundle, getRegistryAdminView, getRegistrySkillForUser, getRegistryVersionForAdmin, importRegistryBundle,
  installRegistrySkill, listRegistryForUser, previewScan, publishRegistryVersion, revokeRegistryVersion,
  uninstallRegistrySkill, updateRegistryInstall, type SkillTextInput,
} from './skill-registry.service';
import {
  acceptSuggestion, deleteSuggestion, getSuggestion, listSuggestions, rejectSuggestion, updateSuggestion,
} from './skill-suggestions.service';
import { getLibrarySkillForUser, listLibraryForUser, setLibrarySkillHidden } from './skill-library.service';

type Handler = (req: AuthRequest, res: Response) => Promise<void>;

/** Wrap a handler: scan refusals → 422, everything else → next(error). */
const handle = (fn: Handler) => async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    await fn(req, res);
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
};

/** Admin gate: 403 { error } for everyone else. */
const admin = (fn: Handler) => handle(async (req, res) => {
  if (req.user?.role !== 'ADMIN') {
    res.status(403).json({ error: 'Forbidden: admin access required' });
    return;
  }
  await fn(req, res);
});

const uid = (req: AuthRequest) => req.user!.id;
const param = (req: AuthRequest, key: string) => String(req.params[key]);

/** A publish / scan body: { name, description, body } or { content } (a SKILL.md). */
function skillText(body: Record<string, unknown>): SkillTextInput {
  if (typeof body.content === 'string') return skillInputFromSkillMd(body.content).input;
  return { name: String(body.name), description: String(body.description), body: String(body.body) };
}

// ── User: built-in skill library ────────────────────────────────────────────

export const listSkillLibrary = handle(async (req, res) => {
  res.json({ success: true, data: await listLibraryForUser(uid(req)) });
});

export const getSkillLibraryEntry = handle(async (req, res) => {
  res.json({ success: true, data: await getLibrarySkillForUser(uid(req), param(req, 'name')) });
});

export const setSkillLibraryHidden = handle(async (req, res) => {
  res.json({ success: true, data: await setLibrarySkillHidden(uid(req), param(req, 'name'), req.body?.hidden === true) });
});

// ── User: registry ──────────────────────────────────────────────────────────

export const listRegistry = handle(async (req, res) => {
  res.json({ success: true, data: await listRegistryForUser(uid(req)) });
});

export const getRegistrySkill = handle(async (req, res) => {
  res.json({ success: true, data: await getRegistrySkillForUser(uid(req), param(req, 'id')) });
});

export const installSkill = handle(async (req, res) => {
  res.status(201).json({ success: true, data: await installRegistrySkill(uid(req), param(req, 'id'), req.body?.versionId) });
});

export const updateInstall = handle(async (req, res) => {
  res.json({ success: true, data: await updateRegistryInstall(uid(req), param(req, 'id'), req.body?.versionId) });
});

export const uninstallSkill = handle(async (req, res) => {
  await uninstallRegistrySkill(uid(req), param(req, 'id'));
  res.json({ success: true, data: { uninstalled: true } });
});

// ── User: suggestions ───────────────────────────────────────────────────────

export const listSkillSuggestions = handle(async (req, res) => {
  res.json({ success: true, data: await listSuggestions(uid(req)) });
});

export const getSkillSuggestion = handle(async (req, res) => {
  res.json({ success: true, data: await getSuggestion(uid(req), param(req, 'id')) });
});

export const updateSkillSuggestion = handle(async (req, res) => {
  const { name, description, body } = req.body ?? {};
  res.json({ success: true, data: await updateSuggestion(uid(req), param(req, 'id'), { name, description, body }) });
});

export const acceptSkillSuggestion = handle(async (req, res) => {
  const { name, description, body } = req.body ?? {};
  res.json({ success: true, data: await acceptSuggestion(uid(req), param(req, 'id'), { name, description, body }) });
});

export const rejectSkillSuggestion = handle(async (req, res) => {
  res.json({ success: true, data: await rejectSuggestion(uid(req), param(req, 'id')) });
});

export const deleteSkillSuggestion = handle(async (req, res) => {
  await deleteSuggestion(uid(req), param(req, 'id'));
  res.json({ success: true, data: { deleted: true } });
});

// ── Admin ───────────────────────────────────────────────────────────────────

export const adminRegistry = admin(async (_req, res) => {
  res.json({ success: true, data: await getRegistryAdminView() });
});

export const adminScan = admin(async (req, res) => {
  res.json({ success: true, data: previewScan(skillText(req.body ?? {})) });
});

export const adminPublish = admin(async (req, res) => {
  const who = await prisma.user.findUnique({ where: { id: uid(req) }, select: { name: true, email: true } }).catch(() => null);
  const text = skillText(req.body ?? {});
  const version = await publishRegistryVersion(
    { id: uid(req), name: who?.name ?? null, email: who?.email ?? req.user?.email ?? null },
    { ...text, version: req.body?.version, override: req.body?.override ?? null },
  );
  res.status(201).json({ success: true, data: version });
});

export const adminImport = admin(async (req, res) => {
  const result = await importRegistryBundle(uid(req), req.body?.bundle, { override: req.body?.override ?? null, dryRun: req.body?.dryRun === true });
  res.status(result.dryRun || result.counts.imported === 0 ? 200 : 201).json({ success: true, data: result });
});

export const adminExport = admin(async (_req, res) => {
  const bundle = await exportRegistryBundle();
  res.setHeader('Content-Disposition', `attachment; filename="digby-skills-${new Date().toISOString().slice(0, 10)}.json"`);
  res.json(bundle);
});

export const adminVersion = admin(async (req, res) => {
  res.json({ success: true, data: await getRegistryVersionForAdmin(param(req, 'id')) });
});

export const adminRevoke = admin(async (req, res) => {
  res.json({ success: true, data: await revokeRegistryVersion(uid(req), param(req, 'id'), String(req.body?.reason ?? '')) });
});
