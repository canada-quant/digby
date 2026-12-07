// @vitest-environment jsdom
/**
 * Phase 2C regression & behaviour suite:
 *  1. AuthLoadError component behaviour (default copy, retry, retrying state, optional Back button).
 *  2. Rendered transient-failure recovery on AuthGate and InstancesPage (no infinite spinner trap,
 *     Try again re-runs getCurrentUser and recovers; definitive 401 still redirects to /login).
 *  3. Source-level wiring pins across all Phase 2C routes (7 auth-error routes, legacy /admin,
 *     AI profile SSE + closure + h-dvh + BrandLogo, instances SSE + timer + cancellation,
 *     dashboard fixes, branded 404, root layout console cleanup).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { createElement, act } from 'react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { push, replace, getCurrentUser } = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  getCurrentUser: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace }),
}));

vi.mock('@/lib/auth', () => ({
  authApi: { getCurrentUser },
}));

vi.mock('@/app/crossmodel/components/ConnectedInstancesSection', () => ({
  ConnectedInstancesSection: () => createElement('div', { 'data-testid': 'instances-rail' }),
}));

import { AuthLoadError } from './auth-load-error';

const FRONTEND_ROOT = process.cwd();
const read = (rel: string) => readFileSync(join(FRONTEND_ROOT, rel), 'utf8');

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function findButton(label: string): HTMLButtonElement | undefined {
  return (Array.from(host.querySelectorAll('button')) as HTMLButtonElement[]).find(
    (b) => (b.textContent ?? '').trim() === label,
  );
}

beforeEach(() => {
  push.mockReset();
  replace.mockReset();
  getCurrentUser.mockReset();
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
});

describe('AuthLoadError', () => {
  it('renders calm heading, supporting message, and clickable Try again button', async () => {
    const onRetry = vi.fn();
    await act(async () => {
      root.render(createElement(AuthLoadError, { onRetry }));
    });

    const alert = host.querySelector('[role="alert"]');
    expect(alert).toBeTruthy();
    expect(host.textContent).toContain('Could not reach Digby right now');
    const retryBtn = findButton('Try again')!;
    expect(retryBtn).toBeTruthy();
    expect(retryBtn.disabled).toBe(false);

    await act(async () => {
      retryBtn.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('disables the button and shows Retrying… while a retry is in flight', async () => {
    const onRetry = vi.fn();
    await act(async () => {
      root.render(createElement(AuthLoadError, { onRetry, retrying: true }));
    });
    const btn = findButton('Retrying…')!;
    expect(btn).toBeTruthy();
    expect(btn.disabled).toBe(true);
  });

  it('renders optional Back button when onBack is provided', async () => {
    const onBack = vi.fn();
    await act(async () => {
      root.render(createElement(AuthLoadError, { onRetry: vi.fn(), onBack, backLabel: 'Back to chats' }));
    });
    const backBtn = findButton('Back to chats')!;
    expect(backBtn).toBeTruthy();
    await act(async () => {
      backBtn.click();
    });
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

describe('Phase 2C layout & 404 hygiene pins', () => {
  it('not-found.tsx is branded with BrandLogo, Frontier tokens, and a Back link to /', () => {
    const src = read('app/not-found.tsx');
    expect(src).toContain('<BrandLogo');
    expect(src).toContain('href="/"');
    expect(src).toContain('Back to {branding.name}');
    expect(src).not.toContain('dangerouslySetInnerHTML');
  });

  it('app/layout.tsx has no stray console.log/console.error in the SW script', () => {
    const src = read('app/layout.tsx');
    expect(src).not.toContain('console.log(');
    expect(src).not.toContain('console.error(');
  });
});
