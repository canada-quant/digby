// @vitest-environment jsdom
/**
 * First-Session Onboarding Flow (Phase 2B / G11) — DOM + i18n + preset tests.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';

const mockGoogleStatus = vi.hoisted(() => vi.fn(async () => ({ connected: false })));
const mockCreateChat = vi.hoisted(() => vi.fn(async () => ({ data: { id: 'chat-helper-1' } })));
const mockMicrosoftStatus = vi.hoisted(() => vi.fn(async () => ({ configured: true, connected: false, features: [] })));
const mockJobsCreate = vi.hoisted(() => vi.fn(async (input: any) => ({ id: `job-${input.name}`, ...input, enabled: true })));
const mockJobsRunNow = vi.hoisted(() => vi.fn(async () => undefined));
const mockCapabilityChange = vi.hoisted(() => vi.fn(async () => ({})));
const mockToast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useServerInsertedHTML: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: mockToast }));
vi.mock('@/lib/api/crossmodel', () => ({
  crossModelApi: { createChat: mockCreateChat },
  googleApi: { getStatus: mockGoogleStatus },
}));
vi.mock('@/lib/api/microsoft', () => ({
  microsoftApi: { getStatus: mockMicrosoftStatus },
  microsoftConnectUrl: (base: string, token: string | null) => `${base}/digby/microsoft/auth${token ? `?token=${token}` : ''}`,
}));
vi.mock('@/lib/api/jobs', () => ({
  jobsApi: { create: mockJobsCreate, runNow: mockJobsRunNow },
}));
vi.mock('@/lib/api/chat-capabilities', () => ({
  chatCapabilitiesApi: { change: mockCapabilityChange },
}));

import {
  ONBOARDING_PRESETS,
  ONBOARDING_STORAGE_PREFIX,
  OnboardingWizard,
  detectBrowserTimezone,
  googleConnectUrl,
  isOnboardingDismissed,
  markOnboardingDismissed,
  type OnboardingWizardProps,
} from './OnboardingWizard';

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mount(props: Partial<OnboardingWizardProps> = {}, locale?: 'fr-CA') {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const baseProps: OnboardingWizardProps = {
    userId: 'user-new-1',
    isChild: false,
    chatCount: 0,
    chatsLoaded: true,
    ...props,
  };
  const el = createElement(OnboardingWizard, baseProps);
  await act(async () => {
    root.render(
      locale
        ? createElement(LocaleProvider, { locale, messages: localeMessages(locale) }, el)
        : el,
    );
  });
  await flush();
}

const $ = <T extends Element = HTMLElement>(sel: string) => host.querySelector(sel) as T | null;

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(k: string) { return store.has(k) ? store.get(k)! : null; },
    key(i: number) { return [...store.keys()][i] ?? null; },
    removeItem(k: string) { store.delete(k); },
    setItem(k: string, v: string) { store.set(k, String(v)); },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const memStorage = createMemoryStorage();
  Object.defineProperty(window, 'localStorage', { value: memStorage, configurable: true, writable: true });
});

afterEach(async () => {
  if (root) {
    await act(async () => { root.unmount(); });
  }
  host?.remove();
});

describe('OnboardingWizard pure helpers', () => {
  it('detects a valid non-empty browser IANA timezone', () => {
    const tz = detectBrowserTimezone();
    expect(typeof tz).toBe('string');
    expect(tz.length).toBeGreaterThan(0);
  });

  it('pins the exact Phase 2B preset cron expressions', () => {
    const morning = ONBOARDING_PRESETS.find((p) => p.id === 'morning_brief');
    const weekly = ONBOARDING_PRESETS.find((p) => p.id === 'weekly_planning');
    const watch = ONBOARDING_PRESETS.find((p) => p.id === 'inbox_watch');
    expect(morning?.cronExpr).toBe('0 8 * * 1-5');
    expect(weekly?.cronExpr).toBe('0 9 * * 1');
    expect(watch?.kind).toBe('inbox_watch');
  });

  it('persists dismissal per user in localStorage', () => {
    expect(isOnboardingDismissed('u1')).toBe(false);
    markOnboardingDismissed('u1', 'dismissed');
    expect(isOnboardingDismissed('u1')).toBe(true);
    expect(isOnboardingDismissed('u2')).toBe(false);
    expect(window.localStorage.getItem(`${ONBOARDING_STORAGE_PREFIX}u1`)).toBe('dismissed');
  });

  it('builds Google connect URL cleanly with or without token', () => {
    expect(googleConnectUrl('/api', 'tok-1')).toBe('/api/crossmodel/google/auth?token=tok-1');
    expect(googleConnectUrl('/api', null)).toBe('/api/crossmodel/google/auth');
  });
});

describe('OnboardingWizard visibility & dismissal', () => {
  it('stays hidden for child accounts, returning users with chats, or already-dismissed users', async () => {
    await mount({ isChild: true });
    expect($('[data-testid="onboarding-wizard"]')).toBeNull();

    await act(async () => { root.unmount(); });
    host.remove();
    await mount({ chatCount: 3 });
    expect($('[data-testid="onboarding-wizard"]')).toBeNull();

    await act(async () => { root.unmount(); });
    host.remove();
    markOnboardingDismissed('user-new-1', 'completed');
    await mount({ chatCount: 0 });
    expect($('[data-testid="onboarding-wizard"]')).toBeNull();
  });

  it('renders Step 1 for a new signed-in user and supports 1-click Skip for now', async () => {
    const onDismiss = vi.fn();
    await mount({ onDismiss });

    expect($('[data-testid="onboarding-wizard"]')).not.toBeNull();
    expect($('[data-testid="onboarding-step-1"]')).not.toBeNull();
    expect($('[data-testid="onboarding-connect-google"]')?.textContent).toContain('Connect Google');
    expect($('[data-testid="onboarding-connect-microsoft"]')?.textContent).toContain('Connect Microsoft 365');
    expect($('[data-testid="onboarding-email-digby"]')?.textContent).toContain('digby@digby.ai');

    await act(async () => {
      $<HTMLButtonElement>('[data-testid="onboarding-skip"]')?.click();
    });

    expect($('[data-testid="onboarding-wizard"]')).toBeNull();
    expect(isOnboardingDismissed('user-new-1')).toBe(true);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});

describe('OnboardingWizard 3-step arming flow', () => {
  it('walks Step 1 -> Step 2 (arms Morning Brief + Inbox Watch + Weekly Check-In) -> Step 3 -> Run first catch', async () => {
    const onOpenChat = vi.fn();
    await mount({ onOpenChat });

    // Advance from Step 1 to Step 2
    await act(async () => {
      $<HTMLButtonElement>('[data-testid="onboarding-next-step1"]')?.click();
    });
    expect($('[data-testid="onboarding-step-2"]')).not.toBeNull();

    // Morning brief starts selected; also select inbox_watch and weekly_planning
    await act(async () => {
      $<HTMLButtonElement>('[data-testid="onboarding-preset-inbox_watch"]')?.click();
      $<HTMLButtonElement>('[data-testid="onboarding-preset-weekly_planning"]')?.click();
    });

    // Arm selected helpers
    await act(async () => {
      $<HTMLButtonElement>('[data-testid="onboarding-arm-button"]')?.click();
    });
    await flush();

    // Verify helper chat + POST /api/crossmodel/jobs calls with browser IANA timezone
    const tz = detectBrowserTimezone();
    expect(mockCreateChat).toHaveBeenCalledTimes(1);
    expect(mockJobsCreate).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'chat-helper-1',
      cronExpr: '0 8 * * 1-5',
      timezone: tz,
      kind: 'recurring',
    }));
    expect(mockJobsCreate).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'chat-helper-1',
      cronExpr: '0 9 * * 1',
      timezone: tz,
      kind: 'recurring',
    }));
    expect(mockCapabilityChange).toHaveBeenCalledWith('chat-helper-1', { kind: 'inbox_watch.enable' });

    // Step 3 shows all 3 armed helpers and offers Run first catch now
    expect($('[data-testid="onboarding-step-3"]')).not.toBeNull();
    expect($('[data-testid="onboarding-armed-list"]')?.textContent).toContain('Weekday 8:00 AM Morning Brief');
    expect($('[data-testid="onboarding-armed-list"]')?.textContent).toContain('Inbox & Calendar Watch');
    expect($('[data-testid="onboarding-armed-list"]')?.textContent).toContain('Weekly Planning Check-In');

    // Run first catch now triggers jobsApi.runNow, persists completion, and opens the helper chat
    await act(async () => {
      $<HTMLButtonElement>('[data-testid="onboarding-run-first-catch"]')?.click();
    });
    await flush();

    expect(mockJobsRunNow).toHaveBeenCalledTimes(1);
    expect(onOpenChat).toHaveBeenCalledWith('chat-helper-1');
    expect(window.localStorage.getItem(`${ONBOARDING_STORAGE_PREFIX}user-new-1`)).toBe('completed');
  });

  it('falls back cleanly to a daily catch job when inbox_watch.enable refuses (no mail connected yet)', async () => {
    mockCapabilityChange.mockRejectedValueOnce(new Error('not_connected'));
    await mount();

    await act(async () => {
      $<HTMLButtonElement>('[data-testid="onboarding-next-step1"]')?.click();
    });
    // Deselect morning_brief, select only inbox_watch
    await act(async () => {
      $<HTMLButtonElement>('[data-testid="onboarding-preset-morning_brief"]')?.click();
      $<HTMLButtonElement>('[data-testid="onboarding-preset-inbox_watch"]')?.click();
    });
    await act(async () => {
      $<HTMLButtonElement>('[data-testid="onboarding-arm-button"]')?.click();
    });
    await flush();

    expect(mockCapabilityChange).toHaveBeenCalledWith('chat-helper-1', { kind: 'inbox_watch.enable' });
    expect(mockJobsCreate).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'chat-helper-1',
      name: 'Inbox & Calendar Watch',
      cronExpr: '0 9 * * 1-5',
    }));
    expect($('[data-testid="onboarding-step-3"]')).not.toBeNull();
  });

  it('renders localized fr-CA copy cleanly', async () => {
    await mount({}, 'fr-CA');
    const text = $('[data-testid="onboarding-wizard"]')?.textContent ?? '';
    expect(text).toContain('Connectez vos outils');
    expect(text).toContain('Passer pour l’instant');
    expect(text).not.toContain('Connect your world');
  });
});
