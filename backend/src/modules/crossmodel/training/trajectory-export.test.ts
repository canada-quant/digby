/**
 * ENG-17 — the loader's privacy gate and the export engine over an in-memory
 * instance (fake Prisma): who is exported (instance switch, the per-person
 * default on single- vs multi-user instances, opt-in / opt-out) and who never
 * is (Digby Kids, deleted accounts, ghost chats — counted but never READ —,
 * chats with an earlier ghost period, runs an excluded person wrote into);
 * the filters; the stats; every line valid; the rolling capture's bounds.
 */

jest.mock('../memory/context-store', () => {
  const rows = new Map<string, any>();
  const k = (ns: string[], key: string) => `${ns.join(':')}::${key}`;
  return {
    __esModule: true,
    __rows: rows,
    storeGet: jest.fn(async (ns: string[], key: string) => rows.get(k(ns, key)) ?? null),
    storePut: jest.fn(async (ns: string[], key: string, value: any) => { rows.set(k(ns, key), JSON.parse(JSON.stringify(value))); }),
    storeDelete: jest.fn(async (ns: string[], key: string) => { rows.delete(k(ns, key)); }),
    storeListNamespace: jest.fn(async (ns: string[]) => [...rows.entries()].filter(([key]) => key.startsWith(`${ns.join(':')}::`)).map(([key, value]) => ({ key: key.split('::')[1], value, createdAt: null, updatedAt: null }))),
  };
});

import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { validateTrajectoryLine, type TrajectoryLine } from './trajectory-schema';
import { generateTrajectories, matchesFilters, newStats, pruneRolling, runTrainingCaptureOnce, writeTrajectories, type ExportFilters } from './trajectory-export';
import { normalizeTrainingConfig, resolveConsent, defaultIncluded, TRAINING_STORE_NS, TRAINING_CONFIG_KEY } from './trajectory-settings';
import { scenario, WINDOW, SECOND, KID, GHOST_CHAT } from './__fixtures__/scenario.testkit';
import { OWNER, at } from './__fixtures__/runs';

const secret = () => `ghp_${crypto.randomBytes(24).toString('hex').slice(0, 36)}`;
const ON = normalizeTrainingConfig({ enabled: true });
const ALL: ExportFilters = { ...WINDOW, kinds: ['coding', 'chat', 'browser', 'computer'] };

async function exportAll(s: ReturnType<typeof scenario>, cfg = ON, filters: ExportFilters = ALL) {
  const lines: TrajectoryLine[] = [];
  const stats = await writeTrajectories(s.client, filters, cfg, (chunk) => { lines.push(JSON.parse(chunk)); }, { choiceOf: s.choiceOf, now: new Date('2026-11-20T00:00:00Z') });
  return { lines, stats };
}

describe('consent — pure', () => {
  it('hard exclusions first, then the person\'s choice, then the default (auto = single-adult instances only)', () => {
    const adult = { isChild: false, deleted: false, active: true, choice: null };
    const cfg = { enabled: true, userDefault: 'auto' as const };
    expect(resolveConsent(adult, { ...cfg, enabled: false }, 1)).toEqual({ included: false, reason: 'instance_off' });
    expect(resolveConsent({ ...adult, isChild: true, choice: 'in' }, cfg, 1)).toEqual({ included: false, reason: 'kid' });
    expect(resolveConsent({ ...adult, deleted: true, choice: 'in' }, cfg, 1)).toEqual({ included: false, reason: 'deleted' });
    expect(resolveConsent({ ...adult, active: false, choice: 'in' }, cfg, 1)).toEqual({ included: false, reason: 'deactivated' });
    expect(resolveConsent({ ...adult, choice: 'out' }, { ...cfg, userDefault: 'include' }, 1)).toEqual({ included: false, reason: 'opted_out' });
    expect(resolveConsent({ ...adult, choice: 'in' }, { ...cfg, userDefault: 'exclude' }, 5)).toEqual({ included: true, via: 'opted_in' });
    expect(resolveConsent(adult, cfg, 1)).toEqual({ included: true, via: 'default' });
    expect(resolveConsent(adult, cfg, 2)).toEqual({ included: false, reason: 'not_opted_in' });
    expect(resolveConsent(null, cfg, 1)).toEqual({ included: false, reason: 'deleted' });
    expect([defaultIncluded({ userDefault: 'include' }, 9), defaultIncluded({ userDefault: 'exclude' }, 1)]).toEqual([true, false]);
  });

  it('defaults: switch off, auto per-person default, PII redaction on, system prompt as a hash, capture off', () => {
    expect(normalizeTrainingConfig(null)).toMatchObject({ enabled: false, userDefault: 'auto', piiRedaction: true, includeSystemPrompt: false, capture: { enabled: false } });
    expect(normalizeTrainingConfig({ toolResultMaxChars: 5, historyTurns: 999, capture: { retentionDays: 0 } })).toMatchObject({ toolResultMaxChars: 500, historyTurns: 50, capture: { retentionDays: 1 } });
  });
});

describe('the privacy gate in the loader', () => {
  it('instance switch off: nothing is read or exported', async () => {
    const s = scenario({ secret: secret(), choices: { [OWNER]: 'in' } });
    const { lines, stats } = await exportAll(s, normalizeTrainingConfig({ enabled: false }));
    expect(lines).toEqual([]);
    expect(stats.excluded).toEqual({ instance_off: 1 });
    expect(s.calls).toEqual([]);
  });

  it('multi-user instance: nobody is exported until they opt in', async () => {
    const s = scenario({ secret: secret() });
    const { lines, stats } = await exportAll(s);
    expect(lines).toEqual([]);
    expect(stats.excluded.not_opted_in).toBeGreaterThanOrEqual(4);
  });

  it('the owner opted in: their runs are exported; kids, deleted accounts, opted-out people, ghost chats and shared runs with an excluded author are not', async () => {
    const s = scenario({ secret: secret(), choices: { [OWNER]: 'in', [KID]: 'in' } });
    const { lines, stats } = await exportAll(s);
    expect(lines.map((l) => l.id).sort()).toEqual(['chat:msg-chat-1', 'chat:msg-chat-2', 'coding:run-coding-1']);
    expect(stats.excluded).toMatchObject({ kid: 1, deleted: 1, opted_out: 1, ghost: 2, author_excluded: 1 });
    expect(stats.candidates).toBe(8); // 1 finished coding run + 7 chat answers (the ghost chat's answer is never a candidate, the harness note is not an answer)
    // The ghost chat's rows were never read — not even its answer row.
    const touched = JSON.stringify(s.calls.filter((c) => c.op !== 'count'));
    expect(touched).not.toContain('g-a');
    expect(touched).not.toContain(GHOST_CHAT);
    // The kid's chat was refused before any content read: no message query names it.
    expect(s.calls.some((c) => c.model === 'crossModelMessage' && c.op !== 'count' && JSON.stringify(c.args).includes('kkkkkkkk-0000'))).toBe(false);
  });

  it('a single-adult instance includes its one person by default; userDefault exclude / include override', async () => {
    const single = scenario({ secret: secret(), singleUser: true });
    expect((await exportAll(single)).lines.map((l) => l.id).sort()).toEqual(['chat:msg-chat-1', 'chat:msg-chat-2', 'coding:run-coding-1']);
    expect((await exportAll(scenario({ secret: secret(), singleUser: true }), normalizeTrainingConfig({ enabled: true, userDefault: 'exclude' }))).lines).toEqual([]);
    const multi = await exportAll(scenario({ secret: secret() }), normalizeTrainingConfig({ enabled: true, userDefault: 'include' }));
    expect(multi.lines.map((l) => l.id).sort()).toEqual(['chat:msg-chat-1', 'chat:msg-chat-2', 'coding:run-coding-1']);
    expect(multi.stats.excluded).toMatchObject({ opted_out: 1, kid: 1, deleted: 1 });
  });

  it('the per-turn ghost stamp: turns written in ghost mode stay out after the chat leaves it, and so does a run whose history carries them', async () => {
    const LEFT = 'llllllll-0000-4000-8000-000000000001';
    const s = scenario({ secret: secret(), choices: { [OWNER]: 'in' } });
    // A chat that WAS ghost and is normal now: no hygiene marker (the loop_metrics row was never written, or is gone).
    s.db.chats.push({ id: LEFT, userId: OWNER, ghostMode: false, isSupervisor: false, isProjectSupervisor: false, systemPrompt: null, project: null, codingState: null });
    const row = (id: string, role: 'user' | 'assistant', sec: number, content: string, ghost: boolean) => ({
      id, chatId: LEFT, role, content, createdAt: new Date(at(sec)), updatedAt: role === 'assistant' ? new Date(at(sec + 5)) : null,
      metadata: role === 'assistant'
        ? { engine: 'agent', models: { digby: { modelUsed: 'deepseek-flash' } }, ...(ghost ? { ghost: true } : {}) }
        : { authorId: OWNER, ...(ghost ? { ghost: true } : {}) },
      parts: role === 'assistant' ? [{ type: 'text', text: content }] : null,
    });
    s.db.messages.push(
      row('lg-u1', 'user', 7000, 'a question asked in ghost mode', true), row('lg-a1', 'assistant', 7001, 'a ghost-era answer', true),
      row('lg-u2', 'user', 7100, 'asked after ghost mode was turned off', false), row('lg-a2', 'assistant', 7101, 'a normal answer', false),
    );
    const { lines, stats } = await exportAll(s);
    // The ghost-era turn is out, and so is the next one: its history carries the ghost-era turn.
    expect(lines.map((l) => l.id)).not.toContain('chat:lg-a1');
    expect(lines.map((l) => l.id)).not.toContain('chat:lg-a2');
    expect(JSON.stringify(lines)).not.toContain('ghost-era');
    expect(stats.excluded.ghost).toBe(4); // the ghost chat, the marker chat + these two
    // With no history carried, the turn written after ghost mode is exported; the stamped one never is.
    const noHistory = await exportAll(s, normalizeTrainingConfig({ enabled: true, historyTurns: 0 }));
    expect(noHistory.lines.map((l) => l.id)).toContain('chat:lg-a2');
    expect(noHistory.lines.map((l) => l.id)).not.toContain('chat:lg-a1');
    expect(JSON.stringify(noHistory.lines)).not.toContain('a question asked in ghost mode');
    expect(JSON.stringify(noHistory.lines)).not.toContain('ghost-era');
  });

  it('a second person opting in does not pull in the owner', async () => {
    const s = scenario({ secret: secret(), choices: { [SECOND]: 'in' } });
    expect((await exportAll(s)).lines).toEqual([]);
  });
});

describe('the export engine', () => {
  it('every exported line validates against the schema, carries no raw secret, ids or e-mail', async () => {
    const key = secret();
    const s = scenario({ secret: key, choices: { [OWNER]: 'in' } });
    const { lines } = await exportAll(s);
    for (const l of lines) expect(validateTrajectoryLine(l)).toEqual([]);
    const json = JSON.stringify(lines);
    expect(json).not.toContain(key);
    expect(json).not.toContain(OWNER);
    expect(json).not.toContain('someone@example.org');
    const coding = lines.find((l) => l.run.kind === 'coding')!;
    expect(coding.run.trigger).toBe('user');
    expect(coding.system.source).toBe('custom_instructions');
    expect(lines.find((l) => l.id === 'chat:msg-chat-2')!.run.roles).toEqual(['fleet_supervisor']);
  });

  it('filters: kinds (browser / computer ride inside their parent run), min reward, has checks, model, role, limit', async () => {
    const run = async (f: Partial<ExportFilters>) => (await exportAll(scenario({ secret: secret(), choices: { [OWNER]: 'in' } }), ON, { ...ALL, ...f })).lines.map((l) => l.id).sort();
    expect(await run({ kinds: ['coding'] })).toEqual(['coding:run-coding-1']);
    expect(await run({ kinds: ['browser'] })).toEqual(['chat:msg-chat-1']);
    expect(await run({ kinds: ['computer'] })).toEqual(['chat:msg-chat-2']);
    expect(await run({ hasChecks: true })).toEqual(['coding:run-coding-1']);
    expect(await run({ minReward: 0.5 })).toEqual(['chat:msg-chat-2', 'coding:run-coding-1']);
    expect(await run({ model: 'QWEN' })).toEqual(['coding:run-coding-1']);
    expect(await run({ role: 'fleet_supervisor' })).toEqual(['chat:msg-chat-2']);
    expect(await run({ limit: 1 })).toHaveLength(1);
    const line = (await exportAll(scenario({ secret: secret(), choices: { [OWNER]: 'in' } }))).lines[0];
    expect(matchesFilters(line, { kinds: [] })).toBe(true);
  });

  it('stats: counts by kind, exclusions by reason, label coverage, reward buckets, bytes', async () => {
    const { stats, lines } = await exportAll(scenario({ secret: secret(), choices: { [OWNER]: 'in' } }));
    expect(stats.exported).toBe(3);
    expect(stats.byKind).toEqual({ coding: 1, chat: 2, browser: 1, computer: 1 });
    expect(stats.labelCoverage).toMatchObject({ outcome: 3, check: 1, feedback: 2, approval: 2, eval: 3 });
    expect(stats.labelCounts.check).toBeGreaterThanOrEqual(8);
    expect(stats.steps).toBe(lines.reduce((a, l) => a + l.steps.length, 0));
    expect(stats.bytes).toBeGreaterThan(1000);
    expect(stats.rewardMean).not.toBeNull();
    expect(Object.values(stats.rewardBuckets).reduce((a, b) => a + b, 0)).toBe(3);
  });

  it('the generator stops at the limit', async () => {
    const s = scenario({ secret: secret(), choices: { [OWNER]: 'in' } });
    const stats = newStats();
    const got: string[] = [];
    for await (const l of generateTrajectories(s.client, { ...ALL, limit: 2 }, ON, stats, { choiceOf: s.choiceOf })) {
      got.push(l.id);
      stats.exported += 1;
    }
    expect(got).toHaveLength(2);
  });
});

describe('continuous capture — the rolling local dataset', () => {
  let dir: string;
  beforeEach(async () => { dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'eng17-roll-')); });
  afterEach(async () => { await fs.promises.rm(dir, { recursive: true, force: true }); });

  it('off unless both switches are on; appends one gzip member per pass and advances per-kind cursors (no duplicates)', async () => {
    const store = (await import('../memory/context-store')) as any;
    store.__rows.clear();
    const s = scenario({ secret: secret(), choices: { [OWNER]: 'in' } });
    const now = new Date('2026-11-10T14:00:00.000Z');
    expect(await runTrainingCaptureOnce({ client: s.client, env: { TRAINING_DATA_DIR: dir }, now, choiceOf: s.choiceOf })).toBe('off');
    await store.storePut([...TRAINING_STORE_NS], TRAINING_CONFIG_KEY, { enabled: true, capture: { enabled: true } });
    const first = await runTrainingCaptureOnce({ client: s.client, env: { TRAINING_DATA_DIR: dir }, now, choiceOf: s.choiceOf });
    expect(first).toMatch(/^captured 3 of \d+ run\(s\)/);
    const second = await runTrainingCaptureOnce({ client: s.client, env: { TRAINING_DATA_DIR: dir }, now: new Date(now.getTime() + 3_600_000), choiceOf: s.choiceOf });
    expect(second).toMatch(/^captured 0 of 0 run\(s\)/);
    const file = path.join(dir, 'rolling', 'trajectories-2026-11-10.jsonl.gz');
    const lines = zlib.gunzipSync(fs.readFileSync(file)).toString('utf8').trim().split('\n').map((x) => JSON.parse(x));
    expect(lines.map((l: TrajectoryLine) => l.id).sort()).toEqual(['chat:msg-chat-1', 'chat:msg-chat-2', 'coding:run-coding-1']);
    for (const l of lines) expect(validateTrajectoryLine(l)).toEqual([]);
    const state = store.__rows.get(`${TRAINING_STORE_NS.join(':')}::capture`);
    expect(Object.keys(state.cursors).sort()).toEqual(['chat', 'coding']);
  });

  it('retention by age, then the size cap (oldest first)', async () => {
    const write = (day: string, kb: number) => fs.promises.writeFile(path.join(dir, `trajectories-${day}.jsonl.gz`), Buffer.alloc(kb * 1024));
    await write('2026-10-01', 10);
    await write('2026-11-15', 700);
    await write('2026-11-18', 700);
    await write('2026-11-19', 10);
    await fs.promises.writeFile(path.join(dir, 'unrelated.txt'), 'keep');
    const r = await pruneRolling(dir, 30, 1, new Date('2026-11-20T00:00:00Z'));
    expect(r.removed).toBe(2);
    expect((await fs.promises.readdir(dir)).sort()).toEqual(['trajectories-2026-11-18.jsonl.gz', 'trajectories-2026-11-19.jsonl.gz', 'unrelated.txt']);
  });
});
