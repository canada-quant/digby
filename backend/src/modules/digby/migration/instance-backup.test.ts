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
  skills: [] as any[],
  schedules: [] as any[],
  prefs: new Map<string, any>(),
};

let idSeq = 1;
const nextId = (p: string) => `${p}-${idSeq++}`;

jest.mock('../../../utils/jwt', () => ({ verifyAccessToken: jest.fn() }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    crossModelProject: {
      findMany: jest.fn(async ({ where }: any) => state.projects.filter((p) => p.userId === where.userId)),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId('proj'), createdAt: new Date(), ...data };
        state.projects.push(row);
        return row;
      }),
    },
    crossModelChat: {
      findMany: jest.fn(async ({ where }: any) =>
        state.chats
          .filter((c) => {
            if (c.userId !== where.userId) return false;
            if (where.ghostMode === false && c.ghostMode) return false;
            if (where.isSupervisor === false && c.isSupervisor) return false;
            if (where.isProjectSupervisor === false && c.isProjectSupervisor) return false;
            if (where.archivedAt === null && c.archivedAt) return false;
            return true;
          })
          .map((c) => ({
            ...c,
            chatMessages: state.messages.filter((m) => m.chatId === c.id),
          })),
      ),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId('chat'), createdAt: new Date(), isSupervisor: false, isProjectSupervisor: false, archivedAt: null, ...data };
        state.chats.push(row);
        return row;
      }),
    },
    crossModelMessage: {
      createMany: jest.fn(async ({ data }: any) => {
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
      findMany: jest.fn(async ({ where }: any) =>
        state.notes.filter((n) => n.userId === where.userId && (!where.archivedAt || !n.archivedAt)),
      ),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId('note'), archivedAt: null, createdAt: new Date(), ...data };
        state.notes.push(row);
        return row;
      }),
    },
    userSkill: {
      findMany: jest.fn(async ({ where }: any) => state.skills.filter((s) => s.userId === where.userId)),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId('skill'), createdAt: new Date(), ...data };
        state.skills.push(row);
        return row;
      }),
    },
    chatSchedule: {
      findMany: jest.fn(async ({ where }: any) =>
        state.schedules.filter((s) => s.userId === where.userId && (!where.promptSetBy || s.promptSetBy === where.promptSetBy)),
      ),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: nextId('sched'), createdAt: new Date(), ...data };
        state.schedules.push(row);
        return row;
      }),
    },
    userPreferences: {
      findUnique: jest.fn(async ({ where }: any) => state.prefs.get(where.userId) ?? null),
    },
  },
}));

import { mountApi } from '../../../api-prefixes';
import { authenticate } from '../../../middleware/auth';
import { AppError } from '../../../middleware/app-error';
import { verifyAccessToken } from '../../../utils/jwt';
import {
  exportPortableBackup,
  PORTABLE_BACKUP_KIND,
  restorePortableBackup,
  validatePortableBackup,
} from './instance-backup.service';
import instanceBackupRoutes from './instance-backup.routes';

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
  state.skills.length = 0;
  state.schedules.length = 0;
  state.prefs.clear();
  idSeq = 1;
  mockedVerify.mockImplementation((token: string) => {
    if (token === 'alice') return { userId: 'u-alice', email: 'alice@example.test', role: 'USER' };
    if (token === 'bob') return { userId: 'u-bob', email: 'bob@example.test', role: 'USER' };
    if (token === 'kid') return { userId: 'u-kid', email: 'kid@example.test', role: 'USER', isChild: true };
    throw new Error('bad token');
  });
});

describe('portable self-host backup & restore', () => {
  it('exports owner-scoped snapshot excluding ghost chats and secret-like memory keys, and verifies checksum', async () => {
    state.projects.push({ id: 'p1', userId: 'u-alice', name: 'Homelab', description: 'Self-host docs', systemPrompt: null, color: 'blue', supervised: true, projectSupervisorEnabled: false });
    state.projects.push({ id: 'p-bob', userId: 'u-bob', name: 'Bob Private', description: null, systemPrompt: null, color: null, supervised: true, projectSupervisorEnabled: false });
    state.chats.push({ id: 'c1', userId: 'u-alice', projectId: 'p1', title: 'Setup\u0000Notes', mode: 'auto', ghostMode: false, isSupervisor: false, isProjectSupervisor: false, archivedAt: null, createdAt: new Date('2026-12-01T00:00:00Z') });
    state.chats.push({ id: 'c-ghost', userId: 'u-alice', projectId: null, title: 'Ghost Private', mode: 'auto', ghostMode: true, isSupervisor: false, isProjectSupervisor: false, archivedAt: null, createdAt: new Date() });
    state.messages.push({ id: 'm1', chatId: 'c1', role: 'user', content: 'Hello\u0000world', createdAt: new Date('2026-12-01T00:01:00Z') });
    state.memory.set('u-alice', { timezone: 'America/Vancouver', api_key_backup: 'placeholder-should-strip' });
    state.notes.push({ id: 'n1', userId: 'u-alice', title: 'Server Checklist', body: '# Checklist', folder: 'Ops', tags: ['homelab'], pinned: true, archivedAt: null });
    state.skills.push({ id: 's1', userId: 'u-alice', name: 'daily-brief', description: 'Morning summary', body: 'Summarize inbox.' });
    state.schedules.push({ id: 'sch1', sessionId: 'c1', userId: 'u-alice', prompt: 'Check backups', kind: 'recurring', intervalSec: 86400, nextRunAt: new Date('2027-01-01T00:00:00Z'), enabled: true, promptSetBy: 'user' });

    const snap = await exportPortableBackup('u-alice');
    expect(snap.kind).toBe(PORTABLE_BACKUP_KIND);
    expect(validatePortableBackup(snap).ok).toBe(true);
    expect(snap.counts).toEqual({
      projects: 1,
      chats: 1,
      messages: 1,
      memoryFacts: 1,
      notes: 1,
      skills: 1,
      schedules: 1,
    });
    expect(snap.data.chats[0].title).toBe('SetupNotes');
    expect(snap.data.chats[0].messages[0].content).toBe('Helloworld');
    expect(snap.data.memoryFacts).toEqual({ timezone: 'America/Vancouver' });

    // Tampered checksum fails closed
    const tampered = { ...snap, data: { ...snap.data, projects: [] } };
    expect(validatePortableBackup(tampered).ok).toBe(false);
  });

  it('supports dry-run preview, idempotent restore into a fresh account, and defaults restored schedules to paused', async () => {
    state.projects.push({ id: 'p1', userId: 'u-alice', name: 'Homelab', description: null, systemPrompt: null, color: null, supervised: true, projectSupervisorEnabled: false });
    state.chats.push({ id: 'c1', userId: 'u-alice', projectId: 'p1', title: 'Deploy Log', mode: 'auto', ghostMode: false, isSupervisor: false, isProjectSupervisor: false, archivedAt: null, createdAt: new Date('2026-12-01T00:00:00Z') });
    state.messages.push({ id: 'm1', chatId: 'c1', role: 'user', content: 'Run backup', createdAt: new Date('2026-12-01T00:01:00Z') });
    state.memory.set('u-alice', { preferred_editor: 'neovim' });
    state.notes.push({ id: 'n1', userId: 'u-alice', title: 'Runbook', body: 'Step 1', folder: null, tags: [], pinned: false, archivedAt: null });
    state.skills.push({ id: 's1', userId: 'u-alice', name: 'ops-check', description: 'Check nodes', body: 'Run health checks.' });
    state.schedules.push({ id: 'sch1', sessionId: 'c1', userId: 'u-alice', prompt: 'Nightly check', kind: 'recurring', intervalSec: 86400, nextRunAt: new Date('2027-01-01T00:00:00Z'), enabled: true, promptSetBy: 'user' });

    const snap = await exportPortableBackup('u-alice');

    // Dry-run writes nothing to Bob's workspace
    const preview = await restorePortableBackup('u-bob', snap, { dryRun: true });
    expect(preview.dryRun).toBe(true);
    expect(preview.created).toEqual({ projects: 1, chats: 1, messages: 1, memoryFacts: 1, notes: 1, skills: 1, schedules: 1 });
    expect(state.projects.filter((p) => p.userId === 'u-bob')).toHaveLength(0);

    // Real restore into Bob's workspace — schedules start paused by default
    const restored = await restorePortableBackup('u-bob', snap);
    expect(restored.created).toEqual({ projects: 1, chats: 1, messages: 1, memoryFacts: 1, notes: 1, skills: 1, schedules: 1 });
    const bobSched = state.schedules.find((s) => s.userId === 'u-bob');
    expect(bobSched.enabled).toBe(false);

    // Second restore is idempotent (projects, chats, notes, skills skipped)
    const repeat = await restorePortableBackup('u-bob', snap);
    expect(repeat.skipped).toMatchObject({ projects: 1, chats: 1, notes: 1, skills: 1 });
    expect(repeat.created).toMatchObject({ projects: 0, chats: 0, notes: 0, skills: 0 });
  });

  it('HTTP routes enforce authentication and rejectChild', async () => {
    expect((await fetch(`${base}/api/digby/migration/backup`)).status).toBe(401);
    expect((await fetch(`${base}/api/digby/migration/backup`, { headers: { authorization: 'Bearer kid' } })).status).toBe(403);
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
});
