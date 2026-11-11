/**
 * platform/canary-user-ids.ts — the ONE parser for the act-path canary lists (audit 2026-11-10).
 * Pins: trim / drop empties / de-duplicate, and the ONE-warn-per-process helper the three
 * resolution seams use to make an empty canary visible.
 */
jest.mock('../../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import logger from '../../../utils/logger';
import { parseCanaryUserIds, warnCanaryEmptyOnce, __resetCanaryWarningsForTests } from './canary-user-ids';

beforeEach(() => { __resetCanaryWarningsForTests(); jest.clearAllMocks(); });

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
    const warn = (logger as any).warn as jest.Mock;
    warnCanaryEmptyOnce('k', 'line one');
    warnCanaryEmptyOnce('k', 'line one');
    warnCanaryEmptyOnce('other', 'line two');
    expect(warn.mock.calls.map((c) => c[0])).toEqual(['line one', 'line two']);
  });
});
