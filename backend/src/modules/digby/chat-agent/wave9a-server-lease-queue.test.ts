/**
 * Wave 9A Server Queue, Live-Run Lease, Cross-Box ask_user 1s Poll,
 * ChatFile Re-Extraction, Bounded Finalize Retries & Guest Atomic Claim tests.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('../../../middleware/error-handler', () => ({
  __esModule: true,
  AppError: class AppError extends Error {
    constructor(public statusCode: number, public message: string, public isOperational = true) {
      super(message);
      Object.setPrototypeOf(this, AppError.prototype);
    }
  },
}));

const pendingRows: Array<{
  id: string;
  chatId: string;
  userId: string;
  content: string;
  source: string;
  mode?: string | null;
  uploadIds?: string[] | null;
  createdAt: Date;
}> = [];
let pendingSeq = 0;
let msgSeq = 0;

const redisStore = new Map<string, string>();
const redisLists = new Map<string, string[]>();
const mockRedis: any = {
  set: jest.fn(async (k: string, v: string, opts?: { NX?: boolean; EX?: number }) => {
    if (opts?.NX && redisStore.has(k)) return null;
    redisStore.set(k, String(v));
    return 'OK';
  }),
  get: jest.fn(async (k: string) => redisStore.get(k) ?? null),
  del: jest.fn(async (k: string) => {
    const a = redisStore.delete(k) ? 1 : 0;
    const b = redisLists.delete(k) ? 1 : 0;
    return a || b ? 1 : 0;
  }),
  exists: jest.fn(async (k: string) => (redisStore.has(k) ? 1 : 0)),
  mGet: jest.fn(async (keys: string[]) => keys.map((k) => redisStore.get(k) ?? null)),
  expire: jest.fn(async () => 1),
  incr: jest.fn(async (k: string) => {
    const n = Number(redisStore.get(k) ?? 0) + 1;
    redisStore.set(k, String(n));
    return n;
  }),
  rPush: jest.fn(async (k: string, v: string) => {
    const arr = redisLists.get(k) ?? [];
    arr.push(v);
    redisLists.set(k, arr);
    return arr.length;
  }),
  lTrim: jest.fn(async () => 'OK'),
  lPop: jest.fn(async (k: string) => {
    const arr = redisLists.get(k);
    if (!arr || !arr.length) return null;
    return arr.shift() ?? null;
  }),
};
jest.mock('../../../config/redis', () => ({ __esModule: true, default: mockRedis }));

const mockPrisma: any = {
  pendingChatMessage: {
    count: jest.fn(async ({ where }: any) =>
      pendingRows.filter((r) => r.chatId === where.chatId && (where.source == null || r.source === where.source)).length),
    create: jest.fn(async ({ data }: any) => {
      pendingSeq += 1;
      const row = { id: `pw${pendingSeq}`, createdAt: new Date(Date.now() + pendingSeq), ...data };
      pendingRows.push(row);
      return row;
    }),
    findFirst: jest.fn(async ({ where }: any) =>
      pendingRows
        .filter((r) => r.chatId === where.chatId && (where.source == null || r.source === where.source))
        .sort((a, b) => (a.createdAt.getTime() - b.createdAt.getTime()) || a.id.localeCompare(b.id))[0] ?? null),
    findMany: jest.fn(async ({ where, take }: any) =>
      pendingRows
        .filter((r) => r.chatId === where.chatId && (where.source == null || r.source === where.source))
        .sort((a, b) => (a.createdAt.getTime() - b.createdAt.getTime()) || a.id.localeCompare(b.id))
        .slice(0, take ?? undefined)),
    delete: jest.fn(async ({ where }: any) => {
      const i = pendingRows.findIndex((r) => r.id === where.id);
      if (i >= 0) pendingRows.splice(i, 1);
      return {};
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      const ids: string[] = where?.id?.in ?? (where?.id ? [where.id] : []);
      let count = 0;
      for (const id of ids) {
        const i = pendingRows.findIndex((r) => r.id === id);
        if (i >= 0) { pendingRows.splice(i, 1); count += 1; }
      }
      return { count };
    }),
  },
  crossModelMessage: {
    create: jest.fn(async ({ data }: any) => ({ id: `m${++msgSeq}`, createdAt: new Date(), ...data })),
    findMany: jest.fn(async () => []),
    count: jest.fn(async () => 0),
  },
  crossModelChat: {
    update: jest.fn(async () => ({})),
    updateMany: jest.fn(async () => ({ count: 1 })),
    findUnique: jest.fn(async () => ({ title: 'Existing Title' })),
  },
  chatFile: {
    findFirst: jest.fn(async () => null),
    findMany: jest.fn(async () => []),
  },
  agentRun: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  $transaction: jest.fn(async (fn: any) => {
    const tx = {
      crossModelMessage: {
        create: jest.fn(async (args: any) => mockPrisma.crossModelMessage.create(args)),
      },
      pendingChatMessage: {
        deleteMany: jest.fn(async (args: any) => mockPrisma.pendingChatMessage.deleteMany(args)),
      },
    };
    return fn(tx);
  }),
};
jest.mock('../../../config/database', () => ({ __esModule: true, default: mockPrisma }));

jest.mock('../platform/loop-metrics.service', () => ({
  __esModule: true,
  recordLoopMetric: jest.fn(async () => {}),
  recordLoopMetrics: jest.fn(),
  LOOP_METRIC_KINDS: {
    CHAT_QUEUE_COALESCED: 'chat_queue_coalesced',
    QUEUE_FAIRNESS_PREEMPT: 'queue_fairness_preempt',
    HOOK_STARVATION_YIELD: 'hook_starvation_yield',
    FINALIZE_HANDOFF: 'finalize_handoff',
  },
}));
jest.mock('../coding/coding-model', () => ({
  __esModule: true,
  ...jest.requireActual('../coding/coding-model'),
  seatUnservableReason: jest.fn(async () => null),
}));
const mockRunCodingAgent: jest.Mock = jest.fn(async () => ({ finalText: 'Done answer.' }));
jest.mock('../coding/agent', () => ({
  runCodingAgent: (...a: any[]) => mockRunCodingAgent(...a),
  runChatWorker: jest.fn(async () => ({ finalText: '' })),
}));
jest.mock('../mcp-search', () => ({
  searchWithBrightData: jest.fn(async () => ''),
  SEARCH_UNAVAILABLE_NOTE: '[search unavailable]',
}));
jest.mock('../langgraph/memory.graph', () => ({ updateContextAsync: jest.fn() }));
jest.mock('../context.service', () => ({
  __esModule: true,
  default: { saveToSessionHistory: jest.fn(async () => {}) },
}));
jest.mock('../integrations/moonshot.integration', () => ({
  __esModule: true,
  default: { generateTitle: jest.fn(async () => 'Title') },
}));
jest.mock('../platform/hooks.service', () => ({
  __esModule: true,
  emitHookEventSafe: jest.fn(async () => {}),
  clearHookDepth: jest.fn(async () => {}),
  stampHookDepth: jest.fn(async () => {}),
}));
jest.mock('./chat-context', () => ({
  buildChatQueryContext: jest.fn(async (a: any) => ({
    queryMessage: a.message,
    systemContext: '',
    conversationHistory: [{ role: 'user', content: 'earlier' }],
    projectId: null,
  })),
  persistAndEmitCanvases: jest.fn(async () => []),
}));

const mockLoadAttachment: jest.Mock = jest.fn(async () => null);
jest.mock('../upload.controller', () => ({
  ...jest.requireActual('../upload.controller'),
  loadAttachment: (...a: any[]) => mockLoadAttachment(...a),
}));

const mockExtractPdf: jest.Mock = jest.fn(async () => '');
const mockExtractDocx: jest.Mock = jest.fn(async () => '');
const mockExtractPptx: jest.Mock = jest.fn(async () => '');
const mockExtractXlsx: jest.Mock = jest.fn(async () => '');
const mockExtractPlain: jest.Mock = jest.fn((b: Buffer) => b.toString('utf8'));
jest.mock('../text-extract', () => ({
  extractPdfUploadText: (...a: any[]) => mockExtractPdf(...a),
  extractDocxText: (...a: any[]) => mockExtractDocx(...a),
  extractPptxText: (...a: any[]) => mockExtractPptx(...a),
  extractXlsxText: (...a: any[]) => mockExtractXlsx(...a),
  extractPlainText: (...a: any[]) => mockExtractPlain(...a),
  OCR_PROVENANCE_NOTE: '[OCR]',
}));

const mockValidateZip: jest.Mock = jest.fn();
jest.mock('../archive-upload.service', () => ({
  ARCHIVE_MIME: 'application/zip',
  ArchiveValidationError: class ArchiveValidationError extends Error {},
  validateAndSanitizeZipArchiveAsync: (...a: any[]) => mockValidateZip(...a),
}));

const mockDrainResolutions: jest.Mock = jest.fn(async () => []);
jest.mock('../coding/session-run-lock', () => ({
  drainResolutions: (...a: any[]) => mockDrainResolutions(...a),
  publishQuestionResolution: jest.fn(async () => {}),
}));
const mockApplyQuestionResolution: jest.Mock = jest.fn();
jest.mock('../coding/question-registry', () => ({
  applyQuestionResolution: (...a: any[]) => mockApplyQuestionResolution(...a),
  resolvePendingForSession: jest.fn(),
}));
jest.mock('../coding/approval-registry', () => ({
  applyApprovalResolution: jest.fn(),
}));

import {
  startDetachedChatRun,
  drainChatQueue,
  __clearPendingDrainRetriesForTests,
} from './chat-agent.service';
import { enqueueChatMessage, __resetDrainAttemptLedgerForTests } from './message-queue.service';
import { isRunActive, runExists } from '../coding/live-runs';
import { guestSessionRunMarkerKey } from './guest-session-run';

async function waitFor(pred: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!pred() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 10));
  if (!pred()) throw new Error('timed out waiting for condition');
}

beforeEach(() => {
  jest.clearAllMocks();
  pendingRows.length = 0;
  pendingSeq = 0;
  msgSeq = 0;
  redisStore.clear();
  redisLists.clear();
  __resetDrainAttemptLedgerForTests();
  __clearPendingDrainRetriesForTests();
  mockRunCodingAgent.mockResolvedValue({ finalText: 'Done answer.' });
  mockLoadAttachment.mockResolvedValue(null);
  mockPrisma.chatFile.findFirst.mockResolvedValue(null);
  mockDrainResolutions.mockResolvedValue([]);
});

afterEach(() => {
  __clearPendingDrainRetriesForTests();
});

describe('Wave 9A P0 #1 — pre-start abort uses zero-retention abortLiveRun', () => {
  it('leaves ZERO retained live-run slot when claimChatLiveRun fails (another box holds cm:liverun)', async () => {
    redisStore.set('cm:liverun:chat-remote-owned', '999:abcdef0123456789:1700000000000');
    const key = await startDetachedChatRun({
      userId: 'u1',
      chatId: 'chat-remote-owned',
      sessionId: null,
      message: 'hello',
      mode: 'single_thinking',
    });
    expect(key).toBeNull();
    expect(isRunActive('chat:chat-remote-owned')).toBe(false);
    expect(runExists('chat:chat-remote-owned')).toBe(false); // ZERO retention!
  });
});

describe('Wave 9A P1 #10 — guest cross-instance atomic claim before mirror clear', () => {
  it('returns null, calls abortLiveRun (zero retention), and NEVER clobbers peer box mirror when guest session is already claimed', async () => {
    const sid = '11111111-2222-4333-8444-555555555555';
    redisStore.set(guestSessionRunMarkerKey(sid), 'other-box-pid:deadbeef');
    redisLists.set(`cm:runevents:session:${sid}`, [JSON.stringify({ type: 'init', data: {}, seq: 1, run: 'peer' })]);

    const key = await startDetachedChatRun({
      userId: null,
      chatId: null,
      sessionId: sid,
      message: 'double send 20ms later',
      mode: 'single_thinking',
    });
    expect(key).toBeNull();
    expect(runExists(`chat:session:${sid}`)).toBe(false);
    // Peer box's mirror was NOT cleared!
    expect(redisLists.get(`cm:runevents:session:${sid}`)).toHaveLength(1);
    expect(mockRunCodingAgent).not.toHaveBeenCalled();
  });
});

describe('Wave 9A P0 #3 — cross-box ask_user resolutions drain on 1s stopPoll (not 15s heartbeat)', () => {
  it('applies peer-box question resolution within ~1s while run is parked', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    mockRunCodingAgent.mockImplementationOnce(async () => {
      await gate;
      return { finalText: 'Resumed with answer.' };
    });
    mockDrainResolutions
      .mockResolvedValueOnce([{ kind: 'question', id: 'q-crossbox-1', answer: 'Ship it' }])
      .mockResolvedValue([]);

    const key = await startDetachedChatRun({
      userId: 'u1',
      chatId: 'chat-1s-poll',
      sessionId: null,
      message: 'ask me something',
      mode: 'single_thinking',
    });
    expect(key).toBe('chat:chat-1s-poll');

    // Wait up to 2.5s (well below the 15s heartbeat!) for the 1s stopPoll to drain the resolution
    await waitFor(() => mockApplyQuestionResolution.mock.calls.length > 0, 2500);
    expect(mockApplyQuestionResolution).toHaveBeenCalledWith('q-crossbox-1', 'Ship it');

    release();
    await waitFor(() => !isRunActive('chat:chat-1s-poll'));
  });
});

describe('Wave 9A P0 #4 — bounded finalize retry nudges when drainChatQueue returns false while pending > 0', () => {
  it('schedules deduplicated retry nudges and drains queued work once transient block clears', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    try {
      let releaseTurn1!: () => void;
      const gate1 = new Promise<void>((r) => { releaseTurn1 = r; });
      mockRunCodingAgent
        .mockImplementationOnce(async () => { await gate1; return { finalText: 'Turn 1 done' }; })
        .mockImplementationOnce(async () => ({ finalText: 'Turn 2 recovered!' }));

      const key1 = await startDetachedChatRun({
        userId: 'u1',
        chatId: 'chat-retry-nudge',
        sessionId: null,
        message: 'Turn 1',
        mode: 'single_thinking',
      });
      expect(key1).toBe('chat:chat-retry-nudge');

      await enqueueChatMessage({
        chatId: 'chat-retry-nudge',
        userId: 'u1',
        content: 'Turn 2 stranded by transient blip',
        mode: 'single_thinking',
        source: 'user',
      });

      // Make Turn 1's immediate finalize drain hit a transient Redis SET failure (failClosed → returns false)
      const origSet = mockRedis.set.getMockImplementation();
      let failOnce = true;
      mockRedis.set.mockImplementation(async (k: string, v: string, opts?: any) => {
        if (k === 'cm:liverun:chat-retry-nudge' && failOnce) {
          failOnce = false;
          throw new Error('transient redis blip');
        }
        return origSet!(k, v, opts);
      });

      releaseTurn1();
      // Flush async I/O (setImmediate is real) so Turn 1 finishes, immediate drain declines, and retry timers arm
      const flushImmediate = async () => {
        for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
      };
      for (let attempt = 0; attempt < 20 && isRunActive('chat:chat-retry-nudge'); attempt++) {
        await flushImmediate();
      }
      await flushImmediate();
      expect(isRunActive('chat:chat-retry-nudge')).toBe(false);
      expect(mockRunCodingAgent).toHaveBeenCalledTimes(1); // immediate drain declined

      // Advance 3s → first bounded retry nudge fires and starts Turn 2!
      await jest.advanceTimersByTimeAsync(3_050);
      await flushImmediate();
      expect(mockRunCodingAgent).toHaveBeenCalledTimes(2);
      expect(String(mockRunCodingAgent.mock.calls[1][0].userMessage)).toContain('Turn 2 stranded by transient blip');
    } finally {
      __clearPendingDrainRetriesForTests();
      jest.useRealTimers();
    }
  });
});

describe('Wave 9A P1 #7 — drainChatQueue ChatFile fallback re-extracts PDF/DOCX/XLSX/PPTX/ZIP & counts failed extraction as expired', () => {
  const docCases: Array<{
    label: string;
    filename: string;
    mimeType: string;
    setup: () => void;
    expectedNeedle: string;
  }> = [
    {
      label: 'PDF',
      filename: 'contract.pdf',
      mimeType: 'application/pdf',
      setup: () => mockExtractPdf.mockResolvedValueOnce('PDF EXTRACTED CLAUSE 42 '.repeat(5)),
      expectedNeedle: 'PDF EXTRACTED CLAUSE 42',
    },
    {
      label: 'DOCX',
      filename: 'memo.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      setup: () => mockExtractDocx.mockResolvedValueOnce('DOCX EXECUTIVE SUMMARY CONTENT '.repeat(5)),
      expectedNeedle: 'DOCX EXECUTIVE SUMMARY CONTENT',
    },
    {
      label: 'XLSX',
      filename: 'budget.xlsx',
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      setup: () => mockExtractXlsx.mockResolvedValueOnce('[Sheet: Q4]\nRevenue\t950000\nCost\t420000\nMargin\t530000\n'.repeat(2)),
      expectedNeedle: 'Revenue\t950000',
    },
    {
      label: 'PPTX',
      filename: 'deck.pptx',
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      setup: () => mockExtractPptx.mockResolvedValueOnce('Slide 1: Sovereign Launch Roadmap and Milestones '.repeat(3)),
      expectedNeedle: 'Sovereign Launch Roadmap',
    },
    {
      label: 'ZIP',
      filename: 'project.zip',
      mimeType: 'application/zip',
      setup: () => mockValidateZip.mockResolvedValueOnce({
        filename: 'project.zip',
        cleanZip: Buffer.from('PK\x03\x04clean'),
        contextText: 'Archive manifest: src/index.ts exports main() and handles HTTP routing cleanly.',
        preview: 'project.zip',
      }),
      expectedNeedle: 'src/index.ts exports main()',
    },
  ];

  for (const tc of docCases) {
    it(`re-extracts ${tc.label} from durable ChatFile when Redis upload blob expired`, async () => {
      tc.setup();
      const cid = `chat-cf-${tc.label.toLowerCase()}`;
      mockLoadAttachment.mockResolvedValueOnce(null);
      mockPrisma.chatFile.findFirst.mockResolvedValueOnce({
        filename: tc.filename,
        mimeType: tc.mimeType,
        data: Buffer.from('binary-doc-bytes'),
      });
      await enqueueChatMessage({
        chatId: cid,
        userId: 'u1',
        content: `summarize ${tc.label}`,
        mode: 'single_thinking',
        source: 'user',
        uploadIds: [`up-${tc.label}`],
      });
      await expect(drainChatQueue(cid, 'u1')).resolves.toBe(true);
      await waitFor(() => mockRunCodingAgent.mock.calls.some((c) => String(c[0]?.userMessage).includes(`summarize ${tc.label}`)));
      const msg = String(mockRunCodingAgent.mock.calls.find((c) => String(c[0]?.userMessage).includes(`summarize ${tc.label}`))![0].userMessage);
      expect(msg).toContain(tc.expectedNeedle);
      expect(msg).not.toContain('expired before this queued message ran');
      await waitFor(() => !isRunActive(`chat:${cid}`));
    });
  }

  it('counts failed/empty non-image doc extraction in expired instead of silently dropping', async () => {
    mockExtractDocx.mockResolvedValueOnce('[DOCX text extraction failed]');
    const cid = 'chat-cf-corrupt-docx';
    mockLoadAttachment.mockResolvedValueOnce(null);
    mockPrisma.chatFile.findFirst.mockResolvedValueOnce({
      filename: 'corrupt.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data: Buffer.from('not-a-valid-docx'),
    });
    await enqueueChatMessage({
      chatId: cid,
      userId: 'u1',
      content: 'read corrupt docx',
      mode: 'single_thinking',
      source: 'user',
      uploadIds: ['up-corrupt'],
    });
    await expect(drainChatQueue(cid, 'u1')).resolves.toBe(true);
    await waitFor(() => mockRunCodingAgent.mock.calls.some((c) => String(c[0]?.userMessage).includes('read corrupt docx')));
    const msg = String(mockRunCodingAgent.mock.calls.find((c) => String(c[0]?.userMessage).includes('read corrupt docx'))![0].userMessage);
    expect(msg).toContain('1 attachment(s) expired before this queued message ran');
    await waitFor(() => !isRunActive(`chat:${cid}`));
  });
});
