// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act } from 'react';

const mockPrefsGet = vi.hoisted(() => vi.fn());
vi.mock('@/lib/api/digby', () => ({
  preferencesApi: { get: mockPrefsGet },
}));

import A11yTargetsBoot from './A11yTargetsBoot';
import { LARGE_TARGETS_CLASS } from '@/lib/a11y/large-targets';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let storageMap = new Map<string, string>();

beforeEach(() => {
  vi.clearAllMocks();
  storageMap = new Map<string, string>();
  const storageStub: Storage = {
    get length() { return storageMap.size; },
    clear: () => { storageMap.clear(); },
    getItem: (key: string) => storageMap.get(key) ?? null,
    key: (index: number) => [...storageMap.keys()][index] ?? null,
    removeItem: (key: string) => { storageMap.delete(key); },
    setItem: (key: string, value: string) => { storageMap.set(key, String(value)); },
  };
  Object.defineProperty(window, 'localStorage', { writable: true, configurable: true, value: storageStub });
  Object.defineProperty(globalThis, 'localStorage', { writable: true, configurable: true, value: storageStub });
  document.documentElement.classList.remove(LARGE_TARGETS_CLASS);
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  host?.remove();
  document.documentElement.classList.remove(LARGE_TARGETS_CLASS);
});

describe('A11yTargetsBoot guest 401 guard', () => {
  it('skips preferencesApi.get() when signed out (no accessToken)', async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root.render(createElement(A11yTargetsBoot));
    });
    expect(mockPrefsGet).not.toHaveBeenCalled();
  });

  it('fetches preferences and applies dg-a11y-lg when signed in', async () => {
    storageMap.set('accessToken', 'placeholder-session-token');
    mockPrefsGet.mockResolvedValue({ a11yLargeTargetsEnabled: true });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => {
      root.render(createElement(A11yTargetsBoot));
      await Promise.resolve();
    });
    expect(mockPrefsGet).toHaveBeenCalledTimes(1);
    expect(document.documentElement.classList.contains(LARGE_TARGETS_CLASS)).toBe(true);
  });
});
