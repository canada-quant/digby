/**
 * Workspace-panel width limits (ticket 6fd8edd6) — the JS mirror of the CSS
 * clamp on `--panel-eff-w` in CodeSessionView.
 *
 * The panel's CSS width is `min(var(--panel-w), max(280px, calc(100vw -
 * var(--sidebar-open-w, 0px) - 380px)))`: a stored width may be anything, but
 * the chat column always keeps 380px. That clamp lives in CSS, so the JS side
 * (a "Maximize" control) must compute the same number to hand the rail a width
 * the stylesheet will not shrink — and so the page-level pill offset
 * (`--panel-open-w`, hoisted in px) matches what is actually on screen.
 *
 * `code-session-view.panel-resize.6fd8edd6.test.ts` pins the CSS expression to
 * these constants, so the two cannot drift apart silently.
 */

/** Narrowest the panel renders (CSS: `max(280px, …)`). */
export const PANEL_MIN_PX = 280;
/** Width the chat column always keeps (CSS: `… - 380px`). */
export const PANEL_CHAT_MIN_PX = 380;
/**
 * Hard cap for a drag or a maximize on very wide viewports: without it a 4K
 * screen would let the panel cover everything but the chat's minimum.
 */
export const PANEL_MAX_PX = 1600;

/**
 * The widest the workspace panel can be on a viewport — the same number the
 * CSS clamp allows. Pure.
 */
export function panelMaxWidthForViewport(viewportWidth: number, sidebarOpenWidth: number): number {
  // A non-finite sidebar width (unset var read as NaN) must never reach a
  // `NaNpx` CSS width — treat it as closed.
  const sidebar = Number.isFinite(sidebarOpenWidth) ? Math.max(0, sidebarOpenWidth) : 0;
  const byChat = viewportWidth - sidebar - PANEL_CHAT_MIN_PX;
  return Math.max(PANEL_MIN_PX, Math.min(PANEL_MAX_PX, Number.isFinite(byChat) ? byChat : PANEL_MIN_PX));
}

/** What the workspace panel's Maximize / Restore control can do right now. */
export type PanelMaximizeAction = 'maximize' | 'restore' | 'none';

/**
 * Decide from GEOMETRY what the Maximize / Restore control can do (conductor
 * review of ticket 6fd8edd6 — the label used to follow a flag kept in memory):
 *
 *   maximize — the panel renders narrower than the viewport allows;
 *   restore  — the panel already renders at its widest AND there is a narrower
 *              width to go back to (`restoreWidth`: the width before the last
 *              maximize, else the rail's default). Also the case after a reload
 *              with a wide stored width.
 *   none     — already the widest this window allows, with nothing narrower to
 *              return to (a narrow desktop window): the control must not read
 *              "Restore" when nothing on screen can change.
 *
 * Pure; the viewport is read by the caller.
 */
export function panelMaximizeAction(renderedWidth: number, viewportMax: number, restoreWidth: number): PanelMaximizeAction {
  // 1px of tolerance: the CSS clamp and this mirror must agree on "at the widest".
  if (renderedWidth < viewportMax - 1) return 'maximize';
  return restoreWidth < viewportMax - 1 ? 'restore' : 'none';
}

/**
 * The widest the panel may be on the LIVE viewport — the number a Maximize /
 * Restore decision is made against. PANEL_MIN_PX when there is no DOM (SSR):
 * only a label depends on it, and the toggle re-reads the viewport when clicked.
 */
export function livePanelMaxWidth(): number {
  if (typeof window === 'undefined') return PANEL_MIN_PX;
  return panelMaxWidthForViewport(window.innerWidth, sidebarOpenWidthPx(document));
}

/**
 * The hoisted `--sidebar-open-w` (px) from the document element — the page
 * publishes the open left sidebar's width there — or 0 when it is unset, closed
 * or there is no DOM (SSR, tests).
 */
export function sidebarOpenWidthPx(doc: Pick<Document, 'documentElement'> | null | undefined): number {
  if (!doc || typeof getComputedStyle !== 'function') return 0;
  const raw = getComputedStyle(doc.documentElement).getPropertyValue('--sidebar-open-w');
  const px = Number.parseFloat(raw);
  return Number.isFinite(px) && px > 0 ? px : 0;
}
