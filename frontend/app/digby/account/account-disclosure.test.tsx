// @vitest-environment jsdom
/**
 * Account Tabs Progressive Disclosure (Phase 2B / G11) — pure + DOM tests.
 *
 * Verifies:
 *  - Primary everyday tabs (Profile, Appearance, Memory, Integrations,
 *    Approvals, Phone) render immediately by default.
 *  - Secondary / power-user tabs (Import & data, Prompts, Skills, Saved logins,
 *    Coding, API & CLI, Kids, Feedback) stay collapsed behind "More settings"
 *    until expanded.
 *  - Direct navigation via `?tab=<secondary>` (e.g. `?tab=coding`, `?tab=developer`)
 *    auto-expands "More settings" and renders the deep-linked tab cleanly.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';

const mockGetCurrentUser = vi.hoisted(() => vi.fn(async () => ({
  id: 'u1',
  email: 'alex@example.com',
  role: 'USER',
  isChild: false,
})));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  useServerInsertedHTML: vi.fn(),
}));
vi.mock('@/lib/auth', () => ({
  authApi: { getCurrentUser: mockGetCurrentUser },
}));
vi.mock('@/lib/api/telephony', () => ({
  telephonyApi: { me: vi.fn(async () => ({ state: 'ready' })) },
}));

// Lightweight tab panel stand-ins so mounting AccountPage tests navigation & disclosure cleanly.
vi.mock('./ProfileTab', () => ({ ProfileTab: () => createElement('div', { 'data-testid': 'tab-panel-profile' }, 'profile-panel') }));
vi.mock('./UsageTab', () => ({ UsageTab: () => createElement('div', { 'data-testid': 'tab-panel-usage' }, 'usage-panel') }));
vi.mock('./ImportChatsSection', () => ({ ImportChatsSection: () => createElement('div', { 'data-testid': 'tab-panel-import' }, 'import-panel') }));
vi.mock('./MemoryTab', () => ({ MemoryTab: () => createElement('div', { 'data-testid': 'tab-panel-memory' }, 'memory-panel') }));
vi.mock('./SkillsTab', () => ({ SkillsTab: () => createElement('div', { 'data-testid': 'tab-panel-skills' }, 'skills-panel') }));
vi.mock('./ApprovalsTab', () => ({ ApprovalsTab: () => createElement('div', { 'data-testid': 'tab-panel-approvals' }, 'approvals-panel') }));
vi.mock('./PhoneTab', () => ({ PhoneTab: () => createElement('div', { 'data-testid': 'tab-panel-phone' }, 'phone-panel') }));
vi.mock('./SavedLoginsTab', () => ({ SavedLoginsTab: () => createElement('div', { 'data-testid': 'tab-panel-logins' }, 'logins-panel') }));
vi.mock('./PromptsTab', () => ({ PromptsTab: () => createElement('div', { 'data-testid': 'tab-panel-prompts' }, 'prompts-panel') }));
vi.mock('./RoutinesSection', () => ({ RoutinesSection: () => createElement('div', { 'data-testid': 'tab-panel-routines' }, 'routines-panel') }));
vi.mock('./CodingTab', () => ({ CodingTab: () => createElement('div', { 'data-testid': 'tab-panel-coding' }, 'coding-panel') }));
vi.mock('./AgentTokensTab', () => ({ AgentTokensTab: () => createElement('div', { 'data-testid': 'tab-panel-developer' }, 'developer-panel') }));
vi.mock('./FeedbackTab', () => ({ FeedbackTab: () => createElement('div', { 'data-testid': 'tab-panel-feedback' }, 'feedback-panel') }));
vi.mock('./IntegrationsTab', () => ({ IntegrationsTab: () => createElement('div', { 'data-testid': 'tab-panel-integrations' }, 'integrations-panel') }));
vi.mock('./KidsTab', () => ({ KidsTab: () => createElement('div', { 'data-testid': 'tab-panel-kids' }, 'kids-panel') }));
vi.mock('./LanguageSection', () => ({ LanguageSection: () => createElement('div', null, 'lang') }));
vi.mock('./FollowUpSuggestionsSection', () => ({ FollowUpSuggestionsSection: () => createElement('div', null, 'followups') }));
vi.mock('./A11yTargetsSection', () => ({ A11yTargetsSection: () => createElement('div', null, 'a11y-targets') }));
vi.mock('./HomePanelsSection', () => ({ HomePanelsSection: () => createElement('div', null, 'home-panels-visibility') }));

import AccountPage from './page';
import {
  PRIMARY_ACCOUNT_TABS,
  SECONDARY_ACCOUNT_TABS,
  countSecondaryAccountTabs,
  filterAccountTabsForDisclosure,
  isPrimaryAccountTab,
  isSecondaryAccountTab,
  type AccountTabId,
} from './account-tabs';

// jsdom lacks ResizeObserver used by ScrollableTabBar / SettingsMobileSubNav.
class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let host: HTMLDivElement;
let root: Root;

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function mountAt(url: string, locale?: 'fr-CA') {
  window.history.replaceState({}, '', url);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  const el = createElement(AccountPage);
  await act(async () => {
    root.render(
      locale
        ? createElement(LocaleProvider, { locale, messages: localeMessages(locale) }, el)
        : el,
    );
  });
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as any).ResizeObserver = FakeResizeObserver;
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(async () => {
  if (root) {
    await act(async () => { root.unmount(); });
  }
  host?.remove();
});

describe('account-tabs pure classification helpers', () => {
  const ALL: AccountTabId[] = [
    'profile', 'appearance', 'usage', 'import', 'memory', 'prompts', 'routines', 'skills',
    'integrations', 'logins', 'approvals', 'phone', 'coding', 'developer', 'kids', 'feedback',
  ];

  it('partitions all 16 tabs cleanly into primary vs secondary with zero overlap', () => {
    expect(PRIMARY_ACCOUNT_TABS.size + SECONDARY_ACCOUNT_TABS.size).toBe(16);
    for (const id of ALL) {
      expect(isPrimaryAccountTab(id) !== isSecondaryAccountTab(id)).toBe(true);
    }
    expect(countSecondaryAccountTabs(ALL.map((id) => ({ id })))).toBe(8);
  });

  it('returns only primary tabs when collapsed on a primary tab, and all 16 when expanded', () => {
    const items = ALL.map((id) => ({ id }));
    expect(filterAccountTabsForDisclosure(items, false, 'profile').map((x) => x.id)).toEqual([
      'profile', 'appearance', 'usage', 'memory', 'routines', 'integrations', 'approvals', 'phone',
    ]);
    expect(filterAccountTabsForDisclosure(items, true, 'profile').map((x) => x.id)).toEqual(ALL);
  });
});

describe('AccountPage progressive disclosure DOM behavior', () => {
  it('shows primary everyday tabs by default and collapses secondary tabs behind More settings', async () => {
    await mountAt('/account');

    // Primary everyday tabs visible in sidebar
    for (const id of ['profile', 'appearance', 'usage', 'memory', 'routines', 'integrations', 'approvals', 'phone']) {
      expect(host.querySelector(`[data-settings-nav="${id}"]`), `expected primary tab ${id}`).not.toBeNull();
    }
    // Secondary/power-user tabs hidden until expanded
    for (const id of ['coding', 'developer', 'kids', 'feedback', 'prompts', 'skills', 'logins', 'import']) {
      expect(host.querySelector(`[data-settings-nav="${id}"]`), `expected secondary tab ${id} hidden`).toBeNull();
    }

    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="account-more-settings-toggle"]');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(toggle?.textContent).toContain('More settings');

    // Click to expand -> all secondary tabs become visible
    await act(async () => { toggle?.click(); });
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(toggle?.textContent).toContain('Fewer settings');
    for (const id of ['coding', 'developer', 'kids', 'feedback', 'prompts', 'skills', 'logins', 'import']) {
      expect(host.querySelector(`[data-settings-nav="${id}"]`), `expected secondary tab ${id} visible`).not.toBeNull();
    }

    // Click again to collapse back to everyday primary tabs
    await act(async () => { toggle?.click(); });
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(host.querySelector('[data-settings-nav="coding"]')).toBeNull();
  });

  it('auto-expands More settings on direct ?tab=coding and ?tab=developer deep links', async () => {
    await mountAt('/account?tab=coding');

    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="account-more-settings-toggle"]');
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(host.querySelector('[data-settings-nav="coding"]')?.getAttribute('aria-current')).toBe('page');
    expect(host.querySelector('[data-testid="tab-panel-coding"]')).not.toBeNull();

    await act(async () => { root.unmount(); });
    host.remove();

    await mountAt('/account?tab=developer');
    expect(host.querySelector('[data-settings-nav="developer"]')?.getAttribute('aria-current')).toBe('page');
    expect(host.querySelector('[data-testid="tab-panel-developer"]')).not.toBeNull();
  });

  it('renders localized fr-CA More settings disclosure copy', async () => {
    await mountAt('/account', 'fr-CA');
    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="account-more-settings-toggle"]');
    expect(toggle?.textContent).toContain('Plus de paramètres');
  });
});
