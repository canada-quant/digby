/**
 * ENG-17 follow-up — the per-turn ghost stamp, as pure leaves
 * (ghost-runtime.ts). The end-to-end pins (the stamp is written on a ghost
 * chat's user and answer rows and never on a normal chat's; the SEC-6 trace is
 * marked for a chat whose recent transcript holds ghost-era turns) live in
 * chat-agent.service.test.ts 'the per-turn ghost stamp'; the export exclusion
 * in training/trajectory-export.test.ts.
 */

import { readFileSync } from 'fs';
import path from 'path';
import { GHOST_STAMP_WINDOW, ghostTurnStamp, isGhostStampedRow, recentGhostTurns, type GhostStampClient } from './ghost-runtime';

describe('the stamp', () => {
  it('ghostTurnStamp adds exactly { ghost: true } in ghost mode and nothing otherwise', () => {
    expect(ghostTurnStamp(true)).toEqual({ ghost: true });
    expect(ghostTurnStamp(false)).toEqual({});
    expect({ authorId: 'u1', ...ghostTurnStamp(false) }).toEqual({ authorId: 'u1' });
  });

  it('isGhostStampedRow reads only a literal true', () => {
    expect(isGhostStampedRow({ ghost: true, engine: 'agent' })).toBe(true);
    for (const m of [null, undefined, {}, { ghost: 'true' }, { ghost: 1 }, { ghost: false }, [true], 'ghost', { ghostMode: true }]) {
      expect({ m, stamped: isGhostStampedRow(m) }).toEqual({ m, stamped: false });
    }
  });
});

describe('recentGhostTurns (the SEC-6 read)', () => {
  const client = (ids: string[], stamped: number) => {
    const c = {
      crossModelMessage: {
        findMany: jest.fn(async () => ids.map((id) => ({ id }))),
        count: jest.fn(async () => stamped),
      },
    };
    return c as typeof c & GhostStampClient;
  };

  it('reads the newest window of ids, then counts stamped rows among them', async () => {
    const c = client(['m3', 'm2', 'm1'], 1);
    expect(await recentGhostTurns(c, 'chat-1')).toBe(true);
    expect(c.crossModelMessage.findMany).toHaveBeenCalledWith({ where: { chatId: 'chat-1' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: GHOST_STAMP_WINDOW, select: { id: true } });
    expect(c.crossModelMessage.count).toHaveBeenCalledWith({ where: { id: { in: ['m3', 'm2', 'm1'] }, metadata: { path: ['ghost'], equals: true } } });
  });

  it('false when none of them is stamped; no second read for an empty chat', async () => {
    expect(await recentGhostTurns(client(['m1'], 0), 'chat-1')).toBe(false);
    const empty = client([], 0);
    expect(await recentGhostTurns(empty, 'chat-1')).toBe(false);
    expect(empty.crossModelMessage.count).not.toHaveBeenCalled();
  });

  it('the window is the transcript window a run’s prompt is built from (context.service HISTORY_FETCH_LIMIT)', () => {
    const src = readFileSync(path.join(__dirname, '..', '..', 'crossmodel', 'context.service.ts'), 'utf8');
    expect(src).toContain(`export const HISTORY_FETCH_LIMIT = ${GHOST_STAMP_WINDOW};`);
  });
});
