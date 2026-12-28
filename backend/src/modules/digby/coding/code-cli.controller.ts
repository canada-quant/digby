/**
 * ENG-12 — the Digby CLI's HTTP surface (`digby code`, `digby sessions`,
 * `digby status`). Mounted at /api/digby/platform/code (code-cli.routes.ts),
 * so it authenticates like the rest of the platform API: a user JWT or a scoped
 * `dgt_` agent token (middleware/agent-auth.ts), `code:run` required, child
 * accounts refused. Every session-scoped handler is OWNER-ONLY.
 *
 * Two session kinds:
 *  - a SERVER session (`digby code --folder <id>`): the existing worktree +
 *    container path (platform.service startCodingSession), streamed to the
 *    terminal instead of the browser;
 *  - a CLIENT-WORKSPACE session (`digby code --local [path]`): the user's local
 *    checkout. The session flag lives in the context store
 *    (client-workspace.ts CLIENT_WORKSPACE_STORE_NS); its folder is a plain
 *    per-checkout folder; its runs carry the CLI's binding (RunInput.clientWorkspace)
 *    and its workspace ops ride the run stream served here.
 *
 * CLI runs are USER turns (origin 'user' + userTurnAt): the person is at the
 * terminal, answering approvals inline — the same posture as a browser send.
 */

import { Response } from 'express';
import { z } from 'zod';
import prisma from '../../../config/database';
import logger from '../../../utils/logger';
import type { PlatformRequest } from '../../../middleware/agent-auth';
import {
  CLIENT_WORKSPACE_PROTOCOL, CLIENT_CHECKOUT_STORE_NS, PRESENCE_TTL_SEC, PRESENCE_REFRESH_MS,
  PRESENCE_START_TTL_SEC, PRESENCE_GRACE_SEC, parseClientWorkspaceBinding, readClientWorkspaceFlag,
  readClientWorkspaceFlags, writeClientWorkspaceFlag, registerClientPresence, readClientPresence,
  releaseClientPresence, deliverClientOpReply, type ClientWorkspaceFlag,
} from './client-workspace';

const PERMISSION = z.enum(['auto', 'plan', 'ask']);
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,80}$/;
/** A single op reply larger than this is refused (a read is capped well below it on the CLI). */
const MAX_REPLY_BYTES = 8 * 1024 * 1024;
const LOCAL_TAIL_POLL_MS = 200;
const REMOTE_TAIL_POLL_MS = 500;

const createSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  permissionMode: PERMISSION.optional(),
  model: z.string().trim().min(1).max(200).optional(),
  folderId: z.string().trim().min(1).max(100).optional(),
  local: z.object({
    root: z.string().trim().min(1).max(1000),
    name: z.string().trim().min(1).max(200),
    fingerprint: z.string().regex(/^[a-f0-9]{16,128}$/),
    platform: z.string().trim().min(1).max(40),
    hostname: z.string().trim().max(200).optional(),
    gitBranch: z.string().trim().max(200).optional(),
  }).optional(),
});

const runSchema = z.object({
  message: z.string().min(1).max(100_000),
  client: z.unknown().optional(),
});

const opReplySchema = z.object({
  clientId: z.string().regex(CLIENT_ID_RE),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().max(4000).optional(),
  code: z.string().max(40).optional(),
});

const createSkillSchema = z.object({
  name: z.string().trim().min(1).max(64).refine((s) => !s.includes('\u0000'), 'invalid character'),
  description: z.string().trim().min(1).max(1024).refine((s) => !s.includes('\u0000'), 'invalid character'),
  body: z.string().trim().min(1).max(64 * 1024).refine((s) => !s.includes('\u0000'), 'invalid character'),
}).strict();

const patchSkillSchema = z.object({
  name: z.string().trim().min(1).max(64).refine((s) => !s.includes('\u0000'), 'invalid character').optional(),
  description: z.string().trim().min(1).max(1024).refine((s) => !s.includes('\u0000'), 'invalid character').optional(),
  body: z.string().trim().min(1).max(64 * 1024).refine((s) => !s.includes('\u0000'), 'invalid character').optional(),
}).strict().refine((b) => b.name !== undefined || b.description !== undefined || b.body !== undefined, 'Nothing to update');

const cliImportSkillSchema = z.object({
  content: z.string().min(1).max(64 * 1024),
  name: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
});

const cliImportSkillUrlSchema = z.object({
  url: z.string().trim().min(1).max(1024),
  name: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
});

const cliAcceptSuggestionSchema = z.object({
  name: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
  description: z.string().trim().min(1).max(1024).optional(),
  body: z.string().min(1).max(64 * 1024).optional(),
});

const uid = (req: PlatformRequest): string | null => req.user?.id ?? null;

function bad(res: Response, err: z.ZodError): Response {
  return res.status(400).json({ error: 'Invalid request', issues: err.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'body'}: ${i.message}`) });
}

async function audit(userId: string, action: string, metadata: Record<string, unknown>): Promise<void> {
  try {
    await prisma.activity.create({ data: { userId, action, resource: 'platform', metadata: metadata as any } });
  } catch (err: any) {
    logger.warn(`code-cli audit write failed (${action}): ${err?.message}`);
  }
}

function flagView(flag: ClientWorkspaceFlag | null | undefined) {
  return flag ? { root: flag.root, name: flag.name, platform: flag.platform, ...(flag.hostname ? { hostname: flag.hostname } : {}) } : null;
}

/** Owner-only session lookup (null = 404 — existence never leaks). */
async function ownedSession(id: string, userId: string) {
  const { getSessionForUser } = await import('./coding-data.service');
  return getSessionForUser(id, userId, 'owner', { includeProject: true });
}

/** The per-checkout folder for a local session: reused by fingerprint, else a new plain folder. */
async function resolveLocalFolder(userId: string, local: z.infer<typeof createSchema>['local'] & object): Promise<string> {
  const { storeGet, storePut } = await import('../memory/context-store');
  const key = `${userId}:${local.fingerprint}`;
  const known = await storeGet<{ projectId?: string }>(CLIENT_CHECKOUT_STORE_NS, key).catch(() => null);
  if (known?.projectId) {
    const p = await prisma.crossModelProject.findFirst({ where: { id: known.projectId, userId, archivedAt: null }, select: { id: true } });
    if (p) return p.id;
  }
  const created = await prisma.crossModelProject.create({
    data: {
      userId,
      name: `${local.name} (local)`.slice(0, 120),
      description: `Local checkout ${local.root}${local.hostname ? ` on ${local.hostname}` : ''}. Sessions in this folder run on your machine through the Digby CLI.`,
      color: 'blue',
    },
    select: { id: true },
  });
  await storePut(CLIENT_CHECKOUT_STORE_NS, key, { projectId: created.id }).catch(() => undefined);
  return created.id;
}

class CodeCliController {
  /** GET /code/status — who am I, and does this server speak the CLI protocol. */
  async status(req: PlatformRequest, res: Response) {
    const userId = uid(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    return res.json({
      ok: true,
      protocol: CLIENT_WORKSPACE_PROTOCOL,
      user: { id: userId, email: req.user?.email ?? null },
      auth: req.agentScopes == null ? 'session' : 'agent_token',
      scopes: req.agentScopes ?? null,
      serverTime: new Date().toISOString(),
    });
  }

  /** GET /code/folders — repo-backed folders a SERVER session can start in. */
  async listFolders(req: PlatformRequest, res: Response) {
    const userId = uid(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const { listCodingProjects } = await import('./coding-data.service');
    const folders = await listCodingProjects(userId);
    return res.json({ folders: folders.map((f) => ({ id: f.id, name: f.name, provider: f.provider, repoUrl: f.repoUrl || null, defaultBranch: f.defaultBranch })) });
  }

  /** GET /code/sessions?limit=&local=1 — the caller's coding sessions, newest first. */
  async listSessions(req: PlatformRequest, res: Response) {
    const userId = uid(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const localOnly = req.query.local === '1' || req.query.local === 'true';
    const rows = await prisma.chatCodingState.findMany({
      where: { chat: { is: { userId, archivedAt: null } } },
      include: { chat: { select: { title: true, updatedAt: true } }, project: { select: { id: true, name: true } } },
      orderBy: { updatedAt: 'desc' },
      take: localOnly ? 200 : limit,
    });
    const flags = await readClientWorkspaceFlags(rows.map((r) => r.id)).catch(() => new Map<string, ClientWorkspaceFlag>());
    const sessions = rows
      .filter((r) => !localOnly || flags.has(r.id))
      .slice(0, limit)
      .map((r: any) => ({
        id: r.id,
        title: r.chat?.title ?? r.title,
        status: r.status,
        permissionMode: r.permissionMode,
        model: r.model,
        folder: r.project ? { id: r.project.id, name: r.project.name } : null,
        updatedAt: (r.chat?.updatedAt && r.chat.updatedAt > r.updatedAt ? r.chat.updatedAt : r.updatedAt),
        clientWorkspace: flagView(flags.get(r.id)),
      }));
    return res.json({ sessions });
  }

  /** POST /code/sessions — start a session: on a local checkout (`local`) or in a repo-backed folder (`folderId`). */
  async createSession(req: PlatformRequest, res: Response) {
    const userId = uid(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const parsed = createSchema.safeParse(req.body ?? {});
    if (!parsed.success) return bad(res, parsed.error);
    const body = parsed.data;

    if (!body.local) {
      if (!body.folderId) return res.status(400).json({ error: 'folderId is required for a server session (or pass local for a local checkout)' });
      try {
        const platform = await import('../platform/platform.service');
        const s = await platform.startCodingSession({
          userId, projectId: body.folderId, title: body.title, permissionMode: body.permissionMode,
          ...(body.model ? { model: body.model } : {}),
        });
        await audit(userId, 'code.cli_session_start', { chatId: s.id, local: false, via: req.agentScopes == null ? 'session' : 'agent_token' });
        return res.status(201).json({ id: s.id, title: s.title, status: s.status, permissionMode: s.permissionMode, model: s.model, folderId: body.folderId, clientWorkspace: null });
      } catch (err: any) {
        // platform.service throws AppError(4xx) for a caller mistake (duck-typed: error-handler loads config/env at import).
        if (typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) return res.status(err.statusCode).json({ error: err.message });
        throw err;
      }
    }

    // ── Local checkout ──
    // The permission mode is what the user approved in the terminal — required, never defaulted.
    if (!body.permissionMode) return res.status(400).json({ error: 'permissionMode is required for a local session (the mode the user approved)' });
    const local = body.local;
    let projectId: string;
    if (body.folderId) {
      const p = await prisma.crossModelProject.findFirst({ where: { id: body.folderId, userId, archivedAt: null }, select: { id: true, repoProvider: true } });
      if (!p) return res.status(404).json({ error: 'Folder not found' });
      // A repo-backed folder has a server mirror that background jobs keep in sync per
      // session — a local session must never be filed where those jobs would touch it.
      if (p.repoProvider) return res.status(400).json({ error: 'A local-checkout session cannot live in a repo-backed folder — omit folderId (a folder for the checkout is created) or pick a plain folder.' });
      projectId = p.id;
    } else {
      projectId = await resolveLocalFolder(userId, local);
    }
    const data = await import('./coding-data.service');
    let model: string;
    let modelSource: string | null = null;
    if (body.model) {
      const resolved = await data.resolveOneCodingPick(body.model, userId);
      if (!resolved) return res.status(400).json({ error: `model "${body.model}" is not a coding model this account can use` });
      model = resolved;
      modelSource = 'spawn-param';
    } else {
      const prefs = await prisma.userPreferences.findUnique({ where: { userId }, select: { codingModel: true } });
      model = (await data.resolveStampedCodingModelDetailed(prefs?.codingModel, userId, projectId)).model;
    }
    const session = await data.createCodingChat({
      projectId, userId,
      title: body.title || `${local.name} (local)`,
      permissionMode: body.permissionMode, model, modelSource,
      titleSource: body.title ? 'spawn-param' : null,
    });
    const flag: ClientWorkspaceFlag = {
      v: 1, root: local.root, name: local.name, platform: local.platform,
      ...(local.hostname ? { hostname: local.hostname } : {}),
      fingerprint: local.fingerprint, createdAt: new Date().toISOString(),
    };
    await writeClientWorkspaceFlag(session.id, flag);
    // No server worktree, ever: the session is runnable as soon as the flag exists.
    await data.updateSessionState(session.id, {
      branch: local.gitBranch || 'local', baseBranch: local.gitBranch || 'main', status: 'ready', errorMessage: null,
    });
    await audit(userId, 'code.cli_session_start', { chatId: session.id, projectId, local: true, root: local.root, permissionMode: body.permissionMode, via: req.agentScopes == null ? 'session' : 'agent_token' });
    void import('../platform/chat-events').then((m) => m.publishChatListEvent(userId, { kind: 'chat.created', chatId: session.id })).catch(() => undefined);
    return res.status(201).json({
      id: session.id, title: session.title, status: 'ready', permissionMode: body.permissionMode, model,
      folderId: projectId, clientWorkspace: flagView(flag),
    });
  }

  /** GET /code/sessions/:id — detail + the last few transcript rows (for `--resume`). */
  async getSession(req: PlatformRequest, res: Response) {
    const userId = uid(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const s = await ownedSession(req.params.id, userId);
    if (!s) return res.status(404).json({ error: 'Session not found' });
    const flag = await readClientWorkspaceFlag(s.id).catch(() => null);
    const { listRecentCodingTranscript } = await import('./coding-data.service');
    const recent = await listRecentCodingTranscript(s.id, 6).catch(() => []);
    return res.json({
      id: s.id, title: s.title, status: s.status, permissionMode: s.permissionMode, model: s.model,
      folder: s.project ? { id: s.project.id, name: s.project.name } : null,
      branch: s.branch, updatedAt: s.updatedAt,
      clientWorkspace: flagView(flag),
      recent: recent.map((m) => ({ role: m.role, content: String(m.content || '').slice(0, 4000), createdAt: m.createdAt })),
    });
  }

  /** POST /code/sessions/:id/run { message, client? } — queue a run (the CLI then attaches to /stream). */
  async startRun(req: PlatformRequest, res: Response) {
    const userId = uid(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const parsed = runSchema.safeParse(req.body ?? {});
    if (!parsed.success) return bad(res, parsed.error);
    const s = await ownedSession(req.params.id, userId);
    if (!s) return res.status(404).json({ error: 'Session not found' });
    const flag = await readClientWorkspaceFlag(s.id).catch(() => null);
    const binding = parsed.data.client != null ? parseClientWorkspaceBinding(parsed.data.client) : null;
    if (parsed.data.client != null && !binding) return res.status(400).json({ error: 'Invalid client binding' });
    // The server never sends workspace ops to a CLI that did not opt into local mode.
    if (flag && !binding) {
      return res.status(409).json({ code: 'LOCAL_SESSION', error: `This session works on your local checkout "${flag.name}" (${flag.root}) — run it with digby code --local from that checkout.` });
    }
    if (!flag && binding) {
      return res.status(409).json({ code: 'NOT_LOCAL', error: 'This session runs in a server workspace — start it without --local.' });
    }
    if (binding) {
      if (binding.permissionAck !== s.permissionMode) {
        return res.status(409).json({ code: 'MODE_CHANGED', permissionMode: s.permissionMode, error: `The session's permission mode is "${s.permissionMode}", but this CLI approved "${binding.permissionAck}". Review and approve the current mode.` });
      }
      const present = await readClientPresence(s.id).catch(() => null);
      if (present && present.clientId !== binding.clientId) {
        return res.status(409).json({ code: 'CLIENT_CONFLICT', error: 'Another Digby CLI is attached to this session right now. Close it (or wait ~20s after it exits) and retry.' });
      }
      await registerClientPresence(s.id, binding.clientId, PRESENCE_START_TTL_SEC);
    }
    const { queueAgentRun, SessionBusyError } = await import('./run-state');
    try {
      const runId = await queueAgentRun(s.id, {
        message: parsed.data.message, images: [], userId,
        userTurnAt: new Date().toISOString(), origin: 'user',
        ...(binding ? { clientWorkspace: binding } : {}),
      });
      return res.status(202).json({ started: true, runId });
    } catch (err: any) {
      if (err instanceof SessionBusyError || err?.code === 'BUSY') {
        return res.status(409).json({ code: 'BUSY', error: s.status === 'provisioning' ? 'The session workspace is still being prepared — retry in a moment.' : 'A run is already in progress for this session. Wait for it to finish (or stop it) first.' });
      }
      throw err;
    }
  }

  /**
   * GET /code/sessions/:id/stream?clientId=&local=1 — Server-Sent Events: the
   * session's active (else latest) run, from its durable event log. With
   * local=1 the open stream IS the CLI's presence: refreshed while connected,
   * a short grace after it closes. Workspace ops arrive here as 'workspace_op'.
   */
  async stream(req: PlatformRequest, res: Response) {
    const userId = uid(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const s = await ownedSession(req.params.id, userId);
    if (!s) return res.status(404).json({ error: 'Session not found' });
    const local = req.query.local === '1' || req.query.local === 'true';
    const clientId = typeof req.query.clientId === 'string' ? req.query.clientId : '';
    if (local) {
      if (!CLIENT_ID_RE.test(clientId)) return res.status(400).json({ error: 'clientId is required with local=1' });
      const flag = await readClientWorkspaceFlag(s.id).catch(() => null);
      if (!flag) return res.status(409).json({ code: 'NOT_LOCAL', error: 'This session is not a local-checkout session.' });
      const present = await readClientPresence(s.id).catch(() => null);
      if (present && present.clientId !== clientId) return res.status(409).json({ code: 'CLIENT_CONFLICT', error: 'Another Digby CLI is attached to this session.' });
    }
    const runState = await import('./run-state');
    const target = (await runState.getActiveRunForSession(s.id).catch(() => null)) ?? (await runState.getLatestRunForSession(s.id).catch(() => null));
    if (!target) return res.status(404).json({ error: 'This session has no run to stream yet' });

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const { createFrameWriter } = await import('./coding-stream.controller');
    // Resume cursor: `<runId>:<seq>` is trusted only for THIS run.
    const raw = String(req.headers['last-event-id'] ?? (typeof req.query.after === 'string' ? req.query.after : ''));
    const m = /^([^:\s]{1,80}):(\d{1,12})$/.exec(raw.trim());
    let cursor = m && m[1] === target.id ? parseInt(m[2], 10) : -1;
    let ended = false;
    let polling = false;
    const timers: Array<ReturnType<typeof setInterval>> = [];
    const end = () => {
      if (ended) return;
      ended = true;
      for (const t of timers) clearInterval(t);
      if (local) void releaseClientPresence(s.id, clientId, PRESENCE_GRACE_SEC).catch(() => undefined);
      if (!res.writableEnded) res.end();
    };
    req.on('close', end);
    if (local) {
      await registerClientPresence(s.id, clientId, PRESENCE_TTL_SEC).catch(() => undefined);
      timers.push(setInterval(() => { void registerClientPresence(s.id, clientId, PRESENCE_TTL_SEC).catch(() => undefined); }, PRESENCE_REFRESH_MS));
    }
    timers.push(setInterval(() => { if (!res.writableEnded) res.write(': hb\n\n'); }, 15_000));
    res.write(`data: ${JSON.stringify({ type: 'attached', data: { runId: target.id, status: target.status, local } })}\n\n`);

    const poll = async () => {
      if (ended || polling) return;
      polling = true;
      try {
        const rows = await runState.getAgentEventsAfter(target.id, cursor).catch(() => [] as Array<{ seq: number; type: string; payload: any }>);
        const writer = createFrameWriter((chunk) => { if (!res.writableEnded) res.write(chunk); }, target.id, 'full');
        let terminal = false;
        for (const row of rows) {
          if (row.seq <= cursor) continue;
          writer.writeRow(row);
          cursor = row.seq;
          if (row.type === 'complete' || row.type === 'error') { terminal = true; break; }
        }
        writer.flush();
        if (terminal) { end(); return; }
        if (!rows.length) {
          const row = await prisma.agentRun.findUnique({ where: { id: target.id }, select: { status: true } }).catch(() => null);
          if (row && !['queued', 'running', 'interrupted'].includes(row.status)) {
            res.write(`data: ${JSON.stringify({ type: 'run_ended', data: { status: row.status } })}\n\n`);
            end();
          }
        }
      } finally {
        polling = false;
      }
    };
    timers.push(setInterval(() => { void poll(); }, local ? LOCAL_TAIL_POLL_MS : REMOTE_TAIL_POLL_MS));
    void poll();
  }

  /** POST /code/sessions/:id/ops/:opId — the CLI's reply to one workspace op. */
  async opReply(req: PlatformRequest, res: Response) {
    const userId = uid(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const parsed = opReplySchema.safeParse(req.body ?? {});
    if (!parsed.success) return bad(res, parsed.error);
    const s = await ownedSession(req.params.id, userId);
    if (!s) return res.status(404).json({ error: 'Session not found' });
    const size = Buffer.byteLength(JSON.stringify(parsed.data.result ?? null));
    if (size > MAX_REPLY_BYTES) {
      await deliverClientOpReply(s.id, parsed.data.clientId, req.params.opId, { ok: false, code: 'too_large', error: `the reply was ${size} bytes (max ${MAX_REPLY_BYTES})` }).catch(() => undefined);
      return res.status(413).json({ error: 'Reply too large' });
    }
    const verdict = await deliverClientOpReply(s.id, parsed.data.clientId, req.params.opId, {
      ok: parsed.data.ok, result: parsed.data.result, error: parsed.data.error, code: parsed.data.code,
    });
    if (verdict === 'unknown') return res.status(404).json({ code: 'OP_UNKNOWN', error: 'No such pending operation (it expired, was answered, or was never sent to this client).' });
    if (verdict === 'forbidden') return res.status(403).json({ code: 'OP_FORBIDDEN', error: 'This operation was not sent to this client.' });
    return res.json({ success: true });
  }

  /** DELETE /code/sessions/:id/client?clientId= — the CLI is exiting: drop its presence now. */
  async releaseClient(req: PlatformRequest, res: Response) {
    const userId = uid(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const clientId = typeof req.query.clientId === 'string' ? req.query.clientId : '';
    if (!CLIENT_ID_RE.test(clientId)) return res.status(400).json({ error: 'clientId is required' });
    const s = await ownedSession(req.params.id, userId);
    if (!s) return res.status(404).json({ error: 'Session not found' });
    await releaseClientPresence(s.id, clientId, 0);
    return res.status(204).end();
  }

  /** GET /code/skills — list user skills, built-in library, and pending suggestion count. */
  async listSkills(req: PlatformRequest, res: Response) {
    const userId = uid(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const { skillsDisabled, skillLibraryDisabled } = await import('../skills/skill-tool-names');
    if (skillsDisabled()) return res.status(503).json({ error: 'Skills are turned off on this Digby right now.' });
    const [{ listUserSkills, USER_SKILL_LIMITS }, { countPendingSuggestions }] = await Promise.all([
      import('../skills/user-skills.service'),
      import('../skills/skill-suggestions.service'),
    ]);
    const library = skillLibraryDisabled()
      ? []
      : await import('../skills/skill-library.service').then((m) => m.listLibraryForUser(userId)).catch(() => []);
    return res.json({
      skills: await listUserSkills(userId),
      library,
      pendingSuggestions: await countPendingSuggestions(userId).catch(() => 0),
      limit: USER_SKILL_LIMITS.maxPerUser,
    });
  }

  /** POST /code/skills — create a user skill (governed by createUserSkill: scanSkill + 50-skill cap). */
  async createSkill(req: PlatformRequest, res: Response) {
    const userId = uid(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const parsed = createSkillSchema.safeParse(req.body ?? {});
    if (!parsed.success) return bad(res, parsed.error);
    try {
      const { createUserSkill } = await import('../skills/user-skills.service');
      const created = await createUserSkill(userId, parsed.data);
      await audit(userId, 'skill.create', { skillId: created.id, name: created.name, via: 'cli' });
      return res.status(201).json(created);
    } catch (err: any) {
      if (typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
        return res.status(err.statusCode).json({ error: err.message, ...(err?.scan ? { scan: err.scan } : {}) });
      }
      throw err;
    }
  }

  /** PATCH /code/skills/:id — update an existing user skill (governed by updateUserSkill: scanSkill + ownership + revision ledger). */
  async updateSkill(req: PlatformRequest, res: Response) {
    const userId = uid(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const skillId = String(req.params.id || '').trim();
    if (!skillId) return res.status(400).json({ error: 'Skill ID required' });
    const parsed = patchSkillSchema.safeParse(req.body ?? {});
    if (!parsed.success) return bad(res, parsed.error);
    try {
      const { updateUserSkill } = await import('../skills/user-skills.service');
      const updated = await updateUserSkill(userId, skillId, parsed.data);
      await audit(userId, 'skill.update', { skillId: updated.id, name: updated.name, via: 'cli' });
      return res.json(updated);
    } catch (err: any) {
      if (typeof err?.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500) {
        return res.status(err.statusCode).json({ error: err.message, ...(err?.scan ? { scan: err.scan } : {}) });
      }
      throw err;
    }
  }

  /** POST /code/skills/import — import raw SKILL.md content into the caller's personal skills. */
  async importSkill(req: PlatformRequest, res: Response) {
    const userId = uid(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const parsed = cliImportSkillSchema.safeParse(req.body ?? {});
    if (!parsed.success) return bad(res, parsed.error);
    try {
      const { importUserSkill } = await import('../skills/user-skills.service');
      const { skill, ignoredKeys } = await importUserSkill(userId, parsed.data.content, { name: parsed.data.name });
      await audit(userId, 'cli.skill.import', { skillId: skill.id, name: skill.name });
      return res.status(201).json({ ...skill, ignoredKeys });
    } catch (err: any) {
      const { sendScanError } = await import('../skills/skill-scan-records');
      if (sendScanError(res, err)) return;
      if (typeof err?.statusCode === 'number' && err.statusCode < 500) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      logger.warn(`code-cli importSkill failed: ${err?.message ?? err}`);
      return res.status(500).json({ error: 'Failed to import skill' });
    }
  }

  /** POST /code/skills/import-url — fetch, scan, and save a remote SKILL.md (agentskills.io / GitHub). */
  async importSkillFromUrl(req: PlatformRequest, res: Response) {
    const userId = uid(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const parsed = cliImportSkillUrlSchema.safeParse(req.body ?? {});
    if (!parsed.success) return bad(res, parsed.error);
    try {
      const [{ fetchAndVerifySkillFromUrl }, { importUserSkill }] = await Promise.all([
        import('../skills/skill-url-import'),
        import('../skills/user-skills.service'),
      ]);
      const fetched = await fetchAndVerifySkillFromUrl(parsed.data.url);
      const { skill, ignoredKeys } = await importUserSkill(userId, fetched.content, { name: parsed.data.name });
      await audit(userId, 'cli.skill.import_url', { skillId: skill.id, name: skill.name, sourceUrl: fetched.sourceUrl });
      return res.status(201).json({
        ...skill,
        ignoredKeys,
        sourceUrl: fetched.sourceUrl,
        resolvedUrl: fetched.resolvedUrl,
      });
    } catch (err: any) {
      const { sendScanError } = await import('../skills/skill-scan-records');
      if (sendScanError(res, err)) return;
      if (typeof err?.statusCode === 'number' && err.statusCode < 500) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      logger.warn(`code-cli importSkillFromUrl failed: ${err?.message ?? err}`);
      return res.status(502).json({ error: 'Failed to import skill from URL' });
    }
  }

  /** GET /code/skills/suggestions — list pending & recent skill suggestions for CLI review. */
  async listSkillSuggestions(req: PlatformRequest, res: Response) {
    const userId = uid(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const { listSuggestions } = await import('../skills/skill-suggestions.service');
    return res.json(await listSuggestions(userId));
  }

  /** POST /code/skills/suggestions/:id/accept — accept a pending proposed skill into user skills. */
  async acceptSkillSuggestion(req: PlatformRequest, res: Response) {
    const userId = uid(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    const parsed = cliAcceptSuggestionSchema.safeParse(req.body ?? {});
    if (!parsed.success) return bad(res, parsed.error);
    try {
      const { acceptSuggestion } = await import('../skills/skill-suggestions.service');
      const result = await acceptSuggestion(userId, String(req.params.id), parsed.data);
      await audit(userId, 'cli.skill.suggestion.accept', { suggestionId: result.suggestion.id, skillId: result.skill.id });
      return res.json(result);
    } catch (err: any) {
      const { sendScanError } = await import('../skills/skill-scan-records');
      if (sendScanError(res, err)) return;
      if (typeof err?.statusCode === 'number' && err.statusCode < 500) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      logger.warn(`code-cli acceptSkillSuggestion failed: ${err?.message ?? err}`);
      return res.status(500).json({ error: 'Failed to accept skill suggestion' });
    }
  }

  /** POST /code/skills/suggestions/:id/reject — reject a pending proposed skill. */
  async rejectSkillSuggestion(req: PlatformRequest, res: Response) {
    const userId = uid(req);
    if (!userId) return res.status(401).json({ error: 'Authentication required' });
    try {
      const { rejectSuggestion } = await import('../skills/skill-suggestions.service');
      const suggestion = await rejectSuggestion(userId, String(req.params.id));
      await audit(userId, 'cli.skill.suggestion.reject', { suggestionId: suggestion.id });
      return res.json({ suggestion });
    } catch (err: any) {
      if (typeof err?.statusCode === 'number' && err.statusCode < 500) {
        return res.status(err.statusCode).json({ error: err.message });
      }
      logger.warn(`code-cli rejectSkillSuggestion failed: ${err?.message ?? err}`);
      return res.status(500).json({ error: 'Failed to reject skill suggestion' });
    }
  }
}

const codeCliController = new CodeCliController();
export default codeCliController;
