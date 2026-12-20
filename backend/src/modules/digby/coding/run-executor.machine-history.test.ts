/**
 * audit 2026-11-10 Phase 3 — the verbatim history window for a MACHINE-run.
 *
 * P6 (v1#35/B8) hard-coded 2 wake/report pairs; the journal carries the rest.
 * The window is now MACHINE_HISTORY_TURNS (default 6, clamped 2..24).
 */
jest.mock('../../../utils/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../../config/env', () => ({ __esModule: true, env: { NODE_ENV: 'test' } }));
jest.mock('../../../config/redis', () => ({
  __esModule: true,
  default: { set: jest.fn(), get: jest.fn(), del: jest.fn(), publish: jest.fn() },
}));

import { machineHistoryTurns, MACHINE_HISTORY_TURNS } from './run-executor';

beforeEach(() => { delete process.env.MACHINE_HISTORY_TURNS; });
afterEach(() => { delete process.env.MACHINE_HISTORY_TURNS; });

describe('machineHistoryTurns — verbatim machine-run window', () => {
  it('defaults to 6 (exported as MACHINE_HISTORY_TURNS)', () => {
    expect(MACHINE_HISTORY_TURNS).toBe(6);
    expect(machineHistoryTurns()).toBe(6);
  });

  it('reads MACHINE_HISTORY_TURNS as an integer', () => {
    process.env.MACHINE_HISTORY_TURNS = '12';
    expect(machineHistoryTurns()).toBe(12);
    process.env.MACHINE_HISTORY_TURNS = ' 8 ';
    expect(machineHistoryTurns()).toBe(8);
  });

  it('clamps to 2..24', () => {
    process.env.MACHINE_HISTORY_TURNS = '1';
    expect(machineHistoryTurns()).toBe(2);
    process.env.MACHINE_HISTORY_TURNS = '0';
    expect(machineHistoryTurns()).toBe(2);
    process.env.MACHINE_HISTORY_TURNS = '-7';
    expect(machineHistoryTurns()).toBe(2);
    process.env.MACHINE_HISTORY_TURNS = '25';
    expect(machineHistoryTurns()).toBe(24);
    process.env.MACHINE_HISTORY_TURNS = '999';
    expect(machineHistoryTurns()).toBe(24);
  });

  it('truncates a fractional value and falls back on garbage', () => {
    process.env.MACHINE_HISTORY_TURNS = '7.9';
    expect(machineHistoryTurns()).toBe(7);
    for (const v of ['', 'abc', 'NaN', 'Infinity']) {
      process.env.MACHINE_HISTORY_TURNS = v;
      expect(machineHistoryTurns()).toBe(MACHINE_HISTORY_TURNS);
    }
  });
});
