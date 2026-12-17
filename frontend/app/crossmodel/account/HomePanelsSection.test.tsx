// @vitest-environment jsdom
/**
 * Account → Appearance → Home screen panel visibility toggles (HomePanelsSection).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

const preferencesApi = vi.hoisted(() => ({
  get: vi.fn(),
  updateCoding: vi.fn(),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock('@/lib/api/crossmodel', () => ({ preferencesApi }));
vi.mock('sonner', () => ({ toast }));

import { HomePanelsSection } from './HomePanelsSection';

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

describe('HomePanelsSection', () => {
  it('loads stored home visibility flags and toggles Task board and Live panels independently', async () => {
    preferencesApi.get.mockResolvedValue({
      homeTaskBoardVisible: false,
      homeLivePanelsVisible: true,
    });
    preferencesApi.updateCoding
      .mockResolvedValueOnce({ homeTaskBoardVisible: true, homeLivePanelsVisible: true })
      .mockResolvedValueOnce({ homeTaskBoardVisible: true, homeLivePanelsVisible: false });

    await act(async () => { root.render(createElement(HomePanelsSection)); });
    await flush();

    const tbSwitch = host.querySelector<HTMLButtonElement>('[data-testid="home-task-board-visible-switch"]');
    const lpSwitch = host.querySelector<HTMLButtonElement>('[data-testid="home-live-panels-visible-switch"]');
    expect(tbSwitch?.getAttribute('aria-checked')).toBe('false');
    expect(lpSwitch?.getAttribute('aria-checked')).toBe('true');

    await act(async () => { tbSwitch?.click(); });
    await flush();
    expect(preferencesApi.updateCoding).toHaveBeenCalledWith({ homeTaskBoardVisible: true });
    expect(tbSwitch?.getAttribute('aria-checked')).toBe('true');

    await act(async () => { lpSwitch?.click(); });
    await flush();
    expect(preferencesApi.updateCoding).toHaveBeenCalledWith({ homeLivePanelsVisible: false });
    expect(lpSwitch?.getAttribute('aria-checked')).toBe('false');
  });
});
