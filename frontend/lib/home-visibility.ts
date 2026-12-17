'use client';

/**
 * Client cache + same-tab/cross-tab sync for Home screen panel visibility
 * (`homeTaskBoardVisible`, `homeLivePanelsVisible`), mirroring the server
 * preferences exposed on `GET / PUT /api/crossmodel/preferences`.
 *
 * Caching in `localStorage` prevents a flash of hidden panels on initial paint
 * before `preferencesApi.get()` resolves; server values always reconcile on load.
 */

export interface HomeVisibilityState {
  homeTaskBoardVisible: boolean;
  homeLivePanelsVisible: boolean;
}

export const DEFAULT_HOME_VISIBILITY: Readonly<HomeVisibilityState> = Object.freeze({
  homeTaskBoardVisible: true,
  homeLivePanelsVisible: true,
});

export const HOME_VISIBILITY_STORAGE_KEY = 'digby-home-visibility';
export const HOME_VISIBILITY_EVENT = 'digby:home-visibility-changed';

export function readCachedHomeVisibility(): HomeVisibilityState {
  if (typeof window === 'undefined') return { ...DEFAULT_HOME_VISIBILITY };
  try {
    const raw = window.localStorage.getItem(HOME_VISIBILITY_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_HOME_VISIBILITY };
    const parsed = JSON.parse(raw) as Partial<HomeVisibilityState> | null;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_HOME_VISIBILITY };
    return {
      homeTaskBoardVisible: parsed.homeTaskBoardVisible !== false,
      homeLivePanelsVisible: parsed.homeLivePanelsVisible !== false,
    };
  } catch {
    return { ...DEFAULT_HOME_VISIBILITY };
  }
}

export function writeCachedHomeVisibility(next: HomeVisibilityState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(HOME_VISIBILITY_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* private mode / storage blocked */
  }
  try {
    window.dispatchEvent(new CustomEvent(HOME_VISIBILITY_EVENT, { detail: next }));
  } catch {
    /* ignore */
  }
}
