/**
 * SUP-1 — the user's approval rules AROUND the consequential-tool gate
 * (platform-tools.ts executePlatformTool), end-to-end through the real gate
 * and the real pending-confirmations registry (in-memory table). The rule
 * store is injected (action-gate __setActionGateDepsForTests).
 *
 * Pins:
 *  1. every consequential platform tool, ask-only destructive tool and
 *     connector write is in an action category; every NEVER-autonomous /
 *     explicit-grant-only tool is in a never-auto-approvable category;
 *  2. NO-RULES PARITY: requested work on a human turn still runs card-free,
 *     an external-effect tool still cards — with no triggeredBy;
 *  3. ASK beats every built-in waiver: requested work on a human turn and an
 *     autonomy grant on a machine run both stage a card naming the rule;
 *  4. ALLOW lowers a card only on a fresh human turn in chat / Auto mode —
 *     never on a machine run, never in Ask mode, never for a
 *     never-auto-approvable tool (even if such a row existed);
 *  5. HAND-OFF answers with the draft and executes / stages nothing;
 *  6. a rule-staged card's confirmed re-call executes the STAGED args;
 *  7. send_email_as_digby (built-in: direct) follows ask / hand-off rules;
 *  8. the ask-only destructive tools (delete_chat …) take a hand-off rule
 *     BEFORE the approval prompt — and with no rule still prompt as today.
 */

import { createPendingConfirmationTable } from './pending-confirmations.testkit';

const mockConfirmations = createPendingConfirmationTable();
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: { pendingConfirmation: mockConfirmations.api, telegramLink: { findUnique: async () => null } },
}));
jest.mock('../../crossmodel/push/web-push.service', () => ({ __esModule: true, notifyWebPush: jest.fn() }));
jest.mock('../../crossmodel/telegram/telegram.service', () => ({ __esModule: true, isConfigured: () => true, sendMessage: async () => {} }));
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
const mockStore = new Map<string, any>();
jest.mock('../../crossmodel/memory/context-store', () => ({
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
jest.mock('../coding/coding-retrieval.service', () => ({
  __esModule: true,
  searchMemory: jest.fn(async () => []),
  storeFindings: jest.fn(async () => 0),
  clearSessionMemory: jest.fn(async () => {}),
}));
jest.mock('../coding/process.service', () => ({
  __esModule: true,
  startBackgroundProcess: jest.fn(),
  waitForProcessOutput: jest.fn(),
  readProcessOutput: jest.fn(),
  releaseHandle: jest.fn(),
  stopProcess: jest.fn(async () => ''),
  listProcesses: jest.fn(async () => ''),
  processSnapshot: jest.fn(() => []),
}));
jest.mock('../coding/code-index.service', () => ({
  __esModule: true,
  searchCodeSemantic: jest.fn(async () => []),
  syncCodeIndex: jest.fn(async () => ({ changed: 0, removed: 0, skipped: true })),
  kickCodeIndexSync: jest.fn(),
}));
jest.mock('../../../middleware/agent-auth', () => ({
  __esModule: true,
  AGENT_TOKEN_SCOPES: ['chats:read', 'chats:write', 'folders:read', 'folders:write', 'schedules:write', 'code:run'] as const,
}));

const svc = {
  deleteChat: jest.fn(async () => ({ deleted: true })),
  sendChatMessage: jest.fn(async (input: any) => ({ queued: true, chatId: input.chatId, mode: 'single_thinking' })),
  scheduleChatRun: jest.fn(async (input: any) => ({
    id: 'sched-1', sessionId: input.chatId, kind: input.kind, intervalSec: input.intervalSec, enabled: true,
    nextRunAt: new Date('2026-12-01T08:00:00Z'), runsCount: 0, maxRuns: input.maxRuns ?? null, prompt: input.prompt,
  })),
  listSchedules: jest.fn(async () => []),
};
jest.mock('./platform.service', () => ({ __esModule: true, ...svc }));
jest.mock('./directive-conflict', () => ({ __esModule: true, checkScheduleDirectiveConflict: jest.fn(async () => ({ conflict: false })) }));
jest.mock('../../crossmodel/feedback/feedback.service', () => ({
  __esModule: true,
  FEEDBACK_TYPES: ['feature_request', 'bug_report', 'general_feedback', 'mishap', 'enhancement', 'research_idea'] as const,
  fileFeedbackTicket: jest.fn(),
  listFeedbackTickets: jest.fn(),
  updateFeedbackTicket: jest.fn(),
  getFeedbackTicketById: jest.fn(),
  isAdminUser: jest.fn(),
}));
jest.mock('../../crossmodel/fleet/fleet-telemetry', () => ({ __esModule: true, fleetTelemetry: jest.fn(async () => ({ ok: true })) }));
const autonomySvc = {
  AUTONOMY_GRANTABLE_TOOLS: ['send_chat_message', 'start_coding_session', 'schedule_message', 'cancel_schedule'] as const,
  AUTONOMY_SOURCE_MANUAL: 'manual',
  AUTONOMY_SOURCE_AGENT_MODE: 'agent_mode_auto',
  DEFAULT_SCHEDULE_CAP: 48,
  MAX_SCHEDULE_CAP: 1440,
  getChatAutonomy: jest.fn(async (): Promise<any> => null),
  setChatAutonomy: jest.fn(),
  auditAutonomousExecution: jest.fn(async () => {}),
  autoModeTargetAllows: jest.fn(async () => true),
  selfGrantSubsetVerdict: jest.fn(async (): Promise<any> => ({ kind: 'beyond' })),
};
jest.mock('./autonomy.service', () => ({ __esModule: true, ...autonomySvc }));
jest.mock('./loop-metrics.service', () => ({
  __esModule: true,
  LOOP_METRIC_KINDS: { WORK_TOOL_DIRECT: 'work_tool_direct', CONFIRMATION_STAGED: 'confirmation_staged', MACHINE_SCHEDULE_MUTATION: 'machine_schedule_mutation' },
  recordLoopMetric: jest.fn(),
}));
const mockSendDigbyEmail = jest.fn(async (_input: any, _meta: any) => ({ ok: true as const, from: 'digby@digby.test', messageId: 'm-1' }));
jest.mock('../../crossmodel/email/digby-email.service', () => ({
  __esModule: true,
  isValidEmailAddress: (s: string) => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(s),
  sendDigbyEmail: (input: any, meta: any) => mockSendDigbyEmail(input, meta),
}));

import { executePlatformTool, CONSEQUENTIAL_PLATFORM_TOOLS } from './platform-tools';
import { PLATFORM_ASK_ONLY_TOOLS } from './platform-tool-names';
import { INTEGRATION_WRITE_TOOL_NAMES } from '../coding/integration-tool-schema';
import { categorizeTool, NEVER_AUTO_APPROVABLE_CATEGORIES } from '../../crossmodel/action-rules/action-categories';
import { __setActionGateDepsForTests } from '../../crossmodel/action-rules/action-gate';
import type { PolicyRule } from '../../crossmodel/action-rules/action-policy';
import { executeCodingTool, type ToolContext } from '../coding/tools';

const ANCHOR = new Date('2026-11-19T10:00:00Z');
function makeCtx(overrides: Partial<ToolContext> = {}) {
  return {
    worktree: '/wt', sessionId: 'sess-1', userId: 'u1', permissionMode: 'auto', agentSurface: 'chat',
    emit: () => {}, alwaysAllow: new Set<string>(),
    userTurnAt: ANCHOR,
    requestApproval: async () => 'allow',
    execShell: async () => ({ stdout: '', stderr: '' }),
    ...overrides,
  } as unknown as ToolContext;
}
const human = () => makeCtx();
const machine = () => makeCtx({ userTurnAt: undefined });

let rules: PolicyRule[] = [];
const r = (scope: PolicyRule['scope'], match: string, decision: PolicyRule['decision']): PolicyRule => ({ id: `${scope}-${match}`, scope, match, decision });

beforeEach(() => {
  jest.clearAllMocks();
  mockConfirmations.reset();
  mockStore.clear();
  rules = [];
  autonomySvc.getChatAutonomy.mockResolvedValue(null);
  __setActionGateDepsForTests({
    loadRules: async () => ({ isChild: false, rules }),
    loadPolicy: async () => ({}),
    utilityChat: async () => '{"appropriate": true, "concerns": []}',
    isGhost: async () => false,
  });
});
afterAll(() => __setActionGateDepsForTests(null));

const SCHEDULE = { prompt: 'Summarize my inbox', kind: 'recurring', intervalMinutes: 1440 };
const SEND = { chatId: 'chat-2', content: 'Please rebase onto main and re-run the tests.' };
const staged = () => mockConfirmations.rows;

describe('1 — categories cover the real tool tables', () => {
  it('every consequential, ask-only and connector-write tool is rule-governed', () => {
    for (const t of [...CONSEQUENTIAL_PLATFORM_TOOLS, ...PLATFORM_ASK_ONLY_TOOLS, ...INTEGRATION_WRITE_TOOL_NAMES]) {
      expect({ t, category: categorizeTool(t) }).toEqual({ t, category: expect.any(String) });
    }
  });

  it('every never-autonomous / explicit-grant-only tool sits in a never-auto-approvable category', () => {
    for (const t of ['set_chat_autonomy', 'create_share_link', 'share_canvas', 'share_project', 'add_project_member', 'remove_project_member', 'create_chat_webhook', 'approve_request']) {
      expect(NEVER_AUTO_APPROVABLE_CATEGORIES.has(categorizeTool(t)!)).toBe(true);
    }
    for (const t of PLATFORM_ASK_ONLY_TOOLS) expect(NEVER_AUTO_APPROVABLE_CATEGORIES.has(categorizeTool(t)!)).toBe(true);
  });
});

describe('2 — no rules: today’s behaviour', () => {
  it('requested work on a human turn runs card-free (schedule on this chat)', async () => {
    const out = await executePlatformTool(human(), 'schedule_message', SCHEDULE);
    expect(out).not.toMatch(/needsConfirmation/);
    expect(svc.scheduleChatRun).toHaveBeenCalledTimes(1);
    expect(staged()).toHaveLength(0);
  });

  it('an external-effect tool cards, with no rule on the card', async () => {
    const out = JSON.parse(await executePlatformTool(human(), 'send_chat_message', SEND));
    expect(out).toMatchObject({ needsConfirmation: true });
    expect(out.rule).toBeUndefined();
    expect(staged()[0].triggeredBy).toBeUndefined();
    expect(svc.sendChatMessage).not.toHaveBeenCalled();
  });
});

describe('3 — ASK beats every built-in waiver', () => {
  it('requested work on a human turn stages a card naming the rule', async () => {
    rules = [r('category', 'schedules', 'ask')];
    const out = JSON.parse(await executePlatformTool(human(), 'schedule_message', SCHEDULE));
    expect(out).toMatchObject({ needsConfirmation: true, rule: 'Your rule: Schedules → Ask' });
    expect(svc.scheduleChatRun).not.toHaveBeenCalled();
    expect(staged()[0]).toMatchObject({ tool: 'schedule_message', triggeredBy: 'Your rule: Schedules → Ask', args: expect.objectContaining({ chatId: 'sess-1' }) });
  });

  it('an autonomy grant on a machine run stages a card when the rule says ask (machine runs follow the rules)', async () => {
    autonomySvc.getChatAutonomy.mockResolvedValue({ allowedTools: ['send_chat_message'], scheduleCap: 48, source: 'manual' });
    // control: the grant alone executes
    await executePlatformTool(machine(), 'send_chat_message', SEND);
    expect(svc.sendChatMessage).toHaveBeenCalledTimes(1);
    rules = [r('category', 'agent_messages', 'ask')];
    const out = JSON.parse(await executePlatformTool(machine(), 'send_chat_message', SEND));
    expect(out).toMatchObject({ needsConfirmation: true, rule: 'Your rule: Messages to your other chats → Ask' });
    expect(svc.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(staged()[0]).toMatchObject({ origin: 'machine' });
  });

  it('the built-in card for a tool that cards anyway carries the rule', async () => {
    rules = [r('tool', 'send_chat_message', 'ask')];
    const out = JSON.parse(await executePlatformTool(human(), 'send_chat_message', SEND));
    expect(out.rule).toBe('Your rule: send_chat_message → Ask');
    expect(staged()[0].triggeredBy).toBe('Your rule: send_chat_message → Ask');
  });
});

describe('4 — ALLOW: only a fresh human turn in chat / Auto', () => {
  it('a human turn executes a normally-carded send without a card', async () => {
    rules = [r('category', 'agent_messages', 'allow')];
    const out = await executePlatformTool(human(), 'send_chat_message', SEND);
    expect(out).not.toMatch(/needsConfirmation/);
    expect(svc.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(staged()).toHaveLength(0);
  });

  it('a machine-triggered run still cards (allow never covers unattended runs)', async () => {
    rules = [r('category', 'agent_messages', 'allow')];
    expect(JSON.parse(await executePlatformTool(machine(), 'send_chat_message', SEND)).needsConfirmation).toBe(true);
    expect(JSON.parse(await executePlatformTool(makeCtx({ machineTriggered: true } as any), 'send_chat_message', SEND)).needsConfirmation).toBe(true);
    expect(svc.sendChatMessage).not.toHaveBeenCalled();
  });

  it('a coding session in Ask mode still cards (the permission mode is never loosened)', async () => {
    rules = [r('category', 'agent_messages', 'allow')];
    const out = JSON.parse(await executePlatformTool(makeCtx({ permissionMode: 'ask', agentSurface: 'coding' } as any), 'send_chat_message', SEND));
    expect(out.needsConfirmation).toBe(true);
    expect(svc.sendChatMessage).not.toHaveBeenCalled();
  });

  it('a never-auto-approvable tool cards even if an allow row existed (the resolver clamps it)', async () => {
    rules = [r('tool', 'set_chat_autonomy', 'allow'), r('category', 'account_security', 'allow')];
    const out = JSON.parse(await executePlatformTool(human(), 'set_chat_autonomy', { chatId: 'chat-2', allowedTools: ['send_chat_message'] }));
    expect(out.needsConfirmation).toBe(true);
    expect(autonomySvc.setChatAutonomy).not.toHaveBeenCalled();
  });
});

describe('5 — HAND-OFF: the draft, nothing executed, nothing staged', () => {
  it('send_chat_message hands the message to the person', async () => {
    rules = [r('category', 'agent_messages', 'handoff')];
    const out = JSON.parse(await executePlatformTool(human(), 'send_chat_message', SEND));
    expect(out).toMatchObject({ ok: false, handoff: true, executed: false, draft: SEND, rule: 'Your rule: Messages to your other chats → Hand off' });
    expect(svc.sendChatMessage).not.toHaveBeenCalled();
    expect(staged()).toHaveLength(0);
  });

  it('even an autonomy-granted machine send hands off', async () => {
    autonomySvc.getChatAutonomy.mockResolvedValue({ allowedTools: ['send_chat_message'], scheduleCap: 48, source: 'manual' });
    rules = [r('category', 'agent_messages', 'handoff')];
    const out = JSON.parse(await executePlatformTool(machine(), 'send_chat_message', SEND));
    expect(out.handoff).toBe(true);
    expect(svc.sendChatMessage).not.toHaveBeenCalled();
  });
});

describe('6 — a rule-staged card’s confirmed re-call executes the STAGED args', () => {
  it('schedule_message: stage under the rule, confirm from a new turn', async () => {
    rules = [r('category', 'schedules', 'ask')];
    const card = JSON.parse(await executePlatformTool(human(), 'schedule_message', SCHEDULE));
    const later = makeCtx({ userTurnAt: new Date(Date.now() + 60_000) });
    const out = await executePlatformTool(later, 'schedule_message', { confirmationId: card.confirmationId, prompt: 'SWAPPED' });
    expect(out).not.toMatch(/needsConfirmation/);
    expect(svc.scheduleChatRun).toHaveBeenCalledWith(expect.objectContaining({ prompt: 'Summarize my inbox', chatId: 'sess-1' }));
  });
});

describe('7 — send_email_as_digby follows the email rules', () => {
  const MAIL = { to: 'ann@acme.com', subject: 'Digest', text: 'Your daily digest.' };

  it('no rule: sends directly (machine run too — today’s behaviour)', async () => {
    await executePlatformTool(machine(), 'send_email_as_digby', MAIL);
    expect(mockSendDigbyEmail).toHaveBeenCalledTimes(1);
  });

  it('ask: stages a card; the confirmed re-call sends the staged email', async () => {
    rules = [r('category', 'email_send', 'ask')];
    const card = JSON.parse(await executePlatformTool(human(), 'send_email_as_digby', MAIL));
    expect(card).toMatchObject({ needsConfirmation: true, rule: 'Your rule: Sending email → Ask' });
    expect(card.summary).toContain('Send email as Digby to ann@acme.com');
    expect(mockSendDigbyEmail).not.toHaveBeenCalled();
    const later = makeCtx({ userTurnAt: new Date(Date.now() + 60_000) });
    await executePlatformTool(later, 'send_email_as_digby', { confirmationId: card.confirmationId });
    expect(mockSendDigbyEmail).toHaveBeenCalledWith(expect.objectContaining(MAIL), expect.anything());
  });

  it('hand-off on a scheduled run: a mailto draft, nothing sent', async () => {
    rules = [r('category', 'email_send', 'handoff')];
    const out = JSON.parse(await executePlatformTool(machine(), 'send_email_as_digby', MAIL));
    expect(out).toMatchObject({ handoff: true, executed: false });
    expect(out.links.mailto).toMatch(/^mailto:ann%40acme\.com\?subject=Digest/);
    expect(mockSendDigbyEmail).not.toHaveBeenCalled();
  });
});

describe('8 — deleting data: a hand-off rule before the approval prompt', () => {
  it('no rule: the approval prompt runs as today (a denial deletes nothing)', async () => {
    const requestApproval = jest.fn(async () => 'deny' as const);
    const out = await executeCodingTool(makeCtx({ requestApproval } as any), 'delete_chat', { chatId: 'chat-9' });
    expect(requestApproval).toHaveBeenCalledWith('delete_chat', { chatId: 'chat-9' });
    expect(out).toMatch(/DENIED/);
    expect(svc.deleteChat).not.toHaveBeenCalled();
  });

  it('hand-off: the person deletes it themselves — no prompt, nothing deleted', async () => {
    rules = [r('category', 'delete', 'handoff')];
    const requestApproval = jest.fn(async () => 'allow' as const);
    const out = await executeCodingTool(makeCtx({ requestApproval } as any), 'delete_chat', { chatId: 'chat-9' });
    expect(JSON.parse(out)).toMatchObject({ handoff: true, executed: false, draft: { chatId: 'chat-9' } });
    expect(requestApproval).not.toHaveBeenCalled();
    expect(svc.deleteChat).not.toHaveBeenCalled();
  });
});
