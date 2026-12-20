/**
 * Public-launch UI hygiene & progressive disclosure pins:
 *  - Dedicated Admin Console (/admin) defaults to 9 everyday primary tabs
 *    across all 5 groups and collapses 14 enterprise/optional tabs behind
 *    "More admin tools", auto-expanding on any secondary ?tab=... deep link.
 *  - Admin → System settings collapses advanced developer/internal panels
 *    behind a closed-by-default disclosure while keeping Web Search,
 *    Supervisors, and Deep Research Daily Limit immediately scannable.
 *  - Chat sidebar passes hideWhenEmpty to ConnectedInstancesSection so fresh
 *    self-hosted installs do not display empty Edge pairing noise.
 *  - Personal Settings hides Phone when telephony is off or air-gapped, and
 *    Integrations hides the hosted-only WhatsApp placeholder on self-host.
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { SettingsNavGroup } from '@/components/ui/settings-nav';
import {
  PRIMARY_ADMIN_TABS,
  SECONDARY_ADMIN_TABS,
  countSecondaryAdminTabs,
  filterAdminGroupsForDisclosure,
  isPrimaryAdminTab,
  isSecondaryAdminTab,
  type AdminConsoleTabId,
} from './admin-tabs';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const DummyIcon = () => null;

const SAMPLE_GROUPS: SettingsNavGroup<string, AdminConsoleTabId>[] = [
  {
    id: 'management',
    label: 'Management',
    icon: DummyIcon,
    items: [
      { id: 'inbox', label: 'Inbox', icon: DummyIcon },
      { id: 'dashboard', label: 'Dashboard', icon: DummyIcon },
      { id: 'framework', label: 'Framework', icon: DummyIcon },
      { id: 'supervisor', label: 'Supervisor Chat', icon: DummyIcon },
      { id: 'schedules', label: 'Schedules', icon: DummyIcon },
      { id: 'logs', label: 'Logs', icon: DummyIcon },
    ],
  },
  {
    id: 'analytics',
    label: 'Overview & Analytics',
    icon: DummyIcon,
    items: [
      { id: 'overview', label: 'Overview', icon: DummyIcon },
      { id: 'costs', label: 'API Costs', icon: DummyIcon },
      { id: 'traffic', label: 'Users & traffic', icon: DummyIcon },
      { id: 'jobs', label: 'Jobs & health', icon: DummyIcon },
    ],
  },
  {
    id: 'people',
    label: 'Users & Orgs',
    icon: DummyIcon,
    items: [
      { id: 'users', label: 'Users', icon: DummyIcon },
      { id: 'workspaces', label: 'Workspaces', icon: DummyIcon },
      { id: 'feedback', label: 'Held tickets', icon: DummyIcon },
      { id: 'licence', label: 'Licence', icon: DummyIcon },
      { id: 'phone', label: 'Phone', icon: DummyIcon },
    ],
  },
  {
    id: 'infra',
    label: 'Models & Infra',
    icon: DummyIcon,
    items: [
      { id: 'endpoints', label: 'Models & endpoints', icon: DummyIcon },
      { id: 'instances', label: 'Instances', icon: DummyIcon },
      { id: 'cloud', label: 'Cloud link', icon: DummyIcon },
      { id: 'work-sources', label: 'Work sources', icon: DummyIcon },
    ],
  },
  {
    id: 'system',
    label: 'System & Branding',
    icon: DummyIcon,
    items: [
      { id: 'setup', label: 'Setup', icon: DummyIcon },
      { id: 'branding', label: 'Branding packs', icon: DummyIcon },
      { id: 'org-branding', label: 'White-label', icon: DummyIcon },
      { id: 'settings', label: 'System settings', icon: DummyIcon },
    ],
  },
];

describe('Admin Console progressive disclosure (admin-tabs.ts)', () => {
  it('partitions all 23 admin tabs cleanly into 9 primary and 14 secondary tabs', () => {
    expect(PRIMARY_ADMIN_TABS.size).toBe(9);
    expect(SECONDARY_ADMIN_TABS.size).toBe(14);
    for (const tab of PRIMARY_ADMIN_TABS) {
      expect(isPrimaryAdminTab(tab)).toBe(true);
      expect(isSecondaryAdminTab(tab)).toBe(false);
      expect(SECONDARY_ADMIN_TABS.has(tab)).toBe(false);
    }
    expect(countSecondaryAdminTabs(SAMPLE_GROUPS)).toBe(14);
  });

  it('keeps all 5 groups visible with 9 essential tabs when collapsed, and preserves an active secondary tab', () => {
    const collapsed = filterAdminGroupsForDisclosure(SAMPLE_GROUPS, false, 'overview');
    expect(collapsed.map((g) => g.id)).toEqual(['management', 'analytics', 'people', 'infra', 'system']);
    expect(collapsed.flatMap((g) => g.items.map((i) => i.id))).toEqual([
      'inbox', 'dashboard', 'schedules', 'overview', 'jobs', 'users', 'endpoints', 'setup', 'settings',
    ]);

    const collapsedOnLicence = filterAdminGroupsForDisclosure(SAMPLE_GROUPS, false, 'licence');
    expect(collapsedOnLicence.flatMap((g) => g.items.map((i) => i.id))).toContain('licence');

    const expanded = filterAdminGroupsForDisclosure(SAMPLE_GROUPS, true, 'overview');
    expect(expanded.flatMap((g) => g.items)).toHaveLength(23);
  });
});

describe('Self-hosted UI clutter cleanup pins', () => {
  it('Admin Console mounts progressive disclosure toggle and Setup Wizard header shortcut', () => {
    const src = read('./page.tsx');
    expect(src).toContain('data-testid="admin-more-tools-toggle"');
    expect(src).toContain('data-testid="admin-open-setup-wizard"');
    expect(src).toContain("router.push('/setup')");
  });

  it('Admin → System settings collapses advanced developer panels by default', () => {
    const src = read('../account/AdminTab.tsx');
    expect(src).toContain('data-testid="admin-advanced-settings"');
  });

  it('Main chat sidebar hides ConnectedInstancesSection when empty', () => {
    const pageSrc = read('../page.tsx');
    const secSrc = read('../components/ConnectedInstancesSection.tsx');
    expect(pageSrc).toContain('<ConnectedInstancesSection hideWhenEmpty />');
    expect(secSrc).toContain('hideWhenEmpty = false');
  });

  it('Account hides Phone when telephony is off/airgap and Integrations hides hosted-only WhatsApp on self-host', () => {
    const accountSrc = read('../account/page.tsx');
    const integSrc = read('../account/IntegrationsTab.tsx');
    expect(accountSrc).toContain("m.state === 'airgap' || m.state === 'off'");
    expect(integSrc).toContain('{!setup?.instance.selfHosted && (');
  });
});
