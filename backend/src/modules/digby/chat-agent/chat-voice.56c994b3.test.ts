/**
 * Ticket 56c994b3 (reply_clutter_drift / user_repair_friction product alert,
 * measured 24h window asOf 2026-12-04T16:03:46Z) — replay tests for the two
 * reply_clutter_drift root-cause fixes:
 *
 *   A. Supervisor human-turn scoping + voice (chat-voice.ts):
 *      - scopeSupervisorPromptForHumanTurn now ALSO strips the machine-ops
 *        sections that survived the first pass and kept winning the register
 *        war on human turns ('Evidence rules', 'How you run', 'Your loop',
 *        'Receipt discipline', dated 'Harness facts as of …');
 *      - supervisorHumanVoiceBlock bans tool-output jargon and raw tool
 *        names, carries the truth-telling contract (replacing the machine
 *        'Evidence rules') and caps em-dashes at one per reply;
 *      - supervisor continuations (not only answer-first rounds) carry the
 *        human voice block; machine wakes carry NEITHER (unchanged).
 *
 *   B. Continuation reply ID scrub (chat-voice.ts scrubContinuationReplyIds,
 *      wired at the persist boundary in chat-agent.service.ts content + text
 *      parts, and research-child.ts parent delivery): raw 36-char UUIDs in
 *      VISIBLE PROSE of a continuation reply are deterministically shortened
 *      to their 8-char prefix; code blocks, inline code, markdown link
 *      destinations, reference definitions and bare URLs pass through;
 *      human-turn replies are NOT scrubbed (their voice rule's
 *      "unless the user explicitly asks for IDs" exception is user-driven).
 *
 * The measured production shapes replayed below:
 *   - "[continuation+UUID] Two things to lead with: the standalone addendum
 *     file d…" (chat 7a86dd2d, 12-04T15:27) — the model echoed the document
 *     UUID it had just acted on into the human chat.
 *   - "[supervisor human reply: UUID] / [tool-jargon] / [UUID+8 em-dashes]"
 *     (supervisor human-turn chats, 12-03) — machine-ops sections +
 *      ID-only voice rules let UUIDs and tool jargon through.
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
  LOOP_METRIC_KINDS: {
    CHAT_SEARCH_USAGE: 'chat_search_usage',
    CHAT_PLATFORM_USAGE: 'chat_platform_usage',
    CHAT_PHANTOM_WEB_CLAIM: 'chat_phantom_web_claim',
    TURN_CONTINUATION: 'turn_continuation',
  },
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

let mockSystemContext = '[MOCK-SYS-CTX]';
jest.mock('./chat-context', () => ({
  __esModule: true,
  buildChatQueryContext: jest.fn(async (args: any) => ({
    queryMessage: String(args?.message ?? 'the question'),
    systemContext: mockSystemContext,
    conversationHistory: [{ role: 'user', content: 'earlier' }],
    projectId: null,
    readerIsAdmin: false,
  })),
  persistAndEmitCanvases: jest.fn(async () => []),
}));

import {
  scopeSupervisorPromptForHumanTurn,
  scrubContinuationReplyIds,
  SUPERVISOR_HUMAN_VOICE_HEADING,
  supervisorHumanVoiceBlock,
} from './chat-voice';
import { lintPromptText } from '../platform/prompt-hygiene';
import { startDetachedChatRun } from './chat-agent.service';
import { runCodingAgent } from '../coding/agent';
import { isRunActive } from '../coding/live-runs';

const mockRunCodingAgent = runCodingAgent as jest.Mock;
const mockBuildChatQueryContext = jest.requireMock('./chat-context').buildChatQueryContext as jest.Mock;

async function waitFor(pred: () => boolean, ms = 20000): Promise<void> {
  const t0 = Date.now();
  while (!pred() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 10));
  if (!pred()) throw new Error('timed out waiting for run events');
}

const doctrineOf = () => String(mockRunCodingAgent.mock.calls.at(-1)?.[0]?.doctrineOverride ?? '');
/** The assistant rows the run persisted (persistAssistantRowSafe → prisma create). */
const assistantCreateCalls = () =>
  mockPrisma.crossModelMessage.create.mock.calls
    .filter((c: any[]) => c[0]?.data?.role === 'assistant')
    .map((c: any[]) => c[0].data as Record<string, unknown>);

const UUID_A = 'd4b1c2d3-9e8f-4a7b-8c6d-1e2f3a4b5c6d';
const UUID_B = '0f1e2d3c-4b5a-4968-8776-655443332211';
/** Mirror of the ux-friction sensor's clutter trigger (RAW_UUID_RE) — the reply must NOT match it after the scrub. */
const SENSOR_RAW_UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
/** Mirror of the sensor's tool-jargon trigger (TOOL_JARGON_RE). */
const SENSOR_TOOL_JARGON_RE = /\breturned\s+ok\s*:\s*true\b|"ok"\s*:\s*true\b|\bACTIONS TAKEN \(harness\):/i;

const LAYERED_SUPERVISOR_PROMPT = [
  'You are the Fleet Supervisor.',
  '<!-- layer:core -->',
  '## Standing owner directives (bind every wake)',
  '- FULL AUTONOMY',
  '## Evidence rules (rule evidence.receipt)',
  '- Cite msg <8-char> ids.',
  '## Precedence (who decides what)',
  '- Owner directives win.',
  '<!-- layer:facts -->',
  '## Harness facts as of 2026-12-04',
  '- DEPTH: a wake never waits.',
  '<!-- layer:role -->',
  '## How you run',
  '- Tool list: get_fleet_telemetry, send_chat_message.',
  '## Your loop',
  '1. Survey the fleet.',
  '## Wake economy (report movement, never re-narrate state)',
  '- WAKE: no-op contract.',
  '## Style',
  '- Plain English.',
  '## Boundaries',
  '- Never delete projects.',
].join('\n');

const PROJECT_SUPERVISOR_PROMPT = [
  'You are a Project Supervisor.',
  '<!-- layer:core -->',
  '## Standing owner directives (bind every wake)',
  '- FULL AUTONOMY',
  '## Evidence rules (rule evidence.receipt)',
  '- Cite msg <8-char> ids.',
  '<!-- layer:role -->',
  '## How you run',
  '- Tool list.',
  '## Receipt discipline (this seat\'s surfaces — the evidence rules above apply in full)',
  '- The closing Receipts: line.',
  '## Boundaries',
  '- Never delete projects.',
].join('\n');

describe('56c994b3 A — supervisor human-turn scoping (scopeSupervisorPromptForHumanTurn)', () => {
  it('strips the surviving machine-ops sections: evidence rules, how you run, your loop, receipt discipline', () => {
    const trimmed = scopeSupervisorPromptForHumanTurn(LAYERED_SUPERVISOR_PROMPT);
    expect(trimmed).not.toContain('## Evidence rules');
    expect(trimmed).not.toContain('Cite msg <8-char> ids.');
    expect(trimmed).not.toContain('## How you run');
    expect(trimmed).not.toContain('get_fleet_telemetry');
    expect(trimmed).not.toContain('## Your loop');
    expect(trimmed).not.toContain('## Receipt discipline');
  });

  it('strips the DATED harness-facts section (prefix match — the date moves every rebuild)', () => {
    const trimmed = scopeSupervisorPromptForHumanTurn(LAYERED_SUPERVISOR_PROMPT);
    expect(trimmed).not.toContain('## Harness facts as of');
    expect(trimmed).not.toContain('DEPTH: a wake never waits');
  });

  it('keeps core identity, precedence, style and boundaries sections intact', () => {
    const trimmed = scopeSupervisorPromptForHumanTurn(LAYERED_SUPERVISOR_PROMPT);
    expect(trimmed).toContain('## Standing owner directives');
    expect(trimmed).toContain('## Precedence (who decides what)');
    expect(trimmed).toContain('## Style');
    expect(trimmed).toContain('## Boundaries');
    // The layer markers survive (they fence every layer and reset skipping).
    expect(trimmed).toContain('<!-- layer:core -->');
    expect(trimmed).toContain('<!-- layer:role -->');
  });

  it('strips receipt discipline on project-supervisor prompts too (the evidence-rules echo seat)', () => {
    const trimmed = scopeSupervisorPromptForHumanTurn(PROJECT_SUPERVISOR_PROMPT);
    expect(trimmed).not.toContain('## Receipt discipline');
    expect(trimmed).not.toContain('Receipts: line');
    expect(trimmed).not.toContain('## Evidence rules');
    expect(trimmed).toContain('## Boundaries');
  });

  it('is a pure pass-through for text with no H2 sections (never invents structure)', () => {
    expect(scopeSupervisorPromptForHumanTurn('plain words only')).toBe('plain words only');
    expect(scopeSupervisorPromptForHumanTurn('')).toBe('');
  });
});

describe('56c994b3 A — supervisorHumanVoiceBlock hygiene', () => {
  it('bans raw UUIDs AND tool jargon, carries the truth-telling contract, caps em-dashes', () => {
    const block = supervisorHumanVoiceBlock();
    expect(block.startsWith(SUPERVISOR_HUMAN_VOICE_HEADING)).toBe(true);
    expect(block).toContain('raw UUIDs');
    expect(block).toContain('Never paste raw tool names');
    expect(block).toContain('tool-output jargon');
    expect(block).toContain('never fabricate, never overstate');
    expect(block).toContain('at most one em-dash in the whole reply');
  });

  it('passes prompt-hygiene lint with zero findings (generic text only)', () => {
    expect(lintPromptText({ source: 'chat-voice (supervisor-human)', text: supervisorHumanVoiceBlock() })).toEqual([]);
  });
});

describe('56c994b3 B — scrubContinuationReplyIds (pure leaf)', () => {
  it('replays the measured 12-04 shape: a file/document UUID echoed into prose is shortened, sensor-clean', () => {
    const reply = `Two things to lead with: the standalone addendum file ${UUID_A} is ready, and the canvas is updated. ${'Some longer supporting text so the reply resembles a real continuation result rather than a bare fragment of one. '}`;
    const scrubbed = scrubContinuationReplyIds(reply);
    expect(scrubbed).toContain(`the standalone addendum file ${UUID_A.slice(0, 8)} is`);
    expect(scrubbed).not.toContain(UUID_A);
    // The sensor's defect-class trigger no longer matches the scrubbed reply.
    expect(SENSOR_RAW_UUID_RE.test(scrubbed)).toBe(false);
    expect(SENSOR_TOOL_JARGON_RE.test(scrubbed)).toBe(false);
  });

  it('shortens EVERY raw UUID in visible prose, not just the first', () => {
    const scrubbed = scrubContinuationReplyIds(`task ${UUID_A} and doc ${UUID_B} done`);
    expect(scrubbed).toBe(`task ${UUID_A.slice(0, 8)} and doc ${UUID_B.slice(0, 8)} done`);
  });

  it('leaves fenced code blocks, inline code, markdown link DESTINATIONS, reference definitions and bare URLs untouched', () => {
    const src = [
      'Download: [the addendum](/api/digby/files/' + UUID_A + '/download) anytime.',
      'Bare link: https://example.com/docs/' + UUID_B + '/view',
      'Inline id: `' + UUID_A + '` stays.',
      '',
      '```',
      'curl /api/digby/files/' + UUID_B + '/download',
      '```',
      '',
      '[ref1]: /api/digby/files/' + UUID_A + '/inline',
      '',
      'Prose mention of ' + UUID_B + ' is shortened.',
    ].join('\n');
    const scrubbed = scrubContinuationReplyIds(src);
    expect(scrubbed).toContain(`[the addendum](/api/digby/files/${UUID_A}/download)`); // destination intact
    expect(scrubbed).toContain(`https://example.com/docs/${UUID_B}/view`); // bare URL intact
    expect(scrubbed).toContain('`' + UUID_A + '`'); // inline code intact
    expect(scrubbed).toContain('curl /api/digby/files/' + UUID_B + '/download'); // fenced code intact
    expect(scrubbed).toContain(`[ref1]: /api/digby/files/${UUID_A}/inline`); // reference definition intact
    expect(scrubbed).toContain(`Prose mention of ${UUID_B.slice(0, 8)} is shortened.`); // prose scrubbed
    expect(scrubbed).not.toContain(`Prose mention of ${UUID_B} is`);
  });

  it('shortens a raw UUID used as a markdown link LABEL (the label IS user-visible)', () => {
    const scrubbed = scrubContinuationReplyIds(`see [${UUID_A}](/api/digby/files/${UUID_B}/download)`);
    expect(scrubbed).toContain(`[${UUID_A.slice(0, 8)}](/api/digby/files/${UUID_B}/download)`);
  });

  it('returns text without raw UUIDs byte-identical, and is idempotent', () => {
    const clean = 'A perfectly ordinary continuation reply with no ids at all — just words.';
    expect(scrubContinuationReplyIds(clean)).toBe(clean);
    const once = scrubContinuationReplyIds(`file ${UUID_A} ready`);
    expect(scrubContinuationReplyIds(once)).toBe(once);
    expect(scrubContinuationReplyIds('')).toBe('');
    expect(scrubContinuationReplyIds(null as unknown as string)).toBe('');
  });

  // ── Adversarial review F1 (56c994b3): the three PROVEN corruption shapes ──
  // the original /```[\s\S]*?```/ + /`[^`\n]*`/ protection let through. Each
  // shape below was probed against the shipped function by the reviewer and
  // came back CHANGED (code corrupted); every one must now be byte-identical.
  describe('F1 — CommonMark code protection (review replay)', () => {
    it('TILDE fences are code: nothing inside a ~~~ block is scrubbed', () => {
      const src = [`Prose mentions ${UUID_B} here.`, '~~~', `curl /api/digby/files/${UUID_A}/download`, '~~~'].join('\n');
      const out = scrubContinuationReplyIds(src);
      expect(out).toContain(`curl /api/digby/files/${UUID_A}/download`); // untouched
      expect(out).toContain(`Prose mentions ${UUID_B.slice(0, 8)} here.`); // prose still scrubbed
      expect(out).not.toContain(UUID_B);
    });

    it('an UNCLOSED backtick fence is code to EOF (budget-split runs cut mid-fence)', () => {
      const src = [`Intro with ${UUID_B} mentioned.`, '```', `curl /api/digby/files/${UUID_A}/y`, 'tail also has ' + UUID_B].join('\n');
      const out = scrubContinuationReplyIds(src);
      expect(out).toContain(UUID_A); // everything after the unclosed fence is code
      expect(out).toContain(`tail also has ${UUID_B}`); // inside the unclosed fence — protected to EOF
      expect(out).toContain(`Intro with ${UUID_B.slice(0, 8)} mentioned.`); // prose before the fence scrubbed
    });

    it('DOUBLE-BACKTICK inline spans pair by run length: ``​`x`​``-style code is not split into empty spans', () => {
      const src = `the id \`\`${UUID_A}\`\` stays, and prose id ${UUID_B} goes`;
      const out = scrubContinuationReplyIds(src);
      expect(out).toContain(`\`\`${UUID_A}\`\``); // the double-backtick span is intact
      expect(out).toContain(`prose id ${UUID_B.slice(0, 8)} goes`);
      expect(out).not.toContain(UUID_B);
    });

    it('a tilde fence with an info string still opens, and a blockquoted fence closes', () => {
      const src = ['~~~js', `id ${UUID_A}`, '~~~', `prose ${UUID_B}`, '> ```', `quoted code ${UUID_B}`, '> ```'].join('\n');
      const out = scrubContinuationReplyIds(src);
      expect(out).toContain(`id ${UUID_A}`);
      expect(out).toContain(`quoted code ${UUID_B}`);
      expect(out).toContain(`prose ${UUID_B.slice(0, 8)}`);
    });
  });

  // ── Adversarial review F2 (56c994b3): reference-link keys and balanced-paren ──
  // destinations — the shapes whose scrub broke working links.
  describe('F2 — reference links and balanced-paren destinations (review replay)', () => {
    it('a reference-link KEY bracket is protected (keys are matched, not rendered) while the label stays scrubbed', () => {
      const src = [`The [addendum][${UUID_A}] landed, prose ${UUID_B} too.`, `[${UUID_A}]: https://example.com/files/${UUID_B}`].join('\n');
      const out = scrubContinuationReplyIds(src);
      expect(out).toContain(`[addendum][${UUID_A}]`); // the key AND its definition survive — the link still resolves
      expect(out).toContain(`[${UUID_A}]: https://example.com/files/${UUID_B}`);
      expect(out).toContain(`prose ${UUID_B.slice(0, 8)} too`);
    });

    it('a COLLAPSED reference link (the label IS the key) survives whole', () => {
      const src = [`See [${UUID_A}][] now.`, `[${UUID_A}]: https://example.com/x/${UUID_B}`].join('\n');
      const out = scrubContinuationReplyIds(src);
      expect(out).toContain(`[${UUID_A}][]`);
      expect(out).toContain(`[${UUID_A}]: https://example.com/x/${UUID_B}`);
    });

    it('balanced parentheses inside a link destination do not half-protect it', () => {
      const src = `The [doc](https://ex.com/a_(b)/${UUID_A}) is live; prose ${UUID_B} too.`;
      const out = scrubContinuationReplyIds(src);
      expect(out).toContain(`[doc](https://ex.com/a_(b)/${UUID_A})`); // whole destination intact
      expect(out).toContain(`prose ${UUID_B.slice(0, 8)} too`);
    });
  });
});

describe('56c994b3 — wiring on chat-agent.service (supervisor turns)', () => {
  jest.setTimeout(60000);

  beforeEach(() => {
    jest.clearAllMocks();
    redisStore.clear();
    mockSystemContext = '[MOCK-SYS-CTX]';
    mockRunCodingAgent.mockImplementation(async () => ({ finalText: 'A'.repeat(200) }));
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'A proper existing title' }));
  });

  it('supervisor HUMAN turn: machine-ops sections scoped out of doctrine, human voice block appended', async () => {
    mockSystemContext = LAYERED_SUPERVISOR_PROMPT;
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'Fleet Supervisor', isSupervisor: true }));
    const key = await startDetachedChatRun({ message: 'What is the state of the fleet?', mode: 'thinking' as const, userId: 'u1', chatId: 'cv56-sup-human', sessionId: null });
    await waitFor(() => !isRunActive(key!), 20000);
    const d = doctrineOf();
    expect(d).toContain('## Boundaries');
    expect(d).not.toContain('## Evidence rules');
    expect(d).not.toContain('## How you run');
    expect(d).not.toContain('## Your loop');
    expect(d).not.toContain('## Harness facts as of');
    expect(d).toContain(SUPERVISOR_HUMAN_VOICE_HEADING);
    expect(d).toContain('Never paste raw tool names');
  });

  it('supervisor MACHINE wake: the FULL context survives (Evidence rules, How you run, Harness facts) and NO voice block', async () => {
    mockSystemContext = LAYERED_SUPERVISOR_PROMPT;
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'Fleet Supervisor', isSupervisor: true }));
    const key = await startDetachedChatRun({ message: 'Sweep the fleet', mode: 'thinking' as const, userId: 'u1', chatId: 'cv56-sup-wake', sessionId: null, machineWake: true });
    await waitFor(() => !isRunActive(key!), 20000);
    const d = doctrineOf();
    expect(d).toContain('## Evidence rules');
    expect(d).toContain('## How you run');
    expect(d).toContain('## Harness facts as of');
    expect(d).not.toContain(SUPERVISOR_HUMAN_VOICE_HEADING);
  });

  it('supervisor PLAIN continuation (non-answerFirst) now carries supervisorHumanVoiceBlock too', async () => {
    mockSystemContext = LAYERED_SUPERVISOR_PROMPT;
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'Fleet Supervisor', isSupervisor: true }));
    const key = await startDetachedChatRun({
      message: 'Finish the sweep',
      mode: 'thinking' as const,
      userId: 'u1',
      chatId: 'cv56-sup-cont',
      sessionId: null,
      machineWake: true,
      continuation: { taskId: 'task-56a', reason: 'chat_budget', round: 1, maxRounds: 3, prompt: 'Finish the sweep', originalMessage: 'Check the lanes' } as any,
    });
    await waitFor(() => !isRunActive(key!), 20000);
    const d = doctrineOf();
    expect(d).toContain(SUPERVISOR_HUMAN_VOICE_HEADING);
    // The continuation is machine-triggered: scoping stays OFF (it keeps the
    // tool loop sections it needs to finish the work) — only the reply
    // register is human.
    expect(d).toContain('## Evidence rules');
  });
});

describe('56c994b3 — wiring on chat-agent.service (continuation reply persist)', () => {
  jest.setTimeout(60000);

  beforeEach(() => {
    jest.clearAllMocks();
    redisStore.clear();
    mockSystemContext = '[MOCK-SYS-CTX]';
    mockRunCodingAgent.mockImplementation(async () => ({ finalText: 'A'.repeat(200) }));
    mockPrisma.crossModelChat.findUnique.mockImplementation(async () => ({ title: 'A proper existing title' }));
  });

  it('replays the 7a86dd2d shape: a continuation reply persisting an echoed UUID is scrubbed in BOTH content and parts', async () => {
    const leaked = `Two things to lead with: the standalone addendum file ${UUID_A} is saved, and the report is on its way. ${'A second sentence of ordinary result prose so the reply is realistic and long enough to persist. '}`;
    mockRunCodingAgent.mockImplementation(async () => ({ finalText: leaked, parts: [{ type: 'text', text: `The addendum file ${UUID_B} was written.` }] }));
    const key = await startDetachedChatRun({
      message: 'Finish the addendum task',
      mode: 'thinking' as const,
      userId: 'u1',
      chatId: 'cv56-plain-cont',
      sessionId: null,
      machineWake: true,
      continuation: { taskId: 'task-56b', reason: 'chat_budget', round: 1, maxRounds: 3, prompt: 'Finish the addendum', originalMessage: 'Make the addendum' } as any,
    });
    await waitFor(() => !isRunActive(key!), 20000);
    const rows = assistantCreateCalls();
    expect(rows.length).toBeGreaterThan(0);
    const content = String(rows.at(-1)?.content ?? '');
    expect(content).toContain(`the standalone addendum file ${UUID_A.slice(0, 8)} is`);
    expect(content).not.toContain(UUID_A);
    expect(SENSOR_RAW_UUID_RE.test(content)).toBe(false);
    // The row is stamped as the continuation result the human was promised.
    expect(String((rows.at(-1)?.metadata as any)?.kind ?? '')).toBe('continuation_result');
    // PARTS ride the same scrub (the reloaded chat renders parts verbatim).
    const parts = (rows.at(-1)?.parts as any[]) ?? [];
    expect(parts.length).toBeGreaterThan(0);
    const textPart = String(parts.find((p: any) => p?.type === 'text')?.text ?? '');
    expect(textPart).toContain(`file ${UUID_B.slice(0, 8)} was written`);
    expect(textPart).not.toContain(UUID_B);
    expect(SENSOR_RAW_UUID_RE.test(textPart)).toBe(false);
  });

  it('a HUMAN turn reply keeps its UUIDs unscrubbed (the voice rule\'s user-asked exception is user-driven)', async () => {
    const withId = `Here is the file id you asked for: ${UUID_A} — save it somewhere safe. ${'Ordinary follow-up prose so the reply is long enough to persist normally. '}`;
    mockRunCodingAgent.mockImplementation(async () => ({ finalText: withId }));
    const key = await startDetachedChatRun({ message: 'Give me the file id', mode: 'thinking' as const, userId: 'u1', chatId: 'cv56-plain-human', sessionId: null });
    await waitFor(() => !isRunActive(key!), 20000);
    const rows = assistantCreateCalls();
    expect(rows.length).toBeGreaterThan(0);
    const content = String(rows.at(-1)?.content ?? '');
    expect(content).toContain(UUID_A);
    // And it is NOT stamped as a continuation row.
    expect(String((rows.at(-1)?.metadata as any)?.kind ?? '')).not.toBe('continuation_result');
  });
});
