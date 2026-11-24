/**
 * Archive-vs-steer resurrection guard tests:
 *   1. Non-supervisor machine runs are refused when calling `archive_chat({ archived: false })`.
 *   2. Supervisor machine runs and human turns remain allowed to restore.
 *   3. Archiving (`archived: true`) remains allowed for machine runs.
 *   4. `platform.service.ts` 409 archived-chat message does not instruct peer
 *      agents to call `archive_chat with archived:false`.
 */

import * as fs from 'fs';
import * as path from 'path';

const mockArchiveChat: jest.Mock<any, any> = jest.fn(async ({ chatId, archived }: any) => ({ id: chatId, archived }));
const mockIsSupervisorChat: jest.Mock<any, any> = jest.fn(async () => false);

jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('./platform.service', () => ({
  __esModule: true,
  archiveChat: (...a: any[]) => mockArchiveChat(...a),
}));
jest.mock('./supervisor-state.service', () => ({
  __esModule: true,
  isSupervisorChat: (...a: any[]) => mockIsSupervisorChat(...a),
}));

import { executePlatformTool } from './platform-tools';

describe('archive_chat machine-unarchive guard', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsSupervisorChat.mockResolvedValue(false);
  });

  const mkCtx = (overrides: Record<string, unknown> = {}) => ({
    userId: 'u1',
    sessionId: 'lane-peer',
    worktree: '/tmp',
    permissionMode: 'auto',
    emit: jest.fn(),
    requestApproval: jest.fn(),
    askUser: jest.fn(),
    execShell: jest.fn(),
    ...overrides,
  }) as any;

  it('refuses archived:false from a non-supervisor machine run', async () => {
    const out = await executePlatformTool(
      mkCtx({ sessionId: 'lane-peer', machineTriggered: true }),
      'archive_chat',
      { chatId: 'retired-lane-1', archived: false },
    );
    const parsed = JSON.parse(out);
    expect(parsed.ok).toBe(false);
    expect(parsed.reason).toBe('machine_unarchive_forbidden');
    expect(mockArchiveChat).not.toHaveBeenCalled();
  });

  it('allows archived:false from a supervisor machine run', async () => {
    mockIsSupervisorChat.mockResolvedValueOnce(true);
    const out = await executePlatformTool(
      mkCtx({ sessionId: 'sup-1', machineTriggered: true }),
      'archive_chat',
      { chatId: 'retired-lane-1', archived: false },
    );
    expect(out).toContain('Restored chat retired-lane-1');
    expect(mockArchiveChat).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'retired-lane-1', archived: false }));
  });

  it('allows archived:false on a human turn', async () => {
    const out = await executePlatformTool(
      mkCtx({ sessionId: 'plain-chat', userTurnAt: new Date() }),
      'archive_chat',
      { chatId: 'retired-lane-1', archived: false },
    );
    expect(out).toContain('Restored chat retired-lane-1');
    expect(mockArchiveChat).toHaveBeenCalledTimes(1);
  });

  it('still allows archiving (archived:true) from a non-supervisor machine run', async () => {
    const out = await executePlatformTool(
      mkCtx({ sessionId: 'lane-peer', machineTriggered: true }),
      'archive_chat',
      { chatId: 'done-child-1', archived: true },
    );
    expect(out).toContain('Archived chat done-child-1');
    expect(mockArchiveChat).toHaveBeenCalledTimes(1);
  });

  it('sendChatMessage 409 wording does not bait peer agents into calling archive_chat(archived:false)', () => {
    const src = fs.readFileSync(path.join(__dirname, 'platform.service.ts'), 'utf8');
    expect(src).not.toContain('restore it first (archive_chat with archived:false)');
    expect(src).toContain('Do NOT unarchive a retired peer lane');
  });
});
