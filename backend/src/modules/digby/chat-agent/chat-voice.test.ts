/**
 * Conversational voice & brevity guide for human plain-chat turns (chat-voice.ts)
 * + wiring verification on chat-agent.service.ts.
 *
 * Verifies:
 *   1. chatVoiceBlock encodes the friendly, relaxed, slightly nerdy Canadian-friend
 *      voice, plain everyday English, concise proportionality, anti-robotic habits,
 *      and objective pros/cons balance.
 *   2. Non-admin users get the no-internal-plumbing rule (no raw UUIDs / "on this
 *      instance"); admins omit that line.
 *   3. Both chatVoiceBlock variants and RECONCILE_VOICE_NOTE pass prompt-hygiene.
 *   4. Wiring: human plain chats (signed-in & guest) receive chatVoiceBlock at the
 *      end of doctrine; machine wakes and supervisor chats do NOT.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const mockPrisma: any = {
  crossModelMessage: {
    create: jest.fn(async () => ({})),
    count: jest.fn(async ({ where }: any) => (where?.OR ? 0 : 2)),
  },
  crossModelChat: {
    update: jest.fn(async () => ({})),
    updateMany: jest.fn(async () => ({ count: 1 })),
    findUnique: jest.fn(async () => ({ title: 'A proper existing title' })),
  },
  pendingChatMessage: { findFirst: jest.fn(async () => null), delete: jest.fn(async () => ({})) },
  agentRun: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

const redisStore = new Map<string, string>();
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: {
    set: jest.fn(async (k: string, v: string, opts?: { NX?: boolean }) => {
      if (opts?.NX && redisStore.has(k)) return null;
      redisStore.set(k, v);
      return 'OK';
    }),
    get: jest.fn(async (k: string) => redisStore.get(k) ?? null),
    del: jest.fn(async (k: string) => (redisStore.delete(k) ? 1 : 0)),
    exists: jest.fn(async (k: string) => (redisStore.has(k) ? 1 : 0)),
    mGet: jest.fn(async (keys: string[]) => keys.map((k) => redisStore.get(k) ?? null)),
  },
}));

jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(
      public statusCode: number,
      public message: string,
      public isOperational = true,
    ) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));

jest.mock('../coding/coding-model', () => ({
  __esModule: true,
  ...jest.requireActual('../coding/coding-model'),
  seatUnservableReason: jest.fn(async () => null),
}));

jest.mock('../coding/agent', () => ({
  runCodingAgent: jest.fn(async () => ({ finalText: 'A'.repeat(200) })),
  runChatWorker: jest.fn(async () => ({ finalText: '' })),
}));
jest.mock('../../crossmodel/mcp-search', () => ({
  searchWithBrightData: jest.fn(async () => ''),
  SEARCH_UNAVAILABLE_NOTE: '[search unavailable]',
}));
jest.mock('../../crossmodel/image-describe', () => ({
  describeImageWithVision: jest.fn(async () => 'a described image'),
  VISION_UTILITY_MODEL: 'glm-5.3-flash',
}));
jest.mock('../platform/loop-metrics.service', () => ({
  recordLoopMetric: jest.fn(),
  LOOP_METRIC_KINDS: { CHAT_SEARCH_USAGE: 'chat_search_usage', CHAT_PLATFORM_USAGE: 'chat_platform_usage', CHAT_PHANTOM_WEB_CLAIM: 'chat_phantom_web_claim' },
}));
jest.mock('../../crossmodel/langgraph/memory.graph', () => ({ updateContextAsync: jest.fn() }));
jest.mock('../../crossmodel/context.service', () => ({
  default: { saveToSessionHistory: jest.fn(async () => {}) },
}));
jest.mock('../../crossmodel/integrations/moonshot.integration', () => ({
  default: { generateTitle: jest.fn(async () => 'A Generated Title') },
}));
jest.mock('../platform/hooks.service', () => ({
  emitHookEventSafe: jest.fn(async () => {}),
  clearHookDepth: jest.fn(async () => {}),
  stampHookDepth: jest.fn(async () => {}),
}));
jest.mock('./machine-wake', () => ({
  __esModule: true,
  machineWakePreamble: jest.fn(() => '[MOCK-WAKE-PREAMBLE]\n'),
}));

let mockReaderIsAdmin = false;
jest.mock('./chat-context', () => ({
  __esModule: true,
  buildChatQueryContext: jest.fn(async (args: any) => ({
    queryMessage: String(args?.message ?? 'the question'),
    systemContext: '[MOCK-SYS-CTX]',
    conversationHistory: [{ role: 'user', content: 'earlier' }],
    projectId: null,
    readerIsAdmin: mockReaderIsAdmin,
  })),
  persistAndEmitCanvases: jest.fn(async () => []),
}));

import {
  CHAT_VOICE_HEADING,
  chatVoiceBlock,
  MESSAGING_VOICE_HEADING,
  messagingChannelVoiceBlock,
  RECONCILE_VOICE_NOTE,
  scopeSupervisorPromptForHumanTurn,
  SUPERVISOR_HUMAN_VOICE_HEADING,
  supervisorHumanVoiceBlock,
} from './chat-voice';
import { lintPromptText } from '../platform/prompt-hygiene';
import { startDetachedChatRun } from './chat-agent.service';
import { runCodingAgent } from '../coding/agent';
import { isRunActive } from '../coding/live-runs';

const mockRunCodingAgent = runCodingAgent as jest.Mock;

async function waitFor(pred: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now();
  while (!pred() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 10));
  if (!pred()) throw new Error('timed out waiting for run events');
}

const doctrineOf = () => String(mockRunCodingAgent.mock.calls.at(-1)?.[0]?.doctrineOverride ?? '');

describe('chatVoiceBlock & RECONCILE_VOICE_NOTE — pure leaf', () => {
  it('sets the friendly, relaxed Canadian-friend voice, plain English, brevity, anti-AI-tics, and objective pros/cons', () => {
    const block = chatVoiceBlock();
    expect(block.startsWith(CHAT_VOICE_HEADING)).toBe(true);
    expect(block).toContain('friendly, relaxed, slightly nerdy Canadian friend');
    expect(block).toContain('colour, favourite, centre');
    expect(block).toContain('Never force cheesy stereotypes');
    expect(block).toContain('Plain everyday words');
    expect(block).toContain('Short by default — no chat clutter');
    expect(block).toContain('at most one em-dash per reply');
    expect(block).toContain('sentence-long H2 headline banners');
    expect(block).toContain('pros and cons of both sides');
    expect(block).toContain('No internal plumbing');
    expect(block).toContain('Never paste raw UUIDs');
    expect(block).toContain('external provider IDs');
  });

  it('omits the no-internal-plumbing line for admins but still bans raw UUIDs in normal replies (ddd6c7e5)', () => {
    const adminBlock = chatVoiceBlock({ isAdmin: true });
    expect(adminBlock).toContain('friendly, relaxed, slightly nerdy Canadian friend');
    expect(adminBlock).toContain('pros and cons of both sides');
    expect(adminBlock).not.toContain('No internal plumbing');
    expect(adminBlock).not.toContain('Never paste raw UUIDs');
    // The clean-replies rule is NOT scoped to "everyday or creative chats" — a
    // work-task continuation reply (the reply_clutter_drift mishap class) is a
    // normal reply too. The only exception is the USER explicitly asking for
    // ids/logs/debugging; a harness prompt never satisfies it.
    expect(adminBlock).toContain('Keep replies clean');
    expect(adminBlock).toContain('in normal replies');
    expect(adminBlock).not.toContain('In everyday or creative chats');
    expect(adminBlock).toContain('the user explicitly asking for IDs');
    expect(adminBlock).toContain('a PR number');
  });

  it('RECONCILE_VOICE_NOTE preserves tone, brevity, em-dash cap, and unbiased pros/cons', () => {
    expect(RECONCILE_VOICE_NOTE).toContain('friendly, relaxed, plain-English Canadian friend');
    expect(RECONCILE_VOICE_NOTE).toContain('at most one em-dash');
    expect(RECONCILE_VOICE_NOTE).toContain('without stapling both full drafts together');
    expect(RECONCILE_VOICE_NOTE).toContain('pros and cons of both sides');
  });

  it('passes prompt-hygiene lint with zero findings', () => {
    expect(lintPromptText({ source: 'chat-voice (user)', text: chatVoiceBlock({ isAdmin: false }) })).toEqual([]);
    expect(lintPromptText({ source: 'chat-voice (admin)', text: chatVoiceBlock({ isAdmin: true }) })).toEqual([]);
    expect(lintPromptText({ source: 'chat-voice (reconcile)', text: RECONCILE_VOICE_NOTE })).toEqual([]);
    expect(lintPromptText({ source: 'chat-voice (supervisor-human)', text: supervisorHumanVoiceBlock() })).toEqual([]);
    for (const ch of ['telegram', 'sms', 'whatsapp', 'imessage', 'slack_dm'] as const) {
      expect(lintPromptText({ source: `chat-voice (messaging-${ch})`, text: messagingChannelVoiceBlock(ch) })).toEqual([]);
    }
  });

  it('supervisorHumanVoiceBlock keeps human supervisor replies plain, concise, and free of raw IDs / tool narration', () => {
    const block = supervisorHumanVoiceBlock();
    expect(block.startsWith(SUPERVISOR_HUMAN_VOICE_HEADING)).toBe(true);
    expect(block).toContain('friendly, everyday English');
    expect(block).toContain('internal IDs');
  });

  it('scopeSupervisorPromptForHumanTurn strips machine-wake-only sections while keeping core identity and boundaries', () => {
    const sample = [
      'You are the Fleet Supervisor.',
      '<!-- layer:core -->',
      '## Standing owner directives (bind every wake)',
      '- FULL AUTONOMY',
      '## Decision-gate outcomes (rule gate.outcome)',
      '- Machine turn parked rules.',
      '## Evidence rules (rule evidence.receipt)',
      '- Never fabricate.',
      '<!-- layer:role -->',
      '## How you run',
      '- Tools list.',
      '## Your loop',
      '1. Survey.',
      '## Wake economy (report movement, never re-narrate state)',
      '- WAKE: no-op contract.',
      '## Status note format (the owner reads these on a phone)',
      '- Markdown table rules.',
      '## Boundaries',
      '- Never delete projects.',
    ].join('\n');
    const trimmed = scopeSupervisorPromptForHumanTurn(sample);
    expect(trimmed).toContain('## Standing owner directives');
    expect(trimmed).toContain('## Boundaries');
    // Ticket 56c994b3: the machine-ops sections that used to survive the first
    // scoping pass (evidence rules' receipt-citation mandate, how-you-run /
    // your-loop tool lists) are machine-only now — the human voice block
    // carries the truth-telling contract in their place.
    expect(trimmed).not.toContain('## Evidence rules');
    expect(trimmed).not.toContain('- Never fabricate.');
    expect(trimmed).not.toContain('## How you run');
    expect(trimmed).not.toContain('## Your loop');
    expect(trimmed).not.toContain('## Decision-gate outcomes');
    expect(trimmed).not.toContain('WAKE: no-op contract');
    expect(trimmed).not.toContain('Markdown table rules');
  });
});

describe('chatVoiceBlock wiring in chat-agent.service', () => {
  jest.setTimeout(30000);

  beforeEach(() => {
    jest.clearAllMocks();
    redisStore.clear();
    mockReaderIsAdmin = false;
    mockRunCodingAgent.mockImplementation(async () => ({ finalText: 'A'.repeat(200) }));
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'A proper existing title' }));
  });

  it('human signed-in plain chat carries chatVoiceBlock (non-admin) at the END of doctrine', async () => {
    const key = await startDetachedChatRun({ message: 'What flippers should I buy for my 7 year old?', mode: 'thinking' as const, userId: 'u1', chatId: 'chat-voice-u1', sessionId: null });
    await waitFor(() => !isRunActive(key!), 20000);
    const d = doctrineOf();
    expect(d).toContain(CHAT_VOICE_HEADING);
    expect(d).toContain('No internal plumbing');
    expect(d.endsWith(chatVoiceBlock({ isAdmin: false }))).toBe(true);
  });

  it('admin human plain chat carries chatVoiceBlock without the no-plumbing line', async () => {
    mockReaderIsAdmin = true;
    const key = await startDetachedChatRun({ message: 'Explain Black Friday pricing tricks', mode: 'thinking' as const, userId: 'admin-1', chatId: 'chat-voice-admin', sessionId: null });
    await waitFor(() => !isRunActive(key!), 20000);
    const d = doctrineOf();
    expect(d).toContain(CHAT_VOICE_HEADING);
    expect(d).not.toContain('No internal plumbing');
    expect(d.endsWith(chatVoiceBlock({ isAdmin: true }))).toBe(true);
  });

  it('guest human turn carries chatVoiceBlock (non-admin)', async () => {
    const key = await startDetachedChatRun({ message: 'Define contagious', mode: 'single_thinking' as const, userId: null, chatId: null, sessionId: 'anon-voice-1' });
    await waitFor(() => !isRunActive(key!), 20000);
    const d = doctrineOf();
    expect(d).toContain(CHAT_VOICE_HEADING);
    expect(d).toContain('No internal plumbing');
  });

  it('machine wake does NOT carry chatVoiceBlock', async () => {
    const key = await startDetachedChatRun({ message: 'Check status', mode: 'thinking' as const, userId: 'u1', chatId: 'chat-voice-machine', sessionId: null, machineWake: true });
    await waitFor(() => !isRunActive(key!), 20000);
    expect(doctrineOf()).not.toContain(CHAT_VOICE_HEADING);
  });

  it('plain-chat human-ask background continuation STILL carries chatVoiceBlock', async () => {
    const key = await startDetachedChatRun({
      message: 'Finish the comic book panels and canvas',
      mode: 'thinking' as const,
      userId: 'u1',
      chatId: 'chat-voice-cont',
      sessionId: null,
      machineWake: true,
      continuation: { taskId: 'task-1', reason: 'answer_first_split', round: 1, maxRounds: 2, prompt: 'Finish the comic book panels', originalMessage: 'Make a comic book' } as any,
    });
    await waitFor(() => !isRunActive(key!), 20000);
    const d = doctrineOf();
    expect(d).toContain(CHAT_VOICE_HEADING);
    expect(d.endsWith(chatVoiceBlock({ isAdmin: false }))).toBe(true);
  });

  it('admin plain-chat background continuation carries the chatVoiceBlock admin variant (ddd6c7e5)', async () => {
    mockReaderIsAdmin = true;
    const key = await startDetachedChatRun({
      message: '[HARNESS CONTINUATION r1/2 task=task-9 of=row-9 reason=deadline_mid_task since=2026-11-30T08:00:00.000Z] — not typed by the user. Resume the task and finish it now.',
      mode: 'thinking' as const,
      userId: 'admin-9',
      chatId: 'chat-voice-admin-cont',
      sessionId: null,
      machineWake: true,
      continuation: { taskId: 'task-9', reason: 'deadline_mid_task', round: 1, maxRounds: 2, prompt: 'Resume the task', originalMessage: 'Finish the ticket triage' } as any,
    });
    await waitFor(() => !isRunActive(key!), 20000);
    const d = doctrineOf();
    expect(d).toContain(CHAT_VOICE_HEADING);
    // the admin voice variant is the one wired on this turn — and it now carries
    // the un-scoped clean-replies rule (raw 36-char UUIDs stay out of normal
    // continuation replies for admins too)
    expect(d.endsWith(chatVoiceBlock({ isAdmin: true }))).toBe(true);
    expect(d).toContain('Keep replies clean');
    expect(d).toContain('the user explicitly asking for IDs');
  });

  it('supervisor owner answer-first continuation carries supervisorHumanVoiceBlock', async () => {
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'Fleet Supervisor', isSupervisor: true }));
    const key = await startDetachedChatRun({
      message: 'Continue checking the lanes',
      mode: 'thinking' as const,
      userId: 'u1',
      chatId: 'chat-voice-sup-cont',
      sessionId: null,
      machineWake: true,
      continuation: { taskId: 'task-2', reason: 'answer_first_split', round: 1, maxRounds: 2, prompt: 'Check lanes', originalMessage: 'Status?', answerFirst: { resumes: 0 } } as any,
    });
    await waitFor(() => !isRunActive(key!), 20000);
    const d = doctrineOf();
    expect(d).not.toContain(CHAT_VOICE_HEADING);
    expect(d).toContain(SUPERVISOR_HUMAN_VOICE_HEADING);
  });

  it('supervisor chat human turn carries supervisorHumanVoiceBlock (and NOT chatVoiceBlock)', async () => {
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'Fleet Supervisor', isSupervisor: true }));
    const key = await startDetachedChatRun({ message: 'Status report', mode: 'thinking' as const, userId: 'u1', chatId: 'chat-voice-sup', sessionId: null });
    await waitFor(() => !isRunActive(key!), 20000);
    const d = doctrineOf();
    expect(d).not.toContain(CHAT_VOICE_HEADING);
    expect(d).toContain(SUPERVISOR_HUMAN_VOICE_HEADING);
    expect(d.endsWith(supervisorHumanVoiceBlock())).toBe(true);
  });

  it('project supervisor human turn carries supervisorHumanVoiceBlock (and NOT chatVoiceBlock)', async () => {
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'Atlas Supervisor', isProjectSupervisor: true }));
    const key = await startDetachedChatRun({ message: 'How is it going?', mode: 'thinking' as const, userId: 'u1', chatId: 'chat-voice-projsup', sessionId: null });
    await waitFor(() => !isRunActive(key!), 20000);
    const d = doctrineOf();
    expect(d).not.toContain(CHAT_VOICE_HEADING);
    expect(d).toContain(SUPERVISOR_HUMAN_VOICE_HEADING);
  });

  it('supervisor chat machine wake carries NEITHER chatVoiceBlock NOR supervisorHumanVoiceBlock', async () => {
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'Fleet Supervisor', isSupervisor: true }));
    const key = await startDetachedChatRun({ message: 'Sweep', mode: 'thinking' as const, userId: 'u1', chatId: 'chat-voice-sup-wake', sessionId: null, machineWake: true });
    await waitFor(() => !isRunActive(key!), 20000);
    const d = doctrineOf();
    expect(d).not.toContain(CHAT_VOICE_HEADING);
    expect(d).not.toContain(SUPERVISOR_HUMAN_VOICE_HEADING);
    expect(d).not.toContain(MESSAGING_VOICE_HEADING);
  });

  it('Telegram human turn appends messagingChannelVoiceBlock while web turns omit it', async () => {
    const key = await startDetachedChatRun({
      message: 'What time does the ferry leave?',
      mode: 'single_thinking' as const,
      userId: 'u1',
      chatId: 'chat-voice-tg',
      sessionId: null,
      channel: 'telegram',
    });
    await waitFor(() => !isRunActive(key!), 20000);
    const d = doctrineOf();
    expect(d).toContain(CHAT_VOICE_HEADING);
    expect(d).toContain(MESSAGING_VOICE_HEADING);
    expect(d.endsWith(messagingChannelVoiceBlock('telegram'))).toBe(true);
  });

  it('inbound Slack DM webhook carries messagingChannelVoiceBlock while public Slack channel webhook does not', async () => {
    const { frameInboundMessage } = await import('../../crossmodel/inbound/frame');
    const dmFrame = frameInboundMessage({
      inboundId: '0f8fad5b-d9cb-469f-a165-70867728950e',
      channel: 'slack',
      text: 'Summarize my afternoon',
      senderDescription: "the owner's paired Slack account",
      isPublic: false,
    });
    const dmKey = await startDetachedChatRun({
      message: dmFrame,
      mode: 'thinking' as const,
      userId: 'u1',
      chatId: 'chat-voice-slack-dm',
      sessionId: null,
      machineWake: true,
      messageOrigin: 'webhook',
    });
    await waitFor(() => !isRunActive(dmKey!), 20000);
    expect(doctrineOf()).toContain(MESSAGING_VOICE_HEADING);
    expect(doctrineOf()).toContain('Slack DM');

    const pubFrame = frameInboundMessage({
      inboundId: '1f8fad5b-d9cb-469f-a165-70867728950e',
      channel: 'slack',
      text: 'Summarize the release',
      senderDescription: "the owner's paired Slack account",
      isPublic: true,
    });
    const pubKey = await startDetachedChatRun({
      message: pubFrame,
      mode: 'thinking' as const,
      userId: 'u1',
      chatId: 'chat-voice-slack-pub',
      sessionId: null,
      machineWake: true,
      messageOrigin: 'webhook',
    });
    await waitFor(() => !isRunActive(pubKey!), 20000);
    expect(doctrineOf()).not.toContain(MESSAGING_VOICE_HEADING);
  });

  it('owner-armed scheduled digest on a plain chat carries chatVoiceBlock (while non-owner machine wake stays without it)', async () => {
    const key = await startDetachedChatRun({
      message: 'Morning briefing prompt',
      mode: 'thinking' as const,
      userId: 'u1',
      chatId: 'chat-voice-owner-sched',
      sessionId: null,
      machineWake: true,
      messageOrigin: 'schedule',
      scheduleOwnerArmed: true,
    });
    await waitFor(() => !isRunActive(key!), 20000);
    const d = doctrineOf();
    expect(d).toContain(CHAT_VOICE_HEADING);
    expect(d.endsWith(chatVoiceBlock({ isAdmin: false }))).toBe(true);
  });
});
