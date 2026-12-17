'use client';

/**
 * Ticket dc5961ff — the account-level "large hit targets" accessibility mode
 * (user_preferences.a11yLargeTargetsEnabled), client half.
 *
 * The mode is ONE class on <html> (LARGE_TARGETS_CLASS → `dg-a11y-lg`, defined
 * in frontend/app/globals.css): it grows the REAL size of the shared
 * interactive primitives carrying the `.dg-a11y-hit` marker (Button, Switch)
 * to a ≥ 44px minimum (WCAG 2.5.8 target size) — the tappable region is the
 * visible control. Opt-in ⇒ bigger controls and the reflow they cause are
 * exactly what the user asked for. This module owns applying it: it writes
 * the class + a localStorage cache (so the NEXT page load applies the mode
 * before the preferences request resolves) and dispatches a same-tab event so
 * an already-open page follows a toggle immediately; cross-tab sync rides the
 * browser's storage event (see A11yTargetsBoot).
 *
 * Server half: GET / PUT /api/crossmodel/preferences
 * { a11yLargeTargetsEnabled } and the agent set_preferences tool (an in-chat
 * "make the buttons bigger" persists it — a live user turn is required
 * server-side, a machine wake may not flip it).
 *
 * Deliberately NOT here: scrollbar lane styling (db5dca7e's `.scrollbar-lg`
 * owns that) and follow-up suggestion chips (110e5fee owns those) — sibling
 * surfaces, kept in their own lanes.
 */

export const LARGE_TARGETS_CLASS = 'dg-a11y-lg';
export const LARGE_TARGETS_STORAGE_KEY = 'digby-a11y-large-targets';

/** The same-tab event A11yTargetsBoot listens for (detail: { enabled }). */
export const LARGE_TARGETS_EVENT = 'digby:a11y-large-targets';

export function applyLargeTargets(enabled: boolean): void {
  if (typeof document === 'undefined') return;
  document.documentElement.classList.toggle(LARGE_TARGETS_CLASS, enabled);
  try {
    window.localStorage.setItem(LARGE_TARGETS_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    /* private mode / storage blocked — the class still applies for this page */
  }
  window.dispatchEvent(new CustomEvent(LARGE_TARGETS_EVENT, { detail: { enabled } }));
}

/** The last-known value ('1' | '0'), or null when never cached / storage blocked. */
export function readCachedLargeTargets(): boolean | null {
  if (typeof window === 'undefined') return null;
  try {
    const v = window.localStorage.getItem(LARGE_TARGETS_STORAGE_KEY);
    if (v === '1') return true;
    if (v === '0') return false;
  } catch {
    /* ignore */
  }
  return null;
}
