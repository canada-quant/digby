/**
 * Ticket 9b5d318e — backend residual (1). The agent (≤ 0.9.41) convicts a
 * solid-black first capture as a missing Screen Recording permission and
 * returns it as a first-screenshot ERROR whose text says "Screen Recording".
 * A ready Mac's steps-0 notice must not GUESS: the asleep rewrite is taken only
 * when the agent's error itself carries display-asleep evidence (0.9.45
 * residual: a bare solid-black error on a ready Mac used to be rewritten as
 * "asleep" with no evidence — a ready Mac can genuinely lack the grant, and
 * that error must keep the setup guidance). On a Mac with no such attestation
 * the historical notice is byte-identical (positive control).
 */

jest.mock('../imessage/imessage.service', () => ({
  listAgents: jest.fn(),
  agentDisplayName: (a: any) => a?.label || a?.deviceName || 'Mac',
  isOnline: jest.fn(() => true),
}));
jest.mock('../imessage/agent-link', () => ({
  agentBroker: { dispatch: jest.fn() },
}));
jest.mock('./use-lock', () => ({
  acquireComputerUseLock: jest.fn(async () => 'lock-tok'),
  releaseComputerUseLock: jest.fn(async () => undefined),
  recordComputerUseHolder: jest.fn(async () => undefined),
  LOCK_TTL_MARGIN_MS: 120_000,
}));
jest.mock('./vision-client', () => ({ visionChat: jest.fn(), visionConfigured: jest.fn(() => true) }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/redis', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({ __esModule: true, default: {} }));
jest.mock('../mcp-search', () => ({ callMcpTool: jest.fn(), webToolsDegraded: jest.fn(() => false) }));

import { listAgents } from '../imessage/imessage.service';
import { agentBroker } from '../imessage/agent-link';
import { runComputerAgentSession } from './computer-loop';
import { selectComputerDriver } from './driver';

const mockListAgents = listAgents as jest.Mock;
const mockDispatch = agentBroker.dispatch as jest.Mock;

const SR_ERROR =
  'Missing macOS permission(s): Screen Recording. A setup dialog was shown on the user\'s Mac (add "DigbyAgent" under System Settings → Privacy & Security → Screen Recording), then retry — no restart needed. ' +
  'NOTE: two consecutive captures came back solid-black at full resolution — the classic sign that the pane still holds a grant for a PREVIOUS binary. ' +
  'If it is already listed: remove the stale entry, re-add "DigbyAgent", then restart the agent.';

// No shipped agent emits this shape today (agents >= 0.9.42 SERVE an asleep
// display's frame with a warning instead of erroring); it is the error
// contract the rewrite accepts — solid-black evidence PLUS display-asleep
// evidence — so the branch cannot fire on a guess.
const ASLEEP_ERROR =
  'Missing macOS permission(s): Screen Recording. A setup dialog was shown on the user\'s Mac (add "DigbyAgent" under System Settings → Privacy & Security → Screen Recording), then retry — no restart needed. ' +
  'NOTE: two consecutive captures came back solid-black at full resolution; the display (display 69675) is ASLEEP — this black frame is a sleeping display, NOT a missing Screen Recording permission.';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'agent-1',
  userId: 'user-1',
  label: 'example-lab-node-mbp-3',
  deviceId: 'device-1',
  deviceName: 'mbp-3.local',
  isDefault: true,
  agentVersion: '0.9.40',
  lastSeenAt: new Date(),
  platform: 'macos',
  capabilities: ['computer', 'browser'],
  ...over,
});

const run = () =>
  runComputerAgentSession({ userId: 'user-1', chatId: null, message: 'Open Firefox', sendEvent: () => {} });

describe('9b5d318e residual (1): first-screenshot permission error on an unattendedReady:ready Mac', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDispatch.mockResolvedValue({ ok: false, error: SR_ERROR });
  });

  it('CONTRACT: a ready Mac whose error carries solid-black AND display-asleep evidence is not diagnosed with a missing Screen Recording permission', async () => {
    mockListAgents.mockResolvedValue([
      row({ unattended: { enabled: true, blockers: [] }, unattendedAt: new Date() }),
    ]);
    mockDispatch.mockResolvedValue({ ok: false, error: ASLEEP_ERROR });
    expect((await selectComputerDriver('user-1', null, 'Open Firefox')).unattendedReady).toBe(true);
    const result = await run();
    expect(result.steps).toBe(0);
    const notice = String(result.capabilityNotice);
    expect(notice).toContain('display is ASLEEP');
    expect(notice).not.toMatch(/setup dialog|remove the stale entry|add "DigbyAgent"|no restart needed/);
  });

  it.each([
    ['negated', 'two captures solid-black; the display (display 69675) is NOT asleep'],
    ['contrasted', 'two captures solid-black; the display was awake, not asleep'],
    ['unavailable', 'two captures solid-black; no display-asleep reading was available'],
    ['other clause', 'two captures solid-black. The display power state is unknown. A screen asleep flag was unset'],
  ])('CONTROL: solid-black + %s asleep wording is NOT display-asleep evidence — the setup guidance stays', async (_label, tail) => {
    mockListAgents.mockResolvedValue([
      row({ unattended: { enabled: true, blockers: [] }, unattendedAt: new Date() }),
    ]);
    mockDispatch.mockResolvedValue({ ok: false, error: SR_ERROR + ' ' + tail });
    const notice = String((await run()).capabilityNotice);
    expect(notice).not.toMatch(/display is ASLEEP/);
    expect(notice).toContain('If this mentions Screen Recording permission, follow the setup dialog that appeared on the Mac, then retry.');
  });

  it('REPLAYS the 0.9.45 residual: a bare solid-black permission error on a ready Mac is NOT rewritten as "asleep" without evidence — the setup guidance stays', async () => {
    mockListAgents.mockResolvedValue([
      row({ unattended: { enabled: true, blockers: [] }, unattendedAt: new Date() }),
    ]);
    const notice = String((await run()).capabilityNotice);
    expect(notice).not.toMatch(/asleep/i);
    expect(notice).toContain('If this mentions Screen Recording permission, follow the setup dialog that appeared on the Mac, then retry.');
  });

  it('CONTROL (reviewer): a plain Screen Recording error with no black-frame evidence on a ready Mac keeps the setup guidance', async () => {
    mockListAgents.mockResolvedValue([
      row({ unattended: { enabled: true, blockers: [] }, unattendedAt: new Date() }),
    ]);
    mockDispatch.mockResolvedValue({
      ok: false,
      error: 'Missing macOS permission(s): Screen Recording. A setup dialog was shown on the user\'s Mac (add "DigbyAgent" under System Settings), then retry.',
    });
    const notice = String((await run()).capabilityNotice);
    expect(notice).toContain('If this mentions Screen Recording permission, follow the setup dialog that appeared on the Mac, then retry.');
    expect(notice).not.toContain('asleep');
  });

  it('CONTROL: the same error on a Mac with no unattended attestation keeps the historical notice', async () => {
    mockListAgents.mockResolvedValue([row()]);
    const result = await run();
    expect((await selectComputerDriver('user-1', null, 'Open Firefox')).unattendedReady).toBeFalsy();
    expect(String(result.capabilityNotice)).toContain(
      'If this mentions Screen Recording permission, follow the setup dialog that appeared on the Mac, then retry.',
    );
  });
});
