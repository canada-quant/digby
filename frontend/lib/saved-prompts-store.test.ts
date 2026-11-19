/**
 * Saved prompts (CHAT-9) — the shared in-memory library: lazy and cached,
 * written through by the manage page, and dropped on every account change so
 * one person's prompts never reach the next person's picker.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockList = vi.fn();
vi.mock('./api/prompts', () => ({ promptsApi: { list: (...a: unknown[]) => mockList(...a) } }));

import {
  STALE_AFTER_MS,
  __resetSavedPromptsForTests,
  getSavedPromptsState,
  loadSavedPrompts,
  setSavedPrompts,
} from './saved-prompts-store';
import { __resetDraftsForTests, setDraftOwner } from './draft-store';

const P = (command: string) => ({ id: `id-${command}`, name: command, command, body: `b ${command}`, createdAt: '', updatedAt: '' });

beforeEach(() => {
  __resetDraftsForTests();
  __resetSavedPromptsForTests();
  mockList.mockReset();
});
afterEach(() => { vi.useRealTimers(); });

describe('saved-prompts store', () => {
  it('starts empty and fetches nothing until asked', () => {
    expect(getSavedPromptsState()).toEqual({ prompts: null, limit: 200, error: false });
    expect(mockList).not.toHaveBeenCalled();
  });

  it('loads once and reuses a fresh copy; concurrent loads share one request', async () => {
    mockList.mockResolvedValue({ prompts: [P('a')], limit: 200 });
    await Promise.all([loadSavedPrompts(), loadSavedPrompts()]);
    await loadSavedPrompts();
    expect(mockList).toHaveBeenCalledTimes(1);
    expect(getSavedPromptsState().prompts!.map((p) => p.command)).toEqual(['a']);
  });

  it('refetches a stale copy, and always when forced', async () => {
    vi.useFakeTimers();
    mockList.mockResolvedValue({ prompts: [P('a')], limit: 200 });
    await loadSavedPrompts();
    await loadSavedPrompts({ force: true });
    expect(mockList).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(STALE_AFTER_MS + 1);
    await loadSavedPrompts();
    expect(mockList).toHaveBeenCalledTimes(3);
  });

  it('a failed load is flagged (never shown as "no prompts") and never rejects', async () => {
    mockList.mockRejectedValue(new Error('down'));
    await expect(loadSavedPrompts()).resolves.toMatchObject({ prompts: null, error: true });
  });

  it('setSavedPrompts writes through (sorted by command) so the picker needs no refetch', async () => {
    setSavedPrompts([P('zeta'), P('alpha')]);
    expect(getSavedPromptsState().prompts!.map((p) => p.command)).toEqual(['alpha', 'zeta']);
    await loadSavedPrompts();
    expect(mockList).not.toHaveBeenCalled();
  });

  it('an account change drops the copy', async () => {
    setDraftOwner('alice');
    mockList.mockResolvedValue({ prompts: [P('alices')], limit: 200 });
    await loadSavedPrompts();
    setDraftOwner('bob');
    expect(getSavedPromptsState().prompts).toBeNull();
  });

  it('a fetch in flight across an account change is discarded', async () => {
    setDraftOwner('alice');
    let resolve!: (v: unknown) => void;
    mockList.mockReturnValue(new Promise((r) => { resolve = r; }));
    const pending = loadSavedPrompts();
    setDraftOwner('bob');
    resolve({ prompts: [P('alices')], limit: 200 });
    await pending;
    expect(getSavedPromptsState().prompts).toBeNull();
  });
});
