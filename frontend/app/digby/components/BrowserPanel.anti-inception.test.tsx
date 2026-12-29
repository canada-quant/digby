// @vitest-environment jsdom
/**
 * BrowserPanel — anti-inception live mirror guard during computer_task.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';

const api = vi.hoisted(() => ({
  sessionStatus: vi.fn(),
  sessionOpen: vi.fn(),
  sessionNavigate: vi.fn(),
  sessionInput: vi.fn(),
  sessionFrame: vi.fn(),
  streamSession: vi.fn(),
  sessionReset: vi.fn(),
  desktopSidebarStatus: vi.fn(),
  setRoutingPreference: vi.fn(),
}));

const imsgApi = vi.hoisted(() => ({
  getStatus: vi.fn(),
}));

vi.mock('@/lib/api/browser-agent', async (orig) => {
  const real = await orig<typeof import('@/lib/api/browser-agent')>();
  return { ...real, browserAgentApi: { ...real.browserAgentApi, ...api } };
});

vi.mock('@/lib/api/digby', async (orig) => {
  const real = await orig<typeof import('@/lib/api/digby')>();
  return { ...real, imessageApi: { ...real.imessageApi, ...imsgApi } };
});

vi.mock('./TeachByDemoModal', () => ({ default: () => null }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: any) => createElement('a', { href, ...rest }, children),
}));

import { BrowserActivityView } from './BrowserPanel';
import { EMPTY_BROWSER_ACTIVITY } from '@/lib/browser-activity';

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function click(el: Element | null | undefined) {
  if (!el) throw new Error('element not found');
  await act(async () => {
    (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  delete (window as any).__digbyDesktop;
  delete (window as any).webkit;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  api.sessionStatus.mockResolvedValue({ enabled: true, available: true, profileScope: 'user', url: null, tabs: [] });
  api.desktopSidebarStatus.mockResolvedValue({ connected: false, presence: null, clients: [], preference: { mode: 'auto' } });
  api.setRoutingPreference.mockImplementation(async (pref: any) => ({ preference: pref }));
  imsgApi.getStatus.mockResolvedValue({ connected: false, online: false });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe('BrowserPanel — anti-inception live mirror guard during computer_task', () => {
  const computerActivity = {
    ...EMPTY_BROWSER_ACTIVITY,
    currentDriver: 'computer',
    currentApp: 'Digby',
    currentUrl: 'https://stale.example.test/login',
    screenshot: { src: 'data:image/jpeg;base64,/9j/', ts: Date.now() },
    entries: [{ step: 1, action: 'screenshot', ok: true, driver: 'computer', hasScreenshot: true, ts: Date.now() }],
  };

  it('pauses live full-screen preview while capturing Digby, allows opt-in reveal, and shows final capture once done', async () => {
    await act(async () => {
      root.render(createElement(BrowserActivityView, { activity: computerActivity, live: true }));
    });
    await flush();

    const urlInput = host.querySelector('input[type="text"]') as HTMLInputElement | null;
    expect(urlInput?.value).toBe('');
    expect(host.querySelector('[data-computer-mirror-guard="paused"]')).toBeTruthy();
    expect(host.querySelector('img[alt*="Screenshot of your Mac"]')).toBeNull();

    await click(host.querySelector('[data-computer-mirror-show="true"]'));
    expect(host.querySelector('[data-computer-mirror-guard="paused"]')).toBeNull();
    expect(host.querySelector('img[alt*="Screenshot of your Mac"]')).toBeTruthy();

    await act(async () => {
      root.render(createElement(BrowserActivityView, { activity: computerActivity, live: false }));
    });
    await flush();
    expect(host.querySelector('[data-computer-mirror-guard="paused"]')).toBeNull();
    expect(host.querySelector('img[alt*="Screenshot of your Mac"]')).toBeTruthy();
  });

  it('also pauses live computer_task preview inside macOS Digby.app even when another app is frontmost', async () => {
    (window as any).__digbyDesktop = {
      version: '0.2.11',
      platform: 'mac',
      canSidebarBrowser: true,
      canSidebarTabs: true,
      canSidebarAgent: true,
    };
    (window as any).webkit = { messageHandlers: { digby: { postMessage: () => {} } } };

    await act(async () => {
      root.render(createElement(BrowserActivityView, {
        activity: { ...computerActivity, currentApp: 'Google Chrome' },
        live: true,
      }));
    });
    await flush();

    expect(host.querySelector('[data-computer-mirror-guard="paused"]')).toBeTruthy();
    expect(host.querySelector('img[alt*="Screenshot of your Mac"]')).toBeNull();
  });
});
