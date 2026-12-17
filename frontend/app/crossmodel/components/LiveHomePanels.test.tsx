// @vitest-environment jsdom
/**
 * G20 — LiveHomePanels component tests.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act, createElement } from 'react';
import type { HomePanel } from '@/lib/api/home-panels';
import { __setViewModeForTests } from '@/lib/view-mode';
import LiveHomePanels from './LiveHomePanels';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  __setViewModeForTests({ viewMode: 'minimal', isAdmin: false, debugMode: null });
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const SAMPLE_PANELS: HomePanel[] = [
  {
    id: 'panel-1',
    title: 'Open commitments',
    kind: 'commitments',
    refreshIntervalMin: 30,
    lastRefreshedAt: '2026-12-02T16:00:00.000Z',
    cachedSummary: '2 open commitments',
    createdAt: '2026-12-02T15:00:00.000Z',
    items: [
      { id: 'f-1', title: 'Reply to Sarah on contract redlines', subtitle: 'Waiting 3 days' },
      { id: 'f-2', title: 'Confirm Q4 vendor budget', subtitle: 'Due tomorrow' },
    ],
  },
  {
    id: 'panel-2',
    title: 'Active routines',
    kind: 'routines',
    refreshIntervalMin: 60,
    lastRefreshedAt: '2026-12-02T16:10:00.000Z',
    cachedSummary: '1 active routine',
    createdAt: '2026-12-02T15:05:00.000Z',
    items: [
      { id: 'r-1', title: 'Morning Brief', subtitle: 'Weekdays at 8:00 AM' },
    ],
  },
  {
    id: 'panel-3',
    title: 'Vendor renewals',
    kind: 'custom_prompt',
    prompt: 'Summarize my open vendor renewal threads',
    refreshIntervalMin: 30,
    lastRefreshedAt: null,
    cachedSummary: 'Ready — click Open to run this prompt with live tools.',
    createdAt: '2026-12-02T15:10:00.000Z',
    items: [],
  },
];

describe('LiveHomePanels', () => {
  it('renders nothing (zero clutter) for brand-new users when empty and showEmptyTrigger=false', async () => {
    await act(async () => {
      root.render(
        createElement(LiveHomePanels, {
          panels: [],
          showEmptyTrigger: false,
          onPin: vi.fn(),
          onRefresh: vi.fn(),
          onUnpin: vi.fn(),
          onOpen: vi.fn(),
        }),
      );
    });
    expect(host.innerHTML).toBe('');
  });

  it('shows only a subtle "+ Pin panel" trigger (no widget grid) when empty and showEmptyTrigger=true', async () => {
    const onPin = vi.fn().mockResolvedValue(true);

    await act(async () => {
      root.render(
        createElement(LiveHomePanels, {
          panels: [],
          showEmptyTrigger: true,
          onPin,
          onRefresh: vi.fn(),
          onUnpin: vi.fn(),
          onOpen: vi.fn(),
        }),
      );
    });

    expect(host.querySelector('[data-testid="live-home-panels-grid"]')).toBeNull();
    const trigger = host.querySelector<HTMLButtonElement>('[data-testid="live-home-panels-pin-trigger"]');
    expect(trigger).toBeTruthy();

    await act(async () => { trigger?.click(); });
    expect(host.querySelector('[data-testid="live-home-panels-picker"]')).toBeTruthy();

    const commitmentsBtn = host.querySelector<HTMLButtonElement>('[data-pin-preset="commitments"]');
    expect(commitmentsBtn).toBeTruthy();
    await act(async () => { commitmentsBtn?.click(); });
    expect(onPin).toHaveBeenCalledWith({ kind: 'commitments' });
  });

  it('pins a custom prompt panel via the inline picker form', async () => {
    const onPin = vi.fn().mockResolvedValue(true);

    await act(async () => {
      root.render(
        createElement(LiveHomePanels, {
          panels: [],
          showEmptyTrigger: true,
          onPin,
          onRefresh: vi.fn(),
          onUnpin: vi.fn(),
          onOpen: vi.fn(),
        }),
      );
    });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="live-home-panels-pin-trigger"]')?.click();
    });

    const inputs = host.querySelectorAll<HTMLInputElement>('[data-testid="live-home-panels-custom-form"] input');
    expect(inputs).toHaveLength(2);

    const setInputValue = (el: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };

    await act(async () => {
      setInputValue(inputs[0], 'Q4 Hiring');
      setInputValue(inputs[1], 'Summarize active candidate interviews this week');
    });

    const submitBtn = host.querySelector<HTMLButtonElement>('[data-action="submit-custom-panel"]');
    expect(submitBtn?.disabled).toBe(false);

    await act(async () => {
      host.querySelector<HTMLFormElement>('[data-testid="live-home-panels-custom-form"]')?.dispatchEvent(
        new Event('submit', { bubbles: true, cancelable: true }),
      );
    });

    expect(onPin).toHaveBeenCalledWith({
      kind: 'custom_prompt',
      title: 'Q4 Hiring',
      prompt: 'Summarize active candidate interviews this week',
    });
  });

  it('renders pinned panels with 1-click Open, Refresh, and Unpin actions and zero UUID leaks', async () => {
    const onRefresh = vi.fn();
    const onUnpin = vi.fn();
    const onOpen = vi.fn();

    await act(async () => {
      root.render(
        createElement(LiveHomePanels, {
          panels: SAMPLE_PANELS,
          onPin: vi.fn(),
          onRefresh,
          onUnpin,
          onOpen,
        }),
      );
    });

    expect(host.querySelector('[data-testid="live-home-panels-grid"]')).toBeTruthy();
    const cards = host.querySelectorAll<HTMLElement>('[data-home-panel-id]');
    expect(cards).toHaveLength(3);
    expect(host.textContent).toContain('Reply to Sarah on contract redlines');
    expect(host.textContent).toContain('Weekdays at 8:00 AM');
    expect(host.textContent).toContain('Ready — click Open to run this prompt with live tools.');
    expect(host.textContent).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);

    const firstCard = cards[0];
    await act(async () => {
      firstCard.querySelector<HTMLButtonElement>('[data-action="open-panel"]')?.click();
    });
    expect(onOpen).toHaveBeenCalledWith(SAMPLE_PANELS[0]);

    await act(async () => {
      firstCard.querySelector<HTMLButtonElement>('[data-action="refresh-panel"]')?.click();
    });
    expect(onRefresh).toHaveBeenCalledWith('panel-1');

    await act(async () => {
      firstCard.querySelector<HTMLButtonElement>('[data-action="unpin-panel"]')?.click();
    });
    expect(onUnpin).toHaveBeenCalledWith('panel-1');
  });

  it('hides the "+ Pin panel" trigger once the 6-panel cap is reached', async () => {
    const sixPanels: HomePanel[] = Array.from({ length: 6 }, (_, i) => ({
      id: `p-${i}`,
      title: `Panel ${i + 1}`,
      kind: 'custom_prompt',
      prompt: `Track ${i + 1}`,
      refreshIntervalMin: 30,
      lastRefreshedAt: null,
      createdAt: '2026-12-02T15:00:00.000Z',
    }));

    await act(async () => {
      root.render(
        createElement(LiveHomePanels, {
          panels: sixPanels,
          onPin: vi.fn(),
          onRefresh: vi.fn(),
          onUnpin: vi.fn(),
          onOpen: vi.fn(),
        }),
      );
    });

    expect(host.querySelectorAll('[data-home-panel-id]')).toHaveLength(6);
    expect(host.querySelector('[data-testid="live-home-panels-pin-trigger"]')).toBeNull();
  });

  it('supports pinning and rendering plaid and mcp live panels alongside existing kinds', async () => {
    const onPin = vi.fn().mockResolvedValue(true);

    const plaidAndMcpPanels: HomePanel[] = [
      {
        id: 'panel-plaid',
        title: 'Bank & spending',
        kind: 'plaid',
        refreshIntervalMin: 30,
        lastRefreshedAt: '2026-12-03T15:00:00.000Z',
        cachedSummary: '1 linked account across 1 institution.',
        createdAt: '2026-12-03T14:00:00.000Z',
        items: [
          { id: 'acct-1', title: 'Everyday Chequing', subtitle: 'TD Canada Trust · checking · CAD 4,210.50' },
        ],
      },
      {
        id: 'panel-mcp',
        title: 'Linear Backlog',
        kind: 'mcp',
        mcpServerId: 'srv-linear',
        refreshIntervalMin: 30,
        lastRefreshedAt: '2026-12-03T15:05:00.000Z',
        cachedSummary: 'Linear — Healthy (2 read-only tools available).',
        createdAt: '2026-12-03T14:05:00.000Z',
        items: [
          { id: 'srv-1', title: 'Linear', subtitle: 'Healthy · 2 read-only tools' },
        ],
      },
    ];

    await act(async () => {
      root.render(
        createElement(LiveHomePanels, {
          panels: plaidAndMcpPanels,
          onPin,
          onRefresh: vi.fn(),
          onUnpin: vi.fn(),
          onOpen: vi.fn(),
        }),
      );
    });

    expect(host.querySelector('[data-home-panel-kind="plaid"]')).toBeTruthy();
    expect(host.querySelector('[data-home-panel-kind="mcp"]')).toBeTruthy();
    expect(host.textContent).toContain('Everyday Chequing');
    expect(host.textContent).toContain('Healthy · 2 read-only tools');

    // Open picker and verify plaid & mcp preset buttons exist (disabled because already pinned)
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="live-home-panels-pin-trigger"]')?.click();
    });
    expect(host.querySelector<HTMLButtonElement>('[data-pin-preset="plaid"]')?.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('[data-pin-preset="mcp"]')?.disabled).toBe(true);

    // When empty, clicking plaid and mcp presets fires onPin({ kind: 'plaid' }) / onPin({ kind: 'mcp' })
    await act(async () => {
      root.render(
        createElement(LiveHomePanels, {
          panels: [],
          showEmptyTrigger: true,
          onPin,
          onRefresh: vi.fn(),
          onUnpin: vi.fn(),
          onOpen: vi.fn(),
        }),
      );
    });
    const plaidPreset = host.querySelector<HTMLButtonElement>('[data-pin-preset="plaid"]');
    expect(plaidPreset?.disabled).toBe(false);
    await act(async () => { plaidPreset?.click(); });
    expect(onPin).toHaveBeenCalledWith({ kind: 'plaid' });

    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="live-home-panels-pin-trigger"]')?.click();
    });
    const mcpPreset = host.querySelector<HTMLButtonElement>('[data-pin-preset="mcp"]');
    expect(mcpPreset?.disabled).toBe(false);
    await act(async () => { mcpPreset?.click(); });
    expect(onPin).toHaveBeenCalledWith({ kind: 'mcp' });
  });

  it('renders a Hide button in both empty and populated states and invokes onHideFromHome', async () => {
    const onHideFromHome = vi.fn();

    await act(async () => {
      root.render(
        createElement(LiveHomePanels, {
          panels: [],
          showEmptyTrigger: true,
          onPin: vi.fn(),
          onRefresh: vi.fn(),
          onUnpin: vi.fn(),
          onOpen: vi.fn(),
          onHideFromHome,
        }),
      );
    });

    const emptyHide = host.querySelector<HTMLButtonElement>('[data-testid="live-home-panels-hide"]');
    expect(emptyHide).toBeTruthy();
    await act(async () => { emptyHide?.click(); });
    expect(onHideFromHome).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        createElement(LiveHomePanels, {
          panels: SAMPLE_PANELS,
          onPin: vi.fn(),
          onRefresh: vi.fn(),
          onUnpin: vi.fn(),
          onOpen: vi.fn(),
          onHideFromHome,
        }),
      );
    });

    const populatedHide = host.querySelector<HTMLButtonElement>('[data-testid="live-home-panels-hide"]');
    expect(populatedHide).toBeTruthy();
    const unpinBtn = host.querySelector<HTMLButtonElement>('[data-action="unpin-panel"]');
    expect(unpinBtn?.textContent).toContain('Unpin');
    await act(async () => { populatedHide?.click(); });
    expect(onHideFromHome).toHaveBeenCalledTimes(2);
  });
});
