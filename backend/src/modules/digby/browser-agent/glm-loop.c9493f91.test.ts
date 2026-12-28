/** Ticket c9493f91 — browser_task (target "local") returned the browser sub-agent's
 *  OWN REASONING as the task result.
 *
 *  What happened (machine-triggered supervisor run, attempt att_b47cebdad524, driver
 *  local, 5 steps, 172 s): the task asked for "the local time of each load"; the agent
 *  went to a time site, was blocked, and never emitted its next tool call. Its final
 *  turn's CONTENT was tens of thousands of characters of working notes — self-directive
 *  tick filler ("(Go.) (Act.) (Now.) (Proceed.) (Emit.)") interleaved with varied notes
 *  ("That was an internal malfunction", "this deliberation block is pathological") —
 *  and that text came back through the tool result, whole, into the caller's context.
 *
 *  Why the old guard missed it: the no-tool-call turn's content IS the final answer
 *  (glm-loop "No tool calls → the model's content IS the final answer"), checked only
 *  by `isDegenerate()` — a verbatim-REPETITION detector. The incident text never
 *  repeats a sentence and its varied notes keep the unique-token ratio above 0.25.
 *
 *  The fix, replayed here at the loop:
 *   1. a reasoning-style final turn is withheld and the wrap-up is asked for a report;
 *   2. if the wrap-up ALSO comes back as reasoning, the caller gets a structured stall
 *      report built only from harness facts (step N of M, recorded page loads) — never
 *      the agent's notes;
 *   3. the harness stamps every page load (UTC) and tells the sub-agent the time, so
 *      no caller needs the agent to look a load's time up;
 *   4. whatever is returned is length-bounded.
 */

jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('./glm-client', () => ({
  __esModule: true,
  glmChat: jest.fn(),
  // Faithful mirror of the real stripThink (glm-client.stripthink.test.ts).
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
// Same idiom as glm-loop.liveview.test.ts: the computer handoff imports this module
// dynamically, so the factory runs only when a test actually reaches the handoff.
const mockRunComputer = jest.fn();
jest.mock('../computer-agent/computer-loop', () => ({
  __esModule: true,
  runComputerAgentSession: (...a: any[]) => mockRunComputer(...a),
}));

import { glmChat } from './glm-client';
import { selectBrowserDriver } from './router';
import { isDegenerate, runBrowserAgentSession } from './glm-loop';
import { BROWSER_REPORT_MAX_CHARS } from './report-guard';

const URL_A = 'http://192.168.1.50/api/health';
const URL_B = 'http://192.168.1.51/api/health';

/** The incident shape: tick filler interleaved with VARIED working notes. Rich enough
 *  in distinct tokens (and with no recurring sentence) to clear the old repetition
 *  detector's 0.25 unique-token ratio — the loop test below proves that detector does
 *  NOT flag it. ~55k characters — "tens of thousands". */
const INCIDENT = Array.from({ length: 120 }, (_, i) => {
  const f = (a: number, b: number) => Array.from({ length: b - a }, (_, k) => `r${i}c${a + k}`).join(' ');
  return `(Go.) (Act.) (Now.) (Proceed.) (Emit.) Planning pass ${i}: that was an internal malfunction in pass ${i}; fields ${f(0, 15)} looked stale. `
    + `I need to emit the tool call for request ${i} now, and let me re-read fields ${f(15, 30)} before I proceed to the next block. `
    + `This deliberation block is pathological, so I will try a different route on attempt ${i} using ${f(30, 46)}.`;
}).join('\n');

const REPORT = 'Both health pages answered. '
  + `1) ${URL_A} — HTTP 200 — body verbatim: {"ok":true,"uptime_s":81234}. `
  + `2) ${URL_B} — HTTP 200 — body verbatim: {"ok":true,"uptime_s":1205}.`;

/** Past-tense, data-bearing, first person — a real report the guard must pass through. */
const GENUINE_REPORT = 'I opened both health pages once each and copied the JSON exactly as rendered. '
  + `1) ${URL_A} returned HTTP 200; body verbatim: {"ok":true,"uptime_s":81234,"temp_c":41.2}. `
  + `2) ${URL_B} returned HTTP 200; body verbatim: {"ok":true,"uptime_s":1205,"temp_c":38.9}. `
  + 'Neither page required a click, typing or scrolling. The second device reports a short uptime, '
  + 'which means it rebooted shortly before this check. Both pages answered on the first attempt '
  + 'and I waited two seconds after each load for the body to settle before reading it.';

/** Over the report cap, and neither repetitive nor reasoning-style. */
const LONG_REPORT = Array.from({ length: 3000 }, (_, i) =>
  `Row ${i}: sensor ${i} reported status ok at offset ${i}. `,
).join('');

const navigateTurn = (id: string, url: string) => ({
  content: '',
  tool_calls: [{ id, function: { name: 'navigate', arguments: JSON.stringify({ url }) } }],
});

const mkLocalDriver = (loads: { url: string; at: string }[]) => ({
  kind: 'local' as const,
  isAvailable: jest.fn(async () => true),
  execute: jest.fn(async (action: any) => {
    const at = new Date().toISOString();
    loads.push({ url: action.url, at });
    return { ok: true, driver: 'local', action: action.name, url: action.url, content: '{"ok":true}' };
  }),
  close: jest.fn(async () => {}),
});

const localSelected = (driver: any) =>
  (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind: 'local', reason: 'driving your paired Mac browser' });

const runSession = (maxSteps = 6) =>
  runBrowserAgentSession({
    userId: 'u1',
    message: `load ${URL_A} and ${URL_B} and report the local time of each load`,
    maxSteps,
    deadlineMs: 120000,
    sendEvent: () => {},
  } as any);

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

beforeEach(() => jest.clearAllMocks());

describe('c9493f91 — the agent\'s reasoning is never the task result', () => {
  it('the fixture replays the defect: the repetition detector does NOT flag the incident text', () => {
    expect(INCIDENT.length).toBeGreaterThan(50000);
    expect(isDegenerate(INCIDENT)).toBe(false);
    expect(INCIDENT).toContain('(Go.) (Act.) (Now.) (Proceed.) (Emit.)');
  });

  it('a no-tool-call turn of working notes is withheld; the wrap-up writes the report', async () => {
    const driver = mkLocalDriver([]);
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn('t1', URL_A))
      .mockResolvedValueOnce(navigateTurn('t2', URL_B))
      .mockResolvedValueOnce({ content: INCIDENT, reasoning_content: null })
      .mockResolvedValueOnce({ content: REPORT });

    const r = await runSession();

    expect(glmChat).toHaveBeenCalledTimes(4); // 2 steps + the reasoning turn + wrap-up
    expect(r.finalResponse).toBe(REPORT);
    expect(r.finalResponse).not.toContain('(Go.)');
    expect(r.finalResponse).not.toContain('internal malfunction');
    expect(r.stageTiming?.stopReason).toBe('reasoning_leak');
  });

  it('when the wrap-up ALSO comes back as reasoning, the caller gets the structured stall report', async () => {
    const driver = mkLocalDriver([]);
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn('t1', URL_A))
      .mockResolvedValueOnce(navigateTurn('t2', URL_B))
      .mockResolvedValueOnce({ content: INCIDENT })
      .mockResolvedValueOnce({ content: INCIDENT });

    const r = await runSession();

    expect(glmChat).toHaveBeenCalledTimes(4);
    expect(r.finalResponse!.startsWith('NO USABLE REPORT — the browser agent stalled: it reached step 2 of 6, but its final output')).toBe(true);
    // Only harness facts ride along — the step count and the recorded loads.
    expect(r.finalResponse).toContain('Page loads recorded by the harness (UTC):\n1. ');
    const loadLines = r.finalResponse!.split('\n').filter((l) => /^\d+\. \d{4}-/.test(l));
    expect(loadLines).toHaveLength(2);
    expect(loadLines[0]).toMatch(new RegExp(`^1\\. \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z — ${URL_A.replace(/\./g, '\\.')} — loaded$`));
    expect(loadLines[1]).toMatch(new RegExp(`^2\\. \\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z — ${URL_B.replace(/\./g, '\\.')} — loaded$`));
    // Not one character of the agent's notes.
    expect(r.finalResponse).not.toContain('(Go.)');
    expect(r.finalResponse).not.toContain('internal malfunction');
    expect(r.finalResponse!.length).toBeLessThan(2000);
    expect(r.stageTiming?.stopReason).toBe('reasoning_leak');
  });

  it('a stall on the last step is reported as budget-exhausted', async () => {
    const driver = mkLocalDriver([]);
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn('t1', URL_A))
      .mockResolvedValueOnce(navigateTurn('t2', URL_B))
      .mockResolvedValueOnce({ content: INCIDENT }) // step 3 of 3 — tools were dropped
      .mockResolvedValueOnce({ content: INCIDENT });

    const r = await runSession(3);

    expect(r.finalResponse!.startsWith('NO USABLE REPORT — the browser agent stalled: it reached step 2 of 3 (budget exhausted),')).toBe(true);
    expect(r.steps).toBe(2);
  });

  it('working notes riding ALONGSIDE a tool call are sanitised out of the agent\'s own history', async () => {
    const driver = mkLocalDriver([]);
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce({ content: INCIDENT, tool_calls: navigateTurn('t1', URL_A).tool_calls })
      .mockResolvedValueOnce({ content: REPORT });

    const r = await runSession();

    expect(r.finalResponse).toBe(REPORT);
    expect(driver.execute).toHaveBeenCalledTimes(1); // the valid tool call still ran
    const secondCallMessages: any[] = (glmChat as jest.Mock).mock.calls[1][0].messages;
    const assistant = secondCallMessages.find((m: any) => m.role === 'assistant');
    expect(assistant.content).toBe('');
  });
});

describe('c9493f91 — genuine reports are untouched', () => {
  it('a real no-tool-call answer is returned as-is with NO wrap-up call', async () => {
    const driver = mkLocalDriver([]);
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn('t1', URL_A))
      .mockResolvedValueOnce(navigateTurn('t2', URL_B))
      .mockResolvedValueOnce({ content: GENUINE_REPORT });

    const r = await runSession();

    expect(glmChat).toHaveBeenCalledTimes(3);
    expect(r.finalResponse).toBe(GENUINE_REPORT);
    expect(r.stageTiming?.stopReason).toBe('model_answer');
  });

  it('an over-long genuine report is cut at the cap with a notice, not returned whole', async () => {
    const driver = mkLocalDriver([]);
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn('t1', URL_A))
      .mockResolvedValueOnce({ content: LONG_REPORT });

    const r = await runSession();

    expect(glmChat).toHaveBeenCalledTimes(2);
    expect(LONG_REPORT.length).toBeGreaterThan(60000);
    expect(r.finalResponse!.length).toBeLessThan(BROWSER_REPORT_MAX_CHARS + 300);
    expect(r.finalResponse!.startsWith('Row 0:')).toBe(true);
    expect(r.finalResponse).toContain('Report truncated by the harness at 12,000 characters');
  });
});

describe('c9493f91 — harness-clock surfaces', () => {
  it('every page load is returned with a harness UTC instant', async () => {
    const executed: { url: string; at: string }[] = [];
    const driver = mkLocalDriver(executed);
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn('t1', URL_A))
      .mockResolvedValueOnce(navigateTurn('t2', URL_B))
      .mockResolvedValueOnce({ content: GENUINE_REPORT });

    const before = Date.now();
    const r = await runSession();
    const after = Date.now();

    expect(r.pageLoads).toHaveLength(2);
    for (const [i, load] of r.pageLoads!.entries()) {
      expect(load.url).toBe([URL_A, URL_B][i]);
      expect(load.at).toMatch(ISO);
      expect(load.ok).toBe(true);
      // The harness clock, not a guess: inside the session's own wall-clock window.
      const at = Date.parse(load.at);
      expect(at).toBeGreaterThanOrEqual(before);
      expect(at).toBeLessThanOrEqual(after);
      // Stamped when the load finished — never before the driver returned.
      expect(at).toBeGreaterThanOrEqual(Date.parse(executed[i].at));
    }
  });

  it('no page load ⇒ no pageLoads field (the result shape is unchanged)', async () => {
    const driver = mkLocalDriver([]);
    localSelected(driver);
    (glmChat as jest.Mock).mockResolvedValueOnce({ content: GENUINE_REPORT });

    const r = await runSession();

    expect(r.pageLoads).toBeUndefined();
  });

  it('the sub-agent is TOLD the time and that loads are stamped for it', async () => {
    const driver = mkLocalDriver([]);
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn('t1', URL_A))
      .mockResolvedValueOnce({ content: REPORT });

    const before = Date.now();
    await runSession();

    const firstUserMessage: string = (glmChat as jest.Mock).mock.calls[0][0].messages[1].content;
    expect(firstUserMessage.startsWith(`load ${URL_A} and ${URL_B} and report the local time of each load\n\n[Harness clock: the time is now `)).toBe(true);
    const stamped = Date.parse(firstUserMessage.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/)![0]);
    expect(stamped).toBeGreaterThanOrEqual(before);
    expect(firstUserMessage).toContain('(UTC) at the start of this task');
    expect(firstUserMessage).toContain('do not visit a time/clock website or call a time API to learn the current time');
  });
});

describe('c9493f91 — the guard holds on the adversarial cases', () => {
  /** Varied wording: nothing recurs, no ticks — only first-person talk about the
   *  tool calls the agent is about to make. */
  const NARRATION = [
    'I need to emit the tool call for the status endpoint before the deadline. ',
    'Let me check whether the first tab still holds the JSON body. ',
    "I'll invoke the function call again with a shorter timeout this time. ",
    'Wait, the selector may have changed, so I should read the page first. ',
    'Okay, I must send the request now instead of planning further. ',
    'Hmm, I will try the next tool call on the secondary host instead. ',
    'Actually I have to parse the response before I continue with anything else. ',
    'Let me re-read the error and then emit the tool call for the retry. ',
    "I'll wait for the page to settle and make the function call once more. ",
    'I need to stop planning and answer, but first I must call the API.',
  ].join(' ');

  it('a wrap-up that only NARRATES the tool calls it is about to make is replaced by the stall report', async () => {
    const driver = mkLocalDriver([]);
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn('t1', URL_A))
      .mockResolvedValueOnce({ content: INCIDENT })
      .mockResolvedValueOnce({ content: NARRATION });

    const r = await runSession();

    expect(r.finalResponse!.startsWith('NO USABLE REPORT — the browser agent stalled: it reached step 1 of 6, but its final output')).toBe(true);
    expect(r.finalResponse).not.toContain('emit the tool call');
    expect(r.finalResponse).not.toContain('(Go.)');
  });

  it('reasoning withheld first and a REPETITIVE wrap-up second → the stall report (both outputs were unusable)', async () => {
    const driver = mkLocalDriver([]);
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn('t1', URL_A))
      .mockResolvedValueOnce({ content: INCIDENT })
      .mockResolvedValueOnce({ content: 'Let me check the page again before I continue. '.repeat(60) });

    const r = await runSession();

    expect(r.finalResponse!.startsWith('NO USABLE REPORT — the browser agent stalled:')).toBe(true);
    expect(r.finalResponse).not.toContain('Let me check the page again');
    expect(r.stageTiming?.stopReason).toBe('reasoning_leak');
  });

  it('a load URL never carries the userinfo, the query or the fragment', async () => {
    const secretUrl = 'https://alice:pw-SHOULDNOTLEAK@example.test/callback?session=TOKEN-SHOULDNOTLEAK#code=JWT-SHOULDNOTLEAK';
    const driver = {
      kind: 'local' as const,
      isAvailable: jest.fn(async () => true),
      execute: jest.fn(async (action: any) => ({ ok: true, driver: 'local', action: action.name, url: action.url, content: '{}' })),
      close: jest.fn(async () => {}),
    };
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn('t1', secretUrl))
      .mockResolvedValueOnce({ content: REPORT });

    const r = await runSession();

    expect(r.pageLoads).toHaveLength(1);
    expect(r.pageLoads![0].url).toBe('https://example.test/callback?…#…');
    expect(JSON.stringify(r)).not.toContain('SHOULDNOTLEAK');
  });

  it('an observation that carries an error is a FAILED load, whatever its ok flag says', async () => {
    const driver = {
      kind: 'local' as const,
      isAvailable: jest.fn(async () => true),
      execute: jest.fn(async (action: any) => ({ ok: true, driver: 'local', action: action.name, url: action.url, error: 'blocked: challenge', content: '' })),
      close: jest.fn(async () => {}),
    };
    localSelected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn('t1', URL_A))
      .mockResolvedValueOnce({ content: REPORT });

    const r = await runSession();

    expect(r.pageLoads![0]).toMatchObject({ url: URL_A, ok: false, error: 'blocked: challenge' });
  });

  it('the computer-handoff return path carries the same length bound', async () => {
    mockRunComputer.mockResolvedValueOnce({ finalResponse: LONG_REPORT, steps: 4 });
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver: null, kind: 'computer', reason: 'needs the desktop', computerStatus: 'connected' });

    const r = await runSession();

    expect(r.driverUsed).toBe('computer');
    expect(r.finalResponse!.startsWith('Row 0:')).toBe(true);
    expect(r.finalResponse!.length).toBeLessThan(BROWSER_REPORT_MAX_CHARS + 300);
    expect(r.finalResponse).toContain('Report truncated by the harness at 12,000 characters');
  });
});
