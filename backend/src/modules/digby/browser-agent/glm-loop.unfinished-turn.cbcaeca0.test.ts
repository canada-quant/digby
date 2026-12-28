/** Ticket cbcaeca0 — browser_task returned the sub-agent's mid-thought narration
 * with no report (7 of 8 calls in an unattended research run):
 *
 *   "The extract is getting truncated before the footer. Let me target just the
 *    footer bar precisely."
 *   "API path doesn't exist. Back to the law tab — I'll use screenshots..."
 *   "The full page text is truncated at the same point..."
 *
 * Root cause: a model turn with NO tool calls was always taken as the final
 * answer (glm-loop's no-tool-call break). A model that forgets to emit the tool
 * call writes only the sentence that would have preceded it — and that sentence,
 * alone, ended the task. The fix: a short plan-only / cut-off turn is withheld
 * and routed to the wrap-up, which re-asks over the accumulated observation
 * history; if the wrap-up fails too, the caller gets the explicit budget /
 * dead-end wording, never the narration. */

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
import { selectBrowserDriver, selectLocalFallbackDriver } from './router';
import { runBrowserAgentSession } from './glm-loop';
import { looksLikeUnfinishedTurn, UNFINISHED_TURN_MAX_CHARS } from './unfinished-turn';

const PAGE_CONTENT = 'Ministry of Education — Footer. Copyright © 2026 Ministry of Education, United Arab Emirates. All rights reserved.';

const mkDriver = (kind: 'local' | 'hosted' = 'local') => ({
  kind,
  isAvailable: jest.fn(async () => true),
  execute: jest.fn(async (action: any) => ({
    ok: true,
    driver: kind,
    action: action.name,
    url: action.url || 'https://www.moe.gov.ae/',
    content: PAGE_CONTENT,
  })),
  close: jest.fn(async () => {}),
});

const turn = (id: string, name: string, args: any) => ({
  content: '',
  tool_calls: [{ id, function: { name, arguments: JSON.stringify(args) } }],
});
const navigateTurn = turn('t1', 'navigate', { url: 'https://www.moe.gov.ae/' });
const readTurn = turn('t2', 'get_content', { format: 'text' });

/** The five narration fragments quoted verbatim in the ticket. */
const FRAGMENTS = [
  'The extract is getting truncated before the footer. Let me target just the footer bar precisely.',
  "API path doesn't exist. Back to the law tab — I'll use screenshots...",
  "PDF content isn't readable in the snapshot... Let me return to the AI page...",
  'The full page text is truncated at the same point...',
  'The root domain also times out...',
];

const REPORT = 'The footer reads: Copyright © 2026 Ministry of Education, United Arab Emirates. All rights reserved.';

const selected = (driver: any, kind: 'local' | 'hosted' = 'local') =>
  (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver, kind, reason: 'driving the browser' });

const runSession = (maxSteps = 6) =>
  runBrowserAgentSession({
    userId: 'u1',
    message: 'open the ministry site and quote the footer text verbatim',
    maxSteps,
    deadlineMs: 120000,
    sendEvent: () => {},
  } as any);

beforeEach(() => jest.clearAllMocks());

describe('detector: looksLikeUnfinishedTurn (cbcaeca0)', () => {
  it.each(FRAGMENTS.map((f, i) => [`ticket fragment ${i + 1}`, f]))('%s is judged unfinished', (_label, text) => {
    expect(looksLikeUnfinishedTurn(text).unfinished).toBe(true);
  });

  it('never flags a real report, a plain finding, a limit, or an offer to the reader', () => {
    const reports = [
      REPORT,
      'The footer could not be read: the page truncates before it. No copyright line is present in the extract.',
      "I couldn't read the footer — the page truncates before it. The page title is 'Ministry of Education'.",
      'The footer reads: Copyright © 2026. Let me know if you need the Arabic text as well.',
      'The page is CAPTCHA-blocked. Before the challenge I could read the page title: Ministry of Education.',
      'The root domain times out, so no footer could be read. The www subdomain loaded and shows the title "Ministry of Education".',
      'The form is filled and parked on the review screen (https://example.com/checkout). Ready for you to complete the final step.',
      'Prices start at $9…',
      'The page says: "Let me in" — a sign-in wall. No footer is visible without an account.',
      // Adversarial review (H1): each of these is a real finding or report that the first
      // draft wrongly withheld — a correct answer must never be thrown away.
      'The requested URL does not exist.',
      'The requested API path does not exist.',
      'The endpoint does not exist; use /v2 instead.',
      'The text did not load; only the header was available.',
      "The text didn't load; only the header was available.",
      'The text is truncated by the site; only the first paragraph is available.',
      'The page also timed out after 30 seconds.',
      'The page also times out after 30 seconds.',
      "I'll note the page title: Ministry of Education.",
      "I'll provide the result: the footer is © 2026 Government of Qatar.",
      'I will now report: the footer is © 2026.',
      'I should note the footer is © 2026.',
      'Going to summarize: the page title is Ministry of Education.',
      'I must mention the footer reads © 2026.',
      'Lemme clarify the result: no footer text is present.',
      'I will summarize the findings: no footer is shown.',
      'I should clarify that the page is unavailable.',
      'I have to say the footer is absent.',
      'I would describe the result as a failed lookup.',
      "I'll summarize the result: the requested URL does not exist.",
      'Next, I will state the finding: the page title is Ministry of Education.',
      "First, I'll give the result: the page is blocked.",
      '1. The page title is X.\n2. I will note the footer is © 2026.',
      '- The result is unavailable.\n- I will explain: access is blocked.',
      "I'll be direct: the footer is © 2026.",
      "I'm going to give you the answer: © 2026.",
      'The footer is missing.\nI will stop here.',
    ];
    for (const r of reports) expect(looksLikeUnfinishedTurn(r)).toEqual({ unfinished: false });
  });

  it('withholds plan-only narration it was NOT tuned on (independent audit: "Let me read the footer.")', () => {
    const plans = [
      'Let me read the footer.',
      "I'll read the page next.",
      'Let me see the footer.',
      'I need to inspect the page before answering.',
      "I'll open the law tab.",
      'Let me grab the PDF.',
      "I'm going to reload the page.",
      'I will check the next link.',
      'Let me scroll to the footer first.',
      "I'll try the Arabic version instead.",
    ];
    for (const plan of plans) expect(looksLikeUnfinishedTurn(plan)).toEqual({ unfinished: true, reason: 'plan-only' });
  });

  // Conductor review round 3, blocker 1: a plan-like sentence that PRECEDES the finding
  // made the whole turn read as plan-only, and a correct answer was thrown away.
  it('a plan preface followed by a real finding is a REPORT, not a withheld plan (conductor blocker 1)', () => {
    const reports = [
      // The conductor's two probes, verbatim.
      'Let me read the footer. It was not found.',
      'Let me check the page. The page returned a 404 error.',
      // Perturbations: other ordinary result phrasings after a plan preface.
      'Let me open the site. The page is not readable without JavaScript.',
      "I'll check the link. It returned a 500 error.",
      'Let me try the PDF. The text could not be extracted.',
      'Let me look again. Nothing was returned.',
      'Let me check the footer. The footer is empty.',
      'Let me reload the page. The page timed out after 30 seconds.',
      "I'll read the law tab. The law tab is no longer available.",
      'Let me read the footer.\nThe footer reads: Copyright © 2026 Ministry of Education.',
    ];
    for (const r of reports) expect(looksLikeUnfinishedTurn(r)).toEqual({ unfinished: false });
  });

  it('a plan preface whose result never arrives is STILL withheld (conductor blocker 1, guard rail)', () => {
    const plans = [
      "Let me read the footer. Then I'll check the copyright line.",
      'The extract is getting truncated before the footer. Let me target just the footer bar precisely.',
      'PDF content isn\'t readable in the snapshot... Let me return to the AI page...',
      // A plan followed by narration of where the agent is — no result.
      "Let me open the law tab. I'm on the law tab now.",
    ];
    for (const plan of plans) expect(looksLikeUnfinishedTurn(plan)).toEqual({ unfinished: true, reason: 'plan-only' });
  });

  // Independent review of head 200f7423 (D1): the cut-off-plan rule ran BEFORE the finding /
  // limit / reader-offer gates and withheld a real answer that ended on a reader offer.
  it('a reader offer or a limit is never withheld by a plan-like closer after it (independent review D1)', () => {
    const reports = [
      'The footer is © 2026. Let me know if you want me to check the Arabic version...',
      'The title is Ministry of Education. Let me know if you need me to open the law tab...',
      "I couldn't read the footer. Let me try the Arabic version...",
      'The page title is Ministry of Education. I can also provide the Arabic version.',
      'No footer is present. Let me know if you want the page title instead.',
    ];
    for (const r of reports) expect(looksLikeUnfinishedTurn(r)).toEqual({ unfinished: false });
  });

  // Conductor review of head 217fe740 (blocking 1): the limit pattern matched the contracted
  // forms only. A stated limit written as a spaced negative was judged by the trailing-plan
  // rule and withheld, and the agent's own usable statement was thrown away. Every limit is
  // matched in its spaced form too now, and is still judged BEFORE the trailing-plan rule.
  it('a stated limit written with a spaced negative is returned, not withheld (conductor review of 217fe740)', () => {
    const limits = [
      // The conductor's four inputs: a limit, then an announced next action.
      'I could not read the footer; the page truncates before it. I will try again next time.',
      'I could not find the footer on the page. I will now check the Arabic version.',
      'I was not able to read the footer. I will try the Arabic version.',
      'I am not able to read the footer. I will try the Arabic version.',
      // The same class, found while reproducing the finding.
      "I'm not able to read the footer. I will try the Arabic version.",
      'I did not manage to open the page. I will try the HTTPS version.',
      'I will not be able to read the footer without scripts. I will try the text-only version.',
      // The limit alone, with nothing after it.
      'I could not read the footer.',
      'I am not able to read the footer.',
      // Each new spaced arm next to the contracted form it was missing.
      "I couldn't find the footer. I will now check the Arabic version.",
      "I wasn't able to load the page. I will reload it.",
      'I was not able to load the page. I will reload it.',
      "I didn't manage to open the page. I will try the HTTPS version.",
      "I won't be able to read the footer without scripts. I will try the text-only version.",
    ];
    for (const r of limits) expect(looksLikeUnfinishedTurn(r)).toEqual({ unfinished: false });
  });

  // The controls from the same review, and the boundary next to them, decided on purpose:
  // a STATED LIMIT followed by an announced next action is returned, because the limit is the
  // agent's usable statement and is judged first. A FINDING followed by the same announced
  // next action stays withheld (conductor ruling): the wrap-up re-asks over the observation
  // history, so the finding is not lost. A bare "I will not …" declines an action; it is not
  // a stated limit, and the plan after it stays withheld too.
  it('a limit before an announced next action is returned; a finding or a declined action before one is still withheld', () => {
    const returned = [
      'I cannot read the footer. I will now check the footer.',
      'I was unable to read the footer. I will try the Arabic version.',
      'I could not read the footer. I will now check the Arabic version.',
    ];
    for (const r of returned) expect(looksLikeUnfinishedTurn(r)).toEqual({ unfinished: false });

    const withheld = [
      'The page title is Ministry of Education. I will now check the Arabic version.',
      'I will not open the link; I will read the page source instead.',
    ];
    for (const w of withheld) expect(looksLikeUnfinishedTurn(w)).toEqual({ unfinished: true, reason: 'plan-only' });
  });

  // The limit must be the agent's OWN statement. A limit phrase inside a clause that is itself
  // a plan is what the plan is about ("Let me check why I could not load the page."), not a
  // finding, so it does not acquit the plan — in either written form. Without this rule the
  // spaced arms returned these plans as the finished report (independent review of the fix).
  // The contracted twin "Let me check why I couldn't load the page." was RETURNED before this
  // head, a pre-existing defect: withholding it now is a deliberate behaviour change, pinned
  // here on purpose.
  it('a limit phrase inside a plan clause does not acquit the plan, in either written form', () => {
    const plans = [
      'Let me check why I could not load the page.',
      "Let me check why I couldn't load the page.",
      'I will open the page that I could not load before.',
      'I will reload the footer that I was not able to read before.',
      "I'll use the text version since I couldn't open the PDF.",
      'I will check whether I will not be able to open the page.',
    ];
    for (const p of plans) expect(looksLikeUnfinishedTurn(p)).toEqual({ unfinished: true, reason: 'plan-only' });
  });

  // The other side of that rule: a limit stated in a clause of its own acquits the turn even
  // when the same sentence goes on to announce an action. The limit is the usable statement.
  it('a limit stated in its own clause acquits the turn, even when the same sentence announces an action', () => {
    const returned = [
      'I could not read the footer, so I will try the Arabic version.',
      'I was not able to read the footer and I will now check the Arabic version.',
      'I am not able to read the footer and will now check the Arabic version.',
      // A limit in its own sentence, then the action it prompts.
      'I was not able to proceed. I will now open the Arabic version.',
    ];
    for (const r of returned) expect(looksLikeUnfinishedTurn(r)).toEqual({ unfinished: false });
  });

  // A limit behind a verb of ADMITTING is the agent's own statement too. "I must say I cannot
  // read the footer." was returned before this round and must stay returned in every written
  // form; the first clause-aware gate withheld it (independent re-review). A saying verb
  // followed by a question word promises an explanation instead, and that stays a plan.
  it('a limit behind a verb of admitting is returned in every written form; a promised explanation stays a plan', () => {
    const returned = [
      'I must say I could not read the footer.',
      'I must say that I was not able to read the footer.',
      'I have to admit I did not manage to open the page.',
      'I need to say I am not able to read the footer.',
      'I must say I will not be able to read the footer without scripts.',
      // The contracted forms were returned before this round as well.
      'I must say I cannot read the footer.',
      'I must say I was unable to read the footer.',
    ];
    for (const r of returned) expect(looksLikeUnfinishedTurn(r)).toEqual({ unfinished: false });
    expect(looksLikeUnfinishedTurn('I will say why I could not load the page.')).toEqual({ unfinished: true, reason: 'plan-only' });
  });

  // Batch-train conductor ruling (2026-12-10) on head 9b649beb: when the last clause
  // announces an action the agent intends to take, the turn is unfinished whether or not
  // a finding precedes it and whether or not a continuation mark follows. The announced
  // check never ran — that is this ticket's own symptom. Withheld, the wrap-up re-asks
  // over the observation history and answers.
  it('a finding followed by an announced next action is WITHHELD (conductor ruling)', () => {
    const plans = [
      // The conductor's probe: returned at 9b649beb with finished=true and no footer quoted.
      'The page title is Ministry of Education. I will now check the footer.',
      // Batch 2b finding 3: the em dash introduced the trailing plan and was not a boundary.
      "The page title is Ministry of Education — I'll check the footer —",
      // A spaced ASCII hyphen introduces the same trailing plan.
      "The page title is Ministry of Education - I'll check the footer.",
      // A trailing ASCII hyphen is a continuation mark too.
      "The page title is Ministry of Education. I'll check the footer -",
      // A finding that then breaks off on a plan is the same shape.
      'The page title is Ministry of Education. Let me read the footer...',
      "The footer reads © 2026. Back to the law tab — I'll use screenshots...",
      // The plan clause may sit behind a clause boundary inside the last sentence.
      'The footer reads © 2026, and then I\'ll check the Arabic version.',
      // Independent review at aaf09b8e: the same trailing plan, joined to the finding by a
      // coordinating conjunction INSIDE one sentence, was returned with finished=true.
      'The page title is Ministry of Education and I will now check the footer.',
      'The page title is Ministry of Education, so I will now check the footer.',
      "The page title is Ministry of Education but I'll check the footer.",
      'The link is broken, yet I will try the other URL.',
    ];
    for (const plan of plans) expect(looksLikeUnfinishedTurn(plan)).toEqual({ unfinished: true, reason: 'plan-only' });
    // The same conjunctions joining two FINDINGS are a report.
    for (const r of [
      'I clicked the button and nothing happened.',
      'The form submitted but the page did not change.',
      'The page loaded and it shows the footer text.',
      'The site is reachable, so the timeout was on our side.',
    ]) {
      expect(looksLikeUnfinishedTurn(r)).toEqual({ unfinished: false });
    }
  });

  // Conductor review of head a8065736, gap 1: NEXT_ACTION_RE matched the bare verb only,
  // so a plan whose action was a gerund had no next action and came back as the final
  // response (stopReason model_answer, finished=true).
  it('a plan whose action is a gerund is still a plan (conductor review of a8065736, gap 1)', () => {
    const plans = [
      // The conductor's three probes, verbatim.
      'I will start by opening the site.',
      'I will start by clicking the link.',
      'I will begin by reading the footer.',
      // The same plan behind other connectors and leads, alone and after a finding.
      'Let me start by opening the site.',
      "I'm going to begin by clicking the link.",
      "I'll keep scrolling to the footer.",
      "I'll continue reading the footer.",
      "I'll be reading the footer next.",
      'I will finish by reading the footer.',
      'The page title is Ministry of Education. I will start by opening the site.',
    ];
    for (const plan of plans) expect(looksLikeUnfinishedTurn(plan)).toEqual({ unfinished: true, reason: 'plan-only' });
    // A gerund that DESCRIBES a state, or a report-intro verb in the gerund, is not an
    // announced action: these are reports and must still be returned.
    const reports = [
      "I'll start by summarizing the result: the footer is © 2026.",
      'I must be loading the wrong URL.',
      'I have to be reading the wrong element.',
      'I have to say the page is using a canvas to render the footer.',
      'Opening the site is blocked by a CAPTCHA.',
    ];
    for (const r of reports) expect(looksLikeUnfinishedTurn(r)).toEqual({ unfinished: false });
  });

  // Batch 2b findings 1 and 4 at head 200f7423, re-probed for 9b649beb.
  it('an ordinary finding is returned — quoted, after a "then", or in a non-plan sentence (batch 2b finding 1)', () => {
    const reports = [
      // A quoted result was lost: unquoted() stripped the quote before the finding gate.
      'Let me read the footer. The footer reads: "© 2026 Ministry of Education".',
      'I will open the page, then it came back empty.',
      'Let me try again, then the element is not visible.',
      'Let me check the page: it returned a 404 error.',
    ];
    for (const r of reports) expect(looksLikeUnfinishedTurn(r)).toEqual({ unfinished: false });
  });

  // Conductor review of head a8065736, gap 2: the last-clause decision ran on text with
  // the quote removed, so a quoted result after a plan preface read as a plan with nothing
  // after it and was withheld — the requested verbatim quote was thrown away.
  it('a quoted or fenced result after a plan preface is a REPORT (conductor review of a8065736, gap 2)', () => {
    const reports = [
      // The conductor's probes, verbatim.
      'Let me read the footer. "Copyright © 2026 Ministry of Education".',
      'Let me read the footer. "All rights reserved".',
      'I will open the page. "The requested URL does not exist".',
      'Let me read the footer.\n```\nCopyright © 2026 Ministry of Education\n```',
      'Let me read the footer. `Copyright © 2026 Ministry of Education`',
      // The same result as a blockquote, in curly quotes, behind a colon, or quoted twice.
      'Let me read the footer.\n> All rights reserved',
      'Let me read the footer. “All rights reserved”.',
      'Let me read the footer: "All rights reserved".',
      'Let me read the footer. "Copyright © 2026" "All rights reserved".',
    ];
    for (const r of reports) expect(looksLikeUnfinishedTurn(r)).toEqual({ unfinished: false });
    // A quote that is the ARGUMENT of the plan is not a result: the plan is still withheld.
    const plans = [
      'Let me open the "About" page.',
      'I will search for "footer policy".',
      'I will now open the page "About Us".',
      'The page says "Loading". I will now check the footer.',
    ];
    for (const plan of plans) expect(looksLikeUnfinishedTurn(plan)).toEqual({ unfinished: true, reason: 'plan-only' });
  });

  // Conductor review of head a8065736 (non-blocking, same class): the trailing plan was
  // acquitted when a bare comma or a "nor" joined it to the finding.
  it('a bare comma or a "nor" joins a finding to the same trailing plan (conductor review of a8065736)', () => {
    const plans = [
      'The page title is Ministry of Education, I will now check the footer.',
      'The page title is Ministry of Education and now I will check the footer.',
      'The page did not load, nor will I check the footer.',
    ];
    for (const plan of plans) expect(looksLikeUnfinishedTurn(plan)).toEqual({ unfinished: true, reason: 'plan-only' });
    // A limit stated with "nor can I" is still a limit.
    expect(looksLikeUnfinishedTurn('The page did not load, nor can I open it.')).toEqual({ unfinished: false });
  });

  // Independent review of head 217fe740: try, use and get_content were recognised only in
  // bare form, so their gerunds still passed as finished reports.
  it('a gerund plan with trying, using or getting is still a plan (independent review of 217fe740)', () => {
    const plans = [
      'I will start by trying the Arabic version.',
      'Let me start by using the browser.',
      'I will start by getting the page content.',
      'I will keep trying the other URL.',
    ];
    for (const plan of plans) expect(looksLikeUnfinishedTurn(plan)).toEqual({ unfinished: true, reason: 'plan-only' });
    // The same gerunds after a deductive lead describe a state: these are reports, and a
    // later change to the arm must not flip them.
    const reports = [
      'I must be using the wrong URL.',
      'I have to be getting something wrong.',
      'I should be trying the wrong selector.',
    ];
    for (const r of reports) expect(looksLikeUnfinishedTurn(r)).toEqual({ unfinished: false });
  });

  it('a plan that mentions a state or a quantity is still a plan (batch 2b finding 4)', () => {
    const plans = [
      'I will check whether the page is blocked.',
      'Let me scroll down 500 pixels.',
      "I'll see if the element is visible.",
      'Let me check whether the page came back empty.',
    ];
    for (const plan of plans) expect(looksLikeUnfinishedTurn(plan)).toEqual({ unfinished: true, reason: 'plan-only' });
    // The same states, STATED rather than planned, are findings.
    for (const r of ['The page is blocked.', 'The element is not visible.', 'The page came back empty.']) {
      expect(looksLikeUnfinishedTurn(r)).toEqual({ unfinished: false });
    }
  });

  // Independent review of head 200f7423 (D2): a bare 4xx/5xx-shaped number acquitted the plan.
  it('a bare 4xx/5xx-shaped NUMBER in a plan is not an HTTP status (independent review D2)', () => {
    const plans = [
      'Let me scroll down 500 pixels.',
      'Let me click the button at (404, 210).',
      'Let me try 500 different selectors.',
      'I need to load the page 500 times.',
    ];
    for (const plan of plans) expect(looksLikeUnfinishedTurn(plan)).toEqual({ unfinished: true, reason: 'plan-only' });
    const reports = [
      'The request failed with status 503.',
      'Let me reload. The server responded with a 503.',
    ];
    for (const r of reports) expect(looksLikeUnfinishedTurn(r)).toEqual({ unfinished: false });
  });

  // Independent review of head 200f7423 (D3): a completed word INSIDE the plan sentence
  // ("the footer I found earlier") acquitted the plan itself.
  it('a completed word inside the plan sentence does not acquit the plan (independent review D3)', () => {
    const plans = [
      'Let me read the footer I found earlier.',
      'Let me open the law tab that I confirmed earlier.',
      'I will take another look at the section I extracted.',
    ];
    for (const plan of plans) expect(looksLikeUnfinishedTurn(plan)).toEqual({ unfinished: true, reason: 'plan-only' });
    // "I found the footer. Let me read it again." was listed here as a report at
    // 9b649beb; under the conductor ruling its last sentence announces a next action,
    // so it is withheld (see the ruling test above).
    const reports = [
      'Let me look again. Nothing was returned.',
    ];
    for (const r of reports) expect(looksLikeUnfinishedTurn(r)).toEqual({ unfinished: false });
  });

  // Conductor review of head 44cd1697 (blocking): single-quoted page text excused a trailing
  // plan, while its double-quoted twin was already withheld.
  it("a single-quoted limit is page text and does not acquit a trailing plan (conductor review of 44cd1697)", () => {
    const plans = [
      "The footer says 'I could not load more'. I will scroll down now.",
      "'I could not load more'. I will scroll down now.",
      "The footer says ('I could not load more'). I will scroll down now.",
      "The footer says ‘I could not load more’. I will scroll down now.",
      "The footer says 'I couldn't load more'. I will scroll down now.",
      "The footer says 'I could not load more; retry later'. I will scroll down now.",
      "The footer says 'I could not load more: retry later'. I will scroll down now.",
      "The 'footer is unavailable; I could not load more' text. I will scroll down now.",
      "The footer says 'I could not load more. Retry later'. I will scroll down now.",
      "The footer says 'I could not load more? Retry later'. I will scroll down now.",
      "The footer says 'I could not load more: \"retry later\"'. I will scroll down now.",
      // The same limit inside a clause that splitClauses rewrites (independent review of the fix round).
      "The footer says 'unavailable, nor will I say I could not load more'. I will scroll down now.",
      "The footer says 'unavailable, nor will I admit I could not load more'. I will scroll down now.",
      "The footer says 'unavailable, nor will I say I could not load more. Retry later'. I will scroll down now.",
      "The footer says 'unavailable, nor will I not be able to load more'. I will scroll down now.",
      "The footer says 'unavailable, nor will I say I could not load more', nor will I retry. I will scroll down now.",
      // The agent's OWN plan verb still comes first: a limit after it is what the agent is
      // about to look into, quoted or not.
      "I will check why 'I could not load more' appears and I could not proceed. I will scroll down now.",
      // A quoted limit that would not have acquitted as the agent's own statement changes
      // nothing: the later limit is judged exactly as before.
      "I will say 'I could not load more' and I could not proceed. I will scroll down now.",
    ];
    for (const p of plans) expect(looksLikeUnfinishedTurn(p)).toEqual({ unfinished: true, reason: 'plan-only' });
    // The double-quoted twin is withheld as before, and the same limit stated by the agent
    // itself — with the apostrophe in a contraction or around one word — still acquits.
    expect(looksLikeUnfinishedTurn('The footer says "I could not load more". I will scroll down now.')).toEqual({ unfinished: true, reason: 'plan-only' });
    for (const r of [
      "I couldn't load more. I will try again next time.",
      "It's truncated and I can't read the footer. I will try the Arabic version.",
      "I couldn't read the 'footer' text. I will scroll down now.",
      // The agent's own limit still acquits when it follows a quoted one in the same clause.
      "The footer says 'I could not load more' but I couldn't read the footer.",
      "The footer says 'I could not load more' but I couldn't read the footer. I will try again next time.",
      "The footer says 'I could not load more' and I was not able to proceed. I will now open the Arabic version.",
      // Without a trailing plan the limit rule reads as before: a plan preface followed by a
      // single-quoted limit result is returned, as it was before this fix.
      "Let me read the footer. 'I could not load more'.",
      "Let me read the footer. 'I could not load more'. I will report the result.",
      // A quoted limit in a rewritten clause is page text only when a plan follows it, and the
      // agent's OWN inverted limit is never page text, whatever follows it.
      "The footer says 'unavailable, nor will I say I could not load more'. I will report the result.",
      "The footer says 'unavailable, nor will I say I could not load more'. The footer is unavailable.",
      "Nor will I not be able to load more; let me check why the banner says 'I will not be able to load more'. I will try the Arabic version.",
      // The skipped span is page text when a LATER limit is judged too: the agent's own limit
      // that follows a quoted plan verb still acquits (review of the fix round).
      "The footer says 'unavailable, nor will I say I could not load more', but I could not proceed. I will scroll down now.",
      "The footer says 'unavailable, nor will I not be able to load more', but I was unable to proceed. I will scroll down now.",
      "The footer says 'unavailable, I will say I could not load more', but I could not proceed. I will scroll down now.",
      // The decision holds across a sentence boundary cut inside the quotes, and for a plan
      // verb in a neighbouring quote (review of the fix round).
      "The footer says 'I could not load more. I will scroll', but I could not proceed. I will scroll down now.",
      "The footer says 'I could not load more' and the banner says 'I will retry', but I could not proceed. I will scroll down now.",
    ]) {
      expect(looksLikeUnfinishedTurn(r)).toEqual({ unfinished: false });
    }
  });

  // The fix is confined to the limit check. An announced action whose verb sits inside single
  // quotes, a cut-off process observation in single quotes and an unmatched opener are judged
  // exactly as before — a single-quote mask shared by every rule returned the first two as
  // finished reports (independent reviews of the fix round).
  it('the plan verb, a cut-off observation and an unmatched opener in single quotes are judged as before (review of the 44cd1697 fix)', () => {
    const plans = [
      "I will 'scroll down' now.",
      "Let me 'read the footer' now.",
      "The footer is unavailable. Let me 'scroll' down.",
      "I need to 'read' the page source.",
      "The 'footer is unavailable; I will scroll down the pages' text.",
      "The 'footer is unavailable. I will check the users' entries.",
    ];
    for (const p of plans) expect(looksLikeUnfinishedTurn(p)).toEqual({ unfinished: true, reason: 'plan-only' });
    for (const c of [
      "The 'extract is getting truncated before the footer'...",
      "The root domain 'also times out'...",
      "I'm reading the 'footer at the users'...",
    ]) {
      expect(looksLikeUnfinishedTurn(c)).toEqual({ unfinished: true, reason: 'cut-off' });
    }
  });

  it('a long text is never judged by this detector, whatever its first sentence', () => {
    const long = 'Let me start by describing the page. ' + 'The footer lists four links and a copyright line. '.repeat(30);
    expect(long.length).toBeGreaterThan(UNFINISHED_TURN_MAX_CHARS);
    expect(looksLikeUnfinishedTurn(long)).toEqual({ unfinished: false });
  });

  it('empty / null / whitespace input is not a verdict', () => {
    for (const t of ['', null, undefined, '   ']) expect(looksLikeUnfinishedTurn(t)).toEqual({ unfinished: false });
  });
});

describe('an unfinished turn is never returned as the browser_task result (cbcaeca0)', () => {
  it.each(FRAGMENTS.map((f, i) => [`fragment ${i + 1}`, f]))(
    'plan-only turn "%s" → withheld, wrap-up reports the page that was read',
    async (_label, fragment) => {
      const driver = mkDriver();
      selected(driver);
      const wrapMessages: any[] = [];
      (glmChat as jest.Mock)
        .mockResolvedValueOnce(navigateTurn)
        .mockResolvedValueOnce(readTurn)
        .mockResolvedValueOnce({ content: fragment })
        .mockImplementationOnce((input: any) => {
          wrapMessages.push(...input.messages);
          return Promise.resolve({ content: REPORT });
        });

      const r = await runSession();

      expect(r.finalResponse).toBe(REPORT);
      expect(r.finalResponse).not.toContain(fragment.slice(0, 25));
      // The wrap-up saw the REAL page content from the executed steps.
      const toolBodies = wrapMessages.filter((m) => m.role === 'tool').map((m) => String(m.content));
      expect(toolBodies.some((c) => c.includes('Ministry of Education'))).toBe(true);
      expect(r.stageTiming?.stopReason).toBe('wrap_up');
    },
  );

  it('a plan-only turn on the LAST allowed step → withheld; the caller gets the budget wording, not the narration', async () => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce({ content: null }) // wrap-up comes back empty too
      .mockResolvedValueOnce({ content: null });

    const r = await runSession(2);

    expect(r.finalResponse).not.toContain('Let me');
    expect(r.finalResponse).toContain('ran out of its step budget');
    expect(r.stageTiming?.stopReason).toBe('max_steps');
  });

  it('a plan-only turn AND an empty wrap-up → the explicit dead-end wording, never the narration', async () => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce(readTurn)
      .mockResolvedValueOnce({ content: FRAGMENTS[0] })
      .mockResolvedValueOnce({ content: null });

    const r = await runSession();

    expect(r.finalResponse).not.toContain('Let me target');
    expect(r.finalResponse).toContain('could not complete the task');
    expect(r.finalResponse).toContain('Do NOT retry');
  });

  // Conductor review of head 217fe740 (blocking 1), through the real loop: the agent's own
  // statement of a limit was discarded as a plan and, with an empty wrap-up, the caller got
  // the dead-end wording instead of it. A stated limit is the usable result: it is returned
  // as the finished report and no wrap-up is called.
  it('a stated limit written with a spaced negative is returned as the report; no wrap-up is called', async () => {
    const driver = mkDriver();
    selected(driver);
    const limit = 'I could not read the footer; the page truncates before it. I will try again next time.';
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce(readTurn)
      .mockResolvedValueOnce({ content: limit });

    const r = await runSession();

    expect(glmChat).toHaveBeenCalledTimes(3);
    expect(r.finalResponse).toBe(limit);
    expect(r.finished).toBe(true);
    expect(r.stageTiming?.stopReason).toBe('model_answer');
  });

  it('a real no-tool-call answer is STILL returned as-is (no extra model call)', async () => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce({ content: REPORT });

    const r = await runSession();

    expect(glmChat).toHaveBeenCalledTimes(2);
    expect(r.finalResponse).toBe(REPORT);
    expect(r.stageTiming?.stopReason).toBe('model_answer');
  });

  it('the withheld narration is not handed back on the hosted (cloud) driver either', async () => {
    const driver = mkDriver('hosted');
    selected(driver, 'hosted');
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce({ content: FRAGMENTS[3] })
      .mockResolvedValueOnce({ content: REPORT });

    const r = await runSession();

    expect(r.finalResponse).toBe(REPORT);
    expect(r.finalResponse).not.toContain('truncated at the same point');
  });
});

describe('review fixes for cbcaeca0', () => {
  it('a wrap-up that narrates AGAIN is not returned as the result either (review H2)', async () => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce(readTurn)
      .mockResolvedValueOnce({ content: FRAGMENTS[0] })      // first narration: withheld
      .mockResolvedValueOnce({ content: FRAGMENTS[3] });    // wrap-up narrates again

    const r = await runSession();

    expect(r.finalResponse).not.toContain('Let me target');
    expect(r.finalResponse).not.toContain('truncated at the same point');
    expect(r.finalResponse).toContain('could not complete the task');
    expect(r.finished).toBe(false);
  });

  it('the withheld turn is kept in the sub-agent history so the wrap-up sees it (review H2)', async () => {
    const driver = mkDriver();
    selected(driver);
    const wrapMessages: any[] = [];
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce(readTurn)
      .mockResolvedValueOnce({ content: FRAGMENTS[0] })
      .mockImplementationOnce((input: any) => {
        wrapMessages.push(...input.messages);
        return Promise.resolve({ content: REPORT });
      });

    await runSession();

    const lastAssistant = [...wrapMessages].reverse().find((m) => m.role === 'assistant');
    expect(String(lastAssistant?.content)).toContain('Let me target just the footer bar');
  });

  it('a legitimate finding is returned as-is, with NO wrap-up call (review H1)', async () => {
    const driver = mkDriver();
    selected(driver, 'hosted');
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce({ content: 'The requested URL does not exist.' });

    const r = await runSession();

    expect(glmChat).toHaveBeenCalledTimes(2);
    expect(r.finalResponse).toBe('The requested URL does not exist.');
    expect(r.finished).toBe(true);
  });

  it('a withheld turn that the wrap-up answers counts as the model\'s answer — no hard capability banner (review H3)', async () => {
    const driver = mkDriver('hosted');
    selected(driver, 'hosted');
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce(readTurn)
      .mockResolvedValueOnce({ content: FRAGMENTS[0] })
      .mockResolvedValueOnce({ content: REPORT });

    const r = await runSession();

    expect(r.finalResponse).toBe(REPORT);
    expect(r.capabilityNotice).toBeUndefined();
    expect(r.finished).toBe(true);
  });

  it('a real answer given on the LAST allowed step is finished — the stop reason alone must not say otherwise (review H3)', async () => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce({ content: REPORT });

    const r = await runSession(2);

    expect(r.stageTiming?.stopReason).toBe('max_steps');
    expect(r.finalResponse).toBe(REPORT);
    expect(r.finished).toBe(true);
  });

  it('budget exhaustion with nothing usable reports finished=false', async () => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce({ content: null })
      .mockResolvedValueOnce({ content: null });

    const r = await runSession(2);

    expect(r.finalResponse).toContain('ran out of its step budget');
    expect(r.finished).toBe(false);
  });
});

describe('a finding followed by an announced next action (conductor ruling)', () => {
  it('is withheld and the wrap-up answers with the footer text', async () => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce(readTurn)
      .mockResolvedValueOnce({ content: 'The page title is Ministry of Education. I will now check the footer.' })
      .mockResolvedValueOnce({ content: REPORT });

    const r = await runSession();

    expect(glmChat).toHaveBeenCalledTimes(4);
    expect(r.finalResponse).toBe(REPORT);
    expect(r.stageTiming?.stopReason).toBe('wrap_up');
    expect(r.finished).toBe(true);
  });

  // Independent review at aaf09b8e: with the plan joined to the finding by a conjunction
  // inside one sentence, the narration was returned as the final response (finished=true,
  // no wrap-up call) and the announced check never ran.
  it.each([
    ['and', 'The page title is Ministry of Education and I will now check the footer.'],
    ['so', 'The page title is Ministry of Education, so I will now check the footer.'],
    ['but', "The page title is Ministry of Education but I'll check the footer."],
  ])('is withheld when a "%s" joins the plan to the finding, and the wrap-up answers', async (_join, narration) => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce(readTurn)
      .mockResolvedValueOnce({ content: narration })
      .mockResolvedValueOnce({ content: REPORT });

    const r = await runSession();

    expect(glmChat).toHaveBeenCalledTimes(4);
    expect(r.finalResponse).toBe(REPORT);
    expect(r.stageTiming?.stopReason).toBe('wrap_up');
    expect(r.finished).toBe(true);
  });
});

describe('a withheld turn whose text carries a finding after a plan preface (conductor blocker 1)', () => {
  it('is returned as the answer when the finding is the LAST clause, with no wrap-up call', async () => {
    const driver = mkDriver();
    selected(driver);
    const answer = 'Let me read the footer. It was not found.';
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce({ content: answer });

    const r = await runSession();

    expect(glmChat).toHaveBeenCalledTimes(2);
    expect(r.finalResponse).toBe(answer);
    expect(r.stageTiming?.stopReason).toBe('model_answer');
    expect(r.finished).toBe(true);
  });
});

describe('a withheld `done` with sibling tool calls in the same turn (conductor blocker 2)', () => {
  const call = (id: string, name: string, args: any) => ({ id, function: { name, arguments: JSON.stringify(args) } });
  const narrationDone = call('d1', 'done', { message: FRAGMENTS[0] });
  const getContent = call('t9', 'get_content', { format: 'text' });

  /** Every tool_call id recorded in the history must have exactly one tool message:
   *  a provider rejects an assistant tool_call that has no answer (HTTP 400). */
  const expectValidHistory = (messages: any[]) => {
    const called: string[] = [];
    const answered = new Set<string>();
    for (const m of messages) {
      if (m.role === 'assistant') for (const t of m.tool_calls || []) called.push(t.id);
      if (m.role === 'tool') answered.add(m.tool_call_id);
    }
    expect(called.length).toBeGreaterThan(0);
    for (const id of called) expect(answered.has(id)).toBe(true);
  };

  it('a sibling AFTER the withheld done is still executed and answered — the wrap-up history is provider-valid', async () => {
    const driver = mkDriver();
    selected(driver);
    const wrapMessages: any[] = [];
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce({ content: '', tool_calls: [narrationDone, getContent] })
      .mockImplementationOnce((input: any) => {
        wrapMessages.push(...input.messages);
        return Promise.resolve({ content: REPORT });
      });

    const r = await runSession();

    expect(r.finalResponse).toBe(REPORT);
    expect(r.finished).toBe(true);
    expect(driver.execute).toHaveBeenCalledWith(expect.objectContaining({ name: 'get_content' }));
    expect(wrapMessages.filter((m) => m.role === 'assistant').some((m) => (m.tool_calls || []).some((t: any) => t.id === 't9'))).toBe(true);
    expectValidHistory(wrapMessages);
  });

  it('a sibling BEFORE the withheld done is answered too (ordering pin)', async () => {
    const driver = mkDriver();
    selected(driver);
    const wrapMessages: any[] = [];
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce({ content: '', tool_calls: [getContent, narrationDone] })
      .mockImplementationOnce((input: any) => {
        wrapMessages.push(...input.messages);
        return Promise.resolve({ content: REPORT });
      });

    const r = await runSession();

    expect(r.finalResponse).toBe(REPORT);
    expectValidHistory(wrapMessages);
  });

  // Independent review of head 200f7423 (D4): a sibling that re-routes the session (cloud to
  // local fallback) RESETS the history. Ending the turn on the withheld done right after that
  // sent the wrap-up a history with zero observations.
  it('a sibling that re-routes the session (history reset) lets the model re-plan instead of wrapping up on nothing (independent review D4)', async () => {
    const cloud: any = {
      kind: 'cloud',
      refused: false,
      isAvailable: jest.fn(async () => true),
      wasInteractiveRefused: () => cloud.refused,
      execute: jest.fn(async (action: any) => {
        if (action.name === 'click') {
          cloud.refused = true;
          return { ok: false, driver: 'cloud', action: 'click', error: 'read-only — cannot click' };
        }
        return { ok: true, driver: 'cloud', action: action.name, url: 'https://www.moe.gov.ae/', content: PAGE_CONTENT };
      }),
      close: jest.fn(async () => {}),
    };
    const local = mkDriver();
    (selectBrowserDriver as jest.Mock).mockResolvedValue({ driver: cloud, kind: 'cloud', reason: 'cloud picked' });
    (selectLocalFallbackDriver as jest.Mock).mockResolvedValue({ driver: local, kind: 'local', reason: 'switching to the local browser' });
    const toolCountsAtCall: number[] = [];
    (glmChat as jest.Mock).mockImplementation((input: any) => {
      toolCountsAtCall.push(input.messages.filter((m: any) => m.role === 'tool').length);
      const n = toolCountsAtCall.length;
      if (n === 1) return Promise.resolve(navigateTurn);
      if (n === 2) return Promise.resolve({ content: '', tool_calls: [narrationDone, call('t9', 'click', { ref: 'e5' })] });
      if (n === 3) return Promise.resolve(readTurn);
      return Promise.resolve({ content: REPORT });
    });

    const r = await runSession();

    expect(selectLocalFallbackDriver).toHaveBeenCalled();
    // The fallback reset the history (no tool messages yet on call 3); the model re-planned
    // on the local browser and answered — no wrap-up over an empty observation history.
    expect(toolCountsAtCall[2]).toBe(0);
    expect(r.stageTiming?.stopReason).toBe('model_answer');
    expect(r.finalResponse).toBe(REPORT);
    expect(r.finished).toBe(true);
  });

  it('a withheld done followed by a REAL done in the same turn returns the real report, with no wrap-up', async () => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce({ content: '', tool_calls: [narrationDone, call('d2', 'done', { message: REPORT })] });

    const r = await runSession();

    expect(glmChat).toHaveBeenCalledTimes(2);
    expect(r.finalResponse).toBe(REPORT);
    expect(r.stageTiming?.stopReason).toBe('done');
    expect(r.finished).toBe(true);
  });
});

describe('the `done` tool cannot carry an unfinished message (cbcaeca0, independent audit finding 1)', () => {
  const doneTurn = (id: string, message: string) => ({
    content: '',
    tool_calls: [{ id, function: { name: 'done', arguments: JSON.stringify({ message }) } }],
  });

  it.each(FRAGMENTS.map((f, i) => [`fragment ${i + 1}`, f]))(
    'a `done` message that is narration "%s" is withheld and the wrap-up reports instead',
    async (_label, fragment) => {
      const driver = mkDriver();
      selected(driver);
      (glmChat as jest.Mock)
        .mockResolvedValueOnce(navigateTurn)
        .mockResolvedValueOnce(readTurn)
        .mockResolvedValueOnce(doneTurn('d1', fragment))
        .mockResolvedValueOnce({ content: REPORT });

      const r = await runSession();

      expect(r.finalResponse).toBe(REPORT);
      expect(r.finalResponse).not.toContain(fragment.slice(0, 25));
      expect(r.finished).toBe(true);
      expect(r.stageTiming?.stopReason).toBe('wrap_up');
    },
  );

  it('a `done` message that is narration on the LAST step → the budget wording, never the narration', async () => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce(doneTurn('d1', FRAGMENTS[2]))
      .mockResolvedValueOnce({ content: null });

    const r = await runSession(2);

    expect(r.finalResponse).not.toContain('Let me return');
    expect(r.finalResponse).toContain('ran out of its step budget');
    expect(r.finished).toBe(false);
  });

  it('a real `done` report is accepted as-is (no wrap-up call)', async () => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce(doneTurn('d1', REPORT));

    const r = await runSession();

    expect(glmChat).toHaveBeenCalledTimes(2);
    expect(r.finalResponse).toBe(REPORT);
    expect(r.finished).toBe(true);
    expect(r.stageTiming?.stopReason).toBe('done');
  });

  it('a short legitimate `done` answer is accepted, not withheld', async () => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce(doneTurn('d1', 'The requested URL does not exist.'));

    const r = await runSession();

    expect(glmChat).toHaveBeenCalledTimes(2);
    expect(r.finalResponse).toBe('The requested URL does not exist.');
    expect(r.finished).toBe(true);
  });
});

describe('conductor review of head a8065736: a gerund plan is withheld, a quoted result is returned', () => {
  const call = (id: string, name: string, args: any) => ({ id, function: { name, arguments: JSON.stringify(args) } });

  it('a gerund plan as the final text is withheld and the wrap-up answers (gap 1)', async () => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce(readTurn)
      .mockResolvedValueOnce({ content: 'I will start by opening the site.' })
      .mockResolvedValueOnce({ content: REPORT });

    const r = await runSession();

    expect(glmChat).toHaveBeenCalledTimes(4);
    expect(r.finalResponse).toBe(REPORT);
    expect(r.stageTiming?.stopReason).toBe('wrap_up');
    expect(r.finished).toBe(true);
  });

  it('a gerund plan carried by `done` between sibling tool calls is withheld too (gap 1)', async () => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce({
        content: '',
        tool_calls: [
          call('t8', 'get_content', { format: 'text' }),
          call('d1', 'done', { message: 'I will start by opening the site.' }),
          call('t9', 'get_content', { format: 'text' }),
        ],
      })
      .mockResolvedValueOnce({ content: REPORT });

    const r = await runSession();

    expect(r.finalResponse).toBe(REPORT);
    expect(r.finalResponse).not.toContain('start by opening');
    expect(driver.execute).toHaveBeenCalledWith(expect.objectContaining({ name: 'get_content' }));
    expect(r.finished).toBe(true);
    expect(r.stageTiming?.stopReason).toBe('wrap_up');
  });

  it('a quoted result after a plan preface is returned as the answer, with no wrap-up call (gap 2)', async () => {
    const driver = mkDriver();
    selected(driver);
    const answer = 'Let me read the footer. "Copyright © 2026 Ministry of Education".';
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce({ content: answer });

    const r = await runSession();

    expect(glmChat).toHaveBeenCalledTimes(2);
    expect(r.finalResponse).toBe(answer);
    expect(r.stageTiming?.stopReason).toBe('model_answer');
    expect(r.finished).toBe(true);
  });
});

describe('independent review of head 217fe740: a gerund plan with trying is withheld', () => {
  it('a plan that starts by trying something is withheld and the wrap-up answers', async () => {
    const driver = mkDriver();
    selected(driver);
    (glmChat as jest.Mock)
      .mockResolvedValueOnce(navigateTurn)
      .mockResolvedValueOnce(readTurn)
      .mockResolvedValueOnce({ content: 'I will start by trying the Arabic version.' })
      .mockResolvedValueOnce({ content: REPORT });

    const r = await runSession();

    expect(glmChat).toHaveBeenCalledTimes(4);
    expect(r.finalResponse).toBe(REPORT);
    expect(r.stageTiming?.stopReason).toBe('wrap_up');
    expect(r.finished).toBe(true);
  });
});
