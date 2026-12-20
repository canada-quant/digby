/**
 * Ticket f2bcfdd4 — A4: the end-of-run frame claim must never over-state what
 * the run observed.
 *
 * The defect an adversarial review of the first cut named as blocking: the loop
 * computed `covered = haveFrame && !unframedDispatch` and then hardcoded
 * `afterLastAction: true`. `unframedDispatch` is set from FRAME PRESENCE only,
 * so for the ticket's cause (3) — the sub-agent closes the target window
 * (Ctrl+Shift+K / Alt+F4) and the driver returns a frame of whatever is on
 * screen afterwards — `covered` was true, no end-of-run capture ran, and the
 * header read `final frame: captured`, i.e. "the screen this run produced was
 * recorded", when the output was never read at all.
 *
 * These tests are EXECUTABLE against the pure leaf, so they fail if the
 * behaviour changes — not if a comment or a line moves.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// tool-executor imports the env-validating logger and prisma at module load;
// both are irrelevant to the pure formatter under test. Same mock set the
// toolcache-carveout suite uses (its header explains the contract).
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({
  __esModule: true,
  default: {
    generatedFile: { create: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn(), aggregate: jest.fn() },
    projectDocument: { findFirst: jest.fn(), findMany: jest.fn() },
    projectChunk: { findMany: jest.fn() },
    chatFile: { findMany: jest.fn() },
  },
}));
// The formatter itself is pure, but its module pulls upload.controller →
// redis → env validation at load. Same seam set as the toolcache-carveout suite.
jest.mock('../upload.controller', () => ({
  __esModule: true,
  loadAttachment: jest.fn(async () => null),
}));
jest.mock('../mcp-search', () => ({
  callMcpTool: jest.fn(async () => null),
  webToolsDegraded: jest.fn(() => false),
}));
jest.mock('../../digby/coding/web-pipe', () => ({ __esModule: true, runWebPipe: jest.fn() }));
jest.mock('../../digby/coding/youtube-pipe', () => ({ __esModule: true, runYoutubePipe: jest.fn() }));
jest.mock('../browser-agent', () => ({
  __esModule: true,
  runBrowserAgentSession: jest.fn(),
}));

import {
  finalFrameClaim,
  finalFrameRecord,
  capturedAfterActionRecord,
  targetWindowMayHaveChanged,
  TARGET_CHANGED_CAVEAT,
  CAPTURED_AFTER_ACTION_CAVEAT,
  type LastDispatchFacts,
} from './final-frame-claim';
// The REAL formatter — the string a calling model actually reads.
import { formatComputerTaskToolResult } from '../tool-executor';

const base: LastDispatchFacts = {
  actionName: 'key',
  previousFrontmostApp: 'Terminal',
  frontmostApp: 'Terminal',
  mutatingInput: true,
};

describe('f2bcfdd4 A4 — targetWindowMayHaveChanged', () => {
  it('a frontmost app that CHANGED across the last input is the trace (Terminal → Finder)', () => {
    expect(targetWindowMayHaveChanged({ ...base, frontmostApp: 'Finder' })).toBe(true);
  });

  it('a known app that became UNKNOWN is also a trace — absence of evidence is not evidence of absence', () => {
    expect(targetWindowMayHaveChanged({ ...base, frontmostApp: null })).toBe(true);
    expect(targetWindowMayHaveChanged({ ...base, frontmostApp: '' })).toBe(true);
  });

  it('an UNCHANGED frontmost app is not a trace', () => {
    expect(targetWindowMayHaveChanged(base)).toBe(false);
  });

  it('two UNKNOWNs are not a trace — inventing one would be the same over-claim inverted', () => {
    expect(
      targetWindowMayHaveChanged({ ...base, previousFrontmostApp: null, frontmostApp: null }),
    ).toBe(false);
  });

  it('a NON-mutating action (screenshot / wait) can never be a trace', () => {
    expect(
      targetWindowMayHaveChanged({
        actionName: 'screenshot',
        previousFrontmostApp: 'Terminal',
        frontmostApp: 'Finder',
        mutatingInput: false,
      }),
    ).toBe(false);
  });

  it('the ticket’s cited gesture (Ctrl+Shift+K closing the window) is the shape it catches', () => {
    // Terminal away, something else frontmost: the script ran, the output died
    // with the window. This is the exact class the ticket reported.
    const cause3: LastDispatchFacts = {
      actionName: 'key',
      previousFrontmostApp: 'Terminal',
      frontmostApp: 'Finder',
      mutatingInput: true,
    };
    expect(targetWindowMayHaveChanged(cause3)).toBe(true);
    expect(finalFrameClaim({ haveFrame: true, unframedDispatch: false, lastDispatch: cause3 })).toEqual({
      kind: 'covered',
      outputObserved: false,
      caveat: TARGET_CHANGED_CAVEAT,
    });
  });
});

describe('f2bcfdd4 A4 — finalFrameClaim', () => {
  it('CAUSE 3: pixels exist but the target changed ⇒ outputObserved FALSE (never a silent claim)', () => {
    const claim = finalFrameClaim({
      haveFrame: true,
      unframedDispatch: false,
      lastDispatch: { ...base, frontmostApp: 'Finder' },
    });
    expect(claim.kind).toBe('covered');
    expect(claim).toMatchObject({ outputObserved: false });
    // The caveat must be carried, not left for the caller to infer.
    expect((claim as any).caveat).toBe(TARGET_CHANGED_CAVEAT);
  });

  it('the healthy path keeps its strong claim: same app, frame present ⇒ outputObserved TRUE', () => {
    expect(
      finalFrameClaim({ haveFrame: true, unframedDispatch: false, lastDispatch: base }),
    ).toEqual({ kind: 'covered', outputObserved: true });
  });

  it('an unframed last dispatch still needs the end-of-run capture — that leg is unchanged', () => {
    expect(
      finalFrameClaim({
        haveFrame: true,
        unframedDispatch: true,
        lastDispatch: { ...base, frontmostApp: null },
      }),
    ).toEqual({ kind: 'capture-needed' });
  });

  it('nothing captured and nothing owed ⇒ no finalFrame is emitted at all', () => {
    expect(
      finalFrameClaim({
        haveFrame: false,
        unframedDispatch: false,
        lastDispatch: { actionName: null, mutatingInput: false },
      }),
    ).toEqual({ kind: 'none' });
  });

  it('the ticket’s failure #1 (no report at all) is still capture-needed, not a silent pass', () => {
    expect(
      finalFrameClaim({
        haveFrame: false,
        unframedDispatch: true,
        lastDispatch: { ...base, frontmostApp: null },
      }),
    ).toEqual({ kind: 'capture-needed' });
  });
});

/**
 * Adversarial review findings F1 / F2 (2026-11-07), both of the same class the
 * A6/C1 conviction was about: a claim surface pinned only by SOURCE TEXT.
 *
 * F1 — the leaf was executably tested, but computer-loop.ts re-typed its answer
 *   as `outputObserved: claim.outputObserved`. Replacing that with `true`
 *   restored the exact over-claim the leaf exists to prevent and all 39 tests
 *   still passed. The record is now BUILT BY THE LEAF, so the loop has no field
 *   to disagree with; the wiring test below asserts that structurally, and the
 *   builder tests assert the behaviour it produces.
 * F2 — the `capture-needed` branch set `afterLastAction: true` and omitted
 *   `outputObserved`. Omission is "not determined", which rendered the plain
 *   `final frame: captured` line for a frame grabbed AFTER an action whose own
 *   output was never read.
 */
describe('f2bcfdd4 F1 — the leaf BUILDS the record (no pass-through left to blank)', () => {
  it('a downgraded claim produces outputObserved:false AND its caveat — the builder cannot upgrade it', () => {
    const claim = finalFrameClaim({
      haveFrame: true,
      unframedDispatch: false,
      lastDispatch: { ...base, frontmostApp: 'Finder' },
    });
    expect(claim.kind).toBe('covered');
    const rec = finalFrameRecord(claim as any, { capturedAt: '2026-11-07T23:00:00.000Z', seq: 7 });
    expect(rec).toEqual({
      capturedAt: '2026-11-07T23:00:00.000Z',
      seq: 7,
      ok: true,
      afterLastAction: true,
      outputObserved: false,
      caveat: TARGET_CHANGED_CAVEAT,
    });
  });

  it('a healthy claim produces outputObserved:true and NO caveat key at all', () => {
    const claim = finalFrameClaim({ haveFrame: true, unframedDispatch: false, lastDispatch: base });
    const rec = finalFrameRecord(claim as any, { capturedAt: '2026-11-07T23:00:00.000Z', seq: 3 });
    expect(rec).toEqual({
      capturedAt: '2026-11-07T23:00:00.000Z',
      seq: 3,
      ok: true,
      afterLastAction: true,
      outputObserved: true,
    });
    // Absent, not undefined-valued: a caller reading `'caveat' in rec` must see
    // false on the healthy path (the old spread did this; keep it).
    expect(Object.prototype.hasOwnProperty.call(rec, 'caveat')).toBe(false);
  });

  it('the loop carries NO second copy of the decision — it cannot restate or override the leaf', () => {
    const loop = readFileSync(join(__dirname, 'computer-loop.ts'), 'utf8');
    // The regression the review proved green: the loop re-typing the verdict.
    expect(loop).not.toContain('outputObserved: claim.outputObserved');
    expect(loop).not.toContain('outputObserved: true');
    expect(loop).not.toContain('outputObserved: false');
    // It must defer to the builders instead.
    expect(loop).toContain('finalFrameRecord(claim, {');
    expect(loop).toContain('capturedAfterActionRecord({');
  });
});

describe('f2bcfdd4 F2 — a frame grabbed after an unframed action never claims the output was seen', () => {
  it('the capture-needed record is honest: afterLastAction true, outputObserved FALSE, caveat present', () => {
    const rec = capturedAfterActionRecord({ capturedAt: '2026-11-07T23:10:00.000Z', seq: 12 });
    expect(rec).toEqual({
      capturedAt: '2026-11-07T23:10:00.000Z',
      seq: 12,
      ok: true,
      afterLastAction: true,
      outputObserved: false,
      caveat: CAPTURED_AFTER_ACTION_CAVEAT,
    });
    // The caveat must be distinct from the target-changed one: they name
    // different observations, and a caller switches on the text.
    expect(CAPTURED_AFTER_ACTION_CAVEAT).not.toBe(TARGET_CHANGED_CAVEAT);
  });

  it('the formatter renders OUTPUT NOT OBSERVED for this record, never the plain captured line', () => {
    // Drive the REAL formatter, so this is the string a caller actually reads.
    const line = formatComputerTaskToolResult({
      finalResponse: 'done',
      elapsed: 1,
      steps: 2,
      runNonce: 'ct_deadbeef',
      finalFrame: capturedAfterActionRecord({ capturedAt: '2026-11-07T23:10:00.000Z', seq: 12 }),
    } as any);
    expect(line).toContain('final frame: captured seq=12');
    expect(line).toContain('OUTPUT NOT OBSERVED');
    expect(line).toContain(CAPTURED_AFTER_ACTION_CAVEAT);
  });
});