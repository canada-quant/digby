/**
 * Ticket f2bcfdd4 — EXECUTABLE tests for the refusal/observation classifier.
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM the frame-determinism suite: an
 * independent review of the first cut of this fix found that its tests were
 * source-STRING pins (regex over file text), which would pass on a broken
 * implementation and could be satisfied by a comment. The classifier decides
 * whether `ToolCache` may re-serve a `computer_task` result, so it is a
 * correctness surface and is tested here by CALLING it, against the exact
 * strings `formatComputerTaskToolResult` renders.
 *
 * THE DEFECT EACH CASE GUARDS (the ticket, verbatim):
 *   • failure #2 — "returned clean-looking text that provably belonged to a
 *     PREVIOUS run's screen state". A live OBSERVATION must never be classified
 *     cacheable, or the cache re-serves it as the current screen.
 *   • the log-noise contract (bf557d2c / c97f78b3) — a REFUSAL must stay
 *     cacheable, or every retry re-warns.
 *
 * The subtle case, found by that same review: `steps--` (computer-loop.ts:1608
 * /:1718/:1738) can drive a run that DID observe the screen down to `steps: 0`.
 * A step-count-only classifier calls that a refusal and hands the stale-text
 * defect straight back. `steps: 0 + harness/frames` must therefore be classified
 * NOT a refusal — that is the case the first cut got wrong.
 */
import {
  COMPUTER_BUSY_BANNER,
  COMPUTER_OBSERVED_SEGMENTS,
  COMPUTER_UNAVAILABLE_BANNER,
  isComputerTaskRefusal,
} from './refusal-classify';

// tool-executor's static import graph — the same mock set its own suites
// (tool-executor.attached-images.test.ts) use to stay hermetic. This file
// IMPORTS the real formatter, so the executor's deps must be stubbed or the
// suite drags in zod config + prisma at import time.
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../mcp-search', () => ({ __esModule: true, callMcpTool: jest.fn(), webToolsDegraded: () => false }));
jest.mock('../upload.controller', () => ({ __esModule: true, loadAttachment: jest.fn(async () => null) }));
jest.mock('../../digby/coding/web-pipe', () => ({ __esModule: true, runWebPipe: jest.fn() }));
jest.mock('../../digby/coding/youtube-pipe', () => ({ __esModule: true, runYoutubePipe: jest.fn() }));
jest.mock('../browser-agent', () => ({ __esModule: true, runBrowserAgentSession: jest.fn() }));
jest.mock('.', () => ({ __esModule: true, runComputerAgentSession: jest.fn() }));

const { formatComputerTaskToolResult } = require('../tool-executor');

/** The exact shape the formatter emits for a session that observed the screen. */
const observation = (steps: number, extra?: { harness?: boolean; frames?: boolean }) => {
  const harness = extra?.harness === false
    ? ''
    : ' · harness: refusedRepeats=0 noChangeStrikes=0 degenerateFrames=0 frame=1512x982 displays=1';
  const frames = extra?.frames === false
    ? ''
    : ' · frames: 3 captured · from examplelabtenant-msi-win · last capture 2026-11-07T19:06:12.000Z';
  return (
    `[Computer task result — steps: ${steps} · run: ct_9f2a1b3c4d5e6f70 · mac: examplelabtenant-msi-win${harness}${frames}]\n` +
    '[SUB-AGENT NARRATION — UNVERIFIED]\n' +
    'The console shows BUILD OK.'
  );
};

describe('f2bcfdd4 — a live OBSERVATION is never classified cacheable', () => {
  it('a normal observed session (steps > 0) is NOT a refusal', () => {
    expect(isComputerTaskRefusal(observation(3))).toBe(false);
  });

  it('THE REVIEW CASE: an observed session that ended at steps 0 via `steps--` is NOT a refusal', () => {
    // This is the case the first cut got wrong. `steps--` for a free wait/nudge/
    // leak-retry can leave steps at 0 after real dispatches, so the header alone
    // cannot decide. Classifying this as cacheable would re-serve a live screen
    // read — the ticket's own defect, narrower.
    expect(isComputerTaskRefusal(observation(0))).toBe(false);
  });

  it('harness counters alone prove observation, and frames alone do too', () => {
    expect(isComputerTaskRefusal(observation(0, { frames: false }))).toBe(false);
    expect(isComputerTaskRefusal(observation(0, { harness: false }))).toBe(false);
    // Both segments absent at steps 0 IS a refusal — that is the only shape the
    // early returns emit.
    expect(isComputerTaskRefusal(observation(0, { harness: false, frames: false }))).toBe(true);
  });

  it('the observed-segment markers are the ones the formatter actually renders', () => {
    const real = observation(3);
    expect(COMPUTER_OBSERVED_SEGMENTS.every((seg) => real.includes(seg))).toBe(true);
  });
});

describe('f2bcfdd4 — a REFUSAL stays cacheable (the bf557d2c / c97f78b3 log-noise contract)', () => {
  it('both hard banners are refusals', () => {
    expect(isComputerTaskRefusal(`${COMPUTER_BUSY_BANNER}\nYOUR MAC IS BUSY…\nholder: x\n[Computer task result — steps: 0]`)).toBe(true);
    expect(isComputerTaskRefusal(`${COMPUTER_UNAVAILABLE_BANNER}\nCOMPUTER USE UNAVAILABLE — no Mac\n[Computer task result — steps: 0]`)).toBe(true);
  });

  it('the never-started prose shapes are refusals', () => {
    expect(isComputerTaskRefusal('No task provided for computer use.')).toBe(true);
    expect(isComputerTaskRefusal('Computer use is only available for signed-in users (it drives THEIR paired Mac).')).toBe(true);
  });

  it('every bare steps:0 early-return shape is a refusal', () => {
    // capability gate / vision unconfigured / lock-login / busy / first-shot
    // failed — all render a bare header + notice, no harness/frames segment.
    expect(isComputerTaskRefusal('[Computer task result — steps: 0 · run: ct_aa\n[SUB-AGENT NARRATION — UNVERIFIED]\nCOMPUTER USE UNAVAILABLE — no paired device.')).toBe(true);
  });

  it('empty/garbage is never treated as cacheable-refusal', () => {
    expect(isComputerTaskRefusal('')).toBe(false);
    expect(isComputerTaskRefusal(undefined)).toBe(false);
    expect(isComputerTaskRefusal(42)).toBe(false);
  });
});

describe('f2bcfdd4 — the classifier agrees with the REAL formatter output', () => {
  // Round-trip through the shipped formatter so this cannot drift from it: if
  // the formatter stops emitting ` · harness: ` / ` · frames: `, these break.
  const base: any = { finalResponse: 'read it', steps: 2, runNonce: 'ct_9f2a1b3c4d5e6f70', localStatus: 'connected' };

  it('a real observation is not a refusal', () => {
    const text = formatComputerTaskToolResult({
      ...base,
      harness: {
        refusedRepeats: 0, noChangeStrikes: 1, degenerateFrames: 0,
        frameGeometry: '1512x982', displayCount: 1,
        probesRun: 0, probesPassed: 0, probesConclusive: 0,
        inputProven: false, frontmostChanges: 0, probeFrameReplays: 0,
      },
      frameProvenance: {
        frames: 3, replays: 0, deviceId: 'd1', device: 'examplelabtenant-msi-win',
        platform: 'windows', lastCapturedAt: '2026-11-07T19:06:12.000Z',
        runNonce: 'ct_9f2a1b3c4d5e6f70',
      },
    } as any);
    expect(text).toContain(' · harness: ');
    expect(text).toContain(' · frames: ');
    expect(isComputerTaskRefusal(text)).toBe(false);
  });

  it('a real capability refusal is a refusal', () => {
    const text = formatComputerTaskToolResult({
      ...base,
      steps: 0,
      runNonce: 'ct_aa',
      localStatus: 'no driver',
      capabilityNotice: 'COMPUTER USE UNAVAILABLE — nothing on the PC was seen or touched.',
    } as any);
    expect(text).toContain(COMPUTER_UNAVAILABLE_BANNER);
    expect(isComputerTaskRefusal(text)).toBe(true);
  });
});