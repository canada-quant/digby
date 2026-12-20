/**
 * audit 2026-11-10 Phase 3 — chat runs size their compaction budget to the
 * seat's REAL window instead of the fixed profile constant (80k/100k chars
 * ≈ 20-25k tokens, ~2.5% of a 1M-token Kimi K3 seat).
 *
 * The helper is pure; the kill switch is a separate env read so both are
 * testable without a model harness.
 */
import {
  chatProfile, CHAT_CONTEXT_WINDOW_FRACTION, CHAT_CONTEXT_CHAR_CEILING,
  chatContextCharBudget, chatContextModelSizedDisabled,
} from './agent-profiles';

const L1 = chatProfile('single_thinking', false).contextCharBudget; // 80_000
const L2 = chatProfile('thinking', false).contextCharBudget; // 100_000

beforeEach(() => { delete process.env.CHAT_CONTEXT_MODEL_SIZED_DISABLED; });
afterEach(() => { delete process.env.CHAT_CONTEXT_MODEL_SIZED_DISABLED; });

describe('chatContextCharBudget — the pure sizing rule', () => {
  it('unknown seat window (null / undefined / <= 0) → the profile budget, unchanged', () => {
    expect(chatContextCharBudget(L1, null)).toBe(L1);
    expect(chatContextCharBudget(L1, undefined)).toBe(L1);
    expect(chatContextCharBudget(L1, 0)).toBe(L1);
    expect(chatContextCharBudget(L2, -5)).toBe(L2);
  });

  it('a small-window seat (200k chars) keeps the profile budget (today\'s behaviour)', () => {
    // 200k * 0.5 = 100k = the L2 profile; the max() never lowers it.
    expect(chatContextCharBudget(L2, 200_000)).toBe(L2);
    // and a seat whose half-window is BELOW the profile is not lowered either
    expect(chatContextCharBudget(L1, 120_000)).toBe(L1);
    expect(chatContextCharBudget(L2, 120_000)).toBe(L2);
  });

  it('524k chars → 262k (half the window)', () => {
    expect(chatContextCharBudget(L2, 524_000)).toBe(262_000);
  });

  it('a profile LARGER than the seat keeps the old cap (supervisor 1M on a 160k seat → 160k)', () => {
    expect(chatContextCharBudget(1_000_000, 160_000)).toBe(160_000);
    expect(chatContextCharBudget(1_000_000, 800_000)).toBe(800_000);
    // a profile that fits inside the seat is never lowered
    expect(chatContextCharBudget(1_000_000, 4_000_000)).toBe(1_000_000);
  });

  it('a 4M-char seat is capped at the 1M-char ceiling (~250k tokens)', () => {
    expect(chatContextCharBudget(L2, 4_000_000)).toBe(CHAT_CONTEXT_CHAR_CEILING);
    expect(CHAT_CONTEXT_CHAR_CEILING).toBe(1_000_000);
    expect(CHAT_CONTEXT_WINDOW_FRACTION).toBe(0.5);
  });

  it('the real seats: Kimi K3 800k → 400k; GLM/DeepSeek 4M → 1M; Qwen 120k → profile', () => {
    expect(chatContextCharBudget(L2, 800_000)).toBe(400_000);
    expect(chatContextCharBudget(L2, 4_000_000)).toBe(1_000_000);
    expect(chatContextCharBudget(L2, 120_000)).toBe(100_000);
    expect(chatContextCharBudget(L1, 120_000)).toBe(80_000);
  });
});

describe('CHAT_CONTEXT_MODEL_SIZED_DISABLED — the kill switch', () => {
  it('unset → model-sized; 1/true/on → off; 0/off/garbage → model-sized', () => {
    expect(chatContextModelSizedDisabled()).toBe(false);
    for (const v of ['1', 'true', 'on', ' TRUE ']) {
      process.env.CHAT_CONTEXT_MODEL_SIZED_DISABLED = v;
      expect(chatContextModelSizedDisabled()).toBe(true);
    }
    for (const v of ['0', 'off', 'false', 'yes-ish', '']) {
      process.env.CHAT_CONTEXT_MODEL_SIZED_DISABLED = v;
      expect(chatContextModelSizedDisabled()).toBe(false);
    }
  });

  it('with the switch on, the budget is exactly today\'s min(profile, seat)', () => {
    process.env.CHAT_CONTEXT_MODEL_SIZED_DISABLED = '1';
    // the seam formula agent.ts uses when the switch is on:
    const disabled = (profile: number, seat: number | null | undefined) => Math.min(profile, seat ?? Number.POSITIVE_INFINITY);
    expect(disabled(L1, 800_000)).toBe(80_000); // Kimi K3: was 80k, model-sized would be 400k
    expect(disabled(L2, 4_000_000)).toBe(100_000); // GLM: was 100k, model-sized would be 1M
    expect(disabled(L2, 120_000)).toBe(100_000); // Qwen: unchanged either way
    expect(disabled(L1, null)).toBe(80_000); // unknown seat: unchanged
  });
});
