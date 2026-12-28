// @vitest-environment jsdom
/**
 * Ticket 6fd8edd6 — the Maximize / Restore decision follows BOTH inputs of the
 * panel's viewport maximum: the window's width and the sidebar's width. The
 * second one fires no resize event (the page republishes `--sidebar-open-w` on
 * the document element), which is exactly what an earlier version missed.
 */
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { usePanelViewport } from './use-panel-viewport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Probe() {
  const m = usePanelViewport();
  return createElement('span', { 'data-probe': '' }, `${m.viewport}/${m.sidebar}`);
}

/** Let a coalesced frame (and the mutation observer's microtask) land. */
const settle = async (ms = 120) => { await act(async () => { await new Promise((r) => setTimeout(r, ms)); }); };

describe('usePanelViewport (ticket 6fd8edd6)', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const origWidth = window.innerWidth;

  beforeEach(() => {
    document.documentElement.style.removeProperty('--sidebar-open-w');
    window.innerWidth = 1440;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    window.innerWidth = origWidth;
    document.documentElement.style.removeProperty('--sidebar-open-w');
    host.remove();
  });

  it('is unmeasured on the server (and so on the first client render), then measures after mount', async () => {
    document.documentElement.style.setProperty('--sidebar-open-w', '264px');
    expect(renderToString(createElement(Probe))).toContain('0/0'); // SSR: no effect has run
    await act(async () => { root.render(createElement(Probe)); });
    await settle();
    expect(host.textContent).toBe('1440/264');
  });

  it('follows a window resize', async () => {
    await act(async () => { root.render(createElement(Probe)); });
    await settle();
    expect(host.textContent).toBe('1440/0');
    window.innerWidth = 1024;
    await act(async () => { window.dispatchEvent(new Event('resize')); });
    await settle();
    expect(host.textContent).toBe('1024/0');
  });

  it('follows the sidebar width the page publishes, which fires no resize event', async () => {
    await act(async () => { root.render(createElement(Probe)); });
    await settle();
    expect(host.textContent).toBe('1440/0');
    await act(async () => { document.documentElement.style.setProperty('--sidebar-open-w', '264px'); });
    await settle();
    expect(host.textContent).toBe('1440/264'); // the viewport maximum drops from 1060 to 796
    await act(async () => { document.documentElement.style.setProperty('--sidebar-open-w', '0px'); });
    await settle();
    expect(host.textContent).toBe('1440/0');
  });

  it('stops observing the document element on unmount', async () => {
    const disconnect = vi.spyOn(MutationObserver.prototype, 'disconnect');
    await act(async () => { root.render(createElement(Probe)); });
    await settle();
    expect(disconnect).not.toHaveBeenCalled();
    await act(async () => { root.unmount(); });
    expect(disconnect).toHaveBeenCalledTimes(1);
    disconnect.mockRestore();
  });
});
