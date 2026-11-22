/**
 * Settings → Notifications (SUP-8). Saved on the server
 * (PUT /push/mobile/prefs) and applied there before anything is sent:
 *
 *   - account-wide switches: findings, decisions needing you, approvals,
 *     finished hand-offs, finished chat runs;
 *   - per agent: the same four (an agent can differ from the default);
 *   - quiet hours (in this phone's time zone) — the inbox still collects
 *     everything;
 *   - show previews (default OFF: a title and counts only on the lock screen).
 *
 * Plus the OS permission state, with a way to turn it on.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { Linking, ScrollView, StyleSheet, Text, View } from 'react-native';
import * as Notifications from 'expo-notifications';
import type { AgentPushCategory, MobilePushPrefs, MobilePushPrefsPatch, WidgetSummaryAgent } from '@digby/api';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useLocale, useT } from '../lib/i18n';
import { AGENT_CATEGORIES, agentTogglePatch, applyPatch, effective, hasOverrides, quietHoursPatch, stepHour } from '../lib/push-prefs';
import { hourLabel } from '../lib/format';
import { registerExpoPushTokenIfGranted } from '../lib/push';
import { refreshWidgets } from '../lib/widget-sync';
import { Button, Card, CenteredState, SectionHeader, ToggleRow } from '../components/ui';

function deviceTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone ?? null;
  } catch {
    return null;
  }
}

export default function NotificationSettings() {
  const { push, api } = useAuth();
  const { colors } = useTheme();
  const t = useT('notifications');
  const tc = useT('common');
  const locale = useLocale();
  const [prefs, setPrefs] = useState<MobilePushPrefs | null>(null);
  const [agents, setAgents] = useState<WidgetSummaryAgent[]>([]);
  const [granted, setGranted] = useState<boolean | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [saveError, setSaveError] = useState<string | undefined>();

  const load = useCallback(async () => {
    try {
      const [p, summary, perm] = await Promise.all([push.getMobilePrefs(), refreshWidgets(api), Notifications.getPermissionsAsync()]);
      setPrefs(p);
      setAgents(summary?.agents ?? []);
      setGranted(perm.granted);
      setError(undefined);
    } catch {
      setError(t('loadFailed'));
    }
  }, [push, api, t]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Optimistic: apply locally, save, roll back on failure. */
  const save = async (patch: MobilePushPrefsPatch) => {
    if (!prefs) return;
    const before = prefs;
    setPrefs(applyPatch(prefs, patch));
    setSaveError(undefined);
    try {
      setPrefs(await push.saveMobilePrefs(patch));
    } catch {
      setPrefs(before);
      setSaveError(t('saveFailed'));
    }
  };

  const turnOn = async () => {
    const r = await Notifications.requestPermissionsAsync().catch(() => null);
    if (r?.granted) {
      setGranted(true);
      void registerExpoPushTokenIfGranted(api);
    } else {
      void Linking.openSettings().catch(() => {});
    }
  };

  if (!prefs) return error ? <CenteredState title={tc('errorTitle')} body={error} actionLabel={tc('retry')} onAction={() => void load()} /> : <CenteredState loading />;

  const quiet = prefs.quietHours;
  const tz = deviceTimeZone();
  const setQuiet = (start: number | null, end: number | null) => void save(quietHoursPatch(start, end, tz));
  const catLabel = (c: AgentPushCategory) => t(c);

  return (
    <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={styles.content}>
      {granted === false ? (
        <Card style={{ borderColor: colors.warning }}>
          <Text style={[styles.body, { color: colors.text }]}>{t('permissionOff')}</Text>
          <Button label={t('turnOn')} onPress={() => void turnOn()} style={{ alignSelf: 'flex-start' }} />
        </Card>
      ) : null}
      {saveError ? (
        <Text style={[styles.body, { color: colors.danger, paddingHorizontal: 4 }]} accessibilityRole="alert">
          {saveError}
        </Text>
      ) : null}

      <SectionHeader title={t('previews')} />
      <Card>
        <ToggleRow label={t('previews')} hint={t('previewsHint')} value={prefs.showPreviews} onValueChange={(v) => void save({ showPreviews: v })} />
        <Text style={[styles.hint, { color: colors.textMuted }]}>{t('lockScreenNote')}</Text>
      </Card>

      <SectionHeader title={t('quietHours')} />
      <Card>
        <ToggleRow
          label={t('quietHours')}
          hint={t('quietHoursHint')}
          value={!!quiet}
          onValueChange={(v) => (v ? setQuiet(22, 7) : setQuiet(null, null))}
        />
        {quiet ? (
          <View style={{ gap: 8 }}>
            {(['startHour', 'endHour'] as const).map((k) => (
              <View key={k} style={styles.hourRow}>
                <Text style={[styles.body, { color: colors.text, flex: 1 }]}>{k === 'startHour' ? t('quietFrom') : t('quietTo')}</Text>
                <Button
                  label="−"
                  variant="secondary"
                  accessibilityLabel={`${k === 'startHour' ? t('quietFrom') : t('quietTo')}: ${t('quietEarlier')}`}
                  onPress={() => setQuiet(k === 'startHour' ? stepHour(quiet.startHour, -1) : quiet.startHour, k === 'endHour' ? stepHour(quiet.endHour, -1) : quiet.endHour)}
                />
                <Text style={[styles.hour, { color: colors.text }]} accessibilityLiveRegion="polite">
                  {hourLabel(quiet[k], locale)}
                </Text>
                <Button
                  label="+"
                  variant="secondary"
                  accessibilityLabel={`${k === 'startHour' ? t('quietFrom') : t('quietTo')}: ${t('quietLater')}`}
                  onPress={() => setQuiet(k === 'startHour' ? stepHour(quiet.startHour, 1) : quiet.startHour, k === 'endHour' ? stepHour(quiet.endHour, 1) : quiet.endHour)}
                />
              </View>
            ))}
          </View>
        ) : null}
      </Card>

      <SectionHeader title={t('allAgents')} />
      <Card>
        <Text style={[styles.hint, { color: colors.textMuted }]}>{t('allAgentsHint')}</Text>
        {AGENT_CATEGORIES.map((c) => (
          <ToggleRow key={c} label={catLabel(c)} value={prefs.categories[c] !== false} onValueChange={(v) => void save({ categories: { [c]: v } })} />
        ))}
        <ToggleRow label={t('runs')} value={prefs.categories.runs !== false} onValueChange={(v) => void save({ categories: { runs: v } })} />
      </Card>

      {agents.length ? <SectionHeader title={t('perAgent')} /> : null}
      {agents.map((a) => (
        <Card key={a.id} style={{ marginBottom: 10 }}>
          <Text style={[styles.agentName, { color: colors.text }]} accessibilityRole="header">
            {`${a.emoji ? `${a.emoji} ` : ''}${a.name}`}
          </Text>
          {!hasOverrides(prefs, a.id) ? <Text style={[styles.hint, { color: colors.textFaint }]}>{t('usesDefault')}</Text> : null}
          {AGENT_CATEGORIES.map((c) => (
            <ToggleRow
              key={c}
              label={`${catLabel(c)}`}
              value={effective(prefs, c, a.id)}
              onValueChange={(v) => void save(agentTogglePatch(prefs, a.id, c, v))}
            />
          ))}
          {hasOverrides(prefs, a.id) ? <Button label={t('resetAgent')} variant="ghost" onPress={() => void save({ agents: { [a.id]: null } })} style={{ alignSelf: 'flex-start' }} /> : null}
        </Card>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 12, paddingBottom: 40 },
  body: { fontSize: 15, lineHeight: 21 },
  hint: { fontSize: 13, lineHeight: 18 },
  hourRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  hour: { minWidth: 72, textAlign: 'center', fontSize: 16, fontWeight: '600' },
  agentName: { fontSize: 17, fontWeight: '600' },
});
