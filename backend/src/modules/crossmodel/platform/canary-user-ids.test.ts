/**
 * platform/canary-user-ids.ts — the ONE parser for the act-path canary lists (audit 2026-11-10).
 * Pins: trim / drop empties / de-duplicate, and the ONE-warn-per-process helper the three
 * resolution seams use to make an empty canary visible.
 *
 * NO `jest.mock('../../../utils/logger')` here, deliberately (PR #20 review B1). This module is
 * a LEAF that pure accounting seams (`context-gauge.ts`, `tool-diet.ts`) import, so it must not
 * drag `utils/logger` → `config/env` (which validates the environment and calls
 * `process.exit(1)`) into any import graph. A `jest.mock` would have hidden exactly the defect
 * that turned `context-gauge.tier1-act.test.ts` red, so the warn destination is exercised
 * through the module's real injected-sink contract instead.
 */
import { parseCanaryUserIds, warnCanaryEmptyOnce, __resetCanaryWarningsForTests, setCanaryWarnSink } from './canary-user-ids';

const lines: string[] = [];

beforeEach(() => {
  lines.length = 0;
  __resetCanaryWarningsForTests();
  setCanaryWarnSink((line) => lines.push(line));
});

afterEach(() => { __resetCanaryWarningsForTests(); });

describe('parseCanaryUserIds', () => {
  it('trims, drops empty entries and de-duplicates', () => {
    expect(parseCanaryUserIds(' a , b ,,  a  , c ')).toEqual(['a', 'b', 'c']);
  });

  it('tolerates spaces and an absent / non-string value', () => {
    expect(parseCanaryUserIds('   ')).toEqual([]);
    expect(parseCanaryUserIds('')).toEqual([]);
    expect(parseCanaryUserIds(undefined)).toEqual([]);
    expect(parseCanaryUserIds(null)).toEqual([]);
  });
});

describe('warnCanaryEmptyOnce', () => {
  it('logs ONE line per process per key, even when the seam is hit on every turn', () => {
    warnCanaryEmptyOnce('k', 'line one');
    warnCanaryEmptyOnce('k', 'line one');
    warnCanaryEmptyOnce('other', 'line two');
    expect(lines).toEqual(['line one', 'line two']);
  });

  it('survives a throwing sink (a warn never breaks a turn)', () => {
    setCanaryWarnSink(() => { throw new Error('sink exploded'); });
    expect(() => warnCanaryEmptyOnce('boom', 'line')).not.toThrow();
  });

  it('does not re-emit after the process memo is reset only by the test hook', () => {
    warnCanaryEmptyOnce('once', 'first');
    warnCanaryEmptyOnce('once', 'second');
    expect(lines).toEqual(['first']);
  });
});

describe('leaf safety (PR #20 review B1)', () => {
  it('imports and executes with NO app logger, env or sink at all', () => {
    // The module is already imported above with no `utils/logger` mock, no DATABASE_URL /
    // JWT_SECRET, and no boot: reaching this line at all is the regression. Executing the
    // export under a cleared sink then asserts the DEFAULT path does not validate the env
    // (`config/env` exits the process on an invalid one) and does not throw.
    __resetCanaryWarningsForTests(); // clears the sink → exercises the built-in default
    const consoleWarn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(() => warnCanaryEmptyOnce('leaf', 'default destination line')).not.toThrow();
    expect(consoleWarn).toHaveBeenCalledWith('default destination line');
    consoleWarn.mockRestore();
    expect(parseCanaryUserIds('x')).toEqual(['x']);
  });
});