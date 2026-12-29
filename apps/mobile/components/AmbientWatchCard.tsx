/**
 * Account-Level Ambient Watch & Personal Context Card (iOS & Android native twin
 * of frontend/app/digby/account/AmbientWatchPanel.tsx).
 *
 * Mounted inside Settings → Assistant so mobile users have first-class native
 * control over account-wide inbox/calendar/docs watching and cross-chat personal
 * context without needing per-chat switches or leaving the app.
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import {
  CalendarDays,
  ExternalLink,
  FileText,
  Mail,
  Play,
  Sparkles,
} from 'lucide-react-native';
import {
  ApiError,
  type AmbientWatchSettingsPatch,
  type AmbientWatchSource,
  type AmbientWatchStatus,
} from '@digby/api';
import { useAuth } from '../lib/auth-context';
import { useOnForeground } from '../lib/app-sync';
import { openExternalLink } from '../lib/external-links';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';
import { Card } from './ui';

export function AmbientWatchCard() {
  const { ambientWatch, serverUrl } = useAuth();
  const { colors } = useTheme();
  const t = useT('settings');
  const tc = useT('common');

  const [status, setStatus] = useState<AmbientWatchStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [unavailable, setUnavailable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [runningNow, setRunningNow] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await ambientWatch.getStatus();
      setStatus(data);
      setUnavailable(false);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 403 || err.status === 404)) {
        setUnavailable(true);
      }
    } finally {
      setLoading(false);
    }
  }, [ambientWatch]);

  useEffect(() => {
    void load();
  }, [load]);

  useOnForeground(() => {
    if (!unavailable) void load();
  });

  const patch = async (p: AmbientWatchSettingsPatch) => {
    if (saving) return;
    setSaving(true);
    setNotice(null);
    try {
      const updated = await ambientWatch.updateSettings(p);
      setStatus(updated);
      void Haptics.selectionAsync().catch(() => {});
    } catch (err) {
      Alert.alert(tc('errorTitle'), err instanceof ApiError ? err.message : t('ambientSaveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const triggerRun = async () => {
    if (runningNow || saving) return;
    setRunningNow(true);
    setNotice(null);
    try {
      const res = await ambientWatch.runNow();
      void Haptics.selectionAsync().catch(() => {});
      setNotice(res.started ? t('ambientScanStarted') : t('ambientScanSkipped'));
      void load();
    } catch (err) {
      Alert.alert(tc('errorTitle'), err instanceof ApiError ? err.message : t('ambientSaveFailed'));
    } finally {
      setRunningNow(false);
    }
  };

  if (unavailable) return null;

  const integrationsUrl = `${serverUrl.replace(/\/+$/, '')}/account?tab=integrations`;

  if (loading && !status) {
    return (
      <Card style={styles.card}>
        <View style={styles.loadingRow}>
          <ActivityIndicator size="small" color={colors.textFaint} />
          <Text style={[styles.hint, { color: colors.textMuted }]}>{tc('loading')}</Text>
        </View>
      </Card>
    );
  }

  if (!status || status.switchedOff) return null;

  const sourcesMeta: Array<{
    key: AmbientWatchSource;
    label: string;
    icon: React.ReactNode;
    available: boolean;
  }> = [
    {
      key: 'mail',
      label: t('ambientSourceMail'),
      icon: <Mail size={14} color={colors.textMuted} strokeWidth={1.8} />,
      available: status.available.mail.length > 0,
    },
    {
      key: 'calendar',
      label: t('ambientSourceCalendar'),
      icon: <CalendarDays size={14} color={colors.textMuted} strokeWidth={1.8} />,
      available: status.available.calendar.length > 0,
    },
    {
      key: 'documents',
      label: t('ambientSourceDocuments'),
      icon: <FileText size={14} color={colors.textMuted} strokeWidth={1.8} />,
      available: status.available.documents.length > 0,
    },
  ];

  const badgeText = !status.connected
    ? t('ambientBadgeDisconnected')
    : status.enabled
      ? status.autoEnabled
        ? t('ambientBadgeAutoOn')
        : t('ambientBadgeOn')
      : t('ambientBadgePaused');

  return (
    <Card style={styles.card}>
      <View style={styles.headerRow}>
        <View style={styles.titleCluster}>
          <Sparkles size={16} color={colors.accent} strokeWidth={1.9} />
          <Text style={[styles.heading, { color: colors.text }]} numberOfLines={2}>
            {t('ambientTitle')}
          </Text>
        </View>
        <View
          style={[
            styles.badge,
            {
              backgroundColor: colors.surfaceAlt,
              borderColor: status.enabled && status.connected ? colors.success : colors.border,
            },
          ]}
        >
          <Text
            style={[
              styles.badgeText,
              { color: status.enabled && status.connected ? colors.success : colors.textMuted },
            ]}
          >
            {badgeText}
          </Text>
        </View>
      </View>

      <Text style={[styles.hint, { color: colors.textMuted }]}>{t('ambientSubtitle')}</Text>

      {!status.connected ? (
        <Pressable
          onPress={() => void openExternalLink(integrationsUrl)}
          style={({ pressed }) => [
            styles.connectBtn,
            {
              borderColor: colors.border,
              backgroundColor: pressed ? colors.hover : colors.bg2,
            },
          ]}
          accessibilityRole="link"
        >
          <ExternalLink size={14} color={colors.text} strokeWidth={1.85} />
          <Text style={[styles.connectBtnText, { color: colors.text }]}>{t('ambientConnectCta')}</Text>
        </Pressable>
      ) : (
        <>
          <View style={[styles.divider, { backgroundColor: colors.border }]} />

          {/* Master account-wide ambient watch switch */}
          <View style={styles.switchRow}>
            <View style={styles.switchCopy}>
              <Text style={[styles.rowLabel, { color: colors.text }]}>{t('ambientEnabledLabel')}</Text>
              <Text style={[styles.hint, { color: colors.textMuted }]}>{t('ambientEnabledHint')}</Text>
            </View>
            <Switch
              value={status.enabled}
              disabled={saving}
              onValueChange={(v) => void patch({ enabled: v })}
              trackColor={{ true: colors.send, false: colors.border }}
            />
          </View>

          {/* Cross-chat Personal Context switch */}
          <View style={[styles.divider, { backgroundColor: colors.border }]} />
          <View style={styles.switchRow}>
            <View style={styles.switchCopy}>
              <Text style={[styles.rowLabel, { color: colors.text }]}>{t('ambientContextLabel')}</Text>
              <Text style={[styles.hint, { color: colors.textMuted }]}>{t('ambientContextHint')}</Text>
            </View>
            <Switch
              value={status.personalContextEnabled}
              disabled={saving}
              onValueChange={(v) => void patch({ personalContextEnabled: v })}
              trackColor={{ true: colors.send, false: colors.border }}
            />
          </View>

          {/* Sources */}
          <View style={[styles.divider, { backgroundColor: colors.border }]} />
          <View style={styles.sourcesWrap}>
            <Text style={[styles.subLabel, { color: colors.textMuted }]}>{t('ambientSourcesLabel')}</Text>
            <View style={styles.chipsRow}>
              {sourcesMeta.map((src) => {
                const active = status.settings.sources[src.key] && src.available;
                return (
                  <Pressable
                    key={src.key}
                    disabled={saving || !src.available}
                    onPress={() => void patch({ sources: { [src.key]: !status.settings.sources[src.key] } })}
                    style={({ pressed }) => [
                      styles.chip,
                      {
                        borderColor: active ? colors.accent : colors.border,
                        backgroundColor: active ? colors.active : pressed ? colors.hover : colors.bg2,
                        opacity: !src.available ? 0.45 : 1,
                      },
                    ]}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active, disabled: !src.available }}
                  >
                    {src.icon}
                    <Text style={[styles.chipText, { color: active ? colors.text : colors.textMuted }]}>
                      {src.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* Cadence */}
          <View style={styles.sourcesWrap}>
            <Text style={[styles.subLabel, { color: colors.textMuted }]}>{t('ambientCadenceLabel')}</Text>
            <View style={[styles.segment, { backgroundColor: colors.surfaceAlt, borderColor: colors.border }]}>
              {([2, 4, 8] as const).map((hrs) => {
                const active = status.settings.cadenceHours === hrs;
                return (
                  <Pressable
                    key={hrs}
                    disabled={saving}
                    onPress={() => void patch({ cadenceHours: hrs })}
                    style={[styles.segmentBtn, active && { backgroundColor: colors.raised }]}
                    accessibilityRole="button"
                    accessibilityState={{ selected: active }}
                  >
                    <Text
                      style={[
                        styles.segmentText,
                        { color: active ? colors.text : colors.textMuted, fontWeight: active ? '600' : '500' },
                      ]}
                    >
                      {t('ambientEveryHours', { hours: hrs })}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* Footer: open items + Run scan now + manage accounts */}
          <View style={[styles.divider, { backgroundColor: colors.border }]} />
          <View style={styles.footerRow}>
            <Text style={[styles.hint, { color: colors.textFaint, flex: 1 }]}>
              {t('ambientOpenItems', { count: status.openFindingsCount })}
            </Text>
            <Pressable
              disabled={runningNow || saving || !status.enabled || status.running}
              onPress={() => void triggerRun()}
              style={({ pressed }) => [
                styles.runBtn,
                {
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.hover : colors.bg2,
                  opacity: !status.enabled || status.running ? 0.5 : 1,
                },
              ]}
              accessibilityRole="button"
            >
              {runningNow || status.running ? (
                <ActivityIndicator size="small" color={colors.textMuted} />
              ) : (
                <>
                  <Play size={12} color={colors.text} strokeWidth={2} />
                  <Text style={[styles.runBtnText, { color: colors.text }]}>{t('ambientRunNow')}</Text>
                </>
              )}
            </Pressable>
          </View>

          {notice ? (
            <Text style={[styles.notice, { color: colors.textMuted }]} accessibilityLiveRegion="polite">
              {notice}
            </Text>
          ) : null}

          <Pressable
            onPress={() => void openExternalLink(integrationsUrl)}
            style={styles.manageLink}
            accessibilityRole="link"
          >
            <Text style={[styles.manageLinkText, { color: colors.textMuted }]}>{t('ambientManageAccounts')}</Text>
            <ExternalLink size={12.5} color={colors.textFaint} strokeWidth={1.8} />
          </Pressable>
        </>
      )}
    </Card>
  );
}

const styles = StyleSheet.create({
  card: { marginBottom: 10 },
  loadingRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 4 },
  headerRow: { flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', gap: 8 },
  titleCluster: { flexDirection: 'row', alignItems: 'center', gap: 7, flex: 1 },
  heading: { fontSize: 15, fontWeight: '600', flexShrink: 1 },
  badge: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  badgeText: { fontSize: 11, fontWeight: '600' },
  hint: { fontSize: 12.5, lineHeight: 17 },
  divider: { height: StyleSheet.hairlineWidth, marginVertical: 2 },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 2 },
  switchCopy: { flex: 1, gap: 2 },
  rowLabel: { fontSize: 14.5, fontWeight: '500' },
  subLabel: { fontSize: 12.5, fontWeight: '600' },
  sourcesWrap: { gap: 6 },
  chipsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 7 },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 11,
    paddingVertical: 6,
    minHeight: 32,
  },
  chipText: { fontSize: 13, fontWeight: '500' },
  segment: { flexDirection: 'row', borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, padding: 3 },
  segmentBtn: { flex: 1, minHeight: 34, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  segmentText: { fontSize: 13 },
  footerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  runBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 11,
    paddingVertical: 6,
    minHeight: 32,
  },
  runBtnText: { fontSize: 12.5, fontWeight: '600' },
  connectBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 7,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginTop: 4,
  },
  connectBtnText: { fontSize: 13, fontWeight: '600' },
  notice: { fontSize: 12.5 },
  manageLink: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingTop: 2 },
  manageLinkText: { fontSize: 12.5, textDecorationLine: 'underline' },
});
