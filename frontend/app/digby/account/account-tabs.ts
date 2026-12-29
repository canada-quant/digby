/**
 * Account settings tab classification & progressive disclosure (Phase 2B / G11).
 *
 * Keeps everyday settings prominent (Profile, Appearance, Memory, Integrations,
 * Approvals, Phone) while collapsing secondary / power-user tabs (Import & data,
 * Prompts, Skills, Saved logins, Coding, API & CLI, Kids, Feedback) behind a
 * "More settings" disclosure that auto-expands whenever a user deep-links
 * directly to a secondary tab via `?tab=...`.
 */

export type AccountTabId =
  | 'profile'
  | 'appearance'
  | 'usage'
  | 'import'
  | 'memory'
  | 'prompts'
  | 'routines'
  | 'skills'
  | 'integrations'
  | 'logins'
  | 'approvals'
  | 'phone'
  | 'coding'
  | 'developer'
  | 'kids'
  | 'feedback';

/** Everyday primary tabs shown immediately without expanding "More settings". */
export const PRIMARY_ACCOUNT_TABS: ReadonlySet<AccountTabId> = new Set<AccountTabId>([
  'profile',
  'appearance',
  'usage',
  'memory',
  'routines',
  'integrations',
  'approvals',
  'phone',
]);

/** Secondary / power-user tabs collapsed behind "More settings" by default. */
export const SECONDARY_ACCOUNT_TABS: ReadonlySet<AccountTabId> = new Set<AccountTabId>([
  'import',
  'prompts',
  'skills',
  'logins',
  'coding',
  'developer',
  'kids',
  'feedback',
]);

export function isPrimaryAccountTab(tab: AccountTabId): boolean {
  return PRIMARY_ACCOUNT_TABS.has(tab);
}

export function isSecondaryAccountTab(tab: AccountTabId): boolean {
  return !PRIMARY_ACCOUNT_TABS.has(tab);
}

/**
 * Filter account tabs for progressive disclosure.
 * - When `showMore` is true, returns all tabs.
 * - When `showMore` is false, returns everyday primary tabs (plus `activeTab`
 *   if the user manually collapsed while viewing a secondary tab, so the
 *   active indicator never disappears).
 */
export function filterAccountTabsForDisclosure<T extends { id: AccountTabId }>(
  tabs: readonly T[],
  showMore: boolean,
  activeTab: AccountTabId,
): T[] {
  if (showMore) return [...tabs];
  return tabs.filter((tab) => isPrimaryAccountTab(tab.id) || tab.id === activeTab);
}

/** Count how many secondary tabs exist in the current user's eligible tab set. */
export function countSecondaryAccountTabs<T extends { id: AccountTabId }>(
  tabs: readonly T[],
): number {
  return tabs.filter((tab) => isSecondaryAccountTab(tab.id)).length;
}
