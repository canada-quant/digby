/**
 * GUARD 6 does not convict a REAL receipt id cited on a ticket-mentioning line.
 *
 * The false strike: a wrap-up run wrote "The review of ticket <t> was completed
 * in the prior turn … delivered to lane <l> (receipt `<uuid>` …)". The line
 * matches /\bticket/i for the real ticket, shape (a) lifts every full uuid on
 * it, and GUARD 6 checked the receipt uuid against the feedback store — no such
 * ticket — and withheld the answer. The uuid was the id of a real
 * send_chat_message receipt this chat minted one run earlier; the wrap-up run
 * itself executed nothing, and GUARD 6's observed-real exemption only read
 * ids.ticketId / goalId / todoId from THIS run's receipts.
 *
 * Fix: an id that prefix-matches a receipt's OWN id (this run's receipts or the
 * carried pool) is observed-real. The exoneration is evidence-driven, not
 * wording-driven: shape (a) still lifts the uuid, and an id with no receipt
 * behind it still convicts — the recall replays below pin that.
 */
import { applyCompletionClaimGuard, extractTicketIdCitations } from './run-evidence-guard';

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
    child: jest.fn(() => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() })),
  },
}));
jest.mock('../../crossmodel/github/token-manager', () => ({
  __esModule: true,
  getValidToken: jest.fn(async () => null),
}));

const REAL_TICKET_FULL = '5b1e7c2a-91d4-4c3e-8a6f-2d0b9e4f7a13';
const REAL_TICKET = '5b1e7c2a';
const RECEIPT_ID = 'c47a9e10-3b2d-4f6a-9e81-7d5c0a2b6f94';
const LINE =
  `Standing down. The review of ticket ${REAL_TICKET} was completed in the prior turn — verdict **APPROVE**, `
  + 'no blocking findings, delivered to lane 9d3f0b72 (receipt `' + RECEIPT_ID + '`, '
  + 'delivery confirmed 17:08Z, the lead lane is already implementing the ranked nits).';
const PRIOR_RUN_RECEIPT = {
  id: RECEIPT_ID,
  chatId: 'chat-reviewer',
  runId: 'run-earlier',
  tool: 'send_chat_message',
  ok: true,
  ids: { chatId: '9d3f0b72-1111-4222-8333-944445555666', receiptId: RECEIPT_ID },
  inputHash: null,
  outputHash: null,
  at: '2026-01-10T17:08:42.000Z',
} as any;

const OPTS = { userId: 'u1', repoUrl: 'https://github.com/o/p', provider: 'github' };
const NOW = new Date('2026-01-10T17:22:40.000Z');
const ghOk = () => ({ ok: true, status: 200, json: async () => ({ status: 'completed', conclusion: 'success' }) }) as any;
const mockFetch = jest.fn();
beforeEach(() => { mockFetch.mockReset(); mockFetch.mockImplementation(() => Promise.resolve(ghOk())); });

/** The feedback store: only the real ticket exists. */
const storeWithRealTicket = () => jest.fn(async (ids: string[]) =>
  new Set<string>(ids.filter((i) => REAL_TICKET_FULL.startsWith(i))));

describe('GUARD 6 — a receipt\'s own id is observed-real', () => {
  it('shape (a) still LIFTS the receipt uuid — the exoneration is evidence-driven, not wording', () => {
    expect(extractTicketIdCitations(LINE).map((c) => c.id)).toEqual([RECEIPT_ID, REAL_TICKET]);
  });

  it('a receipt minted by an EARLIER run (carried pool) is never offered to the feedback store; the answer passes clean', async () => {
    const resolver = storeWithRealTicket();
    const out = await applyCompletionClaimGuard({
      finalText: LINE,
      parts: [], triggerKind: 'schedule', now: NOW, fetchImpl: mockFetch, ...OPTS,
      receipts: [], // the wrap-up run executed nothing
      carriedReceipts: [PRIOR_RUN_RECEIPT],
      ticketIdsExist: resolver,
    });
    expect(out.verdict.fabricatedTicketIds ?? []).toEqual([]);
    expect(out.finalText).not.toContain('FABRICATED TICKET IDS');
    expect(resolver).toHaveBeenCalledWith([REAL_TICKET]);
  });

  it('the id first, the ticket mention after: the carried pool still exonerates it', async () => {
    expect(extractTicketIdCitations(`Delivered ${RECEIPT_ID} for ticket ${REAL_TICKET} this morning.`).map((c) => c.id))
      .toEqual([RECEIPT_ID, REAL_TICKET]);
    const out = await applyCompletionClaimGuard({
      finalText: `Delivered ${RECEIPT_ID} for ticket ${REAL_TICKET} this morning.`,
      parts: [], triggerKind: 'schedule', now: NOW, fetchImpl: mockFetch, ...OPTS,
      receipts: [],
      carriedReceipts: [PRIOR_RUN_RECEIPT],
      ticketIdsExist: jest.fn(async () => new Set<string>([REAL_TICKET])),
    });
    expect(out.verdict.fabricatedTicketIds ?? []).toEqual([]);
    expect(out.finalText).not.toContain('FABRICATED TICKET IDS');
  });

  it('THIS run\'s own receipt id is exonerated too', async () => {
    const out = await applyCompletionClaimGuard({
      finalText: `Delivered ${RECEIPT_ID} for ticket ${REAL_TICKET} this morning.`,
      parts: [], triggerKind: 'schedule', now: NOW, fetchImpl: mockFetch, ...OPTS,
      receipts: [PRIOR_RUN_RECEIPT],
      ticketIdsExist: jest.fn(async () => new Set<string>([REAL_TICKET])),
    });
    expect(out.verdict.fabricatedTicketIds ?? []).toEqual([]);
  });

  it('negative control: the same uuid with NO receipt behind it still convicts', async () => {
    const out = await applyCompletionClaimGuard({
      finalText: `tickets ${RECEIPT_ID} / 7e2c4d9b all triaged.`,
      parts: [], triggerKind: 'schedule', now: NOW, fetchImpl: mockFetch, ...OPTS,
      receipts: [], carriedReceipts: [],
      ticketIdsExist: jest.fn(async () => new Set<string>()),
    });
    expect(out.verdict.fabricatedTicketIds).toEqual([RECEIPT_ID, '7e2c4d9b']);
    expect(out.finalText).toContain('FABRICATED TICKET IDS');
  });
});

describe('GUARD 6 — recall replay: prior true positives still convict', () => {
  it('an invented ticket batch still convicts', async () => {
    const out = await applyCompletionClaimGuard({
      finalText: [
        'Ticket lifecycle shipped: merged PR #999, deploy 33236656591 completed success.',
        'Open batch is 11 tickets: 3f8a1c2e / 6d0b9e4a, all triaged.',
      ].join('\n'),
      parts: [], triggerKind: 'schedule', now: NOW, fetchImpl: mockFetch, ...OPTS,
      ticketIdsExist: jest.fn(async () => new Set<string>()),
    });
    expect(out.verdict.fabricatedTicketIds).toEqual(['3f8a1c2e', '6d0b9e4a']);
    expect(out.finalText).toContain('FABRICATED TICKET IDS');
  });

  it('a full-uuid ticket citation with no store row still convicts', async () => {
    const out = await applyCompletionClaimGuard({
      finalText: 'ticket a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d filed for the guard gap',
      parts: [], triggerKind: 'schedule', now: NOW, fetchImpl: mockFetch, ...OPTS,
      ticketIdsExist: jest.fn(async () => new Set<string>()),
    });
    expect(out.verdict.fabricatedTicketIds).toEqual(['a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d']);
  });

  it('a fabricated ticket_update fence ref still convicts', async () => {
    const out = await applyCompletionClaimGuard({
      finalText: [
        '```claims',
        '[{"type":"ticket_update","ref":"b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e"},{"type":"dispatch","ref":"c3d4e5f6-a7b8-4c9d-8e1f-2a3b4c5d6e7f"}]',
        '```',
      ].join('\n'),
      parts: [], triggerKind: 'schedule', now: NOW, fetchImpl: mockFetch, ...OPTS,
      ticketIdsExist: jest.fn(async () => new Set<string>()),
    });
    expect(out.verdict.fabricatedTicketIds).toEqual(['b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e']);
  });

  it('a receipt-worded 8-hex citation with NO receipt behind it still convicts (the widened chain cue buys nothing alone)', async () => {
    for (const cue of ['receipt', 'msg', 'message', 'chat', 'session', 'dispatch']) {
      const text = `${cue} 3f8a1c2e for the nightly sweep (ticket 3f8a1c2e).`;
      expect(extractTicketIdCitations(text).map((c) => c.id)).toEqual(['3f8a1c2e']);
      const out = await applyCompletionClaimGuard({
        finalText: text,
        parts: [], triggerKind: 'schedule', now: NOW, fetchImpl: mockFetch, ...OPTS,
        receipts: [], carriedReceipts: [],
        ticketIdsExist: jest.fn(async () => new Set<string>()),
      });
      expect(out.verdict.fabricatedTicketIds).toEqual(['3f8a1c2e']);
    }
  });

  it('an id a DIFFERENT receipt does not prefix is not laundered by the pool', async () => {
    const out = await applyCompletionClaimGuard({
      finalText: 'FS delta receipt `4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a`; ticket 4d5e6f7a still open.',
      parts: [], triggerKind: 'schedule', now: NOW, fetchImpl: mockFetch, ...OPTS,
      receipts: [], carriedReceipts: [PRIOR_RUN_RECEIPT],
      ticketIdsExist: jest.fn(async () => new Set<string>()),
    });
    expect(out.verdict.fabricatedTicketIds).toEqual(['4d5e6f7a-8b9c-4d0e-9f1a-2b3c4d5e6f7a', '4d5e6f7a']);
  });

  it('honest refutation reports and sha cues are still not citations', () => {
    expect(extractTicketIdCitations('ticket 3f8a1c2e → 404')).toEqual([]);
    expect(extractTicketIdCitations('tickets 3f8a1c2e / 6d0b9e4a — ALL 404 on fresh pulls')).toEqual([]);
    expect(extractTicketIdCitations('merge sha fb4ab3bd (ticket be199e93)').map((c) => c.id)).toEqual(['be199e93']);
  });
});
