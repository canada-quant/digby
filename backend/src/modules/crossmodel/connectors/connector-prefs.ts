/**
 * AGT-7 — the per-user COMPUTER-CONTROL FALLBACK setting:
 *
 *   "Use my computer or the browser for apps without a connector"
 *     off   — never offered: Digby says there is no connector and points to the
 *             catalogue / "Request a connector";
 *     ask   — Digby OFFERS to do it on the paired computer or in the browser
 *             and waits for a yes (the default);
 *     allow — standing permission: Digby uses the computer / browser directly,
 *             still under the approval rules (SUP-1) and the device's own
 *             computer-use consent.
 *
 * NO MIGRATION: one context-store row per user (namespace ['connector-prefs'],
 * key = user id), the ['user', id, 'coding-prefs'] precedent.
 */

import { storeGet, storePut } from '../memory/context-store';

export const FALLBACK_MODES = ['off', 'ask', 'allow'] as const;
export type FallbackMode = (typeof FALLBACK_MODES)[number];
export const DEFAULT_FALLBACK_MODE: FallbackMode = 'ask';

export const PREFS_NS = ['connector-prefs'];

export interface ConnectorPrefs { fallback: FallbackMode }

export function isFallbackMode(x: unknown): x is FallbackMode {
  return typeof x === 'string' && (FALLBACK_MODES as readonly string[]).includes(x);
}

/** The user's setting; the default when unset or unreadable. Never throws. */
export async function getConnectorPrefs(userId: string): Promise<ConnectorPrefs> {
  try {
    const row = await storeGet<{ fallback?: unknown }>(PREFS_NS, userId);
    return { fallback: isFallbackMode(row?.fallback) ? row!.fallback as FallbackMode : DEFAULT_FALLBACK_MODE };
  } catch {
    return { fallback: DEFAULT_FALLBACK_MODE };
  }
}

export async function setConnectorPrefs(userId: string, prefs: ConnectorPrefs): Promise<ConnectorPrefs> {
  if (!isFallbackMode(prefs.fallback)) throw new Error('fallback must be off, ask or allow');
  await storePut(PREFS_NS, userId, { fallback: prefs.fallback, updatedAt: new Date().toISOString() });
  return { fallback: prefs.fallback };
}
