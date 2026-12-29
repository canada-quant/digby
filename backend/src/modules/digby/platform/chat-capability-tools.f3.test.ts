/**
 * Lane F3 (2026-11-22) — Digby operates chat capabilities from inside a chat:
 * get_chat_capabilities / set_chat_capability end-to-end through the REAL
 * consequential gate (platform-tools.ts executePlatformTool) and the real
 * pending-confirmations registry (in-memory table). The chat-capabilities
 * service is mocked — its own rules are pinned in chat-capabilities.routes.test.ts.
 *
 * Pins:
 *  1. the read: the capabilities + the words rule; a stranger's chat is
 *     not_found; a kid (or an unreadable account) is refused fail-closed;
 *  2. OFF / pause on ANY run (a scheduled one included) — no card;
 *  3. ON (template.save, inbox_watch.enable, resume, rename) on the owner's
 *     live turn runs at once and is AUDITED; on a machine run (no anchor, or an
 *     executor-classified machine trigger) it is refused before the service;
 *  4. letting OTHER people in (reach.connect, team.publish, template.share)
 *     stages a card on a human turn — never executed, not even with an autonomy
 *     grant naming the tool or in an Auto-mode coding session; the confirmed
 *     re-call on a NEW user turn executes the STAGED change; the summary is in
 *     chat words;
 *  5. doomed actions refuse at staging with NO card (ineligible chat,
 *     unavailable place, an account-wide channel, no team target, nothing
 *     saved to share);
 *  6. categories mirror the direction; log args never carry an email; the
 *     minimal view keeps no label from the change.
 */

import { createPendingConfirmationTable } from './pending-confirmations.testkit';

const mockConfirmations = createPendingConfirmationTable();
const prismaMock: any = {
  pendingConfirmation: mockConfirmations.api,
  telegramLink: { findUnique: async () => null },
  user: { findUnique: jest.fn() },
  activity: { create: jest.fn(async () => ({})) },
  crossModelChat: { findFirst: jest.fn(async () => ({ title: 'Billing questions' })) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: prismaMock }));
jest.mock('../push/web-push.service', () => ({ __esModule: true, notifyWebPush: jest.fn() }));
jest.mock('../telegram/telegram.service', () => ({ __esModule: true, isConfigured: () => true, sendMessage: async () => {} }));
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
const mockStore = new Map<string, any>();
jest.mock('../memory/context-store', () => ({
  __esModule: true,
  storeGet: jest.fn(async (ns: string[], key: string) => mockStore.get(`${ns.join('/')}::${key}`) ?? null),
  storePut: jest.fn(async (ns: string[], key: string, value: any) => { mockStore.set(`${ns.join('/')}::${key}`, value); }),
  storeCreate: jest.fn(async (ns: string[], key: string, value: any) => {
    const k = `${ns.join('/')}::${key}`;
    if (mockStore.has(k)) return false;
    mockStore.set(k, value);
    return true;
  }),
  storeDelete: jest.fn(async (ns: string[], key: string) => { mockStore.delete(`${ns.join('/')}::${key}`); }),
}));
jest.mock('../coding/coding-retrieval.service', () => ({ __esModule: true, searchMemory: jest.fn(async () => []), storeFindings: jest.fn(async () => 0), clearSessionMemory: jest.fn(async () => {}) }));
jest.mock('../coding/process.service', () => ({
  __esModule: true, startBackgroundProcess: jest.fn(), waitForProcessOutput: jest.fn(), readProcessOutput: jest.fn(), releaseHandle: jest.fn(),
  stopProcess: jest.fn(async () => ''), listProcesses: jest.fn(async () => ''), processSnapshot: jest.fn(() => []),
}));
jest.mock('../coding/code-index.service', () => ({ __esModule: true, searchCodeSemantic: jest.fn(async () => []), syncCodeIndex: jest.fn(async () => ({ changed: 0, removed: 0, skipped: true })), kickCodeIndexSync: jest.fn() }));
jest.mock('../../../middleware/agent-auth', () => ({ __esModule: true, AGENT_TOKEN_SCOPES: ['chats:read', 'chats:write'] as const }));
jest.mock('./platform.service', () => ({ __esModule: true, listSchedules: jest.fn(async () => []) }));
jest.mock('./directive-conflict', () => ({ __esModule: true, checkScheduleDirectiveConflict: jest.fn(async () => ({ conflict: false })) }));
jest.mock('../feedback/feedback.service', () => ({
  __esModule: true, FEEDBACK_TYPES: ['bug_report'] as const, fileFeedbackTicket: jest.fn(), listFeedbackTickets: jest.fn(), updateFeedbackTicket: jest.fn(), getFeedbackTicketById: jest.fn(), isAdminUser: jest.fn(),
}));
jest.mock('../fleet/fleet-telemetry', () => ({ __esModule: true, fleetTelemetry: jest.fn(async () => ({ ok: true })) }));
const autonomySvc = {
  AUTONOMY_GRANTABLE_TOOLS: ['send_chat_message'] as const,
  AUTONOMY_SOURCE_MANUAL: 'manual',
  AUTONOMY_SOURCE_AGENT_MODE: 'agent_mode_auto',
  DEFAULT_SCHEDULE_CAP: 48,
  getChatAutonomy: jest.fn(async (): Promise<any> => null),
  auditAutonomousExecution: jest.fn(async () => {}),
  autoModeTargetAllows: jest.fn(async () => true),
  implicitParentAutonomyAllows: jest.fn(async () => true),
};
jest.mock('./autonomy.service', () => ({ __esModule: true, ...autonomySvc }));
jest.mock('./loop-metrics.service', () => ({
  __esModule: true,
  LOOP_METRIC_KINDS: { WORK_TOOL_DIRECT: 'work_tool_direct', CONFIRMATION_STAGED: 'confirmation_staged', MACHINE_SCHEDULE_MUTATION: 'machine_schedule_mutation' },
  recordLoopMetric: jest.fn(),
}));

const CAPS = {
  chatId: 'sess-1',
  eligible: true,
  template: { available: true, startedFrom: null, saved: { id: 'tpl-1', name: 'Billing', emoji: null, visibility: 'private' }, limit: 50 },
  reach: {
    slack: { available: true, enabled: false, details: {} },
    teams: { available: false, enabled: false, unavailableReason: 'not_set_up', details: {} },
    meetings: { available: true, enabled: false, details: {} },
    email: { available: true, enabled: false, details: {} },
    imessage: { available: false, enabled: false, unavailableReason: 'not_set_up', details: {} },
  },
  inboxWatch: { available: true, enabled: false, sources: {}, connected: true, openItems: 0 },
  team: { available: true, published: false, targets: [{ id: '0f0e0d0c-0b0a-4090-8070-605040302010', name: 'Acme' }], everyone: false },
  background: { status: 'active', schedules: [] },
};
const mockCaps = { getChatCapabilities: jest.fn(), setChatCapability: jest.fn() };
jest.mock('../chat-capabilities/chat-capabilities.service', () => ({ __esModule: true, ...mockCaps }));

import { executePlatformTool, CONSEQUENTIAL_PLATFORM_TOOLS } from './platform-tools';
import { __setActionGateDepsForTests } from '../action-rules/action-gate';
import { categorizeTool, NEVER_AUTO_APPROVABLE_CATEGORIES } from '../action-rules/action-categories';
import { CHAT_CAPABILITY_KINDS, chatCapabilityDirection } from '../chat-capabilities/chat-capabilities.types';
import { chatCapabilityArgsForLog } from './chat-capability-tools';
import { EXTERNAL_EFFECT_TOOLS, isWorkTool } from './work-tools';
import { PLATFORM_READ_TOOLS, PLATFORM_MUTATING_TOOLS } from './platform-tool-names';
import { ACCOUNT_GROUP_TOOLS } from '../coding/tool-groups';
import { minimalToolArgs } from '../view/minimal-view';
import { AppError } from '../../../middleware/app-error';
import type { ToolContext } from '../coding/tools';

// 6c2c6465 (2026-11-22): ANCHOR must track the REAL clock, never a fixed date.
// The confirmation gate (platform-tools.ts / action-gate.ts) stamps a card's
// registeredAt with Date.now() and refuses a card registered AFTER the user
// message that started the run — a hardcoded '2026-11-22T10:00:00Z' anchor
// made these two confirm-path tests green only while real time sat before
// 10:01Z (the wave's own verify at 09:25Z passed; the suite went red at
// 10:01Z). Module-load now keeps staging (≈now) before the +60s confirm turn
// forever. Clock-boundary rule: fixture times use the SAME clock the code reads.
const ANCHOR = new Date();
function makeCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    worktree: '/wt', sessionId: 'sess-1', userId: 'u1', permissionMode: 'auto', agentSurface: 'chat',
    emit: () => {}, alwaysAllow: new Set<string>(), userTurnAt: ANCHOR,
    requestApproval: async () => 'allow', execShell: async () => ({ stdout: '', stderr: '' }),
    ...overrides,
  } as unknown as ToolContext;
}
const human = () => makeCtx();
const scheduled = () => makeCtx({ userTurnAt: undefined });
const agentSend = () => makeCtx({ machineTriggered: true });
const parse = (s: string) => JSON.parse(s);
const set = (ctx: ToolContext, change: Record<string, unknown>, extra: Record<string, unknown> = {}) => executePlatformTool(ctx, 'set_chat_capability', { change, ...extra });
const staged = () => mockConfirmations.rows;
let mockRules: any[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  mockConfirmations.reset();
  mockStore.clear();
  prismaMock.user.findUnique.mockResolvedValue({ id: 'u1', role: 'user', email: 'u1@example.ca', isChild: false });
  mockCaps.getChatCapabilities.mockResolvedValue(CAPS);
  mockCaps.setChatCapability.mockResolvedValue(CAPS);
  autonomySvc.getChatAutonomy.mockResolvedValue(null);
  mockRules = [];
  __setActionGateDepsForTests({ loadRules: async () => ({ isChild: false, rules: mockRules }), loadPolicy: async () => ({}), utilityChat: async () => '{}', isGhost: async () => false });
});
afterAll(() => __setActionGateDepsForTests(null));

describe('registration', () => {
  it('a read, one gated write, both in the account group; the write is consequential + external-effect, never requested work', () => {
    expect(PLATFORM_READ_TOOLS).toContain('get_chat_capabilities');
    expect(PLATFORM_MUTATING_TOOLS).toContain('set_chat_capability');
    expect(ACCOUNT_GROUP_TOOLS).toEqual(expect.arrayContaining(['get_chat_capabilities', 'set_chat_capability']));
    expect(CONSEQUENTIAL_PLATFORM_TOOLS.has('set_chat_capability')).toBe(true);
    expect(CONSEQUENTIAL_PLATFORM_TOOLS.has('get_chat_capabilities')).toBe(false);
    expect(EXTERNAL_EFFECT_TOOLS.has('set_chat_capability')).toBe(true);
    expect(isWorkTool('set_chat_capability')).toBe(false);
  });
});

describe('1 — get_chat_capabilities', () => {
  it('answers the capabilities (default THIS chat) with the words rule', async () => {
    const out = parse(await executePlatformTool(scheduled(), 'get_chat_capabilities', {}));
    expect(out).toMatchObject({ ok: true, eligible: true, words: expect.stringMatching(/never "agent" or "assistant"/) });
    expect(mockCaps.getChatCapabilities).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1', isChild: false }), 'sess-1');
  });

  it('a stranger\'s chat reads as not found; a kid (or an unreadable account) is refused fail-closed', async () => {
    mockCaps.getChatCapabilities.mockRejectedValueOnce(new AppError(404, 'Chat not found'));
    expect(parse(await executePlatformTool(human(), 'get_chat_capabilities', { chatId: 'other' })).reason).toBe('not_found');
    prismaMock.user.findUnique.mockResolvedValueOnce({ id: 'u1', isChild: true });
    expect(parse(await executePlatformTool(human(), 'get_chat_capabilities', {})).reason).toBe('child_account');
    prismaMock.user.findUnique.mockRejectedValueOnce(new Error('db down'));
    expect(parse(await executePlatformTool(human(), 'get_chat_capabilities', {})).reason).toBe('child_account');
  });
});

describe('2 — turning off / pausing works on any run', () => {
  it.each(['reach.disconnect', 'inbox_watch.disable', 'team.unpublish', 'background.pause'])('%s executes on a scheduled run, no card', async (kind) => {
    const change = kind === 'reach.disconnect' ? { kind, provider: 'slack' } : { kind };
    const out = parse(await set(scheduled(), change));
    expect(out).toMatchObject({ ok: true, kind });
    expect(mockCaps.setChatCapability).toHaveBeenCalledWith(expect.anything(), 'sess-1', expect.objectContaining({ kind }));
    expect(staged()).toHaveLength(0);
  });
});

describe('3 — turning on: the owner\'s live turn only, at once, audited', () => {
  it.each(['template.save', 'inbox_watch.enable', 'background.resume'])('%s runs card-free on a human turn and is audited', async (kind) => {
    const out = parse(await set(human(), { kind }));
    expect(out).toMatchObject({ ok: true, kind, message: expect.any(String) });
    expect(out.message).not.toMatch(/\b(agent|assistant)s?\b/i);
    expect(staged()).toHaveLength(0);
    expect(prismaMock.activity.create.mock.calls[0][0].data).toMatchObject({ userId: 'u1', action: 'account_tool.set_chat_capability', metadata: { chatId: 'sess-1', kind, direction: 'on' } });
  });

  it('identity.rename too (a label, live turn)', async () => {
    expect(parse(await set(human(), { kind: 'identity.rename', name: 'Billing desk' }))).toMatchObject({ ok: true });
  });

  it.each([['scheduled run', scheduled], ['agent-sent turn', agentSend]] as const)('a %s may not turn anything on — refused before the service', async (_label, ctx) => {
    for (const kind of ['template.save', 'inbox_watch.enable', 'background.resume', 'identity.rename']) {
      expect(parse(await set(ctx(), { kind, name: 'x' })).reason).toBe('no_user_turn');
    }
    expect(mockCaps.setChatCapability).not.toHaveBeenCalled();
  });

  it('an invalid change is refused with the schema\'s words, nothing changed', async () => {
    expect(parse(await set(human(), { kind: 'agent.create' })).reason).toBe('invalid_change');
    expect(parse(await set(human(), { kind: 'template.share', email: 'not-an-email' })).reason).toBe('invalid_change');
    expect(mockCaps.setChatCapability).not.toHaveBeenCalled();
  });
});

describe('4 — letting other people in: a never-autonomous card', () => {
  const SLACK = { kind: 'reach.connect', provider: 'slack', workspaceId: 'T0123', channelId: 'C0456', channelName: '#billing' };
  const TEAM = { kind: 'team.publish', organizationId: '0f0e0d0c-0b0a-4090-8070-605040302010' };
  const SHARE = { kind: 'template.share', email: 'ann@acme.ca' };
  const MEET = { kind: 'meeting.join', url: 'https://meet.google.com/abc-defg-hij', title: 'Weekly billing sync' };

  it.each([['reach.connect', SLACK], ['team.publish', TEAM], ['template.share', SHARE], ['meeting.join', MEET]] as const)('%s stages a card on a human turn — nothing executes', async (_k, change) => {
    const out = parse(await set(human(), change));
    expect(out).toMatchObject({ ok: false, needsConfirmation: true, confirmationId: expect.any(String) });
    expect(out.summary).not.toMatch(/\b(agent|assistant)s?\b/i);
    expect(mockCaps.setChatCapability).not.toHaveBeenCalled();
    expect(staged()).toHaveLength(1);
  });

  it('the summary says what others get, by chat title', async () => {
    const out = parse(await set(human(), SLACK));
    expect(out.summary).toContain('"Billing questions"');
    expect(out.summary).toMatch(/Slack channel #billing/);
    expect(out.summary).toMatch(/never the user's personal memory/);
    expect(parse(await set(human(), TEAM)).summary).toMatch(/team "Acme"/);
    const meet = parse(await set(human(), MEET)).summary;
    expect(meet).toMatch(/into the meeting at meet\.google\.com \("Weekly billing sync"\)/);
    expect(meet).toMatch(/an AI taking notes/);
  });

  it('no autonomy grant, Auto-mode coding session or machine run executes it', async () => {
    autonomySvc.getChatAutonomy.mockResolvedValue({ allowedTools: ['set_chat_capability'], source: 'manual', scheduleCap: 48 });
    expect(parse(await set(scheduled(), SLACK))).toMatchObject({ needsConfirmation: true });
    expect(parse(await set(makeCtx({ agentSurface: 'coding', permissionMode: 'auto' } as any), TEAM))).toMatchObject({ needsConfirmation: true });
    expect(mockCaps.setChatCapability).not.toHaveBeenCalled();
    expect(autonomySvc.auditAutonomousExecution).not.toHaveBeenCalled();
  });

  it('the confirmed re-call on a NEW user turn executes the STAGED change (never the re-call\'s own args)', async () => {
    const card = parse(await set(human(), SLACK));
    const later = makeCtx({ userTurnAt: new Date(ANCHOR.getTime() + 60_000) });
    const out = parse(await executePlatformTool(later, 'set_chat_capability', { confirmationId: card.confirmationId, change: { ...SLACK, channelId: 'C0SWAPPED' } }));
    expect(out).toMatchObject({ ok: true, kind: 'reach.connect' });
    expect(mockCaps.setChatCapability).toHaveBeenCalledWith(expect.anything(), 'sess-1', expect.objectContaining({ channelId: 'C0456' }));
  });

  it('a scheduled run cannot confirm the card', async () => {
    const card = parse(await set(human(), SLACK));
    const out = await executePlatformTool(scheduled(), 'set_chat_capability', { confirmationId: card.confirmationId });
    expect(out).toMatch(/not started by a real user message/);
    expect(mockCaps.setChatCapability).not.toHaveBeenCalled();
  });
});

describe('4b — the user\'s approval rules only tighten', () => {
  it('a rule that asks about documents cards template.save (named), and the confirmed re-call saves it', async () => {
    mockRules = [{ id: 'r-doc', scope: 'category', match: 'documents', decision: 'ask' }];
    const card = parse(await set(human(), { kind: 'template.save', name: 'Billing desk' }));
    expect(card).toMatchObject({ needsConfirmation: true });
    expect(card.summary).toContain('save it as a template');
    expect(mockCaps.setChatCapability).not.toHaveBeenCalled();
    const later = makeCtx({ userTurnAt: new Date(ANCHOR.getTime() + 60_000) });
    expect(parse(await executePlatformTool(later, 'set_chat_capability', { confirmationId: card.confirmationId }))).toMatchObject({ ok: true, kind: 'template.save' });
    expect(mockCaps.setChatCapability).toHaveBeenCalledWith(expect.anything(), 'sess-1', expect.objectContaining({ kind: 'template.save', name: 'Billing desk' }));
  });

  it('turning something off is never rule-governed (a rule on access never cards a disconnect)', async () => {
    mockRules = [{ id: 'r-sec', scope: 'category', match: 'account_security', decision: 'ask' }];
    expect(parse(await set(scheduled(), { kind: 'reach.disconnect', provider: 'slack' }))).toMatchObject({ ok: true });
    expect(staged()).toHaveLength(0);
  });
});

describe('5 — doomed actions refuse at staging, no card', () => {
  it('an ineligible chat', async () => {
    mockCaps.getChatCapabilities.mockResolvedValueOnce({ ...CAPS, eligible: false, reasonIfNot: 'coding' });
    expect(parse(await set(human(), { kind: 'reach.connect', provider: 'meetings' }))).toMatchObject({ ok: false, reason: 'not_available', message: expect.stringMatching(/Coding sessions keep their own settings/) });
    expect(staged()).toHaveLength(0);
  });

  it('a place this Digby has not set up; an account-wide channel; no team target; nothing saved to share', async () => {
    expect(parse(await set(human(), { kind: 'reach.connect', provider: 'teams', workspaceId: 'x', channelId: 'y' })).reason).toBe('not_available');
    expect(parse(await set(human(), { kind: 'reach.connect', provider: 'email' })).reason).toBe('account_channel');
    expect(parse(await set(human(), { kind: 'meeting.join', url: 'https://example.com/not-a-meeting' })).reason).toBe('invalid_change');
    mockCaps.getChatCapabilities.mockResolvedValueOnce({ ...CAPS, reach: { ...CAPS.reach, meetings: { available: false, enabled: false, unavailableReason: 'not_set_up', details: {} } } });
    expect(parse(await set(human(), { kind: 'meeting.join', url: 'https://meet.google.com/abc-defg-hij' })).reason).toBe('not_available');
    expect(parse(await set(human(), { kind: 'team.publish', organizationId: '11111111-1111-4111-8111-111111111111' })).reason).toBe('invalid_change');
    mockCaps.getChatCapabilities.mockResolvedValueOnce({ ...CAPS, template: { ...CAPS.template, saved: null } });
    expect(parse(await set(human(), { kind: 'template.share', email: 'ann@acme.ca' })).reason).toBe('no_template');
    expect(staged()).toHaveLength(0);
  });
});

describe('6 — categories, log args, the minimal view', () => {
  it('a bare call is the strictest category; a call by kind follows its direction', () => {
    expect(categorizeTool('set_chat_capability')).toBe('account_security');
    expect(NEVER_AUTO_APPROVABLE_CATEGORIES.has('account_security')).toBe(true);
    for (const kind of CHAT_CAPABILITY_KINDS) {
      const category = categorizeTool('set_chat_capability', { change: { kind } });
      const dir = chatCapabilityDirection(kind);
      if (dir === 'off') expect({ kind, category }).toEqual({ kind, category: null });
      if (dir === 'external') expect({ kind, category }).toEqual({ kind, category: 'account_security' });
    }
    expect(categorizeTool('set_chat_capability', { change: { kind: 'template.save' } })).toBe('documents');
    expect(categorizeTool('set_chat_capability', { change: { kind: 'inbox_watch.enable' } })).toBe('schedules');
    expect(categorizeTool('set_chat_capability', { change: { kind: 'made.up' } })).toBe('account_security');
  });

  it('log args carry ids and enums only — never an email or a name', () => {
    const line = chatCapabilityArgsForLog({ chatId: 'c1', change: { kind: 'template.share', email: 'ann@acme.ca', name: 'Secret plan' } });
    expect(line).toContain('template.share');
    expect(line).not.toMatch(/ann@acme|Secret plan/);
  });

  it('a minimal viewer sees no label from a change (no email, channel or template name)', () => {
    expect(minimalToolArgs({ chatId: 'c1', change: { kind: 'template.share', email: 'ann@acme.ca', name: 'Billing' } })).toEqual({});
  });
});
