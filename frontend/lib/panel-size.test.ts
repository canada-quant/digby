/**
 * Ticket 6fd8edd6 — the JS mirror of the panel's CSS clamp, and the rail
 * method behind Maximize / Restore.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { PANEL_CHAT_MIN_PX, PANEL_MAX_PX, PANEL_MIN_PX, livePanelMaxWidth, panelMaxWidthForViewport, panelMaximizeAction, sidebarOpenWidthPx } from './panel-size';
import { clampWidth } from './use-resizable';

describe('panelMaxWidthForViewport — mirrors the CSS clamp on --panel-eff-w', () => {
  it('leaves the chat its minimum and follows the sidebar', () => {
    expect(panelMaxWidthForViewport(1440, 264)).toBe(1440 - 264 - PANEL_CHAT_MIN_PX); // 796
    expect(panelMaxWidthForViewport(1440, 0)).toBe(1060);
  });

  it('never drops below the panel minimum on a narrow viewport', () => {
    expect(panelMaxWidthForViewport(768, 264)).toBe(PANEL_MIN_PX);
    expect(panelMaxWidthForViewport(320, 264)).toBe(PANEL_MIN_PX);
  });

  it('caps at PANEL_MAX_PX on very wide viewports', () => {
    expect(panelMaxWidthForViewport(3840, 0)).toBe(PANEL_MAX_PX);
    expect(PANEL_MAX_PX).toBeLessThanOrEqual(3840 - PANEL_CHAT_MIN_PX);
  });

  it('tolerates a missing / negative sidebar width', () => {
    expect(panelMaxWidthForViewport(1440, -5)).toBe(panelMaxWidthForViewport(1440, 0));
    // A NaN must never become a NaNpx width: it reads as a closed sidebar.
    expect(panelMaxWidthForViewport(1440, Number.NaN)).toBe(panelMaxWidthForViewport(1440, 0));
    expect(Number.isFinite(panelMaxWidthForViewport(Number.NaN, 264))).toBe(true);
  });
});

describe('sidebarOpenWidthPx — reads the page-published sidebar width', () => {
  const orig = globalThis.getComputedStyle;
  afterEach(() => { globalThis.getComputedStyle = orig; });

  it('is 0 without a document or a getComputedStyle (SSR)', () => {
    expect(sidebarOpenWidthPx(null)).toBe(0);
    expect(sidebarOpenWidthPx(undefined)).toBe(0);
  });

  it('reads the px value the page hoisted onto the document element', () => {
    const doc = { documentElement: {} } as Pick<Document, 'documentElement'>;
    globalThis.getComputedStyle = (() => ({ getPropertyValue: (name: string) => (name === '--sidebar-open-w' ? '264px' : '') })) as unknown as typeof getComputedStyle;
    expect(sidebarOpenWidthPx(doc)).toBe(264);
  });

  it('is 0 when the var is unset or not a positive px value', () => {
    const doc = { documentElement: {} } as Pick<Document, 'documentElement'>;
    for (const raw of ['', '0px', '  ', '-12px', 'auto']) {
      globalThis.getComputedStyle = (() => ({ getPropertyValue: () => raw })) as unknown as typeof getComputedStyle;
      expect(sidebarOpenWidthPx(doc)).toBe(0);
    }
  });
});

describe('the rail clamp used by Maximize', () => {
  it('a maximized width is inside the rail bounds the hook is configured with', () => {
    for (const vw of [768, 1024, 1280, 1440, 1920, 2560, 3840]) {
      const w = panelMaxWidthForViewport(vw, 264);
      expect(clampWidth(w, PANEL_MIN_PX, PANEL_MAX_PX)).toBe(w);
    }
  });
});

describe('panelMaximizeAction — Maximize / Restore follows the screen, not a flag kept in memory (conductor review)', () => {
  it('a panel narrower than the viewport allows can maximize', () => {
    expect(panelMaximizeAction(320, 1060, 320)).toBe('maximize');
    expect(panelMaximizeAction(1058, 1060, 320)).toBe('maximize');
  });

  it('at the widest with a narrower width to return to, it restores — also after a reload, where only the default is left to return to', () => {
    expect(panelMaximizeAction(1060, 1060, 320)).toBe('restore');
    expect(panelMaximizeAction(1060, 1060, 480)).toBe('restore');
    expect(panelMaximizeAction(1059.5, 1060, 320)).toBe('restore'); // 1px of tolerance on "at the widest"
    // …but a return width within that tolerance of the widest is not a narrower one.
    expect(panelMaximizeAction(1060, 1060, 1059.5)).toBe('none');
  });

  it('on a narrow desktop window nothing can change, so the control must not read "Restore"', () => {
    // A stored 320 on a viewport that allows only 280: the panel already renders at 280.
    expect(panelMaximizeAction(280, 280, 320)).toBe('none');
    expect(panelMaximizeAction(280, 280, 280)).toBe('none');
  });

  it('livePanelMaxWidth is the viewport maximum — the panel minimum only where there is no DOM', () => {
    // No DOM (SSR): only a label depends on it.
    const hadWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const hadDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
    const hadGcs = globalThis.getComputedStyle;
    try {
      expect(livePanelMaxWidth()).toBe(PANEL_MIN_PX);
      // A 1440 viewport with the 264px sidebar open: the same number the CSS clamp allows.
      Object.defineProperty(globalThis, 'window', { value: { innerWidth: 1440 }, configurable: true, writable: true });
      Object.defineProperty(globalThis, 'document', { value: { documentElement: {} }, configurable: true, writable: true });
      globalThis.getComputedStyle = (() => ({ getPropertyValue: (name: string) => (name === '--sidebar-open-w' ? '264px' : '') })) as unknown as typeof getComputedStyle;
      expect(livePanelMaxWidth()).toBe(1440 - 264 - PANEL_CHAT_MIN_PX); // 796
    } finally {
      if (hadWindow) Object.defineProperty(globalThis, 'window', hadWindow); else delete (globalThis as { window?: unknown }).window;
      if (hadDocument) Object.defineProperty(globalThis, 'document', hadDocument); else delete (globalThis as { document?: unknown }).document;
      globalThis.getComputedStyle = hadGcs;
    }
  });
});
