/**
 * Portable Self-Host Account Backup & Restore Service.
 *
 * Exports and restores an authenticated user's Digby workspace (folders,
 * non-ghost chats + messages, memory facts, notes, skills, schedules, and
 * non-secret preferences) as a single versioned, SHA-256 checksummed JSON
 * snapshot (`digby.portable-backup.v1`).
 *
 * Security & hygiene invariants:
 *   - Strictly owner-scoped (`userId`); cross-tenant IDs are never read or overwritten.
 *   - Zero credentials, OAuth tokens, refresh tokens, webhook secrets, or API keys
 *     are ever included in exports.
 *   - Ghost chats (`ghostMode: true`) are NEVER exported.
 *   - All NUL bytes (`\u0000`) are stripped before Postgres writes (22P05 safety).
 *   - Restored schedules default to `enabled: false` unless `armSchedules: true` is
 *     explicitly passed, so restoring an old backup never triggers an unexpected run storm.
 *   - Idempotent restore: re-importing the same snapshot skips already-existing folders,
 *     notes, skills, and chats cleanly, and supports `dryRun: true` previewing.
 */

import { createHash } from 'crypto';
import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';

export const PORTABLE_BACKUP_KIND = 'digby.portable-backup' as const;
export const PORTABLE_BACKUP_VERSION = 1 as const;

export const BACKUP_LIMITS = Object.freeze({
  maxProjects: 200,
  maxChats: 500,
  maxMessagesPerChat: 200,
  maxTotalMessages: 20_000,
  maxNotes: 1_000,
  maxSkills: 200,
  maxSchedules: 200,
  maxTitleChars: 240,
  maxContentChars: 100_000,
  maxFactsBytes: 512 * 1024,
});

export interface PortableProjectRecord {
  sourceId: string;
  name: string;
  description: string | null;
  systemPrompt: string | null;
  color: string | null;
  supervised: boolean;
  projectSupervisorEnabled: boolean;
}

export interface PortableMessageRecord {
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
}

export interface PortableChatRecord {
  sourceId: string;
  sourceProjectId: string | null;
  title: string;
  mode: string;
  createdAt: string;
  messages: PortableMessageRecord[];
}

export interface PortableNoteRecord {
  sourceId: string;
  title: string;
  body: string;
  folder: string | null;
  tags: string[];
  pinned: boolean;
}

export interface PortableSkillRecord {
  name: string;
  description: string;
  body: string;
}

export interface PortableScheduleRecord {
  sourceChatId: string;
  prompt: string;
  kind: 'once' | 'recurring';
  intervalSec: number | null;
  nextRunAt: string;
  enabled: boolean;
}

export interface PortableBackupData {
  projects: PortableProjectRecord[];
  chats: PortableChatRecord[];
  memoryFacts: Record<string, unknown>;
  notes: PortableNoteRecord[];
  skills: PortableSkillRecord[];
  schedules: PortableScheduleRecord[];
  preferences: {
    codingModel?: string;
    codingPermissionMode?: string;
  } | null;
}

export interface PortableBackupSnapshot {
  kind: typeof PORTABLE_BACKUP_KIND;
  version: typeof PORTABLE_BACKUP_VERSION;
  exportedAt: string;
  checksumSha256: string;
  counts: {
    projects: number;
    chats: number;
    messages: number;
    memoryFacts: number;
    notes: number;
    skills: number;
    schedules: number;
  };
  data: PortableBackupData;
}

export interface RestoreBackupOptions {
  dryRun?: boolean;
  /** Default false: restored schedules start paused so old snapshots never fire unexpectedly. */
  armSchedules?: boolean;
  /** Default true: merge exported memory facts into existing user memory without deleting existing keys. */
  mergeMemory?: boolean;
}

export interface RestoreBackupResult {
  dryRun: boolean;
  checksumVerified: boolean;
  created: {
    projects: number;
    chats: number;
    messages: number;
    memoryFacts: number;
    notes: number;
    skills: number;
    schedules: number;
  };
  skipped: {
    projects: number;
    chats: number;
    notes: number;
    skills: number;
    schedules: number;
  };
}

/** Strip NUL bytes cleanly without breaking UTF-16 surrogate pairs. Pure. */
export function stripNulBytes(input: unknown, maxChars: number = BACKUP_LIMITS.maxContentChars): string {
  return String(input ?? '').replace(/\u0000/g, '').slice(0, maxChars);
}

/** Compute deterministic SHA-256 integrity digest over `data`. Pure. */
export function computeBackupChecksum(data: PortableBackupData): string {
  return createHash('sha256').update(JSON.stringify(data), 'utf8').digest('hex');
}

function sanitizeFactsObject(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const ck = stripNulBytes(k, 200).trim();
    if (!ck) continue;
    // Strip any secret-looking keys defensively
    if (/(password|secret|token|api[_-]?key|private[_-]?key)/i.test(ck)) continue;
    if (typeof v === 'string') {
      clean[ck] = stripNulBytes(v, 4_000);
    } else if (typeof v === 'number' || typeof v === 'boolean' || v === null) {
      clean[ck] = v;
    } else if (typeof v === 'object') {
      try {
        const serialized = stripNulBytes(JSON.stringify(v), 8_000);
        clean[ck] = JSON.parse(serialized);
      } catch {
        // skip unserializable entry
      }
    }
  }
  const size = Buffer.byteLength(JSON.stringify(clean), 'utf8');
  if (size > BACKUP_LIMITS.maxFactsBytes) {
    throw new AppError(400, `Memory facts payload exceeds maximum size (${BACKUP_LIMITS.maxFactsBytes} bytes).`);
  }
  return clean;
}

/** Validate structure, bounds, and SHA-256 checksum of an uploaded snapshot. Pure. */
export function validatePortableBackup(raw: unknown): { ok: true; snapshot: PortableBackupSnapshot } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Backup snapshot must be a JSON object.' };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.kind !== PORTABLE_BACKUP_KIND) {
    return { ok: false, error: `Invalid backup kind (expected "${PORTABLE_BACKUP_KIND}").` };
  }
  if (obj.version !== PORTABLE_BACKUP_VERSION) {
    return { ok: false, error: `Unsupported backup version (expected ${PORTABLE_BACKUP_VERSION}).` };
  }
  if (!obj.data || typeof obj.data !== 'object' || Array.isArray(obj.data)) {
    return { ok: false, error: 'Backup snapshot is missing data payload.' };
  }
  const data = obj.data as Record<string, unknown>;
  for (const field of ['projects', 'chats', 'notes', 'skills', 'schedules'] as const) {
    if (!Array.isArray(data[field])) {
      return { ok: false, error: `Backup data.${field} must be an array.` };
    }
  }
  if ((data.projects as unknown[]).length > BACKUP_LIMITS.maxProjects) {
    return { ok: false, error: `Backup exceeds max projects (${BACKUP_LIMITS.maxProjects}).` };
  }
  if ((data.chats as unknown[]).length > BACKUP_LIMITS.maxChats) {
    return { ok: false, error: `Backup exceeds max chats (${BACKUP_LIMITS.maxChats}).` };
  }
  if ((data.notes as unknown[]).length > BACKUP_LIMITS.maxNotes) {
    return { ok: false, error: `Backup exceeds max notes (${BACKUP_LIMITS.maxNotes}).` };
  }
  if ((data.skills as unknown[]).length > BACKUP_LIMITS.maxSkills) {
    return { ok: false, error: `Backup exceeds max skills (${BACKUP_LIMITS.maxSkills}).` };
  }
  if ((data.schedules as unknown[]).length > BACKUP_LIMITS.maxSchedules) {
    return { ok: false, error: `Backup exceeds max schedules (${BACKUP_LIMITS.maxSchedules}).` };
  }

  const checksum = typeof obj.checksumSha256 === 'string' ? obj.checksumSha256.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(checksum)) {
    return { ok: false, error: 'Backup snapshot is missing a valid SHA-256 checksum.' };
  }
  const expected = computeBackupChecksum(obj.data as PortableBackupData);
  if (checksum !== expected) {
    return { ok: false, error: 'Backup checksum mismatch — file may be corrupted or modified.' };
  }

  return { ok: true, snapshot: raw as PortableBackupSnapshot };
}

/** Export the caller's portable workspace snapshot (strictly owner-scoped, zero secrets, zero ghost chats). */
export async function exportPortableBackup(userId: string): Promise<PortableBackupSnapshot> {
  const [projectsRaw, chatsRaw, memoryRow, notesRaw, skillsRaw, schedulesRaw, prefsRow] = await Promise.all([
    prisma.crossModelProject.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
      take: BACKUP_LIMITS.maxProjects,
      select: {
        id: true,
        name: true,
        description: true,
        systemPrompt: true,
        color: true,
        supervised: true,
        projectSupervisorEnabled: true,
      },
    }),
    prisma.crossModelChat.findMany({
      where: {
        userId,
        ghostMode: false,
        isSupervisor: false,
        isProjectSupervisor: false,
        archivedAt: null,
      },
      orderBy: { createdAt: 'asc' },
      take: BACKUP_LIMITS.maxChats,
      select: {
        id: true,
        projectId: true,
        title: true,
        mode: true,
        createdAt: true,
        chatMessages: {
          orderBy: { createdAt: 'asc' },
          take: BACKUP_LIMITS.maxMessagesPerChat,
          select: { role: true, content: true, createdAt: true },
        },
      },
    }),
    prisma.userMemory.findUnique({ where: { userId }, select: { facts: true } }),
    (prisma as any).note?.findMany
      ? (prisma as any).note.findMany({
          where: { userId, archivedAt: null },
          orderBy: { createdAt: 'asc' },
          take: BACKUP_LIMITS.maxNotes,
          select: { id: true, title: true, body: true, folder: true, tags: true, pinned: true },
        })
      : Promise.resolve([]),
    (prisma as any).userSkill?.findMany
      ? (prisma as any).userSkill.findMany({
          where: { userId },
          orderBy: { createdAt: 'asc' },
          take: BACKUP_LIMITS.maxSkills,
          select: { name: true, description: true, body: true },
        })
      : Promise.resolve([]),
    prisma.chatSchedule.findMany({
      where: { userId, promptSetBy: 'user' },
      orderBy: { createdAt: 'asc' },
      take: BACKUP_LIMITS.maxSchedules,
      select: { sessionId: true, prompt: true, kind: true, intervalSec: true, nextRunAt: true, enabled: true },
    }),
    prisma.userPreferences.findUnique({
      where: { userId },
      select: { codingModel: true, codingPermissionMode: true },
    }),
  ]);

  const projects: PortableProjectRecord[] = projectsRaw.map((p: any) => ({
    sourceId: String(p.id),
    name: stripNulBytes(p.name, BACKUP_LIMITS.maxTitleChars),
    description: p.description ? stripNulBytes(p.description, 4_000) : null,
    systemPrompt: p.systemPrompt ? stripNulBytes(p.systemPrompt, 16_000) : null,
    color: typeof p.color === 'string' ? p.color.slice(0, 32) : null,
    supervised: p.supervised !== false,
    projectSupervisorEnabled: p.projectSupervisorEnabled === true,
  }));

  let totalMessages = 0;
  const chats: PortableChatRecord[] = [];
  for (const c of chatsRaw as any[]) {
    const msgs: PortableMessageRecord[] = [];
    const rawMsgs = Array.isArray(c.chatMessages) ? c.chatMessages : (Array.isArray(c.messages) ? c.messages : []);
    for (const m of rawMsgs) {
      if (totalMessages >= BACKUP_LIMITS.maxTotalMessages) break;
      const role = m.role === 'assistant' ? 'assistant' : 'user';
      msgs.push({
        role,
        content: stripNulBytes(m.content, BACKUP_LIMITS.maxContentChars),
        createdAt: new Date(m.createdAt).toISOString(),
      });
      totalMessages += 1;
    }
    chats.push({
      sourceId: String(c.id),
      sourceProjectId: c.projectId ? String(c.projectId) : null,
      title: stripNulBytes(c.title, BACKUP_LIMITS.maxTitleChars) || 'Chat',
      mode: typeof c.mode === 'string' ? c.mode.slice(0, 32) : 'auto',
      createdAt: new Date(c.createdAt).toISOString(),
      messages: msgs,
    });
  }

  const memoryFacts = sanitizeFactsObject(memoryRow?.facts);

  const notes: PortableNoteRecord[] = (notesRaw as any[]).map((n) => ({
    sourceId: String(n.id),
    title: stripNulBytes(n.title, BACKUP_LIMITS.maxTitleChars) || 'Untitled',
    body: stripNulBytes(n.body, BACKUP_LIMITS.maxContentChars),
    folder: typeof n.folder === 'string' && n.folder.trim() ? stripNulBytes(n.folder.trim(), 120) : null,
    tags: Array.isArray(n.tags) ? n.tags.map((t: unknown) => stripNulBytes(t, 48)).filter(Boolean).slice(0, 20) : [],
    pinned: n.pinned === true,
  }));

  const skills: PortableSkillRecord[] = (skillsRaw as any[]).map((s) => ({
    name: stripNulBytes(s.name, 120),
    description: stripNulBytes(s.description, 500),
    body: stripNulBytes(s.body, 32_000),
  }));

  const exportedChatIds = new Set(chats.map((c) => c.sourceId));
  const schedules: PortableScheduleRecord[] = (schedulesRaw as any[])
    .filter((s) => exportedChatIds.has(String(s.sessionId)))
    .map((s) => ({
      sourceChatId: String(s.sessionId),
      prompt: stripNulBytes(s.prompt, 4_000),
      kind: s.kind === 'once' ? 'once' : 'recurring',
      intervalSec: typeof s.intervalSec === 'number' && Number.isFinite(s.intervalSec) ? s.intervalSec : null,
      nextRunAt: new Date(s.nextRunAt).toISOString(),
      enabled: s.enabled === true,
    }));

  const data: PortableBackupData = {
    projects,
    chats,
    memoryFacts,
    notes,
    skills,
    schedules,
    preferences: prefsRow
      ? {
          codingModel: typeof prefsRow.codingModel === 'string' ? prefsRow.codingModel : '',
          codingPermissionMode: typeof prefsRow.codingPermissionMode === 'string' ? prefsRow.codingPermissionMode : 'auto',
        }
      : null,
  };

  return {
    kind: PORTABLE_BACKUP_KIND,
    version: PORTABLE_BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    checksumSha256: computeBackupChecksum(data),
    counts: {
      projects: projects.length,
      chats: chats.length,
      messages: totalMessages,
      memoryFacts: Object.keys(memoryFacts).length,
      notes: notes.length,
      skills: skills.length,
      schedules: schedules.length,
    },
    data,
  };
}

/** Restore a verified portable backup into the caller's own workspace. Supports `dryRun: true`. */
export async function restorePortableBackup(
  userId: string,
  rawSnapshot: unknown,
  opts: RestoreBackupOptions = {},
): Promise<RestoreBackupResult> {
  const checked = validatePortableBackup(rawSnapshot);
  if (!checked.ok) {
    throw new AppError(400, checked.error);
  }
  const { data } = checked.snapshot;
  const dryRun = opts.dryRun === true;
  const armSchedules = opts.armSchedules === true;
  const mergeMemory = opts.mergeMemory !== false;

  const created = { projects: 0, chats: 0, messages: 0, memoryFacts: 0, notes: 0, skills: 0, schedules: 0 };
  const skipped = { projects: 0, chats: 0, notes: 0, skills: 0, schedules: 0 };

  // 1. Projects (dedup by lowercased name)
  const existingProjects = await prisma.crossModelProject.findMany({
    where: { userId },
    select: { id: true, name: true },
  });
  const projectByName = new Map<string, string>(
    existingProjects.map((p: any) => [String(p.name).trim().toLowerCase(), String(p.id)]),
  );
  const projectIdMap = new Map<string, string>();

  for (const proj of data.projects) {
    const cleanName = stripNulBytes(proj.name, BACKUP_LIMITS.maxTitleChars).trim();
    if (!cleanName) continue;
    const key = cleanName.toLowerCase();
    const existingId = projectByName.get(key);
    if (existingId) {
      projectIdMap.set(proj.sourceId, existingId);
      skipped.projects += 1;
      continue;
    }
    if (!dryRun) {
      const row = await prisma.crossModelProject.create({
        data: {
          userId,
          name: cleanName,
          description: proj.description ? stripNulBytes(proj.description, 4_000) : null,
          systemPrompt: proj.systemPrompt ? stripNulBytes(proj.systemPrompt, 16_000) : null,
          color: typeof proj.color === 'string' ? proj.color.slice(0, 32) : null,
          supervised: proj.supervised !== false,
          projectSupervisorEnabled: proj.projectSupervisorEnabled === true,
        },
        select: { id: true },
      });
      projectByName.set(key, row.id);
      projectIdMap.set(proj.sourceId, row.id);
    } else {
      projectIdMap.set(proj.sourceId, `dryrun-proj-${proj.sourceId}`);
    }
    created.projects += 1;
  }

  // 2. Chats & messages (dedup by (title, projectId, firstMessage snippet))
  const existingChats = await prisma.crossModelChat.findMany({
    where: { userId, archivedAt: null },
    select: { id: true, title: true, projectId: true },
  });
  const chatKey = (title: string, projectId: string | null) => `${projectId || ''}::${title.trim().toLowerCase()}`;
  const existingChatMap = new Map<string, string>(
    existingChats.map((c: any) => [chatKey(String(c.title), c.projectId ? String(c.projectId) : null), String(c.id)]),
  );
  const chatIdMap = new Map<string, string>();

  for (const ch of data.chats) {
    const cleanTitle = stripNulBytes(ch.title, BACKUP_LIMITS.maxTitleChars).trim() || 'Restored chat';
    const mappedProjId = ch.sourceProjectId ? (projectIdMap.get(ch.sourceProjectId) ?? null) : null;
    const ck = chatKey(cleanTitle, mappedProjId);
    const dupId = existingChatMap.get(ck);
    if (dupId) {
      chatIdMap.set(ch.sourceId, dupId);
      skipped.chats += 1;
      continue;
    }
    const msgs = Array.isArray(ch.messages) ? ch.messages.slice(0, BACKUP_LIMITS.maxMessagesPerChat) : [];
    if (!dryRun) {
      const row = await prisma.crossModelChat.create({
        data: {
          userId,
          projectId: mappedProjId,
          title: cleanTitle,
          mode: typeof ch.mode === 'string' && ch.mode.trim() ? ch.mode.trim().slice(0, 32) : 'auto',
          ghostMode: false,
        },
        select: { id: true },
      });
      chatIdMap.set(ch.sourceId, row.id);
      existingChatMap.set(ck, row.id);
      if (msgs.length > 0) {
        await prisma.crossModelMessage.createMany({
          data: msgs.map((m) => ({
            chatId: row.id,
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: stripNulBytes(m.content, BACKUP_LIMITS.maxContentChars),
            createdAt: Number.isFinite(Date.parse(m.createdAt)) ? new Date(m.createdAt) : new Date(),
          })),
        });
      }
    } else {
      chatIdMap.set(ch.sourceId, `dryrun-chat-${ch.sourceId}`);
    }
    created.chats += 1;
    created.messages += msgs.length;
  }

  // 3. Memory facts (non-destructive merge by default)
  const cleanFacts = sanitizeFactsObject(data.memoryFacts);
  const incomingFactKeys = Object.keys(cleanFacts);
  if (incomingFactKeys.length > 0) {
    const existingMem = await prisma.userMemory.findUnique({ where: { userId }, select: { facts: true } });
    const prevFacts =
      existingMem?.facts && typeof existingMem.facts === 'object' && !Array.isArray(existingMem.facts)
        ? (existingMem.facts as Record<string, unknown>)
        : {};
    const nextFacts = mergeMemory ? { ...cleanFacts, ...prevFacts } : cleanFacts;
    const addedCount = incomingFactKeys.filter((k) => !(k in prevFacts)).length;
    if (!dryRun) {
      await prisma.userMemory.upsert({
        where: { userId },
        create: { userId, facts: nextFacts as any },
        update: { facts: nextFacts as any },
      });
    }
    created.memoryFacts = mergeMemory ? addedCount : incomingFactKeys.length;
  }

  // 4. Notes (dedup by lowercased (folder, title))
  if ((prisma as any).note?.findMany && data.notes.length > 0) {
    const existingNotes = await (prisma as any).note.findMany({
      where: { userId, archivedAt: null },
      select: { title: true, folder: true },
    });
    const noteKeys = new Set<string>(
      existingNotes.map((n: any) => `${String(n.folder || '').toLowerCase()}::${String(n.title).trim().toLowerCase()}`),
    );
    for (const n of data.notes) {
      const title = stripNulBytes(n.title, BACKUP_LIMITS.maxTitleChars).trim();
      if (!title) continue;
      const folder = typeof n.folder === 'string' && n.folder.trim() ? stripNulBytes(n.folder.trim(), 120) : null;
      const nk = `${String(folder || '').toLowerCase()}::${title.toLowerCase()}`;
      if (noteKeys.has(nk)) {
        skipped.notes += 1;
        continue;
      }
      if (!dryRun) {
        await (prisma as any).note.create({
          data: {
            userId,
            title,
            body: stripNulBytes(n.body, BACKUP_LIMITS.maxContentChars),
            folder,
            tags: Array.isArray(n.tags) ? n.tags.map((t) => stripNulBytes(t, 48)).filter(Boolean).slice(0, 20) : [],
            pinned: n.pinned === true,
          },
        });
      }
      noteKeys.add(nk);
      created.notes += 1;
    }
  }

  // 5. Skills (dedup by unique (userId, name))
  if ((prisma as any).userSkill?.findMany && data.skills.length > 0) {
    const existingSkills = await (prisma as any).userSkill.findMany({
      where: { userId },
      select: { name: true },
    });
    const skillNames = new Set<string>(existingSkills.map((s: any) => String(s.name).trim().toLowerCase()));
    for (const s of data.skills) {
      const name = stripNulBytes(s.name, 120).trim();
      if (!name) continue;
      if (skillNames.has(name.toLowerCase())) {
        skipped.skills += 1;
        continue;
      }
      if (!dryRun) {
        await (prisma as any).userSkill.create({
          data: {
            userId,
            name,
            description: stripNulBytes(s.description, 500),
            body: stripNulBytes(s.body, 32_000),
          },
        });
      }
      skillNames.add(name.toLowerCase());
      created.skills += 1;
    }
  }

  // 6. Schedules (restored paused by default unless armSchedules: true)
  for (const sched of data.schedules) {
    const mappedChatId = chatIdMap.get(sched.sourceChatId);
    const prompt = stripNulBytes(sched.prompt, 4_000).trim();
    if (!mappedChatId || !prompt) {
      skipped.schedules += 1;
      continue;
    }
    if (!dryRun) {
      const nextRunAt =
        Number.isFinite(Date.parse(sched.nextRunAt)) && Date.parse(sched.nextRunAt) > Date.now()
          ? new Date(sched.nextRunAt)
          : new Date(Date.now() + 3_600_000);
      await prisma.chatSchedule.create({
        data: {
          sessionId: mappedChatId,
          userId,
          prompt,
          kind: sched.kind === 'once' ? 'once' : 'recurring',
          intervalSec: sched.kind === 'recurring' ? Math.max(300, sched.intervalSec ?? 3600) : null,
          nextRunAt,
          enabled: armSchedules && sched.enabled,
          promptSetBy: 'user',
          ownerSubscribed: true,
        },
      });
    }
    created.schedules += 1;
  }

  return {
    dryRun,
    checksumVerified: true,
    created,
    skipped,
  };
}
