// @vitest-environment jsdom
/**
 * Phase 2 — Account → Integrations → AmbientWatchPanel component tests.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import type { AmbientWatchStatus } from '@/lib/api/ambient-watch';
import { AmbientWatchView } from './AmbientWatchPanel';

let host: HTMLDivElement;
let root: Root;

const CONNECTED_STATUS: AmbientWatchStatus = {
  enabled: true,
  optedOut: false,
  autoEnabled: true,
  personalContextEnabled: true,
  connected: true,
  available: { mail: ['google'], calendar: ['google'], documents: ['google'] },
  settings: {
    sources: { mail: true, calendar: true, documents: false },
    cadenceHours: 4,
    morningPass: true,
    workStartHour: 8,
    workEndHour: 18,
    weekdaysOnly: false,
    quietStartHour: 21,
    quietEndHour: 7,
  },
  timezone: 'America/Edmonton',
  timezoneKnown: true,
  running: false,
  lastPass: { at: '2026-12-07T20:00:00.000Z', status: 'ok', stats: { new: 2 } },
  openFindingsCount: 4,
  switchedOff: false,
  limits: { cadenceHours: [2, 4, 8], newPerPassMax: 6, draftsPerPassMax: 3, waitingThresholdDays: 3 },
};

beforeEach(() => {
  vi.clearAllMocks();
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe('AmbientWatchView', () => {
  it('renders Auto-on state, source pills, personal context switch, and triggers Scan now', async () => {
    const onPatch = vi.fn();
    const onRunNow = vi.fn();

    await act(async () => {
      root.render(
        createElement(AmbientWatchView, {
          status: CONNECTED_STATUS,
          onPatch,
          onRunNow,
        }),
      );
    });

    expect(host.querySelector('[data-testid="ambient-watch-panel"]')).toBeTruthy();
    expect(host.textContent).toContain('Auto-on');
    expect(host.textContent).toContain('4 waiting on you');
    expect(host.textContent).toContain('Build cross-chat personal context');
    expect(host.textContent).toContain('Never drafts or sends emails unless you ask');
    expect(host.textContent).not.toContain('drafts follow-ups without sending');

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-ambient-source="documents"]')?.click();
    });
    expect(onPatch).toHaveBeenCalledWith({ sources: { documents: true } });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="ambient-watch-run-now"]')?.click();
    });
    expect(onRunNow).toHaveBeenCalledTimes(1);
  });

  it('returns null when switchedOff by instance ops lever', async () => {
    await act(async () => {
      root.render(
        createElement(AmbientWatchView, {
          status: { ...CONNECTED_STATUS, switchedOff: true },
          onPatch: vi.fn(),
          onRunNow: vi.fn(),
        }),
      );
    });
    expect(host.innerHTML).toBe('');
  });
});
