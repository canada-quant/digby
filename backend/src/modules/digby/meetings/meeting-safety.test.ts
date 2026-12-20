/**
 * SUP-4 — the meeting-safe tool set: a meeting turn keeps the base and web
 * lookups; personal connectors and the owner's general memory only with the
 * agent's opt-ins; never browser / platform / images / code / skills /
 * plugins / the memory-and-sharing group; always within the agent's own
 * groups. Applied only in a meeting chat of THAT agent.
 */

import { ASSISTANT_TOOL_GROUP_IDS, assistantGroupForTool } from '../assistants/assistant-tools';
import { MEETING_CONNECTOR_GROUPS, applyMeetingSafety, meetingReadsUserMemory, meetingToolGroups } from './meeting-safety';

const mockFindMeeting = jest.fn();
const mockFindSettings = jest.fn();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    meeting: { findFirst: (...a: unknown[]) => mockFindMeeting(...a) },
    namedAgentMeetingSettings: { findUnique: (...a: unknown[]) => mockFindSettings(...a) },
  },
}));

const OFF = { allowConnectors: false, allowOwnerMemory: false };

describe('meetingToolGroups', () => {
  it('default: web only — never browser, platform, images, code, memory, skills, plugins or connectors', () => {
    expect(meetingToolGroups(null, OFF)).toEqual(['web']);
    const all = meetingToolGroups([...ASSISTANT_TOOL_GROUP_IDS], OFF);
    for (const g of ['browser', 'platform', 'images', 'code', 'memory', 'skills', 'plugins', ...MEETING_CONNECTOR_GROUPS]) expect(all).not.toContain(g);
  });

  it('connectors only with the opt-in', () => {
    const on = meetingToolGroups(null, { allowConnectors: true, allowOwnerMemory: false });
    expect(on).toEqual(expect.arrayContaining(['web', 'connector_google', 'connector_microsoft', 'connector_slack', 'connector_mcp']));
    expect(on).not.toContain('browser');
    expect(on).not.toContain('platform');
  });

  it('only ever narrows the agent\'s own groups', () => {
    expect(meetingToolGroups(['memory', 'platform'], { allowConnectors: true, allowOwnerMemory: true })).toEqual([]);
    expect(meetingToolGroups(['connector_google', 'browser'], { allowConnectors: true, allowOwnerMemory: false })).toEqual(['connector_google']);
    expect(meetingToolGroups(['web', 'connector_google'], OFF)).toEqual(['web']);
  });

  it('the dangerous tools map to excluded groups', () => {
    expect(assistantGroupForTool('browser_task')).toBe('browser');
    expect(assistantGroupForTool('session_browser')).toBe('browser');
    expect(assistantGroupForTool('gmail_send_email')).toBe('connector_google');
    expect(meetingToolGroups(null, OFF)).not.toContain(assistantGroupForTool('gmail_send_email'));
  });

  it('owner memory needs BOTH the agent\'s readsUserMemory and the meeting opt-in', () => {
    expect(meetingReadsUserMemory(true, OFF)).toBe(false);
    expect(meetingReadsUserMemory(false, { allowConnectors: false, allowOwnerMemory: true })).toBe(false);
    expect(meetingReadsUserMemory(true, { allowConnectors: false, allowOwnerMemory: true })).toBe(true);
  });
});

describe('applyMeetingSafety (the run seam)', () => {
  const run = () => ({ namedAgentId: 'agent-1', toolGroups: null, agent: { memory: [], readsUserMemory: true }, name: 'Note taker' });

  beforeEach(() => { mockFindMeeting.mockReset(); mockFindSettings.mockReset(); });

  it('a non-meeting chat of the agent runs unchanged', async () => {
    mockFindMeeting.mockResolvedValue(null);
    const r = run();
    expect(await applyMeetingSafety(r, 'home-chat')).toBe(r);
    expect(mockFindMeeting).toHaveBeenCalledWith(expect.objectContaining({ where: { chatId: 'home-chat', agentId: 'agent-1' } }));
  });

  it('a meeting chat narrows to the safe set; settings unreadable → safe defaults', async () => {
    mockFindMeeting.mockResolvedValue({ id: 'm1' });
    mockFindSettings.mockRejectedValue(new Error('db down'));
    const r = await applyMeetingSafety(run(), 'meeting-chat');
    expect(r).toMatchObject({ toolGroups: ['web'], agent: { readsUserMemory: false }, name: 'Note taker' });
  });

  it('the opt-ins widen exactly what they say', async () => {
    mockFindMeeting.mockResolvedValue({ id: 'm1' });
    mockFindSettings.mockResolvedValue({ allowConnectors: true, allowOwnerMemory: true });
    const r = await applyMeetingSafety(run(), 'meeting-chat');
    expect(r!.toolGroups).toEqual(expect.arrayContaining(['web', 'connector_google']));
    expect(r!.toolGroups).not.toContain('browser');
    expect(r!.agent.readsUserMemory).toBe(true);
  });

  it('no agent, no chat → passthrough', async () => {
    expect(await applyMeetingSafety(null, 'x')).toBeNull();
    const r = run();
    expect(await applyMeetingSafety(r, null)).toBe(r);
  });
});
