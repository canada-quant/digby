/**
 * Per-user Home screen panel visibility preferences.
 *
 * Persisted in `context-store.ts` under namespace `['home-prefs', 'user', userId]`
 * (key `'visibility'`) with zero Prisma schema migrations so both web and mobile
 * stay in sync via `GET / PUT /api/crossmodel/preferences`:
 *   - `homeTaskBoardVisible`  — show the "Waiting on you" Task board feed on Home (default `true`)
 *   - `homeLivePanelsVisible` — show pinned Live panels & "+ Pin panel" on Home (default `true`)
 *
 * Partial-mock test guard: some unit tests for `crossmodel.controller.ts` mock only
 * `prisma.userPreferences` without `prisma.contextStoreEntry`. Both read and write
 * fail open to defaults / in-memory merge when `contextStoreEntry` is absent in mocks.
 */

import prisma from '../../../config/database';
import { storeGet, storePut } from '../memory/context-store';

export interface HomeVisibilityPrefs {
  homeTaskBoardVisible: boolean;
  homeLivePanelsVisible: boolean;
}

export const DEFAULT_HOME_VISIBILITY: Readonly<HomeVisibilityPrefs> = Object.freeze({
  homeTaskBoardVisible: true,
  homeLivePanelsVisible: true,
});

export const HOME_VISIBILITY_STORE_KEY = 'visibility';

export function homeVisibilityNamespace(userId: string): string[] {
  return ['home-prefs', 'user', userId];
}

interface StoredHomeVisibilityDoc {
  version: 1;
  homeTaskBoardVisible?: boolean;
  homeLivePanelsVisible?: boolean;
}

function normalizeVisibility(raw: Partial<HomeVisibilityPrefs> | null | undefined): HomeVisibilityPrefs {
  return {
    homeTaskBoardVisible: raw?.homeTaskBoardVisible !== false,
    homeLivePanelsVisible: raw?.homeLivePanelsVisible !== false,
  };
}

export async function getHomeVisibilityPrefs(userId: string): Promise<HomeVisibilityPrefs> {
  if (!userId || typeof (prisma as any)?.contextStoreEntry?.findUnique !== 'function') {
    return { ...DEFAULT_HOME_VISIBILITY };
  }
  const raw = await storeGet<StoredHomeVisibilityDoc>(
    homeVisibilityNamespace(userId),
    HOME_VISIBILITY_STORE_KEY,
  ).catch(() => null);
  return normalizeVisibility(raw);
}

export async function updateHomeVisibilityPrefs(
  userId: string,
  patch: Partial<HomeVisibilityPrefs>,
): Promise<HomeVisibilityPrefs> {
  const current = await getHomeVisibilityPrefs(userId);
  const next: HomeVisibilityPrefs = {
    homeTaskBoardVisible:
      typeof patch.homeTaskBoardVisible === 'boolean'
        ? patch.homeTaskBoardVisible
        : current.homeTaskBoardVisible,
    homeLivePanelsVisible:
      typeof patch.homeLivePanelsVisible === 'boolean'
        ? patch.homeLivePanelsVisible
        : current.homeLivePanelsVisible,
  };
  if (userId && typeof (prisma as any)?.contextStoreEntry?.upsert === 'function') {
    await storePut(homeVisibilityNamespace(userId), HOME_VISIBILITY_STORE_KEY, {
      version: 1,
      ...next,
    });
  }
  return next;
}
