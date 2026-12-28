/** Ticket e1c18a62 — browser_task returned the sub-agent's mid-wait narration as
 * the finished result, with NO report and NO INCOMPLETE banner.
 *
 * Incident (2026-12-24, in-app sidebar browser pulling Chase statement PDFs): four
 * browser_task passes hit their step budget; pass 2 came back with, verbatim:
 *
 *   "Both accordions are now expanded, and ROZO's section shows "Content Loading" —
 *    waiting for its statements to fetch. Note the currently visible 12-row list
 *    (Nov 30 → Jan 28) belongs to PERSONAL CHK. Let me wait for ROZO's list to
 *    render. This could take a few seconds."
 *
 * `looksLikeUnfinishedTurn` returned unfinished:false for it — the loop took it as
 * the final answer (finished=true, no banner) — for two reasons:
 *   1. `wait` is a first-class browser action in this tool's own schema
 *      (glm-loop.ts `name: 'wait'`, types.ts BrowserActionName `'wait'`) but was
 *      missing from NEXT_ACTION_RE, so "Let me wait for …" was not a plan clause;
 *   2. Rule 0 only fired when the LAST sentence is a plan sentence, and the
 *      trailing "This could take a few seconds." acquitted the plan before it
 *      (while the quoted page label "Content Loading" made hasFinding true).
 *
 * The fix: `wait` (and its gerund) joins the browser action vocabulary, and the
 * last plan sentence leaves the turn unfinished unless a sentence AFTER it states
 * a finding. Replayed here at the detector AND at the loop. */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('./glm-client', () => ({
  __esModule: true,
  glmChat: jest.fn(),
  stripThink: (s: string | null | undefined) => {
    const text = s || '';
    const m = text.match(/^\s*<think>([\s\S]*?)<\/think>\s*([\s\S]*)$/);
    if (m) return m[2].trim();
    if (/^\s*<think>/.test(text)) return '';
    return text;
  },
}));
jest.mock('./router', () => ({
  __esModule: true,
  selectBrowserDriver: jest.fn(),
  selectLocalFallbackDriver: jest.fn(),
}));

import { glmChat } from './glm-client';
import { selectBrowserDriver } from './router';
import { runBrowserAgentSession } from './glm-loop';
import { looksLikeUnfinishedTurn } from './unfinished-turn';

/** Pass-2's returned text, verbatim from the reporter chat (msg 246c8019). */
const PASS2_NARRATION =
  'Both accordions are now expanded, and ROZO\'s section shows "Content Loading" — waiting for its statements to fetch. '
  + 'Note the currently visible 12-row list (Nov 30 → Jan 28) belongs to PERSONAL CHK. '
  + "Let me wait for ROZO's list to render. This could take a few seconds.";

const PAGE_CONTENT = 'Statements & Documents. ROZO CHK ****9107. Statement period Nov 30, 2026.';
const REPORT = 'The ROZO CHK ****9107 statement list shows 11 statements, Nov 30 2026 back to Jan 28 2025; no PDF was downloaded.';

const mkDriver = () => ({
  kind: 'local' as const,
  isAvailable: jest.fn(async () => true),
  execute: jest.fn(async (action: any) => ({
    ok: true,
    driver: 'local',
    action: action.name,
    url: action.url || 'https://secure.chase.com/web/dashboard/documents/statements',
    content: PAGE_CONTENT,
  })),
  close: jest.fn(async () => {}),
});

const turn = (id: string, name: string, args: any) => ({
  content: '',
  tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }],
});
const navigateTurn = turn('t1', 'navigate', { url: 'https://secure.chase.com/web/dashboard/documents/statements' });
const readTurn = turn('t2', 'get_content', { format: 'text' });

const selected = (driver: any) =>
  (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'local', reason: 'driving the browser' });

const runSession = (maxSteps = 6) =>
  runBrowserAgentSession({
    userId: 'u1',
    message: 'expand both accounts and download each statement PDF',
    maxSteps,
    deadlineMs: 120000,
    sendEvent: () => {},
  } as any);

beforeEach(() => jest.clearAllMocks());

describe('detector: the pass-2 narration is a withheld plan (ticket e1c18a62)', () => {
  it('the exact transcript text is judged unfinished', () => {
    expect(looksLikeUnfinishedTurn(PASS2_NARRATION)).toEqual({ unfinished: true, reason: 'plan-only' });
  });

  it('the wait action is a plan verb, bare and as a gerund, with or without the trailing note', () => {
    expect(looksLikeUnfinishedTurn("Let me wait for ROZO's list to render.")).toEqual({ unfinished: true, reason: 'plan-only' });
    expect(looksLikeUnfinishedTurn("Let me wait for the list to render. This could take a few seconds.")).toEqual({ unfinished: true, reason: 'plan-only' });
    expect(looksLikeUnfinishedTurn("I'll start by waiting for the statements to load.")).toEqual({ unfinished: true, reason: 'plan-only' });
    expect(looksLikeUnfinishedTurn("I'll wait for the page to settle and make the function call once more.")).toEqual({ unfinished: true, reason: 'plan-only' });
  });

  it('the quoted page label alone does not acquit a plan when only narration follows it', () => {
    expect(looksLikeUnfinishedTurn('ROZO\'s section shows "Content Loading". Let me wait for its statements to fetch. This could take a few seconds.'))
      .toEqual({ unfinished: true, reason: 'plan-only' });
  });

  it('a finding AFTER the plan sentence still acquits (reports are never withheld)', () => {
    const reports = [
      'Let me read the footer. The footer reads: Copyright © 2026 Ministry of Education.',
      'Let me read the footer. "All rights reserved".',
      'Let me check the page. The page returned a 404 error.',
      'Let me try again. The page is not readable without JavaScript.',
      'The requested URL does not exist.',
    ];
    for (const r of reports) expect(looksLikeUnfinishedTurn(r)).toEqual({ unfinished: false });
    // A plan sentence that is still the last thing said stays withheld (conductor ruling):
    expect(looksLikeUnfinishedTurn('The page title is Ministry of Education. I will now check the footer.'))
      .toEqual({ unfinished: true, reason: 'plan-only' });
  });
});

describe('loop: a narration final turn is withheld and the wrap-up reports (ticket e1c18a62)', () => {
  it('the no-tool-call narration turn is withheld and the wrap-up answers with the report', async () => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce(readTurn)
      .mockResolvedValueOnce({ content: PASS2_NARRATION })
      .mockResolvedValueOnce({ content: REPORT });

    const r = await runSession();

    expect(r.finalResponse).toBe(REPORT);
    expect(r.finalResponse).not.toContain('Let me wait');
    expect(r.finished).toBe(true);
    expect(r.stageTiming?.stopReason).toBe('wrap_up');
  });

  it('the same narration carried by the `done` tool is withheld too', async () => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce(turn('d1', 'done', { message: PASS2_NARRATION }))
      .mockResolvedValueOnce({ content: REPORT });

    const r = await runSession();

    expect(r.finalResponse).toBe(REPORT);
    expect(r.finalResponse).not.toContain('Let me wait');
    expect(r.finished).toBe(true);
    expect(r.stageTiming?.stopReason).toBe('wrap_up');
  });

  it('on the LAST allowed step the narration yields the step-budget wording, never the narration', async () => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce({ content: PASS2_NARRATION })
      .mockResolvedValueOnce({ content: null });

    const r = await runSession(2);

    expect(r.finalResponse).not.toContain('Let me wait');
    expect(r.finalResponse).toContain('ran out of its step budget');
    expect(r.finished).toBe(false);
  });
});
