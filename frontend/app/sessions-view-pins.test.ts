/**
 * Unified Chats + Sessions view pins (Wave 7) — SOURCE-LEVEL,
 * anchored on stable identifiers (the phase0-ui-pins idiom):
 *
 * 1. The project page collapses Chats + Sessions into ONE 5-tab layout
 *    (`chats | files | workspace | members | settings`), eagerly loading
 *    projectsApi.sessions(projectId, { archived }) on the Chats tab and
 *    rendering each merged row with goal half bold + step half muted, status
 *    badge, worktree branch chip, last-receipt age, today's spend, Show
 *    archived toggle, and touch-safe per-row Archive/Restore.
 * 2. The sidebar chat row renders the title through splitSessionTitle
 *    (goal bold, step muted) instead of the raw string.
 * 3. The API client exposes projectsApi.sessions against
 *    /digby/projects/:id/sessions with the ProjectSessionRow shape
 *    (including additive worktreeBranch).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('Unified Chats + Sessions tab on the project page', () => {
  const src = read('./digby/projects/[id]/page.tsx');
  it('merges Sessions into the 5-tab Chats view and eagerly loads projectsApi.sessions (+ archived toggle)', () => {
    expect(src).toMatch(/type Tab = 'chats' \| 'files' \| 'workspace' \| 'members' \| 'settings'/);
    expect(src).not.toContain("id: 'sessions'");
    expect(src).toContain('projectsApi.sessions(projectId, { archived })');
    expect(src).toContain("if (!user || activeTab !== 'chats' || sessions !== null) return;");
    expect(src).toContain('aria-label="Show archived sessions"');
    expect(src).toContain('aria-label="Refresh sessions"');
  });
  it('renders goal bold + step muted, status pill, last receipt age, spend, branch badge, and touch-safe archive/restore', () => {
    expect(src).toContain('data-sessions-view');
    expect(src).toContain('data-session-row={s.status}');
    expect(src).toContain('<span className="font-medium">{s.goalHalf}</span>');
    expect(src).toContain('{s.stepHalf && <span className="text-muted-foreground"> · {s.stepHalf}</span>}');
    expect(src).toContain('last receipt ${receiptAgeLabel(s.lastReceiptAgeSec)}');
    expect(src).toContain('${s.spendTodayUsd.toFixed(2)} today');
    expect(src).toContain('s.hasWorkspaceState && s.worktreeBranch');
    expect(src).toContain('digbyApi.archiveChat(');
    expect(src).toContain('digbyApi.restoreChat(');
    expect(src).toContain('opacity-60 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100');
    expect(src).toContain('No chats yet');
  });
  it('gates Archive/Restore on chat ownership, suppresses false idle badge on synthesized member rows, and preserves unsaved settings on refresh/archive', () => {
    expect(src).toContain('ownedByCaller?: boolean;');
    expect(src).toContain('isSynthesized?: boolean;');
    expect(src).toContain("const canToggleArchive = Boolean(s.ownedByCaller) && s.status !== 'running';");
    expect(src).not.toContain("const canToggleArchive = isOwner && s.status !== 'running';");
    expect(src).toContain('const isSynthesizedMemberRow = Boolean(s.isSynthesized && !s.ownedByCaller);');
    expect(src).toContain("const showStatusBadge = !isSynthesizedMemberRow && (s.status !== 'idle' || !minimal);");
    expect(src).toContain('preserveSettings?: boolean');
    expect(src).toContain('loadProject({ preserveSettings: true })');
  });
});

describe('sidebar title halves', () => {
  it('the chat row splits the title (goal bold, step muted) via the shared helper', () => {
    const src = read('./digby/page.tsx');
    expect(src).toContain("import { splitSessionTitle } from '@/lib/session-title';");
    expect(src).toContain('data-session-title');
    expect(src).toMatch(/const h = splitSessionTitle\(chat\.title\); return h\.step \? <><span className="font-medium">\{h\.goal\}<\/span><span className="text-ink-3"> · \{h\.step\}<\/span><\/> : chat\.title;/);
  });
});

describe('API client', () => {
  it('projectsApi.sessions hits /digby/projects/:id/sessions and types the row (with additive worktreeBranch)', () => {
    const src = read('../lib/api/digby.ts');
    expect(src).toContain('export interface ProjectSessionRow {');
    expect(src).toContain("status: 'running' | 'scheduled' | 'idle' | 'archived';");
    expect(src).toContain('worktreeBranch?: string | null;');
    expect(src).toContain('apiClient.get(`/digby/projects/${id}/sessions`, { params: opts.archived ? { archived: \'1\' } : {} })');
  });
});
