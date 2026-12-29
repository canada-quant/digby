// @vitest-environment jsdom
/**
 * PWAInstallPrompt — auth/public-preview route suppression and app-route rendering tests.
 *
 * Ensures the floating bottom install banner does not overlap cards on auth
 * pages (/login, /signup, /forgot-password, /reset-password) or public `/try`
 * starter-routine preview pages while still working cleanly on / and /digby
 * (including after navigating from suppressed routes).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act } from 'react';

const currentPath = vi.hoisted(() => ({ value: '/digby' as string | null }));
vi.mock('next/navigation', () => ({
  usePathname: () => currentPath.value,
}));

import { BrandingProvider } from '@/app/branding/BrandingProvider';
import { DEFAULT_BRANDING } from '@/lib/branding';
import { PWAInstallPrompt, pwaInstallPromptBottomOffset, shouldSuppressPwaInstallPrompt } from './PWAInstallPrompt';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function renderPrompt() {
  return createElement(
    BrandingProvider,
    { value: DEFAULT_BRANDING, runtimePack: false, children: createElement(PWAInstallPrompt) },
  );
}

async function mountPrompt() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(renderPrompt());
  });
}

async function fireBeforeInstallPrompt() {
  const ev = new Event('beforeinstallprompt', { cancelable: true }) as Event & {
    prompt: () => Promise<void>;
    userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
  };
  ev.prompt = vi.fn(async () => {});
  ev.userChoice = Promise.resolve({ outcome: 'accepted' });
  await act(async () => {
    window.dispatchEvent(ev);
  });
  return ev;
}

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
  currentPath.value = '/digby';
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn(() => ({
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  host?.remove();
  document.body.innerHTML = '';
});

describe('shouldSuppressPwaInstallPrompt', () => {
  it.each([
    '/login',
    '/login/',
    '/LOGIN',
    '/signup',
    '/signup/invite',
    '/forgot-password',
    '/reset-password',
    '/reset-password/abc123',
    '/try',
    '/try/',
    '/TRY',
    '/try/morning-brief',
    '/try/inbox-triage/preview',
    '/features',
    '/private-ai',
    '/benchmarks',
    '/canadian-ai-models',
    '/learn/what-is-sovereign-ai',
    '/privacy',
    '/help/self-host',
    '/',
    '/admin',
    '/admin/models',
  ])('returns true on suppressed auth, preview, home, admin, and marketing route %s', (route) => {
    expect(shouldSuppressPwaInstallPrompt(route)).toBe(true);
  });

  it.each([
    '/digby',
    '/digby/account',
    '/files',
    '/management',
    '/account',
    '/notes',
    '/projects/abc123',
    null,
    undefined,
  ])('returns false on app route %s', (route) => {
    expect(shouldSuppressPwaInstallPrompt(route)).toBe(false);
  });
});

describe('PWAInstallPrompt rendering', () => {
  it.each(['/login', '/signup', '/forgot-password', '/reset-password', '/try', '/try/morning-brief', '/private-ai', '/benchmarks'])(
    'suppresses the floating install banner on %s even when beforeinstallprompt fires',
    async (route) => {
      currentPath.value = route;
      await mountPrompt();
      await fireBeforeInstallPrompt();
      expect(host.querySelector('[role="dialog"]')).toBeNull();
    },
  );

  it('shows the install banner on /digby when beforeinstallprompt fires', async () => {
    currentPath.value = '/digby';
    await mountPrompt();
    await fireBeforeInstallPrompt();
    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain(`Install ${DEFAULT_BRANDING.name} for the best experience`);
  });

  it('retains a deferred prompt captured on /login and shows the banner after navigating to /digby', async () => {
    currentPath.value = '/login';
    await mountPrompt();
    await fireBeforeInstallPrompt();
    expect(host.querySelector('[role="dialog"]')).toBeNull();

    currentPath.value = '/digby';
    await act(async () => {
      root.render(renderPrompt());
    });
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('retains a deferred prompt captured on /try/morning-brief and shows the banner after navigating to /digby', async () => {
    currentPath.value = '/try/morning-brief';
    await mountPrompt();
    await fireBeforeInstallPrompt();
    expect(host.querySelector('[role="dialog"]')).toBeNull();

    currentPath.value = '/digby';
    await act(async () => {
      root.render(renderPrompt());
    });
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('suppresses the floating install banner while inside an active chat (?chat=...) or admin/supervisor console', () => {
    expect(shouldSuppressPwaInstallPrompt('/digby', '?chat=abc123')).toBe(true);
    expect(shouldSuppressPwaInstallPrompt('/digby', '?chatId=abc123')).toBe(true);
    expect(shouldSuppressPwaInstallPrompt('/', '?chatId=abc123')).toBe(true);
    expect(shouldSuppressPwaInstallPrompt('/admin', '')).toBe(true);
    expect(shouldSuppressPwaInstallPrompt('/admin', '?tab=supervisor')).toBe(true);
    expect(shouldSuppressPwaInstallPrompt('/management', '?tab=supervisor')).toBe(true);
    expect(shouldSuppressPwaInstallPrompt('/digby', '')).toBe(false);
  });

  it('uses composer-clearing offset on nested chat routes and bottom-edge docking on Home/Account', () => {
    expect(pwaInstallPromptBottomOffset('/digby/chat-123')).toContain('7.25rem');
    expect(pwaInstallPromptBottomOffset('/crossmodel/chat-123')).toContain('7.25rem');
    expect(pwaInstallPromptBottomOffset('/digby')).toContain('1rem');
    expect(pwaInstallPromptBottomOffset('/')).toContain('1rem');
    expect(pwaInstallPromptBottomOffset('/account')).toContain('1rem');
  });

  it('docks bottom-right on desktop and hides immediately on /digby when an active SPA chat surface mounts', async () => {
    currentPath.value = '/digby';
    delete document.documentElement.dataset.activeChat;
    await mountPrompt();
    await fireBeforeInstallPrompt();
    const dialog = host.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.className).toContain('sm:left-auto');
    expect(dialog?.className).toContain('sm:right-4');

    await act(async () => {
      document.documentElement.dataset.activeChat = 'true';
      window.dispatchEvent(new Event('digby:active-chat-change'));
    });
    expect(host.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => {
      delete document.documentElement.dataset.activeChat;
      window.dispatchEvent(new Event('digby:active-chat-change'));
    });
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  });
});
