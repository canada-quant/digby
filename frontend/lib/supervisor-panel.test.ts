/** Supervisor side-panel dashboards (owner 2026-10-08) — lib/supervisor-panel.ts + the CodeSessionView wiring. */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import {
  SUPERVISOR_PANEL_AUTO_OPEN_MIN_WIDTH,
  createSupervisorAutoOpenTracker,
  shouldAutoOpenSupervisorPanel,
  supervisorPanelFor,
} from './supervisor-panel';
import { ProjectSupervisorPanel, partitionProjectSchedules, partitionProjectSessions } from '../app/crossmodel/components/supervisor-panel/ProjectSupervisorPanel';
import { FleetSupervisorPanel } from '../app/crossmodel/components/supervisor-panel/FleetSupervisorPanel';
import { fmtCadence, fmtTokens, fmtUsd } from '../app/crossmodel/components/supervisor-panel/panel-ui';

const src = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('supervisorPanelFor', () => {
  it('fleet for the Fleet Supervisor, project (with its id) for a project supervisor, nothing otherwise', () => {
    expect(supervisorPanelFor({ isSupervisor: true, projectId: null })).toEqual({ kind: 'fleet', projectId: null });
    expect(supervisorPanelFor({ isProjectSupervisor: true, projectId: 'p1' })).toEqual({ kind: 'project', projectId: 'p1' });
    expect(supervisorPanelFor({ isProjectSupervisor: true, projectId: null })).toBeNull();
    expect(supervisorPanelFor({ projectId: 'p1' })).toBeNull();
    expect(supervisorPanelFor(null)).toBeNull();
  });

  it('auto-opens the supervisor side panel only on desktop viewports (>= 1024px)', () => {
    expect(SUPERVISOR_PANEL_AUTO_OPEN_MIN_WIDTH).toBe(1024);
    expect(shouldAutoOpenSupervisorPanel(1440)).toBe(true);
    expect(shouldAutoOpenSupervisorPanel(1024)).toBe(true);
    expect(shouldAutoOpenSupervisorPanel(1023)).toBe(false);
    expect(shouldAutoOpenSupervisorPanel(768)).toBe(false);
    expect(shouldAutoOpenSupervisorPanel(390)).toBe(false);
    expect(shouldAutoOpenSupervisorPanel(undefined)).toBe(false);
    expect(shouldAutoOpenSupervisorPanel(null)).toBe(false);
    expect(shouldAutoOpenSupervisorPanel(Number.NaN)).toBe(false);
  });

  it('tracker survives plain/coding remounts on the same chat and resets when switching chats', () => {
    const tracker = createSupervisorAutoOpenTracker();
    const project = { kind: 'project' as const, projectId: 'p1' };
    const fleet = { kind: 'fleet' as const, projectId: null };

    tracker.observeChat('chat-a');
    expect(tracker.claimAutoOpen('chat-a', project, 1440)).toBe(true);
    tracker.observeChat('chat-a');
    expect(tracker.claimAutoOpen('chat-a', project, 1440)).toBe(false);

    tracker.observeChat('chat-worker');
    expect(tracker.claimAutoOpen('chat-worker', null, 1440)).toBe(false);
    tracker.observeChat('chat-a');
    expect(tracker.claimAutoOpen('chat-a', project, 1440)).toBe(true);

    tracker.observeChat('chat-fleet');
    expect(tracker.claimAutoOpen('chat-fleet', fleet, 390)).toBe(false);
    tracker.reset();
    tracker.observeChat('chat-fleet');
    expect(tracker.claimAutoOpen('chat-fleet', fleet, 1280)).toBe(true);
  });
});

describe('panels', () => {
  it('render their blocks (loading state on the server)', () => {
    const p = renderToStaticMarkup(createElement(ProjectSupervisorPanel, { projectId: 'p1', selfChatId: 'c1' }));
    expect(p).toContain('data-supervisor-panel="project"');
    for (const t of ['Cost &amp; tokens', 'Goals', 'Working now', 'Schedules', 'Project page']) expect(p).toContain(t);
    expect(p).toContain('href="/projects/p1"');
    const f = renderToStaticMarkup(createElement(FleetSupervisorPanel, { selfChatId: 'c1' }));
    expect(f).toContain('data-supervisor-panel="fleet"');
    for (const t of ['Running sessions', 'Cost &amp; tokens', 'Projects', 'Running now', 'Management']) expect(f).toContain(t);
  });

  it('formatters', () => {
    expect(fmtUsd(0)).toBe('$0');
    expect(fmtUsd(0.004)).toBe('<$0.01');
    expect(fmtUsd(12.345)).toBe('$12.35');
    expect(fmtUsd(1234)).toBe('$1,234');
    expect(fmtTokens(1_250_000)).toBe('1.3M');
    expect(fmtTokens(48_200)).toBe('48K');
    expect(fmtCadence('recurring', 7200)).toBe('every 2h');
    expect(fmtCadence('recurring', 1800)).toBe('every 30m');
    expect(fmtCadence('once', null)).toBe('once');
  });

  it('CodeSessionView leads the side panel with the supervisor section and opens it on desktop', () => {
    const v = src('../app/crossmodel/components/CodeSessionView.tsx');
    expect(v).toContain("crossModelApi.getChat(chatId, { messageLimit: 1 })");
    expect(v).toContain('setSupervisorPanel(supervisorPanelFor(full))');
    expect(v).toContain('openWorkspaceSection(supervisorPanel.kind)');
    expect(v).toContain('supervisorAutoOpenTracker.observeChat(chatId);');
    expect(v).toContain('supervisorAutoOpenTracker.claimAutoOpen(chatId, supervisorPanel, width)');
    expect(v).toContain('setPanelRef.current(true);');
    expect(v).toContain('sections={withLeadSection(supervisorSection, plain');
    expect(v).toContain('!!supervisorSection');
  });
});

/* ── 2026-10-20: every supervisor-panel tab body scrolls on its own ───────────
 * WorkspacePanel mounts a tab in a `flex-1 min-h-0 overflow-hidden` slot, so a
 * tab root without its own scroll container clips everything below the window
 * edge (owner: "it's only the project tab in the sidebar that won't scroll"). */
describe('supervisor panel roots are scroll containers', () => {
  it('Project and Fleet roots carry h-full + overflow-y-auto', () => {
    const p = src('../app/crossmodel/components/supervisor-panel/ProjectSupervisorPanel.tsx');
    const f = src('../app/crossmodel/components/supervisor-panel/FleetSupervisorPanel.tsx');
    for (const body of [p, f]) {
      const root = body.match(/<div className="([^"]*)" data-supervisor-panel="(project|fleet)">/);
      expect(root, 'root div with data-supervisor-panel missing').toBeTruthy();
      expect(root![1]).toContain('h-full');
      expect(root![1]).toContain('overflow-y-auto');
    }
    // The host slot is what makes the tab responsible for its own scrolling.
    expect(src('../app/crossmodel/components/WorkspacePanel.tsx')).toContain('<div className="flex-1 min-h-0 overflow-hidden">{current.node}</div>');
  });
});

describe('partitionProjectSessions — session hygiene', () => {
  const row = (over: Partial<import('./api/crossmodel').ProjectSessionRow>): import('./api/crossmodel').ProjectSessionRow => ({
    chatId: 'c-1',
    title: 'Session',
    goalHalf: 'Session',
    stepHalf: null,
    pinned: false,
    status: 'idle',
    lastReceiptAgeSec: 60,
    spendTodayUsd: 0,
    goalId: null,
    goalTitle: null,
    todoCounts: { open: 0 },
    runs14d: 1,
    enabledSchedules: 0,
    isSupervisor: false,
    hasWorkspaceState: false,
    healthHint: null,
    updatedAt: '2026-12-03T00:00:00Z',
    archivedAt: null,
    ...over,
  });

  it('moves externally blocked and stale watch sessions out of Working now into the collapsed waiting group', () => {
    const out = partitionProjectSessions([
      row({ chatId: 'sup', isSupervisor: true, status: 'scheduled', enabledSchedules: 1 }),
      row({ chatId: 'active-run', status: 'running' }),
      row({ chatId: 'healthy-sched', status: 'scheduled', enabledSchedules: 1, healthHint: null }),
      row({ chatId: 'blocked-watch', status: 'scheduled', enabledSchedules: 1, healthHint: 'all_todos_blocked' }),
      row({ chatId: 'zombie-blocked', status: 'idle', enabledSchedules: 0, healthHint: 'all_todos_blocked' }),
      row({ chatId: 'closed-goal', status: 'idle', enabledSchedules: 0, healthHint: 'goal_closed' }),
      row({ chatId: 'plain-idle', status: 'idle', enabledSchedules: 0, healthHint: null }),
    ], 'sup');

    expect(out.working.map(s => s.chatId)).toEqual(['active-run', 'healthy-sched']);
    expect(out.waiting.map(s => s.chatId)).toEqual(['blocked-watch', 'zombie-blocked', 'closed-goal']);
    expect(out.idleCount).toBe(1);
  });

  it('Wave B54: panels lead with Goals / Projects above collapsed Cost & tokens, and partitionProjectSchedules separates paused rows', () => {
    const p = renderToStaticMarkup(createElement(ProjectSupervisorPanel, { projectId: 'p1', selfChatId: 'c1' }));
    expect(p.indexOf('Goals')).toBeGreaterThan(-1);
    expect(p.indexOf('Working now')).toBeGreaterThan(p.indexOf('Goals'));
    expect(p.indexOf('Cost &amp; tokens')).toBeGreaterThan(p.indexOf('Schedules'));
    expect(p).toContain('data-collapsible-section="usage"');
    expect(p).toContain('aria-expanded="false"');

    const f = renderToStaticMarkup(createElement(FleetSupervisorPanel, { selfChatId: 'c1' }));
    expect(f.indexOf('Running now')).toBeGreaterThan(f.indexOf('Projects'));
    expect(f.indexOf('Cost &amp; tokens')).toBeGreaterThan(f.indexOf('Running now'));
    expect(f).toContain('data-collapsible-section="usage"');

    const parted = partitionProjectSchedules([
      { id: 's1', enabled: true },
      { id: 's2', enabled: false },
      { id: 's3', enabled: true },
    ]);
    expect(parted.active.map(s => s.id)).toEqual(['s1', 's3']);
    expect(parted.paused.map(s => s.id)).toEqual(['s2']);
  });
});
