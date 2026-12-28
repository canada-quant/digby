// @vitest-environment jsdom
/**
 * Doctor-driven onboarding card (todo 48c8797b) — model, markup and bridge.
 *
 * The card shows the agent's own `digby-agent doctor --json` report as a
 * checklist and marks every remaining permission step human-only. These tests
 * pin:
 *  - the model reads ONLY fields the report emits (titles, verdicts, the
 *    human-only mark and the warnings come from the report, never from a table
 *    in the card);
 *  - every permission row is marked human-only and each remaining step says so;
 *  - the Full Disk Access step carries the Touch ID / password unlock wording;
 *  - the bridge: the messages the card sends are the ones the Mac app answers,
 *    and a failed or unreadable report is stated, never drawn as a checklist.
 *  - when the report was taken is shown, and a report past the age bound is
 *    marked out of date (todo 107bdb28 — a follow-up from the main product line review);
 *  - a refused or failed Finder reveal is stated on the step that asked for it —
 *    and only a reply to a reveal the card asked for is;
 *  - an old report does not stay current (or stay old) when the system clock
 *    moves, and the check-time line is announced after a re-check.
 *
 * The fixtures are the real builder's output: imessage-agent/test/
 * doctor-app-card.48c8797b.test.mjs re-builds them and fails if they drift.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  DOCTOR_PANE_EVENT,
  DOCTOR_REPORT_EVENT,
  DOCTOR_CLOCK_RECHECK_MS,
  DOCTOR_REPORT_STALE_AFTER_MS,
  DOCTOR_REVEAL_EVENT,
  DoctorChecklist,
  DoctorOnboardingCard,
  buildDoctorCardModel,
  canRevealHelperAt,
  doctorClockLabel,
  doctorClockRecheckDelay,
  doctorReportTiming,
} from '../DoctorOnboardingCard';

const read = (rel: string): string => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
/** The report as `doctor --json` prints it (imessage-agent/src/doctor.ts). */
interface RawDoctorReport {
  agentVersion: string;
  source: string;
  binary: { path: string; tccName: string };
  permissions: Record<string, RawPermissionEntry>;
  warnings: string[];
}
interface RawPermissionEntry {
  granted: boolean | null;
  probe: string;
  fixableByHumanOnly: boolean;
  paneTitle: string;
  paneUrl: string;
}
const daemonReport: unknown = JSON.parse(read('./fixtures/doctor-report.daemon.json'));
const cliReport: unknown = JSON.parse(read('./fixtures/doctor-report.cli-context.json'));
const CARD = read('../IMessageCard.tsx');
const COMPONENT = read('../DoctorOnboardingCard.tsx');

function modelOf(report: unknown) {
  const model = buildDoctorCardModel(report);
  if (!model) throw new Error('the report did not build a model');
  return model;
}

function count(html: string, needle: string): number {
  return html.split(needle).length - 1;
}

/** The opening tag and text of the <p data-testid="…"> that carries `testid`. */
function lineOf(html: string, testid: string): string {
  const from = html.indexOf(`data-testid="${testid}"`);
  if (from < 0) throw new Error(`no ${testid} in the markup`);
  return html.slice(html.lastIndexOf('<p', from), html.indexOf('</p>', from));
}

/** The clock as the card prints it: the person's own hour and minute. */
function clock(ms: number): string {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(ms));
}

function renderChecklist(model: ReturnType<typeof modelOf>, extra: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    createElement(DoctorChecklist, { model, onRefresh: () => {}, onOpenPane: () => {}, ...extra }),
  );
}

describe('buildDoctorCardModel — the report is the only source', () => {
  it('lists every permission as a human-only step, in the order the report emits them', () => {
    const model = modelOf(daemonReport);
    const permissions = (daemonReport as RawDoctorReport).permissions;
    expect(model.steps.map((s) => s.pane)).toEqual(Object.keys(permissions));
    expect(model.steps.every((s) => s.humanOnly)).toBe(true);
    expect(model.steps.map((s) => s.title)).toEqual(Object.values(permissions).map((e) => (e as { paneTitle: string }).paneTitle));
    expect(model.steps.map((s) => s.paneUrl)).toEqual(Object.values(permissions).map((e) => (e as { paneUrl: string }).paneUrl));
    expect(model.helperName).toBe('DigbyHelper');
    expect(model.agentVersion).toBe((daemonReport as { agentVersion: string }).agentVersion);
  });

  it('derives each verdict only from the report’s granted value', () => {
    const status = Object.fromEntries(modelOf(daemonReport).steps.map((s) => [s.pane, s.status]));
    expect(status).toEqual({
      accessibility: 'granted',
      'screen-recording': 'granted',
      'full-disk-access': 'missing',
      'input-monitoring': 'unknown',
      calendars: 'granted',
      automation: 'unknown',
    });
  });

  it('the remaining steps are the ones not granted — missing or not checked yet', () => {
    expect(modelOf(daemonReport).remaining.map((s) => s.pane)).toEqual(['full-disk-access', 'input-monitoring', 'automation']);
    expect(modelOf(cliReport).remaining.map((s) => s.pane)).toEqual([
      'accessibility',
      'screen-recording',
      'input-monitoring',
      'calendars',
      'automation',
    ]);
  });

  it('the Full Disk Access step is the Touch ID step — it alone says so', () => {
    const model = modelOf(daemonReport);
    const fda = model.steps.find((s) => s.pane === 'full-disk-access');
    expect(fda?.hint).toContain('Touch ID or your password');
    expect(fda?.hint).toContain('“DigbyHelper”');
    for (const other of model.steps.filter((s) => s.pane !== 'full-disk-access')) {
      expect(other.hint).not.toContain('Touch ID');
    }
  });

  it('prints the report’s warnings verbatim and invents none', () => {
    expect(modelOf(cliReport).warnings).toEqual((cliReport as { warnings: string[] }).warnings);
    expect(modelOf(cliReport).warnings.length).toBeGreaterThan(0);
    expect(modelOf(daemonReport).warnings).toEqual([]);
  });

  it('keeps the report’s own generatedAt time — and has none when the report carries no readable one', () => {
    expect(modelOf(daemonReport).takenAt).toBe(Date.parse('2026-12-10T00:00:00.000Z'));
    const noTime = JSON.parse(JSON.stringify(daemonReport)) as { generatedAt?: string };
    delete noTime.generatedAt;
    expect(modelOf(noTime)?.takenAt).toBeNull();
    expect(modelOf({ ...noTime, generatedAt: 'yesterday, roughly' })?.takenAt).toBeNull();
    // A date with no time of day is not a check time: read as UTC midnight it
    // would print as the evening before in a western zone.
    expect(modelOf({ ...noTime, generatedAt: '2026-12-10' })?.takenAt).toBeNull();
  });

  it('shows a pane the card does not know, where the report puts it', () => {
    const report = JSON.parse(JSON.stringify(daemonReport)) as { permissions: Record<string, unknown> };
    report.permissions.photos = {
      granted: false,
      probe: 'photos library preflight',
      fixableByHumanOnly: true,
      paneTitle: 'Photos',
      paneUrl: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Photos',
    };
    const model = modelOf(report);
    expect(model.steps.map((s) => s.pane)).toEqual([...Object.keys(report.permissions)]);
    expect(model.steps.at(-1)).toMatchObject({ pane: 'photos', title: 'Photos', status: 'missing', humanOnly: true });
  });

  it('drops the human-only mark only when the report says the step is not human-only', () => {
    const report = JSON.parse(JSON.stringify(daemonReport)) as { permissions: Record<string, Record<string, unknown>> };
    report.permissions.accessibility.fixableByHumanOnly = false;
    const model = modelOf(report);
    expect(model.steps.find((s) => s.pane === 'accessibility')?.humanOnly).toBe(false);
    expect(model.steps.filter((s) => s.humanOnly).map((s) => s.pane)).toEqual(
      Object.keys(report.permissions).filter((p) => p !== 'accessibility'),
    );
  });

  it('refuses a report it cannot read in full instead of drawing a half-understood checklist', () => {
    for (const bad of [null, undefined, 'report', {}, [], { ...(daemonReport as RawDoctorReport), source: 'widget' }, { ...(daemonReport as RawDoctorReport), warnings: 'none' }]) {
      expect(buildDoctorCardModel(bad)).toBeNull();
    }
    const noBinary = JSON.parse(JSON.stringify(daemonReport)) as Record<string, unknown>;
    delete noBinary.binary;
    expect(buildDoctorCardModel(noBinary)).toBeNull();
    const notStrings = JSON.parse(JSON.stringify(cliReport)) as { warnings: unknown[] };
    notStrings.warnings = [42];
    expect(buildDoctorCardModel(notStrings)).toBeNull();
    const unreadableEntries = JSON.parse(JSON.stringify(daemonReport)) as { permissions: Record<string, unknown> };
    unreadableEntries.permissions = { accessibility: { granted: 'yes' }, calendars: { paneTitle: 7 } };
    expect(buildDoctorCardModel(unreadableEntries)).toBeNull();
  });

  it('skips one unreadable entry and keeps the rest of the report', () => {
    const report = JSON.parse(JSON.stringify(daemonReport)) as { permissions: Record<string, unknown> };
    report.permissions.broken = { granted: 'yes', paneTitle: 'Broken' };
    const model = modelOf(report);
    expect(model.steps.some((s) => s.pane === 'broken')).toBe(false);
    expect(model.steps).toHaveLength(modelOf(daemonReport).steps.length);
  });
});

describe('doctorReportTiming — how old the report is', () => {
  const takenAt = Date.parse('2026-12-10T18:00:00.000Z');

  it('a report at the age bound is still current; one millisecond past it is old', () => {
    expect(doctorReportTiming(takenAt, takenAt)).toEqual({ takenAt, ageMs: 0, stale: false });
    expect(doctorReportTiming(takenAt, takenAt + DOCTOR_REPORT_STALE_AFTER_MS).stale).toBe(false);
    expect(doctorReportTiming(takenAt, takenAt + DOCTOR_REPORT_STALE_AFTER_MS + 1)).toEqual({
      takenAt,
      ageMs: DOCTOR_REPORT_STALE_AFTER_MS + 1,
      stale: true,
    });
  });

  it('a report with no time is never called old, and a clock behind the report reads as age zero', () => {
    expect(doctorReportTiming(null, takenAt)).toEqual({ takenAt: null, ageMs: null, stale: false });
    expect(doctorReportTiming(takenAt, takenAt - 60_000)).toEqual({ takenAt, ageMs: 0, stale: false });
  });

  it('the next clock reading: a minute away, one second past the bound when near, still every minute once old', () => {
    expect(doctorClockRecheckDelay(takenAt, takenAt)).toBe(DOCTOR_CLOCK_RECHECK_MS);
    expect(doctorClockRecheckDelay(takenAt, takenAt + DOCTOR_REPORT_STALE_AFTER_MS - 30_000)).toBe(31_000);
    expect(doctorClockRecheckDelay(takenAt, takenAt + DOCTOR_REPORT_STALE_AFTER_MS)).toBe(1_000);
    // An old report keeps reading the clock: it can be set back while the page is open.
    expect(doctorClockRecheckDelay(takenAt, takenAt + DOCTOR_REPORT_STALE_AFTER_MS + 1)).toBe(DOCTOR_CLOCK_RECHECK_MS);
    // A clock set back behind the report: wait the minute, do not poll.
    expect(doctorClockRecheckDelay(takenAt, takenAt - 3_600_000)).toBe(DOCTOR_CLOCK_RECHECK_MS);
  });
});

describe('DoctorChecklist — markup', () => {
  it('marks every permission row human-only, and each remaining step says “Only you”', () => {
    const model = modelOf(daemonReport);
    const html = renderChecklist(model);
    expect(count(html, 'data-human-only="true"')).toBe(model.steps.length);
    expect(count(html, 'data-human-only="false"')).toBe(0);
    expect(count(html, 'Only you')).toBe(model.remaining.length);
    // One settings button per remaining step EXCEPT the one whose System
    // Settings row only appears after macOS has asked once (the agent's own
    // guidance for Automation) — a button there would lead to an empty pane.
    expect(count(html, 'Open System Settings')).toBe(model.remaining.length - 1);
    expect(html).toContain('macOS lets only you allow a permission');
    expect(html).toContain('data-verified="true"');
  });

  it('the Automation row offers no settings button and says why', () => {
    const html = renderChecklist(modelOf(daemonReport));
    const row = html.slice(html.indexOf('data-testid="doctor-step-automation"'));
    const cell = row.slice(0, row.indexOf('data-testid="doctor-card-warnings"') === -1 ? undefined : row.indexOf('Permissions attach to'));
    expect(cell).toContain('only after macOS has asked for it once');
    expect(cell).not.toContain('Open System Settings');
  });

  it('the Full Disk Access step offers to reveal the helper file in Finder', () => {
    const reveal = vi.fn();
    const model = modelOf(daemonReport);
    const html = renderChecklist(model, { onRevealHelper: reveal });
    expect(count(html, 'Show in Finder')).toBe(1);
    expect(html).toContain('Touch ID or your password');
    expect(html).toContain('file named “DigbyHelper”');
    // Only the FDA step: every other remaining row keeps just its settings button.
    const without = renderChecklist(model);
    expect(count(without, 'Show in Finder')).toBe(0);
  });

  it('the helper file’s location comes from the report’s binary.path', () => {
    expect(modelOf(daemonReport).helperPath).toBe((daemonReport as RawDoctorReport).binary.path);
    // A self-managed install reports ITS own executable, named "DigbyAgent".
    const selfManaged = JSON.parse(JSON.stringify(daemonReport)) as RawDoctorReport & { binary: { path: string; tccName: string } };
    selfManaged.binary = {
      path: '/Users/sam/Library/Application Support/Digby/bin/DigbyAgent',
      tccName: 'DigbyAgent',
    };
    const model = modelOf(selfManaged);
    expect(model.helperPath).toBe(selfManaged.binary.path);
    expect(model.helperName).toBe('DigbyAgent');
  });

  describe('canRevealHelperAt — only the two places the helper really lives', () => {
    const bundled = '/Applications/Digby.app/Contents/Resources/imessage-agent/DigbyHelper';
    const installed = '/Users/sam/Library/Application Support/Digby/bin/DigbyAgent';

    it('allows the .app bundle’s helper and a tarball install’s DigbyAgent', () => {
      expect(canRevealHelperAt(bundled)).toBe(true);
      expect(canRevealHelperAt(installed)).toBe(true);
    });

    it('refuses anything else the report could name', () => {
      for (const bad of [
        '',
        'node',
        '/usr/local/bin/node',
        '/Users/sam/dev/imessage-agent/node_modules/.bin/tsx',
        bundled + '/..',
        '/Applications/Digby.app/Contents/Resources/imessage-agent/../DigbyHelper',
        '/Users/sam/Library/Application Support/Digby/bin/DigbyAgent/extra',
        installed + '.bak',
        '/Users/other/Library/Application Support/Digby/bin/DigbyAgent.txt',
        // The right file name inside a bundle that is not an .app bundle.
        '/Applications/Digby.zip/Contents/Resources/imessage-agent/DigbyHelper',
        'nul\0byte',
      ]) {
        expect(canRevealHelperAt(bad)).toBe(false);
      }
    });

    it('refuses a non-string or an oversized path', () => {
      expect(canRevealHelperAt(undefined as unknown as string)).toBe(false);
      expect(canRevealHelperAt(42 as unknown as string)).toBe(false);
      expect(canRevealHelperAt('x'.repeat(2000))).toBe(false);
    });
  });

  it('draws one row per permission with the report’s title and verdict', () => {
    const html = renderChecklist(modelOf(daemonReport));
    expect(html).toContain('data-testid="doctor-step-full-disk-access"');
    expect(html).toContain('data-testid="doctor-step-automation"');
    expect(html).toContain('Full Disk Access');
    expect(html).toContain('✗ missing');
    expect(html).toContain('? not checked yet');
    expect(html).toContain('✓ granted');
  });

  it('an unknown step is “not checked yet” — never reported missing', () => {
    const html = renderChecklist(modelOf(daemonReport));
    const row = html.slice(html.indexOf('data-testid="doctor-step-input-monitoring"'));
    const rowEnd = row.indexOf('data-testid="doctor-step-calendars"');
    const cell = row.slice(0, rowEnd);
    expect(cell).toContain('data-status="unknown"');
    expect(cell).toContain('? not checked yet');
    expect(cell).not.toContain('✗ missing');
  });

  it('states how many steps remain, the helper name and the agent version from the report', () => {
    const model = modelOf(daemonReport);
    const html = renderChecklist(model);
    expect(html).toContain(`3 of ${model.steps.length} still need you.`);
    expect(html).toContain('“DigbyHelper”');
    expect(html).toContain(`agent v${model.agentVersion}`);
    expect(html).toContain('Full Disk Access');
  });

  it('with everything allowed it says so and offers no settings button', () => {
    const report = JSON.parse(JSON.stringify(daemonReport)) as { permissions: Record<string, Record<string, unknown>> };
    for (const entry of Object.values(report.permissions)) entry.granted = true;
    const html = renderChecklist(modelOf(report));
    expect(html).toContain('Every permission is allowed.');
    expect(html).not.toContain('Open System Settings');
    expect(html).not.toContain('Only you');
  });

  it('prints the doctor’s own warning when the daemon is not reachable — first, and marked unverified', () => {
    const model = modelOf(cliReport);
    const html = renderChecklist(model);
    expect(model.source).toBe('cli-context');
    expect(count(html, 'data-testid="doctor-card-warnings"')).toBe(1);
    expect(html).toContain('daemon not reachable');
    expect(html).toContain('launchctl kickstart -k gui/');
    expect(html).toContain(`agent v${model.agentVersion}`);
    // The report says in its own words that these verdicts are not the
    // agent's, so the card must not present them as such.
    expect(html).toContain('data-verified="false"');
    expect(html.indexOf('data-testid="doctor-card-warnings"')).toBeLessThan(html.indexOf('data-testid="doctor-card-steps"'));
    expect(html).not.toContain('still need you');
    expect(html).toContain('not allowed, but that is not verified.');
    expect(html).toContain('? reads not allowed');
    expect(html).not.toContain('✗ missing');
  });

  it('a daemon report is shown as verified, with its warnings (none) absent', () => {
    const html = renderChecklist(modelOf(daemonReport));
    expect(html).toContain('data-verified="true"');
    expect(html).not.toContain('data-testid="doctor-card-warnings"');
    expect(html).toContain('✗ missing');
  });

  it('says when the check was taken, and marks a report past the age bound as out of date', () => {
    const takenAt = Date.parse('2026-12-10T00:00:00.000Z');
    const current = lineOf(
      renderChecklist(modelOf(daemonReport), { now: takenAt + DOCTOR_REPORT_STALE_AFTER_MS }),
      'doctor-card-taken',
    );
    expect(current).toContain('data-stale="false"');
    expect(current).toContain('dateTime="2026-12-10T00:00:00.000Z"');
    expect(current).toContain(`Checked <time dateTime="2026-12-10T00:00:00.000Z">${clock(takenAt)}</time>.`);
    expect(current).not.toContain('out of date');

    const old = lineOf(
      renderChecklist(modelOf(daemonReport), { now: takenAt + DOCTOR_REPORT_STALE_AFTER_MS + 1 }),
      'doctor-card-taken',
    );
    expect(old).toContain('data-stale="true"');
    expect(old).toContain('text-warning');
    expect(old).toContain(
      `Checked <time dateTime="2026-12-10T00:00:00.000Z">${clock(takenAt)}</time> — more than ${DOCTOR_REPORT_STALE_AFTER_MS / 60_000} minutes ago`,
    );
    expect(old).toContain('out of date. Check again.');
  });

  it('a report from another day says which day, and the time line announces its own change', () => {
    const report = { ...(daemonReport as RawDoctorReport), generatedAt: '2026-12-09T16:10:00.000Z' };
    const takenAt = Date.parse(report.generatedAt);
    const now = Date.parse('2026-12-10T18:00:00.000Z');
    const line = lineOf(renderChecklist(modelOf(report), { now }), 'doctor-card-taken');
    expect(line).toContain('aria-live="polite"');
    expect(line).toContain(doctorClockLabel(takenAt, now));
    expect(doctorClockLabel(takenAt, now)).not.toBe(clock(takenAt));
  });

  it('a report with no readable check time says exactly that', () => {
    const noTime = JSON.parse(JSON.stringify(daemonReport)) as { generatedAt?: string };
    delete noTime.generatedAt;
    const line = lineOf(
      renderChecklist(modelOf(noTime), { now: Date.parse('2026-12-10T00:10:00.000Z') }),
      'doctor-card-taken',
    );
    expect(line).toContain('data-stale="unknown"');
    expect(line).toContain('This report does not include a readable check time.');
    expect(line).not.toContain('Checked');
  });

  it('states a pane that could not be opened', () => {
    const html = renderChecklist(modelOf(daemonReport), { paneError: 'System Settings could not be opened automatically — open Privacy & Security by hand.' });
    expect(html).toContain('data-testid="doctor-pane-error"');
    expect(html).toContain('System Settings could not be opened automatically');
    expect(html).toContain('by hand.');
  });
});

describe('DoctorOnboardingCard — the Mac app bridge', () => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

  const mounted: Array<() => void> = [];

  afterEach(() => {
    for (const dispose of mounted.splice(0)) dispose();
    delete (window as unknown as Record<string, unknown>).__digbyDesktop;
    delete (window as unknown as Record<string, unknown>).webkit;
  });

  function armBridge() {
    const post = vi.fn();
    (window as unknown as Record<string, unknown>).__digbyDesktop = {
      version: '0.2.11',
      platform: 'mac',
      canSetupIMessage: true,
      canDoctorCard: true,
    };
    (window as unknown as Record<string, unknown>).webkit = { messageHandlers: { digby: { postMessage: post } } };
    return post;
  }

  function mount(): HTMLElement {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    act(() => {
      root.render(createElement(DoctorOnboardingCard));
    });
    mounted.push(() => {
      act(() => root.unmount());
      container.remove();
    });
    return container;
  }

  function reply(name: string, detail: unknown) {
    act(() => {
      window.dispatchEvent(new CustomEvent(name, { detail }));
    });
  }

  function buttons(container: HTMLElement, text: string): HTMLButtonElement[] {
    return Array.from(container.querySelectorAll('button')).filter(
      (b) => b.textContent?.trim() === text,
    ) as HTMLButtonElement[];
  }

  function click(button: Element) {
    act(() => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
  }

  /** A report the agent took at the clock's “now”. */
  function reportTakenNow(): unknown {
    return { ...(daemonReport as RawDoctorReport), generatedAt: new Date(Date.now()).toISOString() };
  }

  it('renders nothing outside a Mac app build that answers the doctor bridge', () => {
    const container = mount();
    expect(container.innerHTML).toBe('');
    (window as unknown as Record<string, unknown>).__digbyDesktop = { platform: 'mac', canSetupIMessage: true };
    const older = mount();
    expect(older.innerHTML).toBe('');
  });

  it('asks the app for the report on mount and draws the checklist from the reply', () => {
    const post = armBridge();
    const container = mount();
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith({ type: 'doctor', event: 'status' });
    expect(container.textContent).toContain('Checking with the Digby agent');
    expect(container.querySelector('[data-testid="doctor-card-steps"]')).toBeNull();

    reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });

    expect(container.querySelector('[data-testid="doctor-step-full-disk-access"]')).not.toBeNull();
    expect(container.textContent).toContain('3 of 6 still need you.');
    expect(container.textContent).toContain('Only you');
    expect(container.querySelector('[data-testid="doctor-card-error"]')).toBeNull();
  });

  it('a failed reply is stated and never drawn as a checklist', () => {
    armBridge();
    const container = mount();
    reply(DOCTOR_REPORT_EVENT, { ok: false, error: 'The bundled Digby agent is missing from this copy of the app.' });
    expect(container.textContent).toContain('missing from this copy of the app');
    expect(container.querySelector('[data-testid="doctor-card-steps"]')).toBeNull();
    expect(container.textContent).not.toContain('Only you');
  });

  it('a reply without a readable report is refused', () => {
    armBridge();
    const container = mount();
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: { hello: 'world' } });
    expect(container.textContent).toContain('could not be read');
    expect(container.querySelector('[data-testid="doctor-card-steps"]')).toBeNull();
  });

  it('an older app that never answers stops waiting and says so', () => {
    vi.useFakeTimers();
    try {
      armBridge();
      const container = mount();
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(container.textContent).toContain('did not answer');
    } finally {
      vi.useRealTimers();
    }
  });

  it('“Check again” asks the app for a fresh report', () => {
    const post = armBridge();
    const container = mount();
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
    expect(post).toHaveBeenCalledTimes(1);

    const again = buttons(container, 'Check again');
    expect(again).toHaveLength(1);
    click(again[0]);

    expect(post).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenLastCalledWith({ type: 'doctor', event: 'status' });
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: cliReport });
    // A daemon-less report is not presented as "still need you".
    expect(container.textContent).toContain('5 of 6 read as not allowed, but that is not verified.');
    expect(container.textContent).toContain('daemon not reachable');
  });

  it('“Show in Finder” asks the app to reveal the helper file the report names', () => {
    const post = armBridge();
    const container = mount();
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
    const row = container.querySelector('[data-testid="doctor-step-full-disk-access"]') as HTMLElement;
    click(buttons(row, 'Show in Finder')[0]);
    expect(post).toHaveBeenLastCalledWith({
      type: 'doctor',
      event: 'revealHelper',
      path: (daemonReport as RawDoctorReport).binary.path,
    });
  });

  it('a self-managed install reveals ITS DigbyAgent — never the app’s bundled helper', () => {
    const post = armBridge();
    const selfManaged = JSON.parse(JSON.stringify(daemonReport)) as RawDoctorReport & { binary: { path: string; tccName: string } };
    const own = '/Users/sam/Library/Application Support/Digby/bin/DigbyAgent';
    selfManaged.binary = { path: own, tccName: 'DigbyAgent' };
    const container = mount();
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: selfManaged });

    // The card tells the person to add the file the report names…
    const row = container.querySelector('[data-testid="doctor-step-full-disk-access"]') as HTMLElement;
    expect(row.textContent).toContain('file named “DigbyAgent”');
    // …and asks the app to reveal exactly that file.
    click(buttons(row, 'Show in Finder')[0]);
    expect(post).toHaveBeenLastCalledWith({ type: 'doctor', event: 'revealHelper', path: own });
  });

  it('a refused Finder reveal is stated on the Full Disk Access step, in the app’s own words', () => {
    armBridge();
    const container = mount();
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
    const row = container.querySelector('[data-testid="doctor-step-full-disk-access"]') as HTMLElement;
    click(buttons(row, 'Show in Finder')[0]);
    expect(container.querySelector('[data-testid="doctor-reveal-error"]')).toBeNull();

    reply(DOCTOR_REVEAL_EVENT, { ok: false, error: 'The helper file is not where the report says it is.' });
    expect(row.querySelector('[data-testid="doctor-reveal-error"]')?.getAttribute('role')).toBe('alert');
    expect(row.querySelector('[data-testid="doctor-reveal-error"]')?.textContent).toBe(
      'The helper file is not where the report says it is.',
    );

    // A refusal that carries no reason still says the reveal failed.
    click(buttons(row, 'Show in Finder')[0]);
    reply(DOCTOR_REVEAL_EVENT, { ok: false });
    expect(row.querySelector('[data-testid="doctor-reveal-error"]')?.textContent).toBe(
      'The helper file could not be shown in Finder.',
    );
  });

  it('a reveal that succeeds — or a fresh check — leaves no Finder error behind', () => {
    armBridge();
    const container = mount();
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
    const refused = 'That is not a helper file this app can show in Finder.';

    click(buttons(container, 'Show in Finder')[0]);
    reply(DOCTOR_REVEAL_EVENT, { ok: false, error: refused });
    expect(container.querySelector('[data-testid="doctor-reveal-error"]')).not.toBeNull();
    click(buttons(container, 'Show in Finder')[0]);
    reply(DOCTOR_REVEAL_EVENT, { ok: true });
    expect(container.querySelector('[data-testid="doctor-reveal-error"]')).toBeNull();

    click(buttons(container, 'Show in Finder')[0]);
    reply(DOCTOR_REVEAL_EVENT, { ok: false, error: refused });
    expect(container.querySelector('[data-testid="doctor-reveal-error"]')).not.toBeNull();
    click(buttons(container, 'Check again')[0]);
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
    expect(container.querySelector('[data-testid="doctor-reveal-error"]')).toBeNull();
  });

  it('says when the check was taken, and marks it out of date once the report is old — with no click and no reload', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T18:00:00.000Z'));
    try {
      armBridge();
      const container = mount();
      const taken = (): HTMLElement =>
        container.querySelector('[data-testid="doctor-card-taken"]') as HTMLElement;

      reply(DOCTOR_REPORT_EVENT, { ok: true, report: reportTakenNow() });
      expect(taken().dataset.stale).toBe('false');
      expect(taken().textContent).toBe(`Checked ${clock(Date.now())}.`);

      // The page stays open past the age bound.
      act(() => {
        vi.advanceTimersByTime(DOCTOR_REPORT_STALE_AFTER_MS + 2_000);
      });
      expect(taken().dataset.stale).toBe('true');
      const minutes = DOCTOR_REPORT_STALE_AFTER_MS / 60_000;
      expect(taken().textContent).toContain(
        `Checked ${clock(Date.parse('2026-12-10T18:00:00.000Z'))} — more than ${minutes} minutes ago`,
      );
      expect(taken().textContent).toContain('out of date. Check again.');

      // A fresh check is current again.
      click(buttons(container, 'Check again')[0]);
      reply(DOCTOR_REPORT_EVENT, { ok: true, report: reportTakenNow() });
      expect(taken().dataset.stale).toBe('false');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a new report clears a Finder error, even when it arrives without “Check again”', () => {
    armBridge();
    const container = mount();
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
    click(buttons(container, 'Show in Finder')[0]);
    reply(DOCTOR_REVEAL_EVENT, { ok: false, error: 'The helper file is not where the report says it is.' });
    expect(container.querySelector('[data-testid="doctor-reveal-error"]')).not.toBeNull();

    // A second report from the app, which the card did not ask for again: the
    // error belonged to the previous report.
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
    expect(container.querySelector('[data-testid="doctor-reveal-error"]')).toBeNull();
  });

  it('a reveal the app cannot even be asked for is stated, not dropped', () => {
    const post = armBridge();
    const container = mount();
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });

    post.mockImplementationOnce(() => {
      throw new Error('bridge gone');
    });
    click(buttons(container, 'Show in Finder')[0]);
    expect(container.querySelector('[data-testid="doctor-reveal-error"]')?.textContent).toBe(
      'The helper file could not be shown in Finder.',
    );

    // No bridge at all is the same failure.
    delete (window as unknown as Record<string, unknown>).webkit;
    click(buttons(container, 'Show in Finder')[0]);
    expect(container.querySelector('[data-testid="doctor-reveal-error"]')?.textContent).toBe(
      'The helper file could not be shown in Finder.',
    );
  });

  it('a re-check while a Finder reveal is unanswered keeps that ask: its reply is still shown and the button is usable again', () => {
    const post = armBridge();
    const container = mount();
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
    const show = (): HTMLButtonElement => buttons(container, 'Show in Finder')[0];
    const error = (): string | null =>
      container.querySelector('[data-testid="doctor-reveal-error"]')?.textContent ?? null;
    const asks = (): number =>
      post.mock.calls.filter((call) => (call[0] as { event?: string }).event === 'revealHelper').length;

    click(show());
    expect(show().disabled).toBe(true);

    // “Check again” before the app answers, then a new report. The ask the
    // person made is not the old report’s to take away…
    click(buttons(container, 'Check again')[0]);
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
    expect(show().disabled).toBe(true);
    click(show());
    expect(asks()).toBe(1);

    // …so its answer is heard on the report now on screen, and the button then waits no longer.
    reply(DOCTOR_REVEAL_EVENT, { ok: false, error: 'The helper file is not where the report says it is.' });
    expect(error()).toBe('The helper file is not where the report says it is.');
    expect(show().disabled).toBe(false);
    click(show());
    expect(asks()).toBe(2);
  });

  it('a reveal the app never answers is given up after 30 seconds even across a re-check, and the button is usable again', () => {
    vi.useFakeTimers();
    try {
      armBridge();
      const container = mount();
      reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
      const show = (): HTMLButtonElement => buttons(container, 'Show in Finder')[0];
      const error = (): string | null =>
        container.querySelector('[data-testid="doctor-reveal-error"]')?.textContent ?? null;

      click(show());
      click(buttons(container, 'Check again')[0]);
      reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(error()).toBe('The helper file could not be shown in Finder.');
      expect(show().disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('an unanswered Finder reveal survives a re-check that gives up: the button is usable when a report is back', () => {
    vi.useFakeTimers();
    try {
      armBridge();
      const container = mount();
      reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
      const show = (): HTMLButtonElement => buttons(container, 'Show in Finder')[0];
      const error = (): string | null =>
        container.querySelector('[data-testid="doctor-reveal-error"]')?.textContent ?? null;

      click(show());
      click(buttons(container, 'Check again')[0]);
      // The re-check never answers: the card says so and gives up.
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(container.textContent).toContain('did not answer');
      expect(container.querySelector('[data-testid="doctor-card-steps"]')).toBeNull();

      // The app then sends a report without being asked again. The reveal ask
      // was given up with its own 30 seconds, so nothing is left waiting.
      reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
      expect(show().disabled).toBe(false);
      click(show());
      reply(DOCTOR_REVEAL_EVENT, { ok: false, error: 'The helper file is not where the report says it is.' });
      expect(error()).toBe('The helper file is not where the report says it is.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a Finder-reveal reply is shown only for the reveal the card asked for', () => {
    const post = armBridge();
    const container = mount();
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
    const error = (): string | null =>
      container.querySelector('[data-testid="doctor-reveal-error"]')?.textContent ?? null;

    // No reveal was asked for: a reply — whoever it was for — is not this step's error…
    reply(DOCTOR_REVEAL_EVENT, { ok: false, error: 'That is not a helper file this app can show in Finder.' });
    expect(error()).toBeNull();
    // …and neither is a malformed one.
    reply(DOCTOR_REVEAL_EVENT, null);
    reply(DOCTOR_REVEAL_EVENT, {});
    expect(error()).toBeNull();

    // An ask is waiting: its reply is shown.
    click(buttons(container, 'Show in Finder')[0]);
    expect(post).toHaveBeenLastCalledWith({
      type: 'doctor',
      event: 'revealHelper',
      path: (daemonReport as RawDoctorReport).binary.path,
    });
    reply(DOCTOR_REVEAL_EVENT, { ok: false, error: 'The helper file is not where the report says it is.' });
    expect(error()).toBe('The helper file is not where the report says it is.');
    // That ask is answered: a second reply belongs to nothing and changes nothing.
    reply(DOCTOR_REVEAL_EVENT, { ok: true });
    expect(error()).toBe('The helper file is not where the report says it is.');

    // A newer ask succeeds; an older failure that arrives after it is not drawn.
    click(buttons(container, 'Show in Finder')[0]);
    reply(DOCTOR_REVEAL_EVENT, { ok: true });
    expect(error()).toBeNull();
    reply(DOCTOR_REVEAL_EVENT, { ok: false, error: 'The helper file is not where the report says it is.' });
    expect(error()).toBeNull();
  });

  it('a second “Show in Finder” while the first is unanswered asks the app for nothing', () => {
    const post = armBridge();
    const container = mount();
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
    const show = (): HTMLButtonElement => buttons(container, 'Show in Finder')[0];

    click(show());
    expect(post).toHaveBeenCalledTimes(2);
    // The first ask still waits, and the button waits with it: two asks are
    // never waiting at once, so the app's replies cannot be confused.
    expect(show().disabled).toBe(true);
    click(show());
    expect(post).toHaveBeenCalledTimes(2);

    reply(DOCTOR_REVEAL_EVENT, { ok: true });
    expect(show().disabled).toBe(false);
    click(show());
    expect(post).toHaveBeenCalledTimes(3);
  });

  it('an app that never answers a Finder reveal is said to have failed, and does not hold the button', () => {
    vi.useFakeTimers();
    try {
      armBridge();
      const container = mount();
      reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
      const row = container.querySelector('[data-testid="doctor-step-full-disk-access"]') as HTMLElement;
      const error = (): string | undefined =>
        row.querySelector('[data-testid="doctor-reveal-error"]')?.textContent;

      click(buttons(row, 'Show in Finder')[0]);
      expect(error()).toBeUndefined();
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(error()).toBe('The helper file could not be shown in Finder.');
      expect(buttons(row, 'Show in Finder')[0].disabled).toBe(false);

      // A reply long after its ask was given up belongs to nothing on screen.
      reply(DOCTOR_REVEAL_EVENT, { ok: false, error: 'The helper file is not where the report says it is.' });
      expect(error()).toBe('The helper file could not be shown in Finder.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('the system clock moving while the page is open is caught within a minute, either way', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T18:00:00.000Z'));
    try {
      armBridge();
      const container = mount();
      const taken = (): HTMLElement =>
        container.querySelector('[data-testid="doctor-card-taken"]') as HTMLElement;
      reply(DOCTOR_REPORT_EVENT, { ok: true, report: reportTakenNow() });

      // The clock is set back an hour. The original wait elapses, and the report
      // is still current by the new clock, so the card keeps waiting…
      vi.setSystemTime(new Date('2026-12-10T17:00:00.000Z'));
      act(() => {
        vi.advanceTimersByTime(DOCTOR_REPORT_STALE_AFTER_MS + 2_000);
      });
      expect(taken().dataset.stale).toBe('false');
      // …until the new clock passes the bound: the wait did not simply stop.
      act(() => {
        vi.setSystemTime(new Date('2026-12-10T18:15:30.000Z'));
        vi.advanceTimersByTime(DOCTOR_CLOCK_RECHECK_MS + 2_000);
      });
      expect(taken().dataset.stale).toBe('true');

      // A clock jumped forward is noticed within a minute, not after the original wait.
      click(buttons(container, 'Check again')[0]);
      reply(DOCTOR_REPORT_EVENT, { ok: true, report: reportTakenNow() });
      expect(taken().dataset.stale).toBe('false');
      act(() => {
        vi.setSystemTime(new Date('2026-12-10T18:40:00.000Z'));
        vi.advanceTimersByTime(DOCTOR_CLOCK_RECHECK_MS + 2_000);
      });
      expect(taken().dataset.stale).toBe('true');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a report the app sends again with the same check time gets a fresh wait, and goes old again', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T18:00:00.000Z'));
    try {
      armBridge();
      const container = mount();
      const stale = (): string | null =>
        (container.querySelector('[data-testid="doctor-card-taken"]') as HTMLElement | null)?.dataset.stale ?? null;
      const sameReport = { ...(daemonReport as RawDoctorReport), generatedAt: '2026-12-10T18:00:00.000Z' };
      reply(DOCTOR_REPORT_EVENT, { ok: true, report: sameReport });
      act(() => {
        vi.advanceTimersByTime(DOCTOR_REPORT_STALE_AFTER_MS + 2_000);
      });
      expect(stale()).toBe('true');

      // The clock is set back five minutes and the app sends the same report
      // again (the card did not ask): by the new clock it is current…
      act(() => {
        vi.setSystemTime(new Date('2026-12-10T17:55:00.000Z'));
      });
      reply(DOCTOR_REPORT_EVENT, { ok: true, report: sameReport });
      expect(stale()).toBe('false');
      // …and its wait started over with that report: twenty minutes later by
      // the new clock it is old again, not current for good.
      act(() => {
        vi.advanceTimersByTime(DOCTOR_REPORT_STALE_AFTER_MS + 5 * 60_000 + 2_000);
      });
      expect(stale()).toBe('true');
    } finally {
      vi.useRealTimers();
    }
  });

  it('once a report is old the clock is still read: set back, the report is current again — and goes old once more', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T18:00:00.000Z'));
    try {
      armBridge();
      const container = mount();
      const stale = (): string | null =>
        (container.querySelector('[data-testid="doctor-card-taken"]') as HTMLElement | null)?.dataset.stale ?? null;
      reply(DOCTOR_REPORT_EVENT, {
        ok: true,
        report: { ...(daemonReport as RawDoctorReport), generatedAt: '2026-12-10T17:50:00.000Z' },
      });
      act(() => {
        vi.advanceTimersByTime(DOCTOR_REPORT_STALE_AFTER_MS + 2_000);
      });
      expect(stale()).toBe('true');

      // The clock is set back to 17:05. Within a minute the card reads it
      // again, and the report is not old by that clock.
      act(() => {
        vi.setSystemTime(new Date('2026-12-10T17:05:00.000Z'));
        vi.advanceTimersByTime(DOCTOR_CLOCK_RECHECK_MS + 2_000);
      });
      expect(stale()).toBe('false');
      // It is aged again from there: old once the clock passes 18:05.
      act(() => {
        vi.advanceTimersByTime(60 * 60_000 + DOCTOR_REPORT_STALE_AFTER_MS + 2_000);
      });
      expect(stale()).toBe('true');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a report dated decades ahead is not current for good: it goes old once the clock passes it', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T18:00:00.000Z'));
    try {
      armBridge();
      const container = mount();
      const taken = (): HTMLElement =>
        container.querySelector('[data-testid="doctor-card-taken"]') as HTMLElement;
      reply(DOCTOR_REPORT_EVENT, {
        ok: true,
        report: { ...(daemonReport as RawDoctorReport), generatedAt: '2066-12-10T18:00:00.000Z' },
      });
      expect(taken().dataset.stale).toBe('false');

      // Forty years later by the clock, with the page still open. The wait
      // before the first clock reading was no longer than a browser timer can
      // hold, so a reading was still to come.
      act(() => {
        vi.setSystemTime(new Date('2066-12-10T18:16:00.000Z'));
        vi.advanceTimersByTime(DOCTOR_CLOCK_RECHECK_MS + 2_000);
      });
      expect(taken().dataset.stale).toBe('true');
      expect(taken().textContent).toContain('out of date. Check again.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('after “Check again” the check-time line is the same line, still on the page, so its change is announced', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-10T18:00:30.000Z'));
    try {
      const post = armBridge();
      const container = mount();
      const taken = (): HTMLElement | null => container.querySelector('[data-testid="doctor-card-taken"]');
      reply(DOCTOR_REPORT_EVENT, {
        ok: true,
        report: { ...(daemonReport as RawDoctorReport), generatedAt: '2026-12-10T18:00:00.000Z' },
      });
      const line = taken() as HTMLElement;
      expect(line.getAttribute('aria-live')).toBe('polite');

      click(buttons(container, 'Check again')[0]);
      expect(post).toHaveBeenCalledTimes(2);
      // While the new report is checked the line has not left the page: a
      // screen reader announces a change to a live region that is already
      // there, not one that arrives already filled.
      expect(taken()).toBe(line);
      expect(line.isConnected).toBe(true);
      expect(buttons(container, 'Checking…')).toHaveLength(1);

      reply(DOCTOR_REPORT_EVENT, {
        ok: true,
        report: { ...(daemonReport as RawDoctorReport), generatedAt: '2026-12-10T18:01:00.000Z' },
      });
      expect(taken()).toBe(line);
      expect(line.textContent).toBe(`Checked ${clock(Date.parse('2026-12-10T18:01:00.000Z'))}.`);
      expect(buttons(container, 'Check again')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('no Finder button when the report names an executable that is not a known helper', () => {
    armBridge();
    const dev = JSON.parse(JSON.stringify(daemonReport)) as RawDoctorReport & { binary: { path: string; tccName: string } };
    dev.binary = { path: '/Users/sam/dev/imessage-agent/node_modules/.bin/tsx', tccName: 'tsx' };
    const container = mount();
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: dev });
    const row = container.querySelector('[data-testid="doctor-step-full-disk-access"]') as HTMLElement;
    expect(buttons(row, 'Show in Finder')).toHaveLength(0);
    expect(buttons(row, 'Open System Settings')).toHaveLength(1);
  });

  it('a pane open the app never answers does not leave the buttons disabled', () => {
    vi.useFakeTimers();
    try {
      armBridge();
      const container = mount();
      act(() => {
        window.dispatchEvent(
          new CustomEvent(DOCTOR_REPORT_EVENT, { detail: { ok: true, report: daemonReport } }),
        );
      });
      const row = container.querySelector('[data-testid="doctor-step-full-disk-access"]') as HTMLElement;
      click(buttons(row, 'Open System Settings')[0]);
      expect(buttons(container, 'Open System Settings').every((b) => b.disabled)).toBe(true);

      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(buttons(container, 'Open System Settings').every((b) => !b.disabled)).toBe(true);
      expect(container.textContent).not.toContain('could not be opened');
    } finally {
      vi.useRealTimers();
    }
  });

  it('“Open System Settings” sends the report’s pane id and states a failure to open it', () => {
    const post = armBridge();
    const container = mount();
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });

    const row = container.querySelector('[data-testid="doctor-step-full-disk-access"]') as HTMLElement;
    const open = buttons(row, 'Open System Settings');
    expect(open).toHaveLength(1);
    click(open[0]);
    expect(post).toHaveBeenLastCalledWith({ type: 'doctor', event: 'openPane', pane: 'full-disk-access' });
    expect(container.textContent).not.toContain('could not be opened automatically');

    reply(DOCTOR_PANE_EVENT, { ok: false, pane: 'full-disk-access' });
    expect(container.textContent).toContain('System Settings could not be opened automatically');
    expect(buttons(container, 'Open System Settings')).toHaveLength(2);
  });

  it('a failed pane open shows the agent’s own reason when it sends one', () => {
    armBridge();
    const container = mount();
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
    const row = container.querySelector('[data-testid="doctor-step-full-disk-access"]') as HTMLElement;
    click(buttons(row, 'Open System Settings')[0]);
    reply(DOCTOR_PANE_EVENT, {
      ok: false,
      pane: 'full-disk-access',
      detail: '✗ could not open the pane (method: failed) — open System Settings → Privacy & Security by hand',
    });
    expect(container.textContent).toContain('open System Settings → Privacy & Security by hand');
  });

  it('a pane that opens cleanly leaves no error behind', () => {
    armBridge();
    const container = mount();
    reply(DOCTOR_REPORT_EVENT, { ok: true, report: daemonReport });
    const row = container.querySelector('[data-testid="doctor-step-input-monitoring"]') as HTMLElement;
    click(buttons(row, 'Open System Settings')[0]);
    reply(DOCTOR_PANE_EVENT, { ok: true, pane: 'input-monitoring', detail: '✓ pane opened' });
    expect(container.textContent).not.toContain('could not be opened');
    expect(buttons(container, 'Open System Settings')).toHaveLength(2);
    expect(buttons(container, 'Open System Settings').every((b) => !b.disabled)).toBe(true);
  });
});

describe('the card protocol constants and mount invariants', () => {
  it('listens for every doctor bridge event name', () => {
    expect(COMPONENT).toContain(`DOCTOR_REPORT_EVENT = '${DOCTOR_REPORT_EVENT}'`);
    expect(COMPONENT).toContain(`DOCTOR_PANE_EVENT = '${DOCTOR_PANE_EVENT}'`);
    expect(COMPONENT).toContain(`DOCTOR_REVEAL_EVENT = '${DOCTOR_REVEAL_EVENT}'`);
    expect(COMPONENT).toContain('window.addEventListener(DOCTOR_REVEAL_EVENT, onReveal)');
    expect(COMPONENT).toContain("typeof d?.error === 'string'");
  });

  it('mounts once, inside the desktop app’s macOS pairing branch', () => {
    expect(CARD).toContain("import { DoctorOnboardingCard } from './DoctorOnboardingCard';");
    const desktopAt = CARD.indexOf('{isDesktop && (');
    const mountAt = CARD.indexOf('{!isWindows && <DoctorOnboardingCard />}');
    expect(desktopAt).toBeGreaterThan(-1);
    expect(mountAt).toBeGreaterThan(desktopAt);
    expect(count(CARD, '<DoctorOnboardingCard />')).toBe(1);
  });

  it('the card names no System Settings pane of its own', () => {
    expect(COMPONENT).not.toContain('x-apple.systempreferences');
    expect(COMPONENT).not.toContain('Privacy_AllFiles');
    expect(COMPONENT).not.toContain('Privacy_Accessibility');
  });
});
