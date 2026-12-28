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
 *   - Restored schedules AND project supervisors default to paused/off unless
 *     `armSchedules: true` is explicitly passed, so restoring an old backup never
 *     triggers an unexpected run storm.
 *   - Restored skills run through ENG-20 `scanSkill` (blocking findings refused),
 *     `SKILL_NAME_RE`, installed-registry clash checks, and `USER_SKILL_LIMITS.maxPerUser`
 *     (50) under a per-user advisory lock.
 *   - Restored notes enforce `NOTE_LIMITS` (title, body, folder, tags, 2,000-note cap)
 *     and create initial `NoteRevision` rows.
 *   - Checksum is integrity-only (detects corruption/truncation), not cryptographic
 *     authenticity; always treat uploaded snapshots as untrusted input.
 *   - Idempotent restore: re-importing the same snapshot skips already-existing folders,
 *     notes, skills, chats (by content fingerprint), and schedules cleanly, and supports
 *     `dryRun: true` previewing.
 */

import { createHash } from 'crypto';
import prisma from '../../../config/database';
import { AppError } from '../../../middleware/app-error';
import { NOTE_LIMITS } from '../notes/note-limits';
import { normalizeFolder, normalizeTags } from '../notes/notes.service';
import { scanTextForSecrets } from '../platform/secret-scan';
import { SKILL_NAME_RE } from '../skills/skill-md';
import { hasInstalledRegistrySkillNamed } from '../skills/skill-registry.service';
import { scanSkill } from '../skills/skill-scan';
import { scanRowData } from '../skills/skill-scan-records';
import { USER_SKILL_LIMITS } from '../skills/user-skills.service';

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
  maxFactValueBytes: 8_000,
  maxFactsBytes: 512 * 1024,
});

const VALID_PERMISSION_MODES = new Set(['auto', 'plan', 'ask']);
const SECRET_FACT_KEY_RE = /(password|passwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|auth[_-]?header|bearer|credential|cookie|session[_-]?id|webhook[_-]?url|ssh[_-]?key|signing[_-]?key|master[_-]?key)/i;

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
  maxRuns?: number | null;
  expiresAt?: string | null;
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

export interface PortableBackupTruncated {
  projects: boolean;
  chats: boolean;
  messages: boolean;
  notes: boolean;
  skills: boolean;
  schedules: boolean;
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
  truncated?: PortableBackupTruncated;
  data: PortableBackupData;
}

export interface RestoreBackupOptions {
  dryRun?: boolean;
  /** Default false: restored schedules & project supervisors start paused/off so old snapshots never fire unexpectedly. */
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
  /** Non-fatal restore notices (e.g., skills blocked by ENG-20 scan or cap limits reached). */
  warnings?: string[];
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Strip NUL bytes cleanly without breaking UTF-16 surrogate pairs. Pure. */
export function stripNulBytes(input: unknown, maxChars: number = BACKUP_LIMITS.maxContentChars): string {
  return String(input ?? '').replace(/\u0000/g, '').slice(0, maxChars);
}

/** Trim UTF-8 string to fit `maxBytes` without splitting surrogate pairs or multi-byte code points. Pure. */
function trimUtf8Bytes(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  let lo = 0;
  let hi = input.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(input.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let cut = input.slice(0, lo);
  // Avoid leaving an unpaired high surrogate at the end
  if (cut.length > 0) {
    const code = cut.charCodeAt(cut.length - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut = cut.slice(0, -1);
  }
  return cut;
}

/** Compute deterministic SHA-256 integrity digest over `data`. Pure. */
export function computeBackupChecksum(data: PortableBackupData): string {
  return createHash('sha256').update(JSON.stringify(data), 'utf8').digest('hex');
}

function sanitizeNestedValue(raw: unknown, depth: number): unknown {
  if (depth > 8) return undefined;
  if (raw === null || typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string') {
    const clean = stripNulBytes(raw, 4_000);
    if (scanTextForSecrets(clean).length > 0) return undefined;
    return clean;
  }
  if (Array.isArray(raw)) {
    const out: unknown[] = [];
    for (const item of raw.slice(0, 200)) {
      const cleaned = sanitizeNestedValue(item, depth + 1);
      if (cleaned !== undefined) out.push(cleaned);
    }
    return out;
  }
  if (isPlainObject(raw)) {
    const entries = Object.entries(raw);
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      const ck = stripNulBytes(k, 200).trim();
      if (!ck || SECRET_FACT_KEY_RE.test(ck)) continue;
      const cleaned = sanitizeNestedValue(v, depth + 1);
      if (cleaned !== undefined) out[ck] = cleaned;
    }
    if (entries.length > 0 && Object.keys(out).length === 0) return undefined;
    return out;
  }
  return undefined;
}

function sanitizeFactsObject(raw: unknown): Record<string, unknown> {
  if (!isPlainObject(raw)) return {};
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    const ck = stripNulBytes(k, 200).trim();
    if (!ck) continue;
    if (SECRET_FACT_KEY_RE.test(ck)) continue;
    const cleaned = sanitizeNestedValue(v, 0);
    if (cleaned === undefined) continue;
    try {
      const serialized = JSON.stringify(cleaned);
      if (Buffer.byteLength(serialized, 'utf8') > BACKUP_LIMITS.maxFactValueBytes) continue;
      clean[ck] = cleaned;
    } catch {
      // skip unserializable entry
    }
  }
  const size = Buffer.byteLength(JSON.stringify(clean), 'utf8');
  if (size > BACKUP_LIMITS.maxFactsBytes) {
    throw new AppError(400, `Memory facts payload exceeds maximum size (${BACKUP_LIMITS.maxFactsBytes} bytes).`);
  }
  return clean;
}

function chatFingerprint(
  projectId: string | null,
  title: string,
  msgCount: number,
  firstMessage: string | null,
  createdAtIso?: string | null,
): string {
  const normTitle = title.trim().toLowerCase();
  if (msgCount === 0) {
    const stamp = createdAtIso && Number.isFinite(Date.parse(createdAtIso)) ? new Date(createdAtIso).toISOString() : '';
    return `${projectId || ''}::${normTitle}::0::${stamp}`;
  }
  const snippet = stripNulBytes(firstMessage ?? '', 160).trim().toLowerCase().replace(/\s+/g, ' ');
  return `${projectId || ''}::${normTitle}::${msgCount}::${snippet}`;
}

function scheduleFingerprint(
  sessionId: string,
  prompt: string,
  kind: string,
  intervalSec: number | null,
): string {
  const normPrompt = prompt.trim().toLowerCase().replace(/\s+/g, ' ');
  return `${sessionId}::${kind}::${intervalSec ?? 'null'}::${normPrompt}`;
}

/** Validate structure, element types, bounds, and SHA-256 checksum of an uploaded snapshot. Pure. */
export function validatePortableBackup(raw: unknown): { ok: true; snapshot: PortableBackupSnapshot } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Backup snapshot must be a JSON object.' };
  }
  if (raw.kind !== PORTABLE_BACKUP_KIND) {
    return { ok: false, error: `Invalid backup kind (expected "${PORTABLE_BACKUP_KIND}").` };
  }
  if (raw.version !== PORTABLE_BACKUP_VERSION) {
    return { ok: false, error: `Unsupported backup version (expected ${PORTABLE_BACKUP_VERSION}).` };
  }
  if (!isPlainObject(raw.data)) {
    return { ok: false, error: 'Backup snapshot is missing data payload.' };
  }
  const data = raw.data;
  for (const field of ['projects', 'chats', 'notes', 'skills', 'schedules'] as const) {
    const list = data[field];
    if (!Array.isArray(list)) {
      return { ok: false, error: `Backup data.${field} must be an array.` };
    }
    for (let i = 0; i < list.length; i += 1) {
      if (!isPlainObject(list[i])) {
        return { ok: false, error: `Backup data.${field}[${i}] must be a JSON object.` };
      }
    }
  }
  if (data.memoryFacts !== undefined && !isPlainObject(data.memoryFacts)) {
    return { ok: false, error: 'Backup data.memoryFacts must be a JSON object.' };
  }
  if (data.preferences !== undefined && data.preferences !== null && !isPlainObject(data.preferences)) {
    return { ok: false, error: 'Backup data.preferences must be a JSON object or null.' };
  }

  const projects = data.projects as Record<string, unknown>[];
  const chats = data.chats as Record<string, unknown>[];
  const notes = data.notes as Record<string, unknown>[];
  const skills = data.skills as Record<string, unknown>[];
  const schedules = data.schedules as Record<string, unknown>[];

  if (projects.length > BACKUP_LIMITS.maxProjects) {
    return { ok: false, error: `Backup exceeds max projects (${BACKUP_LIMITS.maxProjects}).` };
  }
  if (chats.length > BACKUP_LIMITS.maxChats) {
    return { ok: false, error: `Backup exceeds max chats (${BACKUP_LIMITS.maxChats}).` };
  }
  if (notes.length > BACKUP_LIMITS.maxNotes) {
    return { ok: false, error: `Backup exceeds max notes (${BACKUP_LIMITS.maxNotes}).` };
  }
  if (skills.length > BACKUP_LIMITS.maxSkills) {
    return { ok: false, error: `Backup exceeds max skills (${BACKUP_LIMITS.maxSkills}).` };
  }
  if (schedules.length > BACKUP_LIMITS.maxSchedules) {
    return { ok: false, error: `Backup exceeds max schedules (${BACKUP_LIMITS.maxSchedules}).` };
  }

  for (let i = 0; i < chats.length; i += 1) {
    const msgs = chats[i].messages;
    if (msgs !== undefined) {
      if (!Array.isArray(msgs)) {
        return { ok: false, error: `Backup data.chats[${i}].messages must be an array.` };
      }
      for (let j = 0; j < msgs.length; j += 1) {
        if (!isPlainObject(msgs[j])) {
          return { ok: false, error: `Backup data.chats[${i}].messages[${j}] must be a JSON object.` };
        }
      }
    }
  }

  const checksum = typeof raw.checksumSha256 === 'string' ? raw.checksumSha256.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{64}$/.test(checksum)) {
    return { ok: false, error: 'Backup snapshot is missing a valid SHA-256 checksum.' };
  }
  const expected = computeBackupChecksum(raw.data as unknown as PortableBackupData);
  if (checksum !== expected) {
    return { ok: false, error: 'Backup checksum mismatch — file may be corrupted or modified.' };
  }

  return { ok: true, snapshot: raw as unknown as PortableBackupSnapshot };
}

/** Export the caller's portable workspace snapshot (strictly owner-scoped, zero secrets, zero ghost chats). */
export async function exportPortableBackup(userId: string): Promise<PortableBackupSnapshot> {
  const [projectsQuery, chatsQuery, memoryRow, notesQuery, skillsQuery, schedulesQuery, prefsRow] = await Promise.all([
    prisma.crossModelProject.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
      take: BACKUP_LIMITS.maxProjects + 1,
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
    // Fetch the NEWEST `maxChats` (+1 for truncation detection), then reverse to chronological order.
    prisma.crossModelChat.findMany({
      where: {
        userId,
        ghostMode: false,
        isSupervisor: false,
        isProjectSupervisor: false,
        archivedAt: null,
      },
      orderBy: { createdAt: 'desc' },
      take: BACKUP_LIMITS.maxChats + 1,
      select: {
        id: true,
        projectId: true,
        title: true,
        mode: true,
        createdAt: true,
        ...(typeof (prisma.crossModelMessage as any)?.findMany === 'function'
          ? {}
          : {
              chatMessages: {
                orderBy: { createdAt: 'desc' as const },
                take: BACKUP_LIMITS.maxMessagesPerChat + 1,
                select: { role: true, content: true, createdAt: true },
              },
            }),
      },
    }),
    prisma.userMemory.findUnique({ where: { userId }, select: { facts: true } }),
    (prisma as any).note?.findMany
      ? (prisma as any).note.findMany({
          where: { userId, archivedAt: null },
          orderBy: { createdAt: 'desc' },
          take: BACKUP_LIMITS.maxNotes + 1,
          select: { id: true, title: true, body: true, folder: true, tags: true, pinned: true },
        })
      : Promise.resolve([]),
    (prisma as any).userSkill?.findMany
      ? (prisma as any).userSkill.findMany({
          where: { userId },
          orderBy: { createdAt: 'asc' },
          take: BACKUP_LIMITS.maxSkills + 1,
          select: { name: true, description: true, body: true },
        })
      : Promise.resolve([]),
    prisma.chatSchedule.findMany({
      where: { userId, promptSetBy: 'user' },
      orderBy: { createdAt: 'desc' },
      take: BACKUP_LIMITS.maxSchedules + 1,
      select: {
        sessionId: true,
        prompt: true,
        kind: true,
        intervalSec: true,
        nextRunAt: true,
        enabled: true,
        maxRuns: true,
        expiresAt: true,
      },
    }),
    prisma.userPreferences.findUnique({
      where: { userId },
      select: { codingModel: true, codingPermissionMode: true },
    }),
  ]);

  const truncated: PortableBackupTruncated = {
    projects: projectsQuery.length > BACKUP_LIMITS.maxProjects,
    chats: chatsQuery.length > BACKUP_LIMITS.maxChats,
    messages: false,
    notes: (notesQuery as any[]).length > BACKUP_LIMITS.maxNotes,
    skills: (skillsQuery as any[]).length > BACKUP_LIMITS.maxSkills,
    schedules: schedulesQuery.length > BACKUP_LIMITS.maxSchedules,
  };

  const projectsRaw = projectsQuery.slice(0, BACKUP_LIMITS.maxProjects);
  const chatsNewest = (chatsQuery as any[]).slice(0, BACKUP_LIMITS.maxChats);
  const notesRaw = (notesQuery as any[]).slice(0, BACKUP_LIMITS.maxNotes).reverse();
  const skillsRaw = (skillsQuery as any[]).slice(0, BACKUP_LIMITS.maxSkills);
  const schedulesRaw = schedulesQuery.slice(0, BACKUP_LIMITS.maxSchedules).reverse();

  const projects: PortableProjectRecord[] = projectsRaw.map((p: any) => ({
    sourceId: String(p.id),
    name: stripNulBytes(p.name, BACKUP_LIMITS.maxTitleChars),
    description: p.description ? stripNulBytes(p.description, 4_000) : null,
    systemPrompt: p.systemPrompt ? stripNulBytes(p.systemPrompt, 16_000) : null,
    color: typeof p.color === 'string' ? p.color.slice(0, 32) : null,
    supervised: p.supervised !== false,
    projectSupervisorEnabled: p.projectSupervisorEnabled === true,
  }));

  // Load messages bounded by `maxTotalMessages` newest-chat-first so DB I/O never exceeds the budget.
  let totalMessages = 0;
  const hasMessageFindMany = typeof (prisma.crossModelMessage as any)?.findMany === 'function';
  const chatsChrono: PortableChatRecord[] = [];
  for (const c of chatsNewest) {
    const remaining = BACKUP_LIMITS.maxTotalMessages - totalMessages;
    let rawMsgs: any[] = [];
    if (remaining > 0) {
      const fetchCap = Math.min(BACKUP_LIMITS.maxMessagesPerChat, remaining);
      if (hasMessageFindMany) {
        const fetched = await prisma.crossModelMessage.findMany({
          where: { chatId: c.id },
          orderBy: { createdAt: 'desc' },
          take: fetchCap + 1,
          select: { role: true, content: true, createdAt: true },
        });
        if (fetched.length > fetchCap) truncated.messages = true;
        rawMsgs = fetched.slice(0, fetchCap).reverse();
      } else {
        const embedded = Array.isArray(c.chatMessages) ? [...c.chatMessages] : (Array.isArray(c.messages) ? [...c.messages] : []);
        embedded.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
        if (embedded.length > fetchCap) truncated.messages = true;
        rawMsgs = embedded.slice(0, fetchCap).reverse();
      }
    } else if (hasMessageFindMany) {
      const extra = await prisma.crossModelMessage.findMany({
        where: { chatId: c.id },
        take: 1,
        select: { id: true },
      });
      if (extra.length > 0) truncated.messages = true;
    } else if ((Array.isArray(c.chatMessages) && c.chatMessages.length > 0) || (Array.isArray(c.messages) && c.messages.length > 0)) {
      truncated.messages = true;
    }

    const msgs: PortableMessageRecord[] = rawMsgs.map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: stripNulBytes(m.content, BACKUP_LIMITS.maxContentChars),
      createdAt: new Date(m.createdAt).toISOString(),
    }));
    totalMessages += msgs.length;

    chatsChrono.push({
      sourceId: String(c.id),
      sourceProjectId: c.projectId ? String(c.projectId) : null,
      title: stripNulBytes(c.title, BACKUP_LIMITS.maxTitleChars) || 'Chat',
      mode: typeof c.mode === 'string' ? c.mode.slice(0, 32) : 'auto',
      createdAt: new Date(c.createdAt).toISOString(),
      messages: msgs,
    });
  }
  const chats = chatsChrono.reverse();

  const memoryFacts = sanitizeFactsObject(memoryRow?.facts);

  const notes: PortableNoteRecord[] = notesRaw.map((n) => ({
    sourceId: String(n.id),
    title: stripNulBytes(n.title, NOTE_LIMITS.titleMax).replace(/[\r\n]+/g, ' ').trim() || 'Untitled',
    body: stripNulBytes(n.body, NOTE_LIMITS.bodyMax),
    folder: normalizeFolder(stripNulBytes(n.folder ?? '', NOTE_LIMITS.folderMax)),
    tags: normalizeTags(Array.isArray(n.tags) ? n.tags.map((t: unknown) => stripNulBytes(t, NOTE_LIMITS.tagMax)) : []),
    pinned: n.pinned === true,
  }));

  const skills: PortableSkillRecord[] = skillsRaw.map((s) => ({
    name: stripNulBytes(s.name, 120),
    description: stripNulBytes(s.description, USER_SKILL_LIMITS.descriptionMax),
    body: trimUtf8Bytes(stripNulBytes(s.body, BACKUP_LIMITS.maxContentChars), USER_SKILL_LIMITS.bodyMaxBytes),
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
      ...(typeof s.maxRuns === 'number' && Number.isInteger(s.maxRuns) && s.maxRuns > 0 ? { maxRuns: s.maxRuns } : {}),
      ...(s.expiresAt && Number.isFinite(new Date(s.expiresAt).getTime()) ? { expiresAt: new Date(s.expiresAt).toISOString() } : {}),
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
          codingModel: typeof prefsRow.codingModel === 'string' ? stripNulBytes(prefsRow.codingModel, 120) : '',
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
    truncated,
    data,
  };
}

async function runInTransaction<T>(fn: (tx: typeof prisma) => Promise<T>): Promise<T> {
  if (typeof (prisma as any).$transaction === 'function') {
    return (prisma as any).$transaction(async (tx: typeof prisma) => fn(tx));
  }
  return fn(prisma);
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
  const warnings: string[] = [];

  // 1. Projects (dedup by lowercased name; projectSupervisorEnabled gated behind armSchedules)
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
          projectSupervisorEnabled: armSchedules && proj.projectSupervisorEnabled === true,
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

  // 2. Chats & messages (dedup by (projectId, title, msgCount, firstMsgSnippet) — never collapse distinct "New chat" rows)
  const existingChats = await prisma.crossModelChat.findMany({
    where: { userId, archivedAt: null },
    select: {
      id: true,
      title: true,
      projectId: true,
      createdAt: true,
      chatMessages: {
        orderBy: { createdAt: 'asc' },
        take: 1,
        select: { content: true },
      },
      _count: { select: { chatMessages: true } },
    },
  });
  const existingChatMap = new Map<string, string>();
  for (const c of existingChats as any[]) {
    const msgs = Array.isArray(c.chatMessages) ? c.chatMessages : [];
    const count = typeof c._count?.chatMessages === 'number' ? c._count.chatMessages : msgs.length;
    const firstContent = msgs[0]?.content ?? null;
    const createdAtIso = c.createdAt ? new Date(c.createdAt).toISOString() : null;
    const fp = chatFingerprint(c.projectId ? String(c.projectId) : null, String(c.title ?? ''), count, firstContent, createdAtIso);
    if (!existingChatMap.has(fp)) existingChatMap.set(fp, String(c.id));
  }
  const chatIdMap = new Map<string, string>();

  for (const ch of data.chats) {
    const cleanTitle = stripNulBytes(ch.title, BACKUP_LIMITS.maxTitleChars).trim() || 'Restored chat';
    const mappedProjId = ch.sourceProjectId ? (projectIdMap.get(ch.sourceProjectId) ?? null) : null;
    const msgs = Array.isArray(ch.messages) ? ch.messages.slice(0, BACKUP_LIMITS.maxMessagesPerChat) : [];
    const firstContent = msgs[0]?.content ?? null;
    const createdAtValid = typeof ch.createdAt === 'string' && Number.isFinite(Date.parse(ch.createdAt))
      ? new Date(ch.createdAt)
      : null;
    const fp = chatFingerprint(mappedProjId, cleanTitle, msgs.length, firstContent, createdAtValid?.toISOString() ?? null);
    const dupId = existingChatMap.get(fp);
    if (dupId) {
      // Only map schedules onto an existing chat when the exact content/timestamp fingerprint matched.
      if (msgs.length > 0 || createdAtValid) {
        chatIdMap.set(ch.sourceId, dupId);
      }
      skipped.chats += 1;
      continue;
    }
    if (!dryRun) {
      const row = await runInTransaction(async (tx) => {
        const createdChat = await tx.crossModelChat.create({
          data: {
            userId,
            projectId: mappedProjId,
            title: cleanTitle,
            mode: typeof ch.mode === 'string' && ch.mode.trim() ? ch.mode.trim().slice(0, 32) : 'auto',
            ghostMode: false,
            ...(createdAtValid ? { createdAt: createdAtValid } : {}),
          },
          select: { id: true },
        });
        if (msgs.length > 0) {
          await tx.crossModelMessage.createMany({
            data: msgs.map((m) => ({
              chatId: createdChat.id,
              role: m.role === 'assistant' ? 'assistant' : 'user',
              content: stripNulBytes(m.content, BACKUP_LIMITS.maxContentChars),
              createdAt: Number.isFinite(Date.parse(m.createdAt)) ? new Date(m.createdAt) : new Date(),
            })),
          });
        }
        return createdChat;
      });
      chatIdMap.set(ch.sourceId, row.id);
      existingChatMap.set(fp, row.id);
    } else {
      chatIdMap.set(ch.sourceId, `dryrun-chat-${ch.sourceId}`);
      existingChatMap.set(fp, `dryrun-chat-${ch.sourceId}`);
    }
    created.chats += 1;
    created.messages += msgs.length;
  }

  // 3. Memory facts (non-destructive merge by default)
  const cleanFacts = sanitizeFactsObject(data.memoryFacts);
  const incomingFactKeys = Object.keys(cleanFacts);
  if (incomingFactKeys.length > 0) {
    const existingMem = await prisma.userMemory.findUnique({ where: { userId }, select: { facts: true } });
    const prevFacts = isPlainObject(existingMem?.facts) ? existingMem.facts : {};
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

  // 4. Notes (enforce NOTE_LIMITS, 2,000-note cap, dedup by (folder, title), create initial NoteRevision)
  if ((prisma as any).note?.findMany && data.notes.length > 0) {
    const [existingNotes, existingTotalNotes] = await Promise.all([
      (prisma as any).note.findMany({
        where: { userId, archivedAt: null },
        select: { title: true, folder: true },
      }),
      typeof (prisma as any).note.count === 'function'
        ? (prisma as any).note.count({ where: { userId } })
        : Promise.resolve(0),
    ]);
    let totalNotes = typeof existingTotalNotes === 'number' && existingTotalNotes > 0
      ? existingTotalNotes
      : (existingNotes as any[]).length;
    const noteKeys = new Set<string>(
      (existingNotes as any[]).map((n) => `${String(n.folder || '').toLowerCase()}::${String(n.title).trim().toLowerCase()}`),
    );
    let noteCapWarned = false;
    for (const n of data.notes) {
      const title = stripNulBytes(n.title, NOTE_LIMITS.titleMax).replace(/[\r\n]+/g, ' ').trim();
      if (!title) {
        skipped.notes += 1;
        continue;
      }
      const folder = normalizeFolder(stripNulBytes(n.folder ?? '', NOTE_LIMITS.folderMax));
      const nk = `${String(folder || '').toLowerCase()}::${title.toLowerCase()}`;
      if (noteKeys.has(nk)) {
        skipped.notes += 1;
        continue;
      }
      if (totalNotes >= NOTE_LIMITS.notesPerUser) {
        skipped.notes += 1;
        if (!noteCapWarned) {
          warnings.push(`Note cap (${NOTE_LIMITS.notesPerUser}) reached — remaining notes skipped.`);
          noteCapWarned = true;
        }
        continue;
      }
      const body = stripNulBytes(n.body, NOTE_LIMITS.bodyMax);
      const tags = normalizeTags(Array.isArray(n.tags) ? n.tags.map((t) => stripNulBytes(t, NOTE_LIMITS.tagMax)) : []);
      if (!dryRun) {
        await runInTransaction(async (tx) => {
          const row = await (tx as any).note.create({
            data: {
              userId,
              title,
              body,
              folder,
              tags,
              pinned: n.pinned === true,
              version: 1,
              createdVia: 'user',
            },
          });
          if (typeof (tx as any).noteRevision?.create === 'function') {
            await (tx as any).noteRevision.create({
              data: {
                noteId: row.id,
                version: 1,
                title,
                body,
                source: 'create',
                chatId: null,
                summary: 'Restored from portable backup',
              },
            });
          }
        });
      }
      noteKeys.add(nk);
      totalNotes += 1;
      created.notes += 1;
    }
  }

  // 5. Skills (enforce SKILL_NAME_RE, ENG-20 scanSkill block gate, registry clash check, and maxPerUser: 50 advisory-lock cap)
  if ((prisma as any).userSkill?.findMany && data.skills.length > 0) {
    const existingSkills = await (prisma as any).userSkill.findMany({
      where: { userId },
      select: { name: true },
    });
    const skillNames = new Set<string>((existingSkills as any[]).map((s) => String(s.name).trim().toLowerCase()));
    let totalSkills = (existingSkills as any[]).length;
    let skillCapWarned = false;

    for (const s of data.skills) {
      const name = stripNulBytes(s.name, 120).trim();
      if (!name || !SKILL_NAME_RE.test(name)) {
        skipped.skills += 1;
        warnings.push(`Skipped skill with invalid name "${name.slice(0, 40)}".`);
        continue;
      }
      if (skillNames.has(name.toLowerCase())) {
        skipped.skills += 1;
        continue;
      }
      if (await hasInstalledRegistrySkillNamed(userId, name).catch(() => false)) {
        skipped.skills += 1;
        warnings.push(`Skipped skill "${name}" because an installed registry skill uses the same name.`);
        continue;
      }
      const description = stripNulBytes(s.description, USER_SKILL_LIMITS.descriptionMax).replace(/[\r\n]+/g, ' ').trim();
      const body = trimUtf8Bytes(stripNulBytes(s.body, BACKUP_LIMITS.maxContentChars), USER_SKILL_LIMITS.bodyMaxBytes);
      const scan = scanSkill({ name, description, body });
      if (scan.verdict === 'block') {
        skipped.skills += 1;
        warnings.push(`Blocked skill "${name}" during restore (${scan.counts.block} blocking safety finding${scan.counts.block === 1 ? '' : 's'}).`);
        continue;
      }
      if (totalSkills >= USER_SKILL_LIMITS.maxPerUser) {
        skipped.skills += 1;
        if (!skillCapWarned) {
          warnings.push(`Skill cap (${USER_SKILL_LIMITS.maxPerUser}) reached — remaining skills skipped.`);
          skillCapWarned = true;
        }
        continue;
      }
      if (!dryRun) {
        const saved = await runInTransaction(async (tx) => {
          if (typeof (tx as any).$executeRawUnsafe === 'function') {
            await (tx as any).$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `user_skills:${userId}`);
          }
          if (typeof (tx as any).userSkill?.count === 'function') {
            const currentCount = await (tx as any).userSkill.count({ where: { userId } });
            if (currentCount >= USER_SKILL_LIMITS.maxPerUser) return null;
          }
          return (tx as any).userSkill.create({
            data: { userId, name, description, body },
            select: { id: true },
          });
        });
        if (!saved) {
          skipped.skills += 1;
          if (!skillCapWarned) {
            warnings.push(`Skill cap (${USER_SKILL_LIMITS.maxPerUser}) reached — remaining skills skipped.`);
            skillCapWarned = true;
          }
          continue;
        }
        if (typeof (prisma as any).skillScan?.upsert === 'function' && saved.id) {
          await (prisma as any).skillScan.upsert({
            where: { userSkillId: saved.id },
            create: { subjectType: 'user_skill', userSkillId: saved.id, ...scanRowData(scan) },
            update: scanRowData(scan),
          }).catch(() => undefined);
        }
      }
      skillNames.add(name.toLowerCase());
      totalSkills += 1;
      created.skills += 1;
    }
  }

  // 6. Schedules (dedup by (sessionId, prompt, kind, intervalSec); paused by default unless armSchedules: true)
  const existingSchedules = data.schedules.length > 0
    ? await prisma.chatSchedule.findMany({
        where: { userId },
        select: { sessionId: true, prompt: true, kind: true, intervalSec: true },
      })
    : [];
  const existingSchedKeys = new Set<string>(
    (existingSchedules as any[]).map((s) =>
      scheduleFingerprint(
        String(s.sessionId),
        String(s.prompt ?? ''),
        s.kind === 'once' ? 'once' : 'recurring',
        typeof s.intervalSec === 'number' && Number.isFinite(s.intervalSec) ? s.intervalSec : null,
      ),
    ),
  );

  for (const sched of data.schedules) {
    const mappedChatId = chatIdMap.get(sched.sourceChatId);
    const prompt = stripNulBytes(sched.prompt, 4_000).trim();
    if (!mappedChatId || !prompt) {
      skipped.schedules += 1;
      continue;
    }
    const kind = sched.kind === 'once' ? 'once' : 'recurring';
    const rawInterval = typeof sched.intervalSec === 'number' && Number.isFinite(sched.intervalSec)
      ? Math.floor(sched.intervalSec)
      : 3600;
    const intervalSec = kind === 'recurring' ? Math.max(300, rawInterval) : null;
    const sk = scheduleFingerprint(mappedChatId, prompt, kind, intervalSec);
    if (existingSchedKeys.has(sk)) {
      skipped.schedules += 1;
      continue;
    }
    if (!dryRun) {
      const nextRunAt =
        typeof sched.nextRunAt === 'string' && Number.isFinite(Date.parse(sched.nextRunAt)) && Date.parse(sched.nextRunAt) > Date.now()
          ? new Date(sched.nextRunAt)
          : new Date(Date.now() + 3_600_000);
      const maxRuns = typeof sched.maxRuns === 'number' && Number.isInteger(sched.maxRuns) && sched.maxRuns > 0
        ? sched.maxRuns
        : null;
      const expiresAt = typeof sched.expiresAt === 'string' && Number.isFinite(Date.parse(sched.expiresAt))
        ? new Date(sched.expiresAt)
        : null;
      await prisma.chatSchedule.create({
        data: {
          sessionId: mappedChatId,
          userId,
          prompt,
          kind,
          intervalSec,
          nextRunAt,
          enabled: armSchedules && sched.enabled === true,
          ...(maxRuns !== null ? { maxRuns } : {}),
          ...(expiresAt !== null ? { expiresAt } : {}),
          promptSetBy: 'user',
          ownerSubscribed: true,
        },
      });
    }
    existingSchedKeys.add(sk);
    created.schedules += 1;
  }

  // 7. Non-secret preferences (restore only when target has no explicit override yet)
  if (!dryRun && data.preferences && typeof (prisma.userPreferences as any)?.upsert === 'function') {
    const codingModel = typeof data.preferences.codingModel === 'string'
      ? stripNulBytes(data.preferences.codingModel, 120).trim()
      : '';
    const codingPermissionMode = typeof data.preferences.codingPermissionMode === 'string' && VALID_PERMISSION_MODES.has(data.preferences.codingPermissionMode)
      ? data.preferences.codingPermissionMode
      : undefined;
    if (codingModel || codingPermissionMode) {
      const existingPrefs = await prisma.userPreferences.findUnique({
        where: { userId },
        select: { codingModel: true, codingPermissionMode: true },
      }).catch(() => null);
      if (!existingPrefs) {
        await prisma.userPreferences.upsert({
          where: { userId },
          create: {
            userId,
            ...(codingModel ? { codingModel } : {}),
            ...(codingPermissionMode ? { codingPermissionMode } : {}),
          },
          update: {},
        }).catch(() => undefined);
      }
    }
  }

  return {
    dryRun,
    checksumVerified: true,
    created,
    skipped,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}
