'use client';
/**
 * Ticket 6fd8edd6 — the two inputs of the workspace panel's viewport maximum,
 * kept current for the Maximize / Restore control.
 *
 * The panel's widest width is `viewport - sidebar - chat minimum` (see
 * panelMaxWidthForViewport). The viewport changes with a window `resize`. The
 * sidebar's width does NOT fire any event: the page republishes
 * `--sidebar-open-w` on the document element when the sidebar opens, closes or
 * is dragged (app/digby/page.tsx). A control that re-measured only on resize
 * went stale the moment the sidebar opened, and on a narrow window then read
 * "Maximize" while nothing on screen could change (independent review of the
 * fix round).
 *
 * So: measure after mount (0 / 0 until then — SSR and the first render agree),
 * re-measure on resize and whenever the document element's inline style
 * changes, and coalesce a burst (a window drag-resize) to one update per frame.
 * The state object only changes when a number actually changes, so an event
 * that changes nothing re-renders nobody.
 */
import { useEffect, useState } from 'react';
import { sidebarOpenWidthPx } from './panel-size';

export interface PanelViewport {
  /** `window.innerWidth` in px; 0 until measured. */
  viewport: number;
  /** The page-published `--sidebar-open-w` in px (0 when the sidebar is closed). */
  sidebar: number;
}

export function usePanelViewport(): PanelViewport {
  const [metrics, setMetrics] = useState<PanelViewport>({ viewport: 0, sidebar: 0 });
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setMetrics((m) => {
      const next = { viewport: window.innerWidth, sidebar: sidebarOpenWidthPx(document) };
      return next.viewport === m.viewport && next.sidebar === m.sidebar ? m : next;
    });
    sync();
    let frame = 0;
    const schedule = () => {
      if (typeof requestAnimationFrame !== 'function') { sync(); return; }
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; sync(); });
    };
    window.addEventListener('resize', schedule);
    let observer: MutationObserver | undefined;
    if (typeof MutationObserver !== 'undefined' && document.documentElement) {
      observer = new MutationObserver(schedule);
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });
    }
    return () => {
      window.removeEventListener('resize', schedule);
      if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, []);
  return metrics;
}
