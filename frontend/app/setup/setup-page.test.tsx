// @vitest-environment jsdom
/**
 * /setup page regression pins:
 *  1. Viewport scroll container pin — `globals.css` disables body scroll
 *     app-wide (`html, body { overflow: hidden; height: 100% }`), so `/setup`
 *     MUST use a viewport-pinned flex shell (`fixed inset-0 ... overflow-hidden`)
 *     with an independent scrollable `<main>` (`flex-1 min-h-0 overflow-y-auto`),
 *     never a bare `min-h-screen` root that clips content below the fold.
 *  2. First-admin one-time Setup Code claim flow — when a freshly unpacked
 *     self-hosted instance has `bootstrap.hasAdmin === false`, a signed-in
 *     non-admin sees the Setup Code claim card, submits `claimFirstAdmin`, and
 *     transitions straight into `<SetupWizard />` without logging out.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { InstanceSetup } from '@/lib/api/digby';

const mockPush = vi.hoisted(() => vi.fn());
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));
const mockGetCurrentUser = vi.hoisted(() => vi.fn());
const mockClaimFirstAdmin = vi.hoisted(() => vi.fn());
const mockSetupGet = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: any) => createElement('a', { href, ...props }, children),
}));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('@/lib/auth', () => ({
  authApi: {
    getCurrentUser: mockGetCurrentUser,
    claimFirstAdmin: mockClaimFirstAdmin,
  },
}));
vi.mock('@/lib/api/digby', () => ({
  instanceSetupApi: { get: mockSetupGet },
}));
vi.mock('@/app/digby/components/SetupWizard', () => ({
  default: () => createElement('div', { 'data-testid': 'mock-setup-wizard' }, 'Wizard Loaded'),
}));

import SetupPage from './page';

const SETUP_PAGE_SRC = readFileSync(path.resolve(__dirname, './page.tsx'), 'utf8');

const UNCLAIMED_SETUP: InstanceSetup = {
  instance: {
    kind: 'selfhost',
    selfHosted: true,
    publicUrl: 'http://localhost:8080',
    cookieSecure: false,
    nodeEnv: 'production',
  },
  summary: { ready: 2, total: 10, missingRequired: ['lead_seat'] },
  features: [],
  bootstrap: { hasAdmin: false, canClaimWithCode: true, mode: 'off', lite: false },
  viewer: { admin: false },
};

const CLAIMED_ADMIN_SETUP: InstanceSetup = {
  ...UNCLAIMED_SETUP,
  bootstrap: { hasAdmin: true, canClaimWithCode: false, mode: 'off', lite: false },
  viewer: { admin: true },
};

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
  });
}

describe('/setup page layout & first-admin claim flow', () => {
  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('pins an independent viewport scroll container so /setup always scrolls under global body overflow-hidden', () => {
    expect(SETUP_PAGE_SRC).toContain('fixed inset-0 flex flex-col');
    expect(SETUP_PAGE_SRC).toContain('flex-1 min-h-0 overflow-y-auto');
    expect(SETUP_PAGE_SRC).not.toContain('className="min-h-screen');
  });

  it('shows the Setup Code claim card when 0 admins exist and unlocks SetupWizard immediately on claim', async () => {
    mockGetCurrentUser.mockResolvedValue({ id: 'u1', email: 'owner@example.com', role: 'USER' });
    mockSetupGet
      .mockResolvedValueOnce(UNCLAIMED_SETUP)
      .mockResolvedValueOnce(CLAIMED_ADMIN_SETUP);
    mockClaimFirstAdmin.mockResolvedValue({
      user: { id: 'u1', email: 'owner@example.com', role: 'ADMIN' },
      accessToken: 'fresh-admin-jwt',
    });

    await act(async () => {
      root.render(createElement(SetupPage));
    });
    await flush();

    expect(host.querySelector('[data-testid="setup-page-scroller"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="setup-claim-admin-card"]')).toBeTruthy();
    expect(host.textContent).toContain('docker logs digby-backend | grep "Setup code"');

    const input = host.querySelector('[data-testid="setup-claim-code-input"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(input, 'DIGBY-AAAA-BBBB-CCCC-DDDD-EEEE-FFFF');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const form = input.closest('form')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(mockClaimFirstAdmin).toHaveBeenCalledWith('DIGBY-AAAA-BBBB-CCCC-DDDD-EEEE-FFFF');
    expect(host.querySelector('[data-testid="mock-setup-wizard"]')).toBeTruthy();
  });
});
