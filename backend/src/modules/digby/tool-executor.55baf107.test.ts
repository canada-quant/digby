/**
 * Regression pin: plain-chat turn-continuations of a human ask keep USER
 * PRESENCE for browser_task / computer_task (desktop sidebar routing, attended
 * budget, interactive sign-in flow) instead of being treated as an unattended
 * schedule wake.
 */
jest.mock('../../utils/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));
jest.mock('../../config/database', () => ({ __esModule: true, default: {} }));
jest.mock('../../config/redis', () => ({ __esModule: true, default: {}, redis: {}, getRedis: jest.fn() }));
jest.mock('./upload.controller', () => ({ __esModule: true, getAttachment: jest.fn() }));

import { effectiveMachineTriggered, ToolCache } from './tool-executor';
import { resolveBrowserTaskBudget } from './browser-agent/browser-budget';
import { userAttendedContinuationFor } from './chat-agent/turn-continuation';

describe('turn-continuation user presence provenance', () => {
  it('effectiveMachineTriggered: false for plain-chat userAttendedContinuation; true for cold machine runs', () => {
    expect(effectiveMachineTriggered({ machineTriggered: true, userAttendedContinuation: true })).toBe(false);
    expect(effectiveMachineTriggered({ machineTriggered: true })).toBe(true);
    expect(effectiveMachineTriggered({ machineTriggered: true, userAttendedContinuation: false })).toBe(true);
    expect(effectiveMachineTriggered({ machineTriggered: false })).toBe(false);
    expect(effectiveMachineTriggered(undefined)).toBe(false);
  });

  it('ToolCache.computerProvenance drops machineTriggered on userAttendedContinuation and keeps it on cold wakes', () => {
    const plainContinuation = new ToolCache('u1', 'chat-1');
    plainContinuation.setRunContext({ machineTriggered: true, userAttendedContinuation: true });
    expect((plainContinuation as any).computerProvenance().machineTriggered).toBeUndefined();

    const coldWake = new ToolCache('u1', 'chat-1');
    coldWake.setRunContext({ machineTriggered: true });
    expect((coldWake as any).computerProvenance().machineTriggered).toBe(true);
  });

  it('browser_task budget: continuation gets attended cap (16 steps / 240 s), not unattended cap', () => {
    const prov = { machineTriggered: true, userAttendedContinuation: true };
    const budget = resolveBrowserTaskBudget({ machineTriggered: effectiveMachineTriggered(prov) });
    expect(budget.attended).toBe(true);
    expect(budget.maxSteps).toBe(16);
    expect(budget.deadlineMs).toBe(240_000);
    const cold = resolveBrowserTaskBudget({ machineTriggered: effectiveMachineTriggered({ machineTriggered: true }) });
    expect(cold.attended).toBe(false);
    expect(cold.maxSteps).toBe(6);
    expect(cold.deadlineMs).toBe(120_000);
  });

  it('userAttendedContinuationFor: plain-chat continuations yes; supervisor chats and non-continuation runs no', () => {
    expect(userAttendedContinuationFor({ continuation: { reason: 'answer_first_split' } }, false)).toBe(true);
    expect(userAttendedContinuationFor({ continuation: { reason: 'late_tool_result' } }, false)).toBe(true);
    expect(userAttendedContinuationFor({ continuation: { reason: 'answer_first_split' } }, true)).toBe(false);
    expect(userAttendedContinuationFor({}, false)).toBe(false);
    expect(userAttendedContinuationFor(null, false)).toBe(false);
    expect(userAttendedContinuationFor(undefined, false)).toBe(false);
  });
});
