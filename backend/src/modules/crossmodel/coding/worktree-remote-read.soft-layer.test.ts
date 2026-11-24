/**
 * The .digbyignore SOFT layer on a SPLIT-BOX deployment.
 *
 * The hole: the snapshot publisher withholds the bytes of soft-denied files
 * (paths the target worktree's .digbyignore excludes), so on a box without the
 * worktree a cross-session read of exactly such a file MISSES the snapshot and
 * falls through to the live cross-box read. The responder applied only the
 * hard secret set, and readWorktreeFileCrossSessionCore skipped the soft check
 * whenever the worktree was not on disk here — so a project member could read
 * a soft-denied file that the same read on the hosting box refuses.
 *
 * Pins:
 *  - responder: a read flagged `crossSession` applies the soft layer (403, no
 *    content) and stamps `softChecked: true` on a served reply; an unflagged
 *    read (the owner's Files tab) keeps the hard set only and carries no stamp;
 *  - requester, end to end over a fake bus with the REAL responder: the
 *    cross-session core refuses the soft-denied file after a snapshot miss,
 *    still serves ordinary files live, and the owner's core still serves it;
 *  - an OLD responder (ignores the flag, never stamps) cannot serve a
 *    cross-session read: the requester refuses it (503, fail-closed), while
 *    the owner's read through the same responder is unchanged.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-wt-soft-'));
process.env.CODING_WORKSPACE_ROOT = ROOT;
const ENV_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'digby-wt-soft-env-'));
process.env.CODING_ENV_ROOT = ENV_ROOT;

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

type Listener = (message: string, channel: string) => void;

/** One process-wide fake bus: exact-channel subscribers + `prefix*` patterns. */
class MockBus {
  subs = new Map<string, Set<Listener>>();
  pats = new Map<string, Set<Listener>>();
  publish(channel: string, message: string): number {
    let n = 0;
    for (const l of this.subs.get(channel) ?? []) { n++; setImmediate(() => l(message, channel)); }
    for (const [pat, ls] of this.pats) {
      const prefix = pat.endsWith('*') ? pat.slice(0, -1) : pat;
      if (!channel.startsWith(prefix)) continue;
      for (const l of ls) { n++; setImmediate(() => l(message, channel)); }
    }
    return n;
  }
}
/** A client removes only ITS OWN listeners on unsubscribe (several share one bus here). */
class MockClient {
  private readonly mine = new Map<string, Listener>();
  constructor(private readonly bus: MockBus) {}
  duplicate() { return new MockClient(this.bus); }
  async connect() { /* no-op */ }
  async quit() { /* no-op */ }
  on() { /* no-op */ }
  async publish(channel: string, message: string) { return this.bus.publish(channel, message); }
  async subscribe(channel: string, listener: Listener) {
    if (!this.bus.subs.has(channel)) this.bus.subs.set(channel, new Set());
    this.bus.subs.get(channel)!.add(listener);
    this.mine.set(`s:${channel}`, listener);
  }
  async unsubscribe(channel: string) {
    const l = this.mine.get(`s:${channel}`);
    if (l) this.bus.subs.get(channel)?.delete(l);
  }
  async pSubscribe(pattern: string, listener: Listener) {
    if (!this.bus.pats.has(pattern)) this.bus.pats.set(pattern, new Set());
    this.bus.pats.get(pattern)!.add(listener);
    this.mine.set(`p:${pattern}`, listener);
  }
  async pUnsubscribe(pattern: string) {
    const l = this.mine.get(`p:${pattern}`);
    if (l) this.bus.pats.get(pattern)?.delete(l);
  }
}
const mockBus = new MockBus();
// The app's Redis client IS the fake bus, so the process-wide requester used
// by readWorktreeFileCore (requestRemoteWorktreeFile) rides it too.
jest.mock('../../../config/redis', () => ({ __esModule: true, default: new MockClient(mockBus) }));
jest.mock('./coding-data.service', () => ({ getSessionForUser: jest.fn() }));

const rr = require('./worktree-remote-read') as typeof import('./worktree-remote-read');
const wf = require('./worktree-files') as typeof import('./worktree-files');

const CHAT = 'wtchat-soft-layer';
const WT = path.join(ROOT, 'worktrees', CHAT);
const PLAIN = 'plain fixture value not a credential';

const git = (args: string[]): string =>
  execFileSync('git', args, {
    cwd: WT, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
  }).trim();

/** A box WITHOUT the worktree: the snapshot lists the file but (as the publisher does for soft-denied paths) carries no bytes. */
const offBoxCtx = (): any => ({
  disk: false, root: null, chatId: CHAT,
  snapshot: {
    v: 1, origin: 'run', publishedAt: new Date().toISOString(), branch: 'main', truncated: false,
    entries: [
      { path: 'deploy-key.asc', name: 'deploy-key.asc', type: 'file', size: PLAIN.length + 1 },
      { path: 'README.md', name: 'README.md', type: 'file', size: 6 },
    ],
    files: {},
  },
});

beforeAll(() => {
  fs.mkdirSync(WT, { recursive: true });
  git(['init', '-b', 'main']);
  fs.writeFileSync(path.join(WT, 'README.md'), 'hello\n');
  fs.writeFileSync(path.join(WT, '.digbyignore'), 'deploy-key.asc\n');
  git(['add', 'README.md', '.digbyignore']);
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init']);
  // Untracked + named by .digbyignore ⇒ soft-denied cross-session (not in the hard set).
  fs.writeFileSync(path.join(WT, 'deploy-key.asc'), PLAIN + '\n');
}, 30_000);

afterAll(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
  fs.rmSync(ENV_ROOT, { recursive: true, force: true });
});

describe('responder — the soft layer for a crossSession read', () => {
  let responder: { stop: () => Promise<void> } | null = null;
  let reader: any = null;
  beforeAll(async () => {
    const client = new MockClient(mockBus);
    responder = await rr.startWorktreeReadResponder({ client: client as any, resolveRoot: (sid: string) => path.join(ROOT, 'worktrees', sid) });
    reader = rr.createRemoteReader(client as any);
  });
  afterAll(async () => {
    await reader?.close().catch(() => undefined);
    await responder?.stop().catch(() => undefined);
  });

  test('a crossSession read of a .digbyignore-excluded file is refused (403, no content)', async () => {
    const reply = await reader.request(CHAT, 'deploy-key.asc', 5_000, 'read', undefined, { crossSession: true });
    expect(reply).toMatchObject({ ok: false, status: 403 });
    expect(reply.error).toMatch(/protected path refused/i);
    expect(JSON.stringify(reply)).not.toContain(PLAIN);
  }, 15_000);

  test('a served crossSession read carries softChecked: true', async () => {
    const reply = await reader.request(CHAT, 'README.md', 5_000, 'read', undefined, { crossSession: true });
    expect(reply).toMatchObject({ ok: true, path: 'README.md', softChecked: true });
    expect(reply.content).toContain('hello');
  }, 15_000);

  test('an unflagged read (the owner\'s Files tab) keeps the hard set only and carries no stamp', async () => {
    const reply = await reader.request(CHAT, 'deploy-key.asc', 5_000);
    expect(reply.ok).toBe(true);
    expect(reply.content).toContain(PLAIN);
    expect(reply.softChecked).toBeUndefined();
  }, 15_000);

  test('end to end: after a snapshot miss the cross-session core refuses the soft-denied file; the owner core serves it', async () => {
    const t = await wf.readWorktreeFileCrossSessionCore(offBoxCtx(), 'deploy-key.asc');
    expect(t.status).toBe(403);
    expect(JSON.stringify(t.body)).not.toContain(PLAIN);
    expect(t.body.error).toMatch(/protected path refused/i);
    const owner = await wf.readWorktreeFileCore(offBoxCtx(), 'deploy-key.asc');
    expect(owner.status).toBe(200);
    expect(owner.body.content).toContain(PLAIN);
  }, 15_000);

  test('end to end CONTROL: an ordinary file still reads live cross-session', async () => {
    const t = await wf.readWorktreeFileCrossSessionCore(offBoxCtx(), 'README.md');
    expect(t.status).toBe(200);
    expect(t.body).toMatchObject({ path: 'README.md', live: true });
    expect(t.body.content).toContain('hello');
  }, 15_000);
});

describe('an OLD responder (ignores the flag, never stamps softChecked)', () => {
  const seen: any[] = [];
  let oldSub: MockClient | null = null;
  beforeAll(async () => {
    // Stands in for a responder from before the flag existed: it serves the
    // file with the hard set only and never says it applied the soft layer.
    oldSub = new MockClient(mockBus);
    await oldSub.subscribe(rr.REMOTE_READ_REQUEST_CHANNEL, (message: string) => {
      const req = JSON.parse(message);
      seen.push(req);
      void mockBus.publish(req.replyTo, JSON.stringify({ id: req.id, ok: true, path: req.rel, content: PLAIN + '\n' }));
    });
  });
  afterAll(async () => { await oldSub?.unsubscribe(rr.REMOTE_READ_REQUEST_CHANNEL); });

  test('the cross-session read is refused (503, fail-closed) and the request carried crossSession', async () => {
    seen.length = 0;
    const t = await wf.readWorktreeFileCrossSessionCore(offBoxCtx(), 'deploy-key.asc');
    expect(t.status).toBe(503);
    expect(JSON.stringify(t.body)).not.toContain(PLAIN);
    expect(t.body.error).toMatch(/did not confirm it applied the worktree's ignore rules/i);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => r.crossSession === true)).toBe(true);
  }, 15_000);

  test('the owner\'s read through the same responder is unchanged (no flag on the wire)', async () => {
    seen.length = 0;
    const owner = await wf.readWorktreeFileCore(offBoxCtx(), 'deploy-key.asc');
    expect(owner.status).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((r) => r.crossSession === undefined)).toBe(true);
  }, 15_000);
});
