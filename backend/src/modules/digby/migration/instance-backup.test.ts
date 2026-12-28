import express, { Express, NextFunction, Request, Response } from 'express';
import cookieParser from 'cookie-parser';
import { Server } from 'http';
import { AddressInfo } from 'net';
import { ZodError } from 'zod';

const state = {
  projects: [] as any[],
  chats: [] as any[],
  messages: [] as any[],
  memory: new Map<string, Record<string, unknown>>(),
  notes: [] as any[],
  noteRevisions: [] as any[],
  skills: [] as any[],
  skillScans: [] as any[],
  installedRegistrySkills: new Set<string>(),
  schedules: [] as any[],
  prefs: new Map<string, any>(),
  failCreateManyOnce: false,
};

let idSeq = 1;
const nextId = (p: string) => `${p}-${idSeq++}`;

jest.mock('../../../utils/jwt', () => ({ verifyAccessToken: jest.fn() }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../skills/skill-registry.service', () => ({
  hasInstalledRegistrySkillNamed: jest.fn(async (userId: string, name: string) =>
    state.installedRegistrySkills.has(`${userId}::${name.toLowerCase()}`),
  ),
}));

function sortRows(rows: any[], orderBy?: any): any[] {
  const out = [...rows];
  if (orderBy?.createdAt === 'desc') {
    out.sort((a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime());
  } else if (orderBy?.createdAt === 'asc') {
    out.sort((a, b) => new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime());
  }
  return out;
}

const mockDb: any = {
  $executeRawUnsafe: jest.fn(async () => 0),
  $transaction: jest.fn(async (fn: (tx: any) => Promise<any>) => {
    const snap = {
      chats: [...state.chats],
      messages: [...state.messages],
      notes: [...state.notes],
      noteRevisions: [...state.noteRevisions],
      skills: [...state.skills],
    };
    try {
      return await fn(mockDb);
    } catch (err) {
      state.chats.length = 0; state.chats.push(...snap.chats);
      state.messages.length = 0; state.messages.push(...snap.messages);
      state.notes.length = 0; state.notes.push(...snap.notes);
      state.noteRevisions.length = 0; state.noteRevisions.push(...snap.noteRevisions);
      state.skills.length = 0; state.skills.push(...snap.skills);
      throw err;
    }
  }),
  crossModelProject: {
    findMany: jest.fn(async ({ where, orderBy, take }: any) => {
      const rows = sortRows(state.projects.filter((p) => p.userId === where.userId), orderBy);
      return typeof take === 'number' ? rows.slice(0, take) : rows;
    }),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: nextId('proj'), createdAt: new Date(), ...data };
      state.projects.push(row);
      return row;
    }),
  },
  crossModelChat: {
    findMany: jest.fn(async ({ where, orderBy, take, select }: any) => {
      const filtered = state.chats.filter((c) => {
        if (c.userId !== where.userId) return false;
        if (where.ghostMode === false && c.ghostMode) return false;
        if (where.isSupervisor === false && c.isSupervisor) return false;
        if (where.isProjectSupervisor === false && c.isProjectSupervisor) return false;
        if (where.archivedAt === null && c.archivedAt) return false;
        return true;
      });
      const sorted = sortRows(filtered, orderBy);
      const sliced = typeof take === 'number' ? sorted.slice(0, take) : sorted;
      return sliced.map((c) => {
        const msgs = sortRows(
          state.messages.filter((m) => m.chatId === c.id),
          select?.chatMessages?.orderBy ?? { createdAt: 'asc' },
        );
        const takeMsgs = select?.chatMessages?.take;
        return {
          ...c,
          chatMessages: typeof takeMsgs === 'number' ? msgs.slice(0, takeMsgs) : msgs,
          _count: { chatMessages: msgs.length },
        };
      });
    }),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: nextId('chat'), createdAt: data.createdAt ?? new Date(), isSupervisor: false, isProjectSupervisor: false, archivedAt: null, ...data };
      state.chats.push(row);
      return row;
    }),
  },
  crossModelMessage: {
    findMany: jest.fn(async ({ where, orderBy, take }: any) => {
      const rows = sortRows(state.messages.filter((m) => m.chatId === where.chatId), orderBy);
      return typeof take === 'number' ? rows.slice(0, take) : rows;
    }),
    createMany: jest.fn(async ({ data }: any) => {
      if (state.failCreateManyOnce) {
        state.failCreateManyOnce = false;
        throw new Error('simulated message insert failure');
      }
      for (const m of data) state.messages.push({ id: nextId('msg'), ...m });
      return { count: data.length };
    }),
  },
  userMemory: {
    findUnique: jest.fn(async ({ where }: any) =>
      state.memory.has(where.userId) ? { facts: state.memory.get(where.userId) } : null,
    ),
    upsert: jest.fn(async ({ where, create, update }: any) => {
      const next = state.memory.has(where.userId) ? update.facts : create.facts;
      state.memory.set(where.userId, next);
      return { userId: where.userId, facts: next };
    }),
  },
  note: {
    findMany: jest.fn(async ({ where, orderBy, take }: any) => {
      const rows = sortRows(
        state.notes.filter((n) => n.userId === where.userId && (where.archivedAt !== null || !n.archivedAt)),
        orderBy,
      );
      return typeof take === 'number' ? rows.slice(0, take) : rows;
    }),
    count: jest.fn(async ({ where }: any) => state.notes.filter((n) => n.userId === where.userId).length),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: nextId('note'), archivedAt: null, createdAt: new Date(), ...data };
      state.notes.push(row);
      return row;
    }),
  },
  noteRevision: {
    create: jest.fn(async ({ data }: any) => {
      const row = { id: nextId('nrev'), createdAt: new Date(), ...data };
      state.noteRevisions.push(row);
      return row;
    }),
  },
  userSkill: {
    findMany: jest.fn(async ({ where, orderBy, take }: any) => {
      const rows = sortRows(state.skills.filter((s) => s.userId === where.userId), orderBy);
      return typeof take === 'number' ? rows.slice(0, take) : rows;
    }),
    count: jest.fn(async ({ where }: any) => state.skills.filter((s) => s.userId === where.userId).length),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: nextId('skill'), createdAt: new Date(), ...data };
      state.skills.push(row);
      return row;
    }),
  },
  skillScan: {
    upsert: jest.fn(async ({ where, create }: any) => {
      state.skillScans.push({ userSkillId: where.userSkillId, ...create });
      return create;
    }),
  },
  chatSchedule: {
    findMany: jest.fn(async ({ where, orderBy, take }: any) => {
      const rows = sortRows(
        state.schedules.filter((s) => s.userId === where.userId && (!where.promptSetBy || s.promptSetBy === where.promptSetBy)),
        orderBy,
      );
      return typeof take === 'number' ? rows.slice(0, take) : rows;
    }),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: nextId('sched'), createdAt: new Date(), ...data };
      state.schedules.push(row);
      return row;
    }),
  },
  userPreferences: {
    findUnique: jest.fn(async ({ where }: any) => state.prefs.get(where.userId) ?? null),
    upsert: jest.fn(async ({ where, create }: any) => {
      if (!state.prefs.has(where.userId)) state.prefs.set(where.userId, create);
      return state.prefs.get(where.userId);
    }),
  },
};

jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: mockDb,
}));

import { mountApi } from '../../../api-prefixes';
import { authenticate } from '../../../middleware/auth';
import { AppError } from '../../../middleware/app-error';
import { verifyAccessToken } from '../../../utils/jwt';
import {
  BACKUP_LIMITS,
  computeBackupChecksum,
  exportPortableBackup,
  PORTABLE_BACKUP_KIND,
  PORTABLE_BACKUP_VERSION,
  restorePortableBackup,
  validatePortableBackup,
  type PortableBackupData,
} from './instance-backup.service';
import instanceBackupRoutes from './instance-backup.routes';
import { parseBackupCliArgs } from '../../../scripts/backup-restore';
import { NOTE_LIMITS } from '../notes/note-limits';
import { USER_SKILL_LIMITS } from '../skills/user-skills.service';

const mockedVerify = verifyAccessToken as jest.Mock;

function buildApp(): Express {
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use(cookieParser());
  mountApi(app, '', authenticate);
  mountApi(app, '', instanceBackupRoutes);
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) { res.status(400).json({ error: err.issues[0]?.message ?? 'Validation error' }); return; }
    if (err instanceof AppError) { res.status(err.statusCode).json({ error: err.message }); return; }
    res.status(500).json({ error: err?.message ?? 'Internal error' });
  });
  return app;
}

function makeSnapshot(data: PortableBackupData) {
  return {
    kind: PORTABLE_BACKUP_KIND,
    version: PORTABLE_BACKUP_VERSION,
    exportedAt: '2026-12-28T00:00:00.000Z',
    checksumSha256: computeBackupChecksum(data),
    counts: {
      projects: data.projects.length,
      chats: data.chats.length,
      messages: data.chats.reduce((acc, c) => acc + c.messages.length, 0),
      memoryFacts: Object.keys(data.memoryFacts).length,
      notes: data.notes.length,
      skills: data.skills.length,
      schedules: data.schedules.length,
    },
    data,
  };
}

let server: Server;
let base: string;

beforeAll(async () => {
  server = buildApp().listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.on('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  state.projects.length = 0;
  state.chats.length = 0;
  state.messages.length = 0;
  state.memory.clear();
  state.notes.length = 0;
  state.noteRevisions.length = 0;
  state.skills.length = 0;
  state.skillScans.length = 0;
  state.installedRegistrySkills.clear();
  state.schedules.length = 0;
  state.prefs.clear();
  state.failCreateManyOnce = false;
  idSeq = 1;
  mockedVerify.mockImplementation((token: string) => {
    if (token === 'alice') return { userId: 'u-alice', email: 'alice@example.test', role: 'USER' };
    if (token === 'bob') return { userId: 'u-bob', email: 'bob@example.test', role: 'USER' };
    if (token === 'kid') return { userId: 'u-kid', email: 'kid@example.test', role: 'USER', isChild: true };
    throw new Error('bad token');
  });
});

describe('portable self-host backup & restore', () => {
  it('exports owner-scoped snapshot excluding ghost chats and secret-like memory keys, keeps nested valid facts, and verifies checksum', async () => {
    state.projects.push({ id: 'p1', userId: 'u-alice', name: 'Homelab', description: 'Self-host docs', systemPrompt: null, color: 'blue', supervised: true, projectSupervisorEnabled: false, createdAt: new Date('2026-12-01T00:00:00Z') });
    state.projects.push({ id: 'p-bob', userId: 'u-bob', name: 'Bob Private', description: null, systemPrompt: null, color: null, supervised: true, projectSupervisorEnabled: false, createdAt: new Date('2026-12-01T00:00:00Z') });
    state.chats.push({ id: 'c1', userId: 'u-alice', projectId: 'p1', title: 'Setup\u0000Notes', mode: 'auto', ghostMode: false, isSupervisor: false, isProjectSupervisor: false, archivedAt: null, createdAt: new Date('2026-12-01T00:00:00Z') });
    state.chats.push({ id: 'c-ghost', userId: 'u-alice', projectId: null, title: 'Ghost Private', mode: 'auto', ghostMode: true, isSupervisor: false, isProjectSupervisor: false, archivedAt: null, createdAt: new Date() });
    state.messages.push({ id: 'm1', chatId: 'c1', role: 'user', content: 'Hello\u0000world', createdAt: new Date('2026-12-01T00:01:00Z') });
    const fakeKeyVal = ['-----BEGIN ', 'PRIVATE KEY-----\nsynthetic\n-----END ', 'PRIVATE KEY-----'].join('');
    state.memory.set('u-alice', {
      timezone: 'America/Vancouver',
      api_key_backup: 'placeholder-should-strip',
      leaked_value: fakeKeyVal,
      nested_ok: { city: 'Victoria\u0000BC 2026', tags: ['ops'] },
      nested_oversized: { a: 'note item '.repeat(350), b: 'more text '.repeat(350), c: 'tail text '.repeat(350) },
    });
    state.notes.push({ id: 'n1', userId: 'u-alice', title: 'Server Checklist', body: '# Checklist', folder: 'Ops', tags: ['homelab'], pinned: true, archivedAt: null, createdAt: new Date('2026-12-01T00:00:00Z') });
    state.skills.push({ id: 's1', userId: 'u-alice', name: 'daily-brief', description: 'Morning summary', body: 'Summarize inbox.', createdAt: new Date('2026-12-01T00:00:00Z') });
    state.schedules.push({ id: 'sch1', sessionId: 'c1', userId: 'u-alice', prompt: 'Check backups', kind: 'recurring', intervalSec: 86400, nextRunAt: new Date('2027-01-01T00:00:00Z'), enabled: true, maxRuns: 10, expiresAt: new Date('2027-06-01T00:00:00Z'), promptSetBy: 'user', createdAt: new Date('2026-12-01T00:00:00Z') });

    const snap = await exportPortableBackup('u-alice');
    expect(snap.kind).toBe(PORTABLE_BACKUP_KIND);
    expect(validatePortableBackup(snap).ok).toBe(true);
    expect(snap.counts).toEqual({
      projects: 1,
      chats: 1,
      messages: 1,
      memoryFacts: 2,
      notes: 1,
      skills: 1,
      schedules: 1,
    });
    expect(snap.truncated).toEqual({
      projects: false,
      chats: false,
      messages: false,
      notes: false,
      skills: false,
      schedules: false,
    });
    expect(snap.data.chats[0].title).toBe('SetupNotes');
    expect(snap.data.chats[0].messages[0].content).toBe('Helloworld');
    expect(snap.data.memoryFacts).toEqual({
      timezone: 'America/Vancouver',
      nested_ok: { city: 'VictoriaBC 2026', tags: ['ops'] },
    });
    expect(snap.data.schedules[0].maxRuns).toBe(10);
    expect(snap.data.schedules[0].expiresAt).toBe('2027-06-01T00:00:00.000Z');

    // Tampered checksum fails closed
    const tampered = { ...snap, data: { ...snap.data, projects: [] } };
    expect(validatePortableBackup(tampered).ok).toBe(false);
  });

  it('exports the NEWEST 500 chats in chronological order and reports truncated.chats = true', async () => {
    const baseMs = Date.parse('2026-01-01T00:00:00Z');
    for (let i = 0; i < BACKUP_LIMITS.maxChats + 5; i += 1) {
      state.chats.push({
        id: `c-${i}`,
        userId: 'u-alice',
        projectId: null,
        title: `Chat ${i}`,
        mode: 'auto',
        ghostMode: false,
        isSupervisor: false,
        isProjectSupervisor: false,
        archivedAt: null,
        createdAt: new Date(baseMs + i * 1000),
      });
    }

    const snap = await exportPortableBackup('u-alice');
    expect(snap.truncated?.chats).toBe(true);
    expect(snap.data.chats).toHaveLength(BACKUP_LIMITS.maxChats);
    // Oldest of the newest 500 is Chat 5; newest is Chat 504
    expect(snap.data.chats[0].title).toBe('Chat 5');
    expect(snap.data.chats[snap.data.chats.length - 1].title).toBe(`Chat ${BACKUP_LIMITS.maxChats + 4}`);
  });

  it('supports dry-run preview, idempotent restore (including schedules), pauses schedules & project supervisors by default, and honors armSchedules: true', async () => {
    state.projects.push({ id: 'p1', userId: 'u-alice', name: 'Homelab', description: null, systemPrompt: null, color: null, supervised: true, projectSupervisorEnabled: true, createdAt: new Date('2026-12-01T00:00:00Z') });
    state.chats.push({ id: 'c1', userId: 'u-alice', projectId: 'p1', title: 'Deploy Log', mode: 'auto', ghostMode: false, isSupervisor: false, isProjectSupervisor: false, archivedAt: null, createdAt: new Date('2026-12-01T00:00:00Z') });
    state.messages.push({ id: 'm1', chatId: 'c1', role: 'user', content: 'Run backup', createdAt: new Date('2026-12-01T00:01:00Z') });
    state.memory.set('u-alice', { preferred_editor: 'neovim' });
    state.notes.push({ id: 'n1', userId: 'u-alice', title: 'Runbook', body: 'Step 1', folder: null, tags: [], pinned: false, archivedAt: null, createdAt: new Date('2026-12-01T00:00:00Z') });
    state.skills.push({ id: 's1', userId: 'u-alice', name: 'ops-check', description: 'Check nodes', body: 'Run health checks.', createdAt: new Date('2026-12-01T00:00:00Z') });
    state.schedules.push({ id: 'sch1', sessionId: 'c1', userId: 'u-alice', prompt: 'Nightly check', kind: 'recurring', intervalSec: 86400, nextRunAt: new Date('2027-01-01T00:00:00Z'), enabled: true, maxRuns: 5, expiresAt: new Date('2027-03-01T00:00:00Z'), promptSetBy: 'user', createdAt: new Date('2026-12-01T00:00:00Z') });
    state.prefs.set('u-alice', { codingModel: 'glm-5.3', codingPermissionMode: 'auto' });

    const snap = await exportPortableBackup('u-alice');

    // Dry-run writes nothing to Bob's workspace
    const preview = await restorePortableBackup('u-bob', snap, { dryRun: true });
    expect(preview.dryRun).toBe(true);
    expect(preview.created).toEqual({ projects: 1, chats: 1, messages: 1, memoryFacts: 1, notes: 1, skills: 1, schedules: 1 });
    expect(state.projects.filter((p) => p.userId === 'u-bob')).toHaveLength(0);

    // Default restore into Bob's workspace — BOTH schedules and projectSupervisorEnabled stay paused/off
    const restored = await restorePortableBackup('u-bob', snap);
    expect(restored.created).toEqual({ projects: 1, chats: 1, messages: 1, memoryFacts: 1, notes: 1, skills: 1, schedules: 1 });
    const bobProj = state.projects.find((p) => p.userId === 'u-bob');
    const bobSched = state.schedules.find((s) => s.userId === 'u-bob');
    expect(bobProj.projectSupervisorEnabled).toBe(false);
    expect(bobSched.enabled).toBe(false);
    expect(bobSched.maxRuns).toBe(5);
    expect(bobSched.expiresAt).toBeInstanceOf(Date);
    expect(state.noteRevisions).toHaveLength(1);
    expect(state.skillScans).toHaveLength(1);
    expect(state.prefs.get('u-bob')).toMatchObject({ codingModel: 'glm-5.3', codingPermissionMode: 'auto' });

    // Second restore is fully idempotent — schedules are skipped too (no duplicates!)
    const repeat = await restorePortableBackup('u-bob', snap);
    expect(repeat.skipped).toEqual({ projects: 1, chats: 1, notes: 1, skills: 1, schedules: 1 });
    expect(repeat.created).toMatchObject({ projects: 0, chats: 0, notes: 0, skills: 0, schedules: 0 });
    expect(state.schedules.filter((s) => s.userId === 'u-bob')).toHaveLength(1);

    // armSchedules: true enables BOTH restored schedules AND projectSupervisorEnabled
    const armed = await restorePortableBackup('u-carol', snap, { armSchedules: true });
    expect(armed.created.schedules).toBe(1);
    expect(state.projects.find((p) => p.userId === 'u-carol')?.projectSupervisorEnabled).toBe(true);
    expect(state.schedules.find((s) => s.userId === 'u-carol')?.enabled).toBe(true);
  });

  it('preserves multiple distinct "New chat" conversations and attaches each schedule to its own chat (M3)', async () => {
    const snap = makeSnapshot({
      projects: [],
      chats: [
        {
          sourceId: 'src-chat-1',
          sourceProjectId: null,
          title: 'New chat',
          mode: 'auto',
          createdAt: '2026-12-01T00:00:00.000Z',
          messages: [{ role: 'user', content: 'Monitor disk space on server alpha', createdAt: '2026-12-01T00:01:00.000Z' }],
        },
        {
          sourceId: 'src-chat-2',
          sourceProjectId: null,
          title: 'New chat',
          mode: 'auto',
          createdAt: '2026-12-02T00:00:00.000Z',
          messages: [{ role: 'user', content: 'Summarize weekly book notes', createdAt: '2026-12-02T00:01:00.000Z' }],
        },
      ],
      memoryFacts: {},
      notes: [],
      skills: [],
      schedules: [
        { sourceChatId: 'src-chat-1', prompt: 'Check disk', kind: 'recurring', intervalSec: 3600, nextRunAt: '2027-01-01T00:00:00.000Z', enabled: true },
        { sourceChatId: 'src-chat-2', prompt: 'Summarize notes', kind: 'recurring', intervalSec: Number.NaN as any, nextRunAt: '2027-01-01T00:00:00.000Z', enabled: true },
      ],
      preferences: null,
    });

    const res = await restorePortableBackup('u-bob', snap);
    expect(res.created.chats).toBe(2);
    expect(res.skipped.chats).toBe(0);
    expect(res.created.messages).toBe(2);
    expect(res.created.schedules).toBe(2);

    const bobChats = state.chats.filter((c) => c.userId === 'u-bob');
    const bobScheds = state.schedules.filter((s) => s.userId === 'u-bob');
    expect(bobChats).toHaveLength(2);
    expect(bobScheds[0].sessionId).not.toBe(bobScheds[1].sessionId);
    // Non-numeric intervalSec safely falls back to 3600 instead of NaN
    expect(bobScheds[1].intervalSec).toBe(3600);
  });

  it('rolls back chat creation atomically if message insert fails', async () => {
    state.failCreateManyOnce = true;
    const snap = makeSnapshot({
      projects: [],
      chats: [
        {
          sourceId: 'c-atomic',
          sourceProjectId: null,
          title: 'Atomic chat',
          mode: 'auto',
          createdAt: '2026-12-01T00:00:00.000Z',
          messages: [{ role: 'user', content: 'Must not orphan chat', createdAt: '2026-12-01T00:01:00.000Z' }],
        },
      ],
      memoryFacts: {},
      notes: [],
      skills: [],
      schedules: [],
      preferences: null,
    });

    await expect(restorePortableBackup('u-bob', snap)).rejects.toThrow('simulated message insert failure');
    expect(state.chats.filter((c) => c.userId === 'u-bob')).toHaveLength(0);
  });

  it('enforces ENG-20 scanSkill block gate, SKILL_NAME_RE, installed-registry clash, and 50-skill cap on restore (M2)', async () => {
    // Seed 49 existing skills for Bob so only 1 valid skill can be restored before hitting cap 50
    for (let i = 0; i < USER_SKILL_LIMITS.maxPerUser - 1; i += 1) {
      state.skills.push({ id: `existing-${i}`, userId: 'u-bob', name: `existing-skill-${i}`, description: 'ok', body: 'ok' });
    }
    state.installedRegistrySkills.add('u-bob::registry-clash');

    const fakePrivateKeyBlock = ['-----BEGIN ', 'PRIVATE KEY-----\n', 'synthetic-test-only\n', '-----END ', 'PRIVATE KEY-----'].join('');
    const snap = makeSnapshot({
      projects: [],
      chats: [],
      memoryFacts: {},
      notes: [],
      skills: [
        { name: 'Invalid Name!', description: 'bad name', body: 'clean body' },
        { name: 'registry-clash', description: 'clashes with registry', body: 'clean body' },
        { name: 'bidi-blocked', description: 'has bidi', body: `Normal text \u202e hidden override` },
        { name: 'secret-blocked', description: 'has secret', body: `Do not paste:\n${fakePrivateKeyBlock}` },
        { name: 'clean-skill-one', description: 'Fits in slot 50', body: 'Helpful clean instructions.' },
        { name: 'clean-skill-two', description: 'Exceeds cap 50', body: 'Should be skipped by cap.' },
      ],
      schedules: [],
      preferences: null,
    });

    const res = await restorePortableBackup('u-bob', snap);
    expect(res.created.skills).toBe(1);
    expect(res.skipped.skills).toBe(5);
    expect(res.warnings?.length).toBeGreaterThanOrEqual(4);
    expect(state.skills.filter((s) => s.userId === 'u-bob')).toHaveLength(USER_SKILL_LIMITS.maxPerUser);
    expect(state.skills.some((s) => s.name === 'clean-skill-one')).toBe(true);
    expect(state.skills.some((s) => s.name === 'bidi-blocked')).toBe(false);
    expect(state.skills.some((s) => s.name === 'secret-blocked')).toBe(false);
    expect(state.skills.some((s) => s.name === 'registry-clash')).toBe(false);
  });

  it('enforces NOTE_LIMITS bounds and creates initial NoteRevision rows on restore', async () => {
    const snap = makeSnapshot({
      projects: [],
      chats: [],
      memoryFacts: {},
      notes: [
        {
          sourceId: 'n-big',
          title: 'A'.repeat(260),
          body: 'Body text',
          folder: 'F'.repeat(120),
          tags: Array.from({ length: 20 }, (_, i) => `#Tag-${i}-${'t'.repeat(50)}`),
          pinned: true,
        },
      ],
      skills: [],
      schedules: [],
      preferences: null,
    });

    const res = await restorePortableBackup('u-bob', snap);
    expect(res.created.notes).toBe(1);
    const saved = state.notes.find((n) => n.userId === 'u-bob');
    expect(saved.title.length).toBeLessThanOrEqual(NOTE_LIMITS.titleMax);
    expect(saved.folder.length).toBeLessThanOrEqual(NOTE_LIMITS.folderMax);
    expect(saved.tags.length).toBeLessThanOrEqual(NOTE_LIMITS.tagsMax);
    for (const tag of saved.tags) expect(tag.length).toBeLessThanOrEqual(NOTE_LIMITS.tagMax);
    expect(state.noteRevisions).toHaveLength(1);
    expect(state.noteRevisions[0]).toMatchObject({ noteId: saved.id, version: 1, source: 'create' });
  });

  it('rejects malformed null array elements with 400 (never 500) and enforces rejectChild on both GET and POST routes', async () => {
    expect((await fetch(`${base}/api/digby/migration/backup`)).status).toBe(401);
    expect((await fetch(`${base}/api/digby/migration/backup`, { headers: { authorization: 'Bearer kid' } })).status).toBe(403);
    expect(
      (await fetch(`${base}/api/digby/migration/restore`, {
        method: 'POST',
        headers: { authorization: 'Bearer kid', 'content-type': 'application/json' },
        body: JSON.stringify({ snapshot: {} }),
      })).status,
    ).toBe(403);

    const badData: any = {
      projects: [null],
      chats: [],
      memoryFacts: {},
      notes: [],
      skills: [],
      schedules: [],
      preferences: null,
    };
    const badSnap = {
      kind: PORTABLE_BACKUP_KIND,
      version: PORTABLE_BACKUP_VERSION,
      exportedAt: '2026-12-28T00:00:00.000Z',
      checksumSha256: computeBackupChecksum(badData),
      counts: { projects: 1, chats: 0, messages: 0, memoryFacts: 0, notes: 0, skills: 0, schedules: 0 },
      data: badData,
    };
    expect(validatePortableBackup(badSnap).ok).toBe(false);

    const badHttp = await fetch(`${base}/api/digby/migration/restore`, {
      method: 'POST',
      headers: { authorization: 'Bearer bob', 'content-type': 'application/json' },
      body: JSON.stringify({ snapshot: badSnap }),
    });
    expect(badHttp.status).toBe(400);

    const okRes = await fetch(`${base}/api/digby/migration/backup`, { headers: { authorization: 'Bearer alice' } });
    expect(okRes.status).toBe(200);
    const body: any = await okRes.json();
    expect(body.data.kind).toBe(PORTABLE_BACKUP_KIND);

    const restoreRes = await fetch(`${base}/api/digby/migration/restore`, {
      method: 'POST',
      headers: { authorization: 'Bearer bob', 'content-type': 'application/json' },
      body: JSON.stringify({ snapshot: body.data, dryRun: true }),
    });
    expect(restoreRes.status).toBe(200);
  });

  it('backup-restore CLI parser rejects unknown flags like --dryrun and accepts --force', () => {
    expect(() => parseBackupCliArgs(['import', '--user-id', 'u1', '--in', './b.json', '--dryrun'])).toThrow(/Unknown option: --dryrun/);
    expect(() => parseBackupCliArgs(['export', '--user-id', '--out', './b.json'])).toThrow(/Missing value for --user-id/);
    expect(parseBackupCliArgs(['export', '--user-id', 'u1', '--out', './b.json', '--force'])).toEqual({
      command: 'export',
      userId: 'u1',
      filePath: './b.json',
      dryRun: false,
      armSchedules: false,
      force: true,
    });
  });
});
