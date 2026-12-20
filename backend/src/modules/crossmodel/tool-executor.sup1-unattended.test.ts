/**
 * SUP-1 × AGT-4 — the wiring that gets an UNATTENDED run's provenance to the
 * saved-login decision: agentLoop → ToolCache.setRunContext({ unattended }) →
 * browser_task → runBrowserAgentSession({ unattended }) → credential-flow.
 *
 * Pins:
 *  - a cache whose run is unattended threads `unattended: true` into the
 *    browser_task sub-session; a person's run (and a cache nobody set) threads
 *    nothing — the historical input shape;
 *  - agentLoop sets it with the SAME machine-run test the approval rules use
 *    (action-gate isMachineRun: no user turn, or machine-triggered), plus a
 *    delegate of an unattended parent (workerUnattended) — pinned at the source,
 *    the one ToolCache construction site.
 */

jest.mock('../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('./upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(async () => null) }));
jest.mock('./mcp-search', () => ({ callMcpTool: jest.fn(async () => null), webToolsDegraded: jest.fn(() => false) }));
jest.mock('../digby/coding/web-pipe', () => ({ __esModule: true, runWebPipe: jest.fn() }));
jest.mock('../digby/coding/youtube-pipe', () => ({ __esModule: true, runYoutubePipe: jest.fn() }));
const mockRunBrowser = jest.fn();
jest.mock('./browser-agent', () => ({ __esModule: true, runBrowserAgentSession: (...a: any[]) => mockRunBrowser(...a) }));

import { readFileSync } from 'fs';
import path from 'path';
import { ToolCache } from './tool-executor';

beforeEach(() => {
  jest.clearAllMocks();
  mockRunBrowser.mockResolvedValue({ finalResponse: 'signed in', elapsed: 1, title: null, driverUsed: 'hosted', steps: 1 });
});

describe('ToolCache → browser_task: the run’s unattended flag', () => {
  it('an unattended run threads unattended:true', async () => {
    const cache = new ToolCache('u1', 'chat-1');
    cache.setRunContext({ machineTriggered: false, lane: 'chat chat-1', unattended: true });
    await cache.getOrExecute('browser_task', { task: 'check the portal' });
    expect(mockRunBrowser.mock.calls[0][0].unattended).toBe(true);
  });

  it('a person’s run, and a cache nobody set, thread nothing', async () => {
    const person = new ToolCache('u1', 'chat-1');
    person.setRunContext({ machineTriggered: false, lane: 'chat chat-1', unattended: false });
    await person.getOrExecute('browser_task', { task: 'check the portal' });
    await new ToolCache('u1', 'chat-2').getOrExecute('browser_task', { task: 'check the portal' });
    for (const c of mockRunBrowser.mock.calls) expect('unattended' in c[0]).toBe(false);
  });
});

describe('agentLoop sets it from the approval rules’ own machine-run test', () => {
  it('setRunContext carries unattended = isMachineRun(...) || workerUnattended', () => {
    const src = readFileSync(path.join(__dirname, '..', 'digby', 'coding', 'agent.ts'), 'utf8');
    const at = src.indexOf('toolCache.setRunContext?.({');
    expect(at).toBeGreaterThan(0);
    const call = src.slice(at, src.indexOf('});', at));
    expect(call).toContain('unattended: isMachineRun({ userTurnAt: input.userTurnAt, machineTriggered: input.machineTriggered }) || input.workerUnattended === true');
    expect(src).toMatch(/import \{[^}]*\bisMachineRun\b[^}]*\} from '\.\.\/\.\.\/crossmodel\/action-rules\/action-gate'/);
  });
});
