/**
 * Source-pin regression tests: shared folder member-side exit ("Hide from my
 * sidebar" and "Leave project") wired across the sidebar, project Members tab,
 * and Archived view.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

const PAGE = readFileSync(fileURLToPath(new URL('../page.tsx', import.meta.url)), 'utf8');
const PROJECT_PAGE = readFileSync(fileURLToPath(new URL('../projects/[id]/page.tsx', import.meta.url)), 'utf8');
const ARCHIVED = readFileSync(fileURLToPath(new URL('./ArchivedSection.tsx', import.meta.url)), 'utf8');

describe('shared folder member-side Leave & Hide-from-sidebar UI', () => {
  it('sidebar exposes shared-folder menu with Hide and Leave actions + confirmation dialog', () => {
    expect(PAGE).toContain('data-shared-folder-menu');
    expect(PAGE).toContain("tNav('hideFromSidebar')");
    expect(PAGE).toContain("tNav('leaveProject')");
    expect(PAGE).toContain('leaveSharedProject');
    expect(PAGE).toContain('hideSharedProject');
  });

  it('project Members tab renders Your membership card for non-owner members', () => {
    expect(PROJECT_PAGE).toContain('Your membership');
    expect(PROJECT_PAGE).toContain('handleToggleHiddenForMe');
    expect(PROJECT_PAGE).toContain('handleLeaveProject');
    expect(PROJECT_PAGE).toContain("project.memberHidden ? 'Show in my sidebar' : 'Hide from my sidebar'");
  });

  it('ArchivedSection surfaces memberHidden shared folders so members can restore them', () => {
    expect(ARCHIVED).toContain('p.memberHidden === true');
  });
});
