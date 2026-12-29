/**
 * Self-operation (lane F2, 2026-11-22) — "Digby runs itself", the platform API
 * half. Owner: "anything else digby needs that is missing for digby to run
 * itself … it needs api as well for digby mcp".
 *
 * The account surfaces an external agent / MCP client (digby-mcp) can reach
 * with a scoped `dgt_` token, mounted INSIDE platform.routes.ts (after its
 * authenticatePlatform + 300/min limiter), so every route here inherits the
 * platform's two caller types (user JWT = full access; agent token = only its
 * scopes). Each route is a thin transport over the SAME service the app route /
 * in-loop tool uses — no second implementation.
 *
 * Scopes (middleware/agent-auth.ts AGENT_TOKEN_SCOPES):
 *   account:read   GET /account, /setup, /memory, /prompts[/:id], /skills[/:id],
 *                  /approval-rules, /connectors
 *   account:write  POST/PATCH/DELETE /prompts, POST/PATCH /skills (scanSkill-
 *                  governed, 50-skill cap), POST /approval-rules (TIGHTEN ONLY)
 *   notes:read     GET /notes, /notes/:id
 *   notes:write    POST /notes, PATCH /notes/:id (archive = PATCH {archived:true})
 *   chats:read     GET /chats/:id/export, /chats/:id/people
 *   chats:write    POST /chats/:id/branch, POST /chats/import
 *
 * What is DELIBERATELY absent (docs/DIGBY_SELF_OPERATION_AUDIT.md says why for
 * each): memory writes (a persistence primitive — the in-loop tools need a live
 * user turn, and an agent principal is never one), approval-rule update /
 * delete (an agent must never loosen its own guardrails — same rationale as
 * PUT /chats/:id/autonomy being JWT-only), skill delete / registry install /
 * library hide (POST/PATCH /skills are allowed under account:write and run
 * scanSkill — blocking secret findings and hidden bidi/tag Unicode with 422
 * while surfacing other categories as warnings — plus ownership, a best-effort
 * revision ledger, and the 50-skill cap), note delete (archive is the reversible path),
 * shared-chat invites / role changes (an access change for ANOTHER person — the
 * consequential + never-autonomous class), regenerate / edit (they re-run a
 * HUMAN turn; a dgt_ token is always agent origin), every credential / push key
 * / saved-login secret.
 *
 * CHILD ACCOUNTS are refused on every route (rejectChild) — the app routes
 * refuse them too, and a kid JWT must not reach these through /platform.
 *
 * IMPORT DISCIPLINE: route-posture.test.ts imports platform.routes with
 * platform.service mocked; every service here therefore loads via DYNAMIC
 * import inside its handler (the same discipline as the goals / hooks routes).
 */

import { Router, Response } from 'express';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import { AppError } from '../../../middleware/app-error';
import { validate } from '../../../middleware/validate';
import { rejectChild } from '../../../middleware/auth';
import { requireScope, PlatformRequest } from '../../../middleware/agent-auth';
import {
  platformListNotesSchema,
  platformNoteIdSchema,
  platformCreateNoteSchema,
  platformPatchNoteSchema,
  platformPromptIdSchema,
  platformCreatePromptSchema,
  platformPatchPromptSchema,
  platformSkillIdSchema,
  platformCreateSkillSchema,
  platformPatchSkillSchema,
  platformCreateApprovalRuleSchema,
  platformChatExportSchema,
  platformChatPeopleSchema,
  platformBranchChatSchema,
  platformImportChatSchema,
} from './platform-account.validation';

const router = Router();

/** Same mapping as platform.routes' handle(), plus the notes 409 (which carries the current note). */
const handle = (fn: (req: PlatformRequest, res: Response) => Promise<void>) => {
  return async (req: PlatformRequest, res: Response): Promise<void> => {
    try {
      await fn(req, res);
    } catch (err: any) {
      if (err && err.name !== 'ZodError' && typeof err.statusCode === 'number' && err.statusCode < 500) {
        const body: Record<string, unknown> = { error: err.message };
        if (err.current !== undefined) { body.code = 'note_conflict'; body.current = err.current; }
        res.status(err.statusCode).json(body);
        return;
      }
      if (err instanceof AppError && err.statusCode === 503) {
        res.status(503).json({ error: err.message });
        return;
      }
      logger.error(`platform API ${req.method} ${req.path} error:`, err);
      res.status(500).json({ error: 'Platform request failed' });
    }
  };
};

const uid = (req: PlatformRequest) => req.user!.id;
/** A dgt_ agent token (a machine principal acting for the user), vs the user's own JWT. */
const viaAgentToken = (req: PlatformRequest) => req.agentScopes != null;

/** Activity audit — ids and shapes only, never content (same row shape as platform.service's audit). */
async function audit(req: PlatformRequest, action: string, metadata: Record<string, unknown>): Promise<void> {
  try {
    await prisma.activity.create({
      data: { userId: uid(req), action, resource: 'platform', metadata: { ...metadata, via: viaAgentToken(req) ? 'agent_token' : 'jwt' } as any },
    });
  } catch (err: any) {
    logger.warn(`platform audit write failed (${action}): ${err?.message ?? err}`);
  }
}

/** Run an account tool's executor with a REST context and parse its JSON (the in-loop twin's exact output). */
async function accountRead(req: PlatformRequest, tool: 'get_account_overview' | 'list_memory'): Promise<any> {
  const { executeAccountTool } = await import('./account-tools');
  const raw = await executeAccountTool({ sessionId: '', userId: uid(req), permissionMode: 'auto' } as any, tool, {});
  const parsed = JSON.parse(raw);
  if (parsed && parsed.ok === false) throw new AppError(400, String(parsed.message || `${tool} failed`));
  return parsed;
}

// ── Account (account:read) ────────────────────────────────────────────────────

// GET /account — What is set up for this user: the get_account_overview snapshot without its "this chat" section
router.get('/account', rejectChild, requireScope('account:read'), handle(async (req, res) => {
  const overview = await accountRead(req, 'get_account_overview');
  delete overview.thisChat;
  res.json(overview);
}));

// GET /setup — What this instance has configured (booleans; env names, probes and the telemetry export status for an admin; never a value)
router.get('/setup', rejectChild, requireScope('account:read'), handle(async (req, res) => {
  const { buildInstanceSetupView } = await import('./instance-setup.controller');
  const view = await buildInstanceSetupView(req.user);
  const admin = (view as any)?.viewer?.admin === true;
  let observability: unknown;
  if (admin) {
    const telemetry = await import('../../../utils/telemetry/telemetry').catch(() => null);
    try { observability = telemetry?.observabilityStatus?.() ?? null; } catch { observability = null; }
  }
  res.json({ ...view, ...(admin ? { observability } : {}) });
}));

// GET /memory — The durable memory facts (read-only: a memory write is a persistence primitive an agent principal never gets)
router.get('/memory', rejectChild, requireScope('account:read'), handle(async (req, res) => {
  res.json(await accountRead(req, 'list_memory'));
}));

// ── Saved prompts (account:read / account:write) ─────────────────────────────

// GET /prompts — The caller's saved prompts (/commands)
router.get('/prompts', rejectChild, requireScope('account:read'), handle(async (req, res) => {
  const { listPromptTemplates } = await import('../prompts/prompt-templates.service');
  res.json({ prompts: await listPromptTemplates(uid(req)) });
}));

// GET /prompts/:id — One saved prompt
router.get('/prompts/:id', rejectChild, requireScope('account:read'), validate(platformPromptIdSchema), handle(async (req, res) => {
  const { getPromptTemplate } = await import('../prompts/prompt-templates.service');
  res.json(await getPromptTemplate(uid(req), req.params.id));
}));

// POST /prompts — Save a prompt as a /command (409 when the command is taken)
router.post('/prompts', rejectChild, requireScope('account:write'), validate(platformCreatePromptSchema), handle(async (req, res) => {
  const { createPromptTemplate } = await import('../prompts/prompt-templates.service');
  const { name, command, body } = req.body;
  const row = await createPromptTemplate(uid(req), { name, command, body });
  await audit(req, 'prompt.create', { promptId: row.id, command: row.command });
  res.status(201).json(row);
}));

// PATCH /prompts/:id — Rename, re-command or rewrite a saved prompt
router.patch('/prompts/:id', rejectChild, requireScope('account:write'), validate(platformPatchPromptSchema), handle(async (req, res) => {
  const { updatePromptTemplate } = await import('../prompts/prompt-templates.service');
  const { name, command, body } = req.body;
  const row = await updatePromptTemplate(uid(req), req.params.id, {
    ...(name !== undefined ? { name } : {}), ...(command !== undefined ? { command } : {}), ...(body !== undefined ? { body } : {}),
  });
  await audit(req, 'prompt.update', { promptId: row.id, fields: Object.keys(req.body ?? {}) });
  res.json(row);
}));

// DELETE /prompts/:id — Delete a saved prompt
router.delete('/prompts/:id', rejectChild, requireScope('account:write'), validate(platformPromptIdSchema), handle(async (req, res) => {
  const { deletePromptTemplate } = await import('../prompts/prompt-templates.service');
  await deletePromptTemplate(uid(req), req.params.id);
  await audit(req, 'prompt.delete', { promptId: req.params.id });
  res.json({ success: true });
}));

// ── Skills (account:read; POST/PATCH under account:write, governed by scanSkill + 50-skill cap) ──

// GET /skills — The caller's skills, the built-in library and the pending suggestion count (503 when skills are off)
router.get('/skills', rejectChild, requireScope('account:read'), handle(async (req, res) => {
  const { skillsDisabled, skillLibraryDisabled } = await import('../skills/skill-tool-names');
  if (skillsDisabled()) throw new AppError(503, 'Skills are turned off on this Digby right now.');
  const userId = uid(req);
  const [{ listUserSkills }, { countPendingSuggestions }] = await Promise.all([
    import('../skills/user-skills.service'),
    import('../skills/skill-suggestions.service'),
  ]);
  const library = skillLibraryDisabled()
    ? null
    : await import('../skills/skill-library.service').then((m) => m.listLibraryForUser(userId)).catch(() => null);
  res.json({
    skills: await listUserSkills(userId),
    library,
    pendingSuggestions: await countPendingSuggestions(userId).catch(() => null),
  });
}));

// GET /skills/:id — One of the caller's skills with its instructions and scan summary
router.get('/skills/:id', rejectChild, requireScope('account:read'), validate(platformSkillIdSchema), handle(async (req, res) => {
  const { skillsDisabled } = await import('../skills/skill-tool-names');
  if (skillsDisabled()) throw new AppError(503, 'Skills are turned off on this Digby right now.');
  const { getUserSkill } = await import('../skills/user-skills.service');
  res.json(await getUserSkill(uid(req), req.params.id));
}));

// POST /skills — Create a user skill (scanSkill blocks secret/hidden-Unicode findings with 422, warns on other categories; 50-skill cap; best-effort revision ledger)
router.post('/skills', rejectChild, requireScope('account:write'), validate(platformCreateSkillSchema), handle(async (req, res) => {
  const { skillsDisabled } = await import('../skills/skill-tool-names');
  if (skillsDisabled()) throw new AppError(503, 'Skills are turned off on this Digby right now.');
  const { createUserSkill } = await import('../skills/user-skills.service');
  const { name, description, body } = req.body as { name: string; description: string; body: string };
  const created = await createUserSkill(uid(req), { name, description, body });
  await audit(req, 'skill.create', { skillId: created.id, name: created.name });
  res.status(201).json(created);
}));

// PATCH /skills/:id — Update an existing user skill (scanSkill blocks secret/hidden-Unicode findings with 422, warns on other categories; ownership + best-effort revision ledger)
router.patch('/skills/:id', rejectChild, requireScope('account:write'), validate(platformPatchSkillSchema), handle(async (req, res) => {
  const { skillsDisabled } = await import('../skills/skill-tool-names');
  if (skillsDisabled()) throw new AppError(503, 'Skills are turned off on this Digby right now.');
  const { updateUserSkill } = await import('../skills/user-skills.service');
  const { name, description, body } = req.body as { name?: string; description?: string; body?: string };
  const updated = await updateUserSkill(uid(req), req.params.id, { name, description, body });
  await audit(req, 'skill.update', { skillId: updated.id, name: updated.name });
  res.json(updated);
}));

// ── Approval rules (read; add is TIGHTEN-ONLY) ───────────────────────────────

// GET /approval-rules — The caller's approval rules and every action category
router.get('/approval-rules', rejectChild, requireScope('account:read'), handle(async (req, res) => {
  const svc = await import('../action-rules/action-rules.service');
  const [rules, policy] = await Promise.all([svc.listActionRules(uid(req)), svc.loadInstancePolicy()]);
  res.json({ rules, categories: svc.categoryViews(policy) });
}));

// POST /approval-rules — Add a TIGHTENING approval rule (ask / handoff only; no update or delete here — the user loosens a rule on Account → Approvals)
router.post('/approval-rules', rejectChild, requireScope('account:write'), validate(platformCreateApprovalRuleSchema), handle(async (req, res) => {
  const { createActionRule } = await import('../action-rules/action-rules.service');
  const { scope, match, decision, note } = req.body;
  const rule = await createActionRule(uid(req), { scope, match, decision, note: note ?? null });
  await audit(req, 'approval_rule.create', { ruleId: rule.id, scope: rule.scope, decision: rule.decision });
  res.status(201).json(rule);
}));

// ── Connector catalogue (read) ───────────────────────────────────────────────

// GET /connectors — The connector catalogue with each app's status for the caller
router.get('/connectors', rejectChild, requireScope('account:read'), handle(async (req, res) => {
  const [{ catalogForUser }, { isAdminViewer }] = await Promise.all([
    import('../connectors/connector-catalog'),
    import('../view/view-mode'),
  ]);
  res.json(await catalogForUser(uid(req), { admin: isAdminViewer(req.user as any) }));
}));

// ── Notes (notes:read / notes:write — no delete: archive is the reversible path) ──

const noteViewer = (req: PlatformRequest) => ({ id: uid(req), isChild: req.user?.isChild === true });

// GET /notes — The caller's notes (search, folder, tag, pinned, archived)
router.get('/notes', rejectChild, requireScope('notes:read'), validate(platformListNotesSchema), handle(async (req, res) => {
  const { listNotes } = await import('../notes/notes.service');
  const q = req.query as { q?: string; folder?: string; tag?: string; archived?: boolean; pinned?: boolean; limit?: number };
  res.json(await listNotes(noteViewer(req), { q: q.q, folder: q.folder, tag: q.tag, archived: q.archived === true, pinned: q.pinned === true, limit: q.limit }));
}));

// GET /notes/:id — One note with its body and the chats it is attached to
router.get('/notes/:id', rejectChild, requireScope('notes:read'), validate(platformNoteIdSchema), handle(async (req, res) => {
  const { getNote } = await import('../notes/notes.service');
  res.json(await getNote(noteViewer(req), req.params.id));
}));

// POST /notes — Create a note (an agent token's note is marked as written by Digby)
router.post('/notes', rejectChild, requireScope('notes:write'), validate(platformCreateNoteSchema), handle(async (req, res) => {
  const { createNote } = await import('../notes/notes.service');
  const note = await createNote(noteViewer(req), req.body ?? {}, { createdVia: viaAgentToken(req) ? 'assistant' : 'user' });
  await audit(req, 'note.create', { noteId: note.id });
  res.status(201).json(note);
}));

// PATCH /notes/:id — Edit, re-file, pin or archive a note (an agent token's content edit is an undoable Digby revision; no delete)
router.patch('/notes/:id', rejectChild, requireScope('notes:write'), validate(platformPatchNoteSchema), handle(async (req, res) => {
  const svc = await import('../notes/notes.service');
  const viewer = noteViewer(req);
  const { title, body, expectedVersion, ...meta } = req.body as Record<string, any>;
  const contentChange = title !== undefined || body !== undefined;
  let note: any;
  if (viaAgentToken(req) && contentChange) {
    const row = await svc.ownNoteRow(viewer.id, req.params.id);
    if ((row as any).archivedAt) throw new AppError(409, `The note "${row.title}" is archived — restore it before editing.`);
    const nextBody = body !== undefined ? String(body) : row.body;
    const nextTitle = title !== undefined ? String(title).replace(/[\r\n]+/g, ' ').trim() : row.title;
    await svc.writeNoteContent(viewer.id, row, { title: nextTitle || svc.defaultNoteTitle(nextBody), body: nextBody },
      { source: 'assistant', summary: 'Edited via the platform API' }, expectedVersion ?? null);
    note = Object.keys(meta).some((k) => meta[k] !== undefined)
      ? await svc.updateNote(viewer, req.params.id, meta)
      : await svc.getNote(viewer, req.params.id);
  } else {
    note = await svc.updateNote(viewer, req.params.id, req.body ?? {});
  }
  await audit(req, 'note.update', { noteId: req.params.id, fields: Object.keys(req.body ?? {}) });
  res.json(note);
}));

// ── Chats: export / people / branch / import ─────────────────────────────────

// GET /chats/:id/export — Export an owned chat as Markdown or Digby JSON, in the caller's own view, answered as JSON
router.get('/chats/:id/export', rejectChild, requireScope('chats:read'), validate(platformChatExportSchema), handle(async (req, res) => {
  const [{ loadChatForExport, auditChatExport }, fmt, { resolveViewMode }] = await Promise.all([
    import('../chat-transfer/chat-transfer.service'),
    import('../chat-transfer/chat-transfer.format'),
    import('../view/view-mode'),
  ]);
  const asJson = String((req.query as any).format ?? 'md') === 'json';
  const minimal = (await resolveViewMode(req.user as any)) === 'minimal';
  const chat = await loadChatForExport(uid(req), req.params.id, { minimal });
  const now = new Date();
  const content = asJson ? `${JSON.stringify(fmt.toDigbyChatDocument(chat, now), null, 2)}\n` : fmt.toChatMarkdown(chat, now);
  await auditChatExport(uid(req), req.params.id, asJson ? 'json' : 'markdown');
  res.json({
    chatId: req.params.id,
    format: asJson ? 'json' : 'markdown',
    filename: fmt.exportFilename(chat.title, asJson ? 'json' : 'md', now),
    messageCount: Array.isArray(chat.messages) ? chat.messages.length : 0,
    content,
  });
}));

// GET /chats/:id/people — Who is in a shared conversation (invites stay on the share dialog)
router.get('/chats/:id/people', rejectChild, requireScope('chats:read'), validate(platformChatPeopleSchema), handle(async (req, res) => {
  const { listChatPeople } = await import('../shared-chats/chat-members.service');
  res.json(await listChatPeople(uid(req), req.params.id));
}));

// POST /chats/:id/branch — Copy an owned chat up to and including one message into a new chat
router.post('/chats/:id/branch', rejectChild, requireScope('chats:write'), validate(platformBranchChatSchema), handle(async (req, res) => {
  const { branchChatFromMessage } = await import('../message-actions/message-actions.service');
  const result = await branchChatFromMessage({ userId: uid(req), chatId: req.params.id, messageId: req.body.messageId });
  await audit(req, 'chat.branch', { sourceChatId: req.params.id, chatId: result.id, messageCount: result.messageCount });
  res.status(201).json(result);
}));

// POST /chats/import — Import chats from export text (Digby JSON, ChatGPT or Claude) as new chats the caller owns
router.post('/chats/import', rejectChild, requireScope('chats:write'), validate(platformImportChatSchema), handle(async (req, res) => {
  const { importChatsForUser } = await import('../chat-transfer/chat-transfer.service');
  const summary = await importChatsForUser(uid(req), String(req.body.content));
  await audit(req, 'chat.import', { imported: (summary as any)?.imported ?? null });
  res.status(201).json(summary);
}));

export default router;
