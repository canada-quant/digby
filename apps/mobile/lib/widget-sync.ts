/**
 * Keep the widgets, the Shortcuts agent list and the Android launcher
 * shortcuts current (SUP-8). Called:
 *
 *   - when the app comes to the foreground (lib/app-sync.ts),
 *   - when a push that changes counts arrives (data.widget === '1'; in the
 *     foreground via the received listener, in the background via the
 *     background-notification task in lib/background.ts),
 *   - from the background task (expo-background-task: WorkManager on Android,
 *     BGTaskScheduler on iOS — the OS decides when; at most every ~15 min),
 *   - after sign-out (a signed-out snapshot: no agent data left behind).
 *
 * One GET /named-agents/widget-summary (counts only, ETag-cacheable). The
 * snapshot goes through lib/widget-snapshot.ts's allow-list on its way to
 * shared storage.
 */

import * as SecureStore from 'expo-secure-store';
import { fetchAgents, type DigbyApiClient, type WidgetSummary } from '@digby/api';
import { APP_LOCALE, translate } from './i18n';
import { parsePinned, PINNED_AGENTS_KEY, shortcutsForPinned } from './pinned-agents';
import { signedOutSnapshot, toWidgetSnapshot, type WidgetLabels } from './widget-snapshot';
import { writeWidgetSnapshot } from './widget-storage';
import * as DigbyNative from '../modules/digby-native';

function labels(): WidgetLabels {
  return {
    active: translate('widget', 'active'),
    paused: translate('widget', 'paused'),
    stopped: translate('widget', 'stopped'),
    findings: translate('widget', 'findings'),
    approvals: translate('widget', 'approvals'),
    lastActivity: translate('widget', 'lastActivity'),
    never: translate('widget', 'never'),
    pickAgent: translate('widget', 'pickAgent'),
    signedOut: translate('widget', 'signedOut'),
    noAgents: translate('widget', 'noAgents'),
  };
}

let inFlight: Promise<WidgetSummary | null> | null = null;

/** Fetch the summary and write every derived surface. Never throws; returns the summary (or null). */
export function refreshWidgets(client: DigbyApiClient): Promise<WidgetSummary | null> {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const summary = await fetchAgents(client).widgetSummary();
      await writeWidgetSnapshot(toWidgetSnapshot(summary, { locale: APP_LOCALE, labels: labels() }));
      await syncLauncherShortcuts(summary.agents);
      return summary;
    } catch {
      return null; // offline / signed out: the widgets keep the last good snapshot
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Sign-out: no agent names or counts stay in shared storage; no agent shortcuts stay on the launcher. */
export async function clearWidgets(): Promise<void> {
  try {
    await writeWidgetSnapshot(signedOutSnapshot({ locale: APP_LOCALE, labels: labels() }));
    DigbyNative.clearAgentShortcuts();
  } catch {
    /* best-effort */
  }
}

export async function readPinnedAgents(): Promise<string[]> {
  try {
    return parsePinned(await SecureStore.getItemAsync(PINNED_AGENTS_KEY));
  } catch {
    return [];
  }
}

export async function savePinnedAgents(ids: string[], agents: Array<{ id: string; name: string; emoji?: string | null }>): Promise<void> {
  await SecureStore.setItemAsync(PINNED_AGENTS_KEY, JSON.stringify(ids)).catch(() => {});
  await syncLauncherShortcuts(agents, ids);
}

/** Android dynamic shortcuts for pinned agents (no-op on iOS, where App Shortcuts cover it). */
async function syncLauncherShortcuts(agents: Array<{ id: string; name: string; emoji?: string | null }>, pinned?: string[]): Promise<void> {
  if (!DigbyNative.isAvailable) return;
  DigbyNative.setAgentShortcuts(shortcutsForPinned(pinned ?? (await readPinnedAgents()), agents));
}
