/**
 * Settings & Admin reorganization pins:
 *  1. Sidebar account menu removes "Import chats" and routes admins to the
 *     dedicated /admin console (which includes Management) while non-admin
 *     adults keep /management.
 *  2. Personal Settings (/account) organizes tabs into 5 clean groups with
 *     sub-navigation, hosts Import & data, removes AdminTab from personal
 *     settings, and redirects legacy ?tab=admin deep links to /admin.
 *  3. Dedicated Admin Console (/admin) unifies Management + Admin sections
 *     into 5 clean groups with desktop sidebar + mobile 2-tier nav.
 *  4. Pure settings-nav helpers (findGroupForItem, groupBadgeTotal).
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { findGroupForItem, groupBadgeTotal, type SettingsNavGroup } from '@/components/ui/settings-nav';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const DIGBY_PAGE = read('../page.tsx');
const ACCOUNT_PAGE = read('./page.tsx');
const ADMIN_PAGE = read('../admin/page.tsx');
const ADMIN_TAB = read('./AdminTab.tsx');

const DummyIcon = () => null;

describe('settings-nav pure helpers', () => {
  const groups: SettingsNavGroup<'g1' | 'g2', 'a' | 'b' | 'c'>[] = [
    {
      id: 'g1',
      label: 'Group 1',
      icon: DummyIcon,
      items: [
        { id: 'a', label: 'A', icon: DummyIcon, badge: 2 },
        { id: 'b', label: 'B', icon: DummyIcon },
      ],
    },
    {
      id: 'g2',
      label: 'Group 2',
      icon: DummyIcon,
      items: [{ id: 'c', label: 'C', icon: DummyIcon, badge: 0 }],
    },
  ];

  it('findGroupForItem locates the owning group and falls back to the first group', () => {
    expect(findGroupForItem(groups, 'b')?.id).toBe('g1');
    expect(findGroupForItem(groups, 'c')?.id).toBe('g2');
    expect(findGroupForItem(groups, 'unknown' as 'a')?.id).toBe('g1');
  });

  it('groupBadgeTotal sums positive badges and returns undefined when zero', () => {
    expect(groupBadgeTotal(groups[0])).toBe(2);
    expect(groupBadgeTotal(groups[1])).toBeUndefined();
  });
});

describe('Sidebar account menu consolidation', () => {
  it('removes Import chats from the rail footer menu and routes admins to /admin', () => {
    expect(DIGBY_PAGE).not.toContain("tNav('importChats')");
    expect(DIGBY_PAGE).toContain("onClick={() => router.push('/admin')}");
    expect(DIGBY_PAGE).toContain("tNav('admin')");
    expect(DIGBY_PAGE).toContain("onClick={() => router.push('/management')}");
  });
});

describe('Personal Settings (/account) grouped organization', () => {
  it('organizes user settings into 5 groups with desktop sidebar + mobile sub-nav', () => {
    for (const groupKey of ['groupGeneral', 'groupAssistant', 'groupConnections', 'groupDeveloper', 'groupMore']) {
      expect(ACCOUNT_PAGE).toContain(groupKey);
    }
    expect(ACCOUNT_PAGE).toContain('<SettingsSidebarNav');
    expect(ACCOUNT_PAGE).toContain('<SettingsMobileSubNav');
    expect(ACCOUNT_PAGE).toContain('<ImportChatsSection />');
  });

  it('moves AdminTab out of personal Settings and redirects legacy ?tab=admin to /admin', () => {
    expect(ACCOUNT_PAGE).not.toContain("import { AdminTab } from './AdminTab'");
    expect(ACCOUNT_PAGE).not.toContain('<AdminTab');
    expect(ACCOUNT_PAGE).toContain("params.get('tab') === 'admin'");
    expect(ACCOUNT_PAGE).toContain('routerRef.current.replace(`/admin${qs}`)');
    expect(ACCOUNT_PAGE).toContain('data-testid="settings-open-admin"');
  });
});

describe('Dedicated Admin Console (/admin)', () => {
  it('contains all 5 groups covering both Management and Admin settings', () => {
    for (const label of [
      "label: 'Management'",
      "label: 'Overview & Analytics'",
      "label: 'Users & Orgs'",
      "label: 'Models & Infra'",
      "label: 'System & Branding'",
    ]) {
      expect(ADMIN_PAGE).toContain(label);
    }
    expect(ADMIN_PAGE).toContain('<SettingsSidebarNav');
    expect(ADMIN_PAGE).toContain('<SettingsMobileSubNav');
    expect(ADMIN_PAGE).toContain('<InboxTab />');
    expect(ADMIN_PAGE).toContain('<DashboardTab');
    expect(ADMIN_PAGE).toContain('<FrameworkTab />');
    expect(ADMIN_PAGE).toContain('<SupervisorChatTab');
    expect(ADMIN_PAGE).toContain('<SchedulesTab />');
    expect(ADMIN_PAGE).toContain('<LogsTab />');
    expect(ADMIN_PAGE).toContain('<AdminTab');
    expect(ADMIN_PAGE).toContain('hideChrome');
    expect(ADMIN_TAB).toContain('controlledSection');
  });

  it('keeps Supervisor Chat height-constrained for auto-scroll', () => {
    expect(ADMIN_PAGE).toContain("isSupervisor ? 'overflow-hidden' : 'overflow-y-auto'");
    expect(ADMIN_PAGE).toContain("isSupervisor\n                ? 'h-full py-4'");
  });
});
