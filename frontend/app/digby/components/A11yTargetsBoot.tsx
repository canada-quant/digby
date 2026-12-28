'use client';

/**
 * Ticket dc5961ff — applies the account-level "large hit targets"
 * accessibility mode to <html> for every /crossmodel route. Order:
 *   1. the localStorage cache (last known value) so the mode holds across
 *      page loads without waiting on the network;
 *   2. the live preferences read — the source of truth (the cache only
 *      bridges page loads; a key absent on an older backend leaves it be);
 *   3. live updates: the same-tab event (Account → Appearance's toggle, via
 *      lib/a11y/large-targets.ts) and the cross-tab storage event keep an
 *      already-open page in step.
 * The mode itself is a class (dg-a11y-lg, globals.css) that grows marked
 * controls to ≥ 44px — sizes change, so a late apply causes a visible
 * resize; the cache-first read below keeps that window as short as possible.
 * Renders nothing.
 */
import { useEffect } from 'react';
import { preferencesApi } from '@/lib/api/digby';
import { applyLargeTargets, LARGE_TARGETS_CLASS, LARGE_TARGETS_EVENT, LARGE_TARGETS_STORAGE_KEY, readCachedLargeTargets } from '@/lib/a11y/large-targets';

export default function A11yTargetsBoot() {
  useEffect(() => {
    let alive = true;
    // 1) cache first — bridge the page load.
    const cached = readCachedLargeTargets();
    if (cached !== null) applyLargeTargets(cached);
    // 2) the live preference (source of truth; fail-open to the cached value).
    // Skip when signed out so guest pages do not fire an unnecessary 401 on boot.
    let hasToken = true;
    try {
      if (typeof window !== 'undefined' && !window.localStorage.getItem('accessToken')) hasToken = false;
    } catch { /* storage blocked */ }
    if (hasToken) {
      preferencesApi.get()
        .then((p) => {
          if (alive && typeof p.a11yLargeTargetsEnabled === 'boolean') applyLargeTargets(p.a11yLargeTargetsEnabled);
        })
        .catch(() => {
          /* offline / signed out: the cached value stands */
        });
    }
    // 3) live updates in this tab and across tabs.
    const onEvent = (e: Event) => {
      const enabled = (e as CustomEvent<{ enabled: boolean }>).detail?.enabled;
      if (typeof enabled === 'boolean') {
        document.documentElement.classList.toggle(LARGE_TARGETS_CLASS, enabled);
      }
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === LARGE_TARGETS_STORAGE_KEY) {
        document.documentElement.classList.toggle(LARGE_TARGETS_CLASS, e.newValue === '1');
      }
    };
    window.addEventListener(LARGE_TARGETS_EVENT, onEvent);
    window.addEventListener('storage', onStorage);
    return () => {
      alive = false;
      window.removeEventListener(LARGE_TARGETS_EVENT, onEvent);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  return null;
}
