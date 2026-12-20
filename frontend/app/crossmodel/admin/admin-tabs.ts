/**
 * Admin Console (/admin) tab classification & progressive disclosure.
 *
 * Mirrors account-tabs.ts: keeps the 9 everyday self-hosted operations tabs
 * immediately visible across all 5 groups (Inbox, Dashboard, Schedules,
 * Overview, Jobs & health, Users, Models & endpoints, Setup, System settings)
 * while collapsing the 14 enterprise / advanced / optional tabs behind a
 * "More admin tools" disclosure that auto-expands on any `?tab=...` deep link.
 */

import type { SettingsNavGroup } from '@/components/ui/settings-nav';

export type AdminConsoleTabId =
  | 'inbox'
  | 'dashboard'
  | 'framework'
  | 'supervisor'
  | 'schedules'
  | 'logs'
  | 'overview'
  | 'costs'
  | 'traffic'
  | 'jobs'
  | 'users'
  | 'workspaces'
  | 'feedback'
  | 'licence'
  | 'phone'
  | 'endpoints'
  | 'instances'
  | 'cloud'
  | 'work-sources'
  | 'setup'
  | 'branding'
  | 'org-branding'
  | 'settings';

/** Everyday primary admin tabs shown immediately without expanding "More admin tools". */
export const PRIMARY_ADMIN_TABS: ReadonlySet<AdminConsoleTabId> = new Set<AdminConsoleTabId>([
  'inbox',
  'dashboard',
  'schedules',
  'overview',
  'jobs',
  'users',
  'endpoints',
  'setup',
  'settings',
]);

/** Secondary / enterprise / optional admin tabs collapsed behind "More admin tools" by default. */
export const SECONDARY_ADMIN_TABS: ReadonlySet<AdminConsoleTabId> = new Set<AdminConsoleTabId>([
  'framework',
  'supervisor',
  'logs',
  'costs',
  'traffic',
  'workspaces',
  'feedback',
  'licence',
  'phone',
  'instances',
  'cloud',
  'work-sources',
  'branding',
  'org-branding',
]);

export function isPrimaryAdminTab(tab: AdminConsoleTabId): boolean {
  return PRIMARY_ADMIN_TABS.has(tab);
}

export function isSecondaryAdminTab(tab: AdminConsoleTabId): boolean {
  return !PRIMARY_ADMIN_TABS.has(tab);
}

/**
 * Filter admin navigation groups for progressive disclosure.
 * - When `showMore` is true, returns all groups & items intact.
 * - When `showMore` is false, keeps primary tabs plus `activeTab` (if currently
 *   viewing a secondary tab) so the active indicator never disappears, dropping
 *   any group that becomes empty.
 */
export function filterAdminGroupsForDisclosure<G extends string>(
  groups: readonly SettingsNavGroup<G, AdminConsoleTabId>[],
  showMore: boolean,
  activeTab: AdminConsoleTabId,
): SettingsNavGroup<G, AdminConsoleTabId>[] {
  if (showMore) return groups.map((g) => ({ ...g, items: [...g.items] }));
  return groups
    .map((g) => ({
      ...g,
      items: g.items.filter((item) => isPrimaryAdminTab(item.id) || item.id === activeTab),
    }))
    .filter((g) => g.items.length > 0);
}

/** Count how many secondary admin tabs exist across all groups. */
export function countSecondaryAdminTabs<G extends string>(
  groups: readonly SettingsNavGroup<G, AdminConsoleTabId>[],
): number {
  let count = 0;
  for (const g of groups) {
    for (const item of g.items) {
      if (isSecondaryAdminTab(item.id)) count += 1;
    }
  }
  return count;
}
