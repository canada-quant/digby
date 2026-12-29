/**
 * ENG-6 — user-scope skills: HTTP handlers (Account → Skills).
 *
 *   (mounted under /api/digby — api-prefixes.ts)
 *   GET    /api/digby/skills              — the caller's skills (summaries) + the cap
 *   POST   /api/digby/skills              — add a skill (name, description, body)
 *   POST   /api/digby/skills/import       — add a skill from a SKILL.md file's text
 *   GET    /api/digby/skills/roi          — per-skill ROI metrics + 90-day curator report
 *   POST   /api/digby/skills/roi/outcome  — record an explicit skill outcome
 *   POST   /api/digby/skills/learn        — /learn quick-capture candidate with ROI baseline
 *   GET    /api/digby/skills/:id          — one skill, with its body
 *   PATCH  /api/digby/skills/:id          — edit / rename (name, description, body)
 *   DELETE /api/digby/skills/:id          — delete
 *
 * Bodies are already validated and normalized by the route schemas. Errors ride
 * next(error): the global errorHandler maps AppError (404 / 409 / 400) and
 * ZodError (400). ENG-20: a save the skill scan blocks answers 422 with the
 * findings (sendScanError); a saved skill carries its scan.
 *
 * Ported from the public repo (canada-quant/digby b9dda22, PR #90 — ENG-6;
 * 3a57e9c, PR #132 — ENG-20).
 */

import { NextFunction, Response } from 'express';
import { AuthRequest } from '../../../middleware/auth';
import {
  USER_SKILL_LIMITS,
  createUserSkill,
  deleteUserSkill,
  getUserSkill,
  importUserSkill,
  listUserSkills,
  updateUserSkill,
} from './user-skills.service';
import { fetchAndVerifySkillFromUrl } from './skill-url-import';
import { previewSkillFromUrl, searchSkillHub } from './skill-hub.service';
import {
  dismissSkillOverlap,
  enrichCuratorReportWithOverlaps,
  mergeOverlappingSkills,
  setSkillPinned,
} from './skill-curator.service';
import { sendScanError } from './skill-scan-records';
import {
  applySkillCuratorAction,
  captureLearningFromChat,
  curateSkillsReport,
  recordSkillOutcome,
} from './skill-roi.service';
import { listSkillRevisions, rollbackSkillRevision } from './skill-ledger.service';
import { listUserSkillReferences } from './skill-references.service';
import { parseSkillBlueprint, renderSkillBlueprint } from './skill-blueprint';
import { buildUserSkillHygieneReport } from './skill-hygiene';
import { AppError } from '../../../middleware/app-error';

/** GET /skills — every skill of the caller (no bodies), alphabetical, plus the cap. */
export async function listSkills(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const skills = await listUserSkills(req.user!.id);
    res.json({ success: true, data: { skills, limit: USER_SKILL_LIMITS.maxPerUser } });
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
}

/** POST /skills — 201 with the saved skill. */
export async function createSkill(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { name, description, body } = req.body;
    const skill = await createUserSkill(req.user!.id, { name, description, body });
    res.status(201).json({ success: true, data: skill });
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
}

/** POST /skills/import — 201 with the saved skill and the front-matter keys Digby ignored. */
export async function importSkill(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { content, name } = req.body;
    const { skill, ignoredKeys } = await importUserSkill(req.user!.id, content, { name });
    res.status(201).json({ success: true, data: { ...skill, ignoredKeys } });
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
}

/** POST /skills/import-url — safely fetch, scan, and save a remote SKILL.md (agentskills.io / GitHub). */
export async function importSkillFromUrl(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { url, name } = req.body;
    const fetched = await fetchAndVerifySkillFromUrl(url);
    const { skill, ignoredKeys } = await importUserSkill(req.user!.id, fetched.content, { name });
    res.status(201).json({
      success: true,
      data: {
        ...skill,
        ignoredKeys,
        sourceUrl: fetched.sourceUrl,
        resolvedUrl: fetched.resolvedUrl,
      },
    });
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
}

/** GET /skills/:id — one of the caller's skills, with its body. */
export async function getSkill(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const skill = await getUserSkill(req.user!.id, String(req.params.id));
    res.json({ success: true, data: skill });
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
}

/** PATCH /skills/:id — any subset of name, description, body. */
export async function updateSkill(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { name, description, body } = req.body;
    const skill = await updateUserSkill(req.user!.id, String(req.params.id), { name, description, body });
    res.json({ success: true, data: skill });
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
}

/** DELETE /skills/:id */
export async function deleteSkill(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    await deleteUserSkill(req.user!.id, String(req.params.id));
    res.json({ success: true, data: { deleted: true } });
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
}

/** GET /skills/roi — per-skill ROI metrics and non-destructive 90-day curator report (with overlap & pin enrichment). */
export async function getSkillRoi(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const base = await curateSkillsReport(req.user!.id);
    const report = await enrichCuratorReportWithOverlaps(req.user!.id, base);
    res.json({ success: true, data: report });
  } catch (error) {
    next(error);
  }
}

/** POST /skills/roi/outcome — record an explicit skill outcome (verified_completion | owner_edit | rejection | error). */
export async function recordSkillRoiOutcome(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { skillKey, outcome, latencyMs, note } = req.body;
    const result = await recordSkillOutcome({
      userId: req.user!.id,
      skillKey,
      outcome,
      latencyMs,
      note,
    });
    res.json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
}

/** GET /skills/curator — non-destructive skill curator report (ROI retirement/edit + overlap merge proposals + pins). */
export async function getSkillCurator(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const base = await curateSkillsReport(req.user!.id);
    const report = await enrichCuratorReportWithOverlaps(req.user!.id, base);
    res.json({ success: true, data: report });
  } catch (error) {
    next(error);
  }
}

/** POST /skills/curator/merge — safely merge two overlapping user skills with SHA-256 rollback backups. */
export async function postSkillCuratorMerge(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { primaryId, secondaryId } = req.body;
    const result = await mergeOverlappingSkills(req.user!.id, primaryId, secondaryId);
    res.json({ success: true, data: result });
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
}

/** POST /skills/curator/dismiss-overlap — dismiss an overlap proposal ("Keep both") until either skill changes. */
export async function postSkillCuratorDismissOverlap(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { primaryId, secondaryId } = req.body;
    const result = await dismissSkillOverlap(req.user!.id, primaryId, secondaryId);
    res.json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
}

/** POST /skills/:id/pin — pin or unpin an owned skill to protect it from curator retirement/merge. */
export async function postSkillPin(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const result = await setSkillPinned(req.user!.id, String(req.params.id), Boolean(req.body.pinned));
    res.json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
}

/** GET /skills/hub — search curated + optional live public GitHub SKILL.md entries. */
export async function getSkillHub(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const query = typeof req.query.q === 'string' ? req.query.q : undefined;
    const category = typeof req.query.category === 'string' ? req.query.category : undefined;
    const liveRaw = typeof req.query.live === 'string' ? req.query.live.toLowerCase() : '';
    const liveGitHub = liveRaw === '1' || liveRaw === 'true';
    const limit = typeof req.query.limit === 'number' ? req.query.limit : undefined;
    const result = await searchSkillHub({ query, category, liveGitHub, limit });
    res.json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
}

/** POST /skills/hub/preview — fetch, parse, and security-scan a remote SKILL.md URL without saving. */
export async function postSkillHubPreview(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const preview = await previewSkillFromUrl(req.body.url);
    res.json({ success: true, data: preview });
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
}

/** POST /skills/curator/action — 1-click Keep or Archive action for a curated skill. */
export async function postSkillCuratorAction(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { skillKey, action } = req.body;
    const result = await applySkillCuratorAction({
      userId: req.user!.id,
      skillKey,
      action,
    });
    res.json({ success: true, data: result });
  } catch (error) {
    next(error);
  }
}

/** POST /skills/learn — /learn quick-capture creating a tracked proposed learning with ROI baseline. */
export async function learnSkillFromChat(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { title, instruction, triggerHint, sourceChatId } = req.body;
    const result = await captureLearningFromChat({
      userId: req.user!.id,
      title,
      instruction,
      triggerHint,
      sourceChatId: sourceChatId ?? null,
    });
    res.status(201).json({ success: true, data: result });
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
}

/** GET /skills/revisions — list SHA-256 revision snapshots for the caller (optional skillName & limit). */
export async function listSkillRevisionsHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const skillName = typeof req.query.skillName === 'string' && req.query.skillName.trim()
      ? req.query.skillName.trim()
      : undefined;
    const limit = typeof req.query.limit === 'number' ? req.query.limit : undefined;
    const revisions = await listSkillRevisions(req.user!.id, { skillName, limit });
    res.json({ success: true, data: { revisions } });
  } catch (error) {
    next(error);
  }
}

/** POST /skills/revisions/:revId/rollback — atomically roll back a skill (and its attached references). */
export async function rollbackSkillRevisionHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const rawMode = req.body?.mode as 'undo' | 'restore_next' | 'restore' | undefined;
    const mode: 'undo' | 'restore' | undefined = rawMode === 'restore_next' ? 'restore' : rawMode;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    const result = await rollbackSkillRevision(req.user!.id, String(req.params.revId), { mode, reason });
    res.json({ success: true, data: result });
  } catch (error) {
    if (sendScanError(res, error)) return;
    next(error);
  }
}

/** GET /skills/:id/revisions — list SHA-256 revisions for one owned skill (404 if foreign/missing). */
export async function listRevisionsForSkillHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const skill = await getUserSkill(req.user!.id, String(req.params.id));
    const limit = typeof req.query.limit === 'number' ? req.query.limit : undefined;
    const revisions = await listSkillRevisions(req.user!.id, { skillName: skill.name, limit });
    res.json({ success: true, data: { skillId: skill.id, skillName: skill.name, revisions } });
  } catch (error) {
    next(error);
  }
}

/** GET /skills/:id/references — list attached multi-file references for one owned skill (404 if foreign/missing). */
export async function listReferencesForSkillHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const skill = await getUserSkill(req.user!.id, String(req.params.id));
    const references = await listUserSkillReferences(req.user!.id, skill.id);
    res.json({ success: true, data: { skillId: skill.id, skillName: skill.name, references } });
  } catch (error) {
    next(error);
  }
}

/** POST /skills/blueprint/preview — parse & validate a SKILL.md blueprint (including optional schedule & inputs) without saving. */
export async function previewSkillBlueprintHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const { content, fallbackName } = req.body;
    const parsed = parseSkillBlueprint(content, fallbackName ? { fallbackName } : undefined);
    if (!parsed.ok) throw new AppError(400, parsed.error);
    res.json({ success: true, data: parsed.blueprint });
  } catch (error) {
    next(error);
  }
}

/** GET /skills/:id/blueprint — export one owned skill as a portable SKILL.md blueprint. */
export async function exportSkillBlueprintHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const skill = await getUserSkill(req.user!.id, String(req.params.id));
    const markdown = renderSkillBlueprint({
      name: skill.name,
      description: skill.description,
      body: skill.body,
    });
    res.json({ success: true, data: { skillId: skill.id, skillName: skill.name, markdown } });
  } catch (error) {
    next(error);
  }
}

/** GET /skills/hygiene — deterministic duplicate, trigger-overlap, oversized, and stale skill report. */
export async function getSkillHygieneHandler(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const report = await buildUserSkillHygieneReport(req.user!.id);
    res.json({ success: true, data: report });
  } catch (error) {
    next(error);
  }
}
