/**
 * Scheduled Tasks (/schedules) — pure native manager for Digby recurring &
 * one-shot schedules (/api/digby/jobs): list, pause/resume, run now,
 * open chat, delete, and create new scheduled automations with cadence presets.
 */

import React, { useCallback, useLayoutEffect, useState } from 'react';
import {
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Redirect, useFocusEffect, useNavigation, useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import { CalendarClock, MessageSquare, Play, Plus, Trash2, X } from 'lucide-react-native';
import type { ScheduledJobItem } from '@digby/api';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useLocale, useT } from '../lib/i18n';
import { relativeTime } from '../lib/format';
import { scheduleRunCountLabel } from '../lib/schedule-run-count';
import { computePageSheetKeyboardOffset } from '../lib/keyboard-avoidance';
import { Button } from '../components/ui';
import { DigbySpinner } from '../components/DigbySpinner';

interface CadencePreset {
  id: string;
  labelKey: 'cadenceHourly' | 'cadenceEvery6h' | 'cadenceDaily9' | 'cadenceWeekdays9' | 'cadenceWeeklyMon';
  kind: 'recurring';
  cronExpr?: string;
  intervalSec?: number;
}

const CADENCE_PRESETS: readonly CadencePreset[] = [
  { id: 'daily9', labelKey: 'cadenceDaily9', kind: 'recurring', cronExpr: '0 9 * * *' },
  { id: 'weekdays9', labelKey: 'cadenceWeekdays9', kind: 'recurring', cronExpr: '0 9 * * 1-5' },
  { id: 'weeklyMon', labelKey: 'cadenceWeeklyMon', kind: 'recurring', cronExpr: '0 9 * * 1' },
  { id: 'every6h', labelKey: 'cadenceEvery6h', kind: 'recurring', intervalSec: 21600 },
  { id: 'hourly', labelKey: 'cadenceHourly', kind: 'recurring', intervalSec: 3600 },
];

function describeCadence(job: ScheduledJobItem): string {
  if (job.kind === 'once') return 'One-time';
  if (job.cronExpr) return job.cronExpr;
  if (job.intervalSec) {
    if (job.intervalSec >= 86400) return `Every ${Math.round(job.intervalSec / 86400)}d`;
    if (job.intervalSec >= 3600) return `Every ${Math.round(job.intervalSec / 3600)}h`;
    return `Every ${Math.max(1, Math.round(job.intervalSec / 60))}m`;
  }
  return 'Recurring';
}

export default function SchedulesScreen() {
  const { user, jobs: jobsApi } = useAuth();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const locale = useLocale();
  const t = useT('schedules');
  const ts = useT('sidebar');
  const tc = useT('common');
  const router = useRouter();
  const navigation = useNavigation();

  const [items, setItems] = useState<ScheduledJobItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Create modal state
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState('');
  const [presetId, setPresetId] = useState<string>('daily9');
  const [saving, setSaving] = useState(false);

  const load = useCallback(
    async (isRefresh = false) => {
      if (isRefresh) setRefreshing(true);
      else setLoading(true);
      try {
        const list = await jobsApi.list();
        setItems(list);
      } catch {
        // preserve existing items on transient failure
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [jobsApi]
  );

  useFocusEffect(
    useCallback(() => {
      if (user) void load(false);
    }, [load, user])
  );

  useLayoutEffect(() => {
    navigation.setOptions({
      headerRight: () => (
        <Pressable
          onPress={() => setCreateOpen(true)}
          hitSlop={10}
          style={{ paddingHorizontal: 4, paddingVertical: 4 }}
          accessibilityRole="button"
          accessibilityLabel={t('newSchedule')}
        >
          <Plus size={22} color={colors.text} strokeWidth={2} />
        </Pressable>
      ),
    });
  }, [colors.text, navigation, t]);

  if (user === undefined) return <Redirect href="/sign-in" />;

  const handleToggle = async (job: ScheduledJobItem, enabled: boolean) => {
    void Haptics.selectionAsync().catch(() => {});
    setBusyId(job.id);
    setItems((prev) => prev.map((it) => (it.id === job.id ? { ...it, enabled } : it)));
    try {
      const updated = await jobsApi.update(job.id, { enabled });
      setItems((prev) => prev.map((it) => (it.id === job.id ? { ...it, ...updated, enabled } : it)));
    } catch {
      setItems((prev) => prev.map((it) => (it.id === job.id ? { ...it, enabled: !enabled } : it)));
      Alert.alert(tc('errorTitle'), t('updateFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const handleRunNow = async (job: ScheduledJobItem) => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    setBusyId(job.id);
    try {
      await jobsApi.runNow(job.id);
      Alert.alert(t('runStartedTitle'), t('runStartedBody'));
      void load(true);
    } catch {
      Alert.alert(tc('errorTitle'), t('runFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = (job: ScheduledJobItem) => {
    Alert.alert(t('deleteTitle'), t('deleteBody'), [
      { text: tc('cancel'), style: 'cancel' },
      {
        text: ts('deleteChat'),
        style: 'destructive',
        onPress: () => {
          void (async () => {
            try {
              await jobsApi.remove(job.id);
              setItems((prev) => prev.filter((it) => it.id !== job.id));
            } catch {
              Alert.alert(tc('errorTitle'), t('deleteFailed'));
            }
          })();
        },
      },
    ]);
  };

  const handleCreate = async () => {
    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) return;
    const preset = CADENCE_PRESETS.find((p) => p.id === presetId) ?? CADENCE_PRESETS[0];
    let timezone = 'UTC';
    try {
      timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      // default UTC
    }
    setSaving(true);
    try {
      const created = await jobsApi.create({
        name: name.trim() || undefined,
        prompt: cleanPrompt,
        kind: preset.kind,
        cronExpr: preset.cronExpr,
        intervalSec: preset.intervalSec,
        timezone,
      });
      setItems((prev) => [created, ...prev]);
      setName('');
      setPrompt('');
      setCreateOpen(false);
    } catch {
      Alert.alert(tc('errorTitle'), t('createFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <View style={[styles.root, { backgroundColor: colors.bg }]}>
      {loading ? (
        <View style={styles.center}>
          <DigbySpinner size={34} />
        </View>
      ) : (
        <FlatList
          data={items}
          keyExtractor={(it) => it.id}
          contentContainerStyle={styles.listContent}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load(true)} />}
          ListEmptyComponent={
            <View style={styles.emptyBox}>
              <CalendarClock size={34} color={colors.textFaint} strokeWidth={1.6} />
              <Text style={[styles.emptyTitle, { color: colors.text }]}>{t('emptyTitle')}</Text>
              <Text style={[styles.emptyBody, { color: colors.textMuted }]}>{t('emptyBody')}</Text>
              <Button label={t('newSchedule')} onPress={() => setCreateOpen(true)} style={{ marginTop: 8 }} />
            </View>
          }
          renderItem={({ item }) => (
            <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
              <View style={styles.cardTop}>
                <View style={{ flex: 1, gap: 2 }}>
                  <Text style={[styles.cardTitle, { color: colors.text }]} numberOfLines={1}>
                    {item.name || item.chatTitle || t('untitledSchedule')}
                  </Text>
                  <Text style={[styles.cardMeta, { color: colors.textFaint }]}>
                    {[
                      describeCadence(item),
                      item.nextRunAt
                        ? `${t('nextRun')} ${relativeTime(item.nextRunAt, new Date(), locale, tc('justNow'))}`
                        : null,
                      item.runsCount > 0 || item.maxRuns != null ? scheduleRunCountLabel(item) : null,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </Text>
                </View>
                <Switch
                  value={item.enabled}
                  disabled={busyId === item.id}
                  onValueChange={(v) => void handleToggle(item, v)}
                  trackColor={{ true: colors.send, false: colors.border }}
                />
              </View>

              <Text
                style={[styles.promptText, { color: colors.textMuted }]}
                numberOfLines={item.sweepTitle ? 1 : 3}
              >
                {item.sweepTitle ?? item.prompt}
              </Text>

              <View style={[styles.actionsRow, { borderTopColor: colors.border }]}>
                <Pressable
                  onPress={() => void handleRunNow(item)}
                  disabled={busyId === item.id}
                  style={styles.actionPill}
                >
                  <Play size={14} color={colors.text} strokeWidth={2} />
                  <Text style={[styles.actionLabel, { color: colors.text }]}>{t('runNow')}</Text>
                </Pressable>
                {item.chatId ? (
                  <Pressable
                    onPress={() => router.push(`/chat/${item.chatId}`)}
                    style={styles.actionPill}
                  >
                    <MessageSquare size={14} color={colors.textMuted} strokeWidth={1.85} />
                    <Text style={[styles.actionLabel, { color: colors.textMuted }]}>{t('openChat')}</Text>
                  </Pressable>
                ) : null}
                <View style={{ flex: 1 }} />
                <Pressable onPress={() => handleDelete(item)} hitSlop={8} style={styles.actionPill}>
                  <Trash2 size={15} color={colors.danger} strokeWidth={1.85} />
                </Pressable>
              </View>
            </View>
          )}
        />
      )}

      {/* Create Schedule Modal */}
      <Modal
        visible={createOpen}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setCreateOpen(false)}
      >
        <KeyboardAvoidingView
          style={[styles.modalRoot, { backgroundColor: colors.bg }]}
          behavior="padding"
          keyboardVerticalOffset={computePageSheetKeyboardOffset(Platform.OS, insets.top)}
        >
          <View style={[styles.modalHeader, { borderBottomColor: colors.border }]}>
            <Text style={[styles.modalTitle, { color: colors.text }]}>{t('newSchedule')}</Text>
            <Pressable onPress={() => setCreateOpen(false)} hitSlop={10}>
              <X size={20} color={colors.textMuted} strokeWidth={2} />
            </Pressable>
          </View>
          <ScrollView contentContainerStyle={styles.modalBody} keyboardShouldPersistTaps="handled">
            <Text style={[styles.fieldLabel, { color: colors.textMuted }]}>{t('nameLabel')}</Text>
            <TextInput
              value={name}
              onChangeText={setName}
              placeholder={t('namePlaceholder')}
              placeholderTextColor={colors.textFaint}
              style={[styles.input, { color: colors.text, backgroundColor: colors.raised, borderColor: colors.border }]}
            />

            <Text style={[styles.fieldLabel, { color: colors.textMuted, marginTop: 14 }]}>{t('promptLabel')}</Text>
            <TextInput
              value={prompt}
              onChangeText={setPrompt}
              placeholder={t('promptPlaceholder')}
              placeholderTextColor={colors.textFaint}
              multiline
              textAlignVertical="top"
              style={[
                styles.input,
                styles.multilineInput,
                { color: colors.text, backgroundColor: colors.raised, borderColor: colors.border },
              ]}
            />

            <Text style={[styles.fieldLabel, { color: colors.textMuted, marginTop: 14 }]}>{t('cadenceLabel')}</Text>
            <View style={styles.presetWrap}>
              {CADENCE_PRESETS.map((p) => {
                const active = presetId === p.id;
                return (
                  <Pressable
                    key={p.id}
                    onPress={() => setPresetId(p.id)}
                    style={[
                      styles.presetChip,
                      {
                        backgroundColor: active ? colors.send : colors.raised,
                        borderColor: active ? colors.send : colors.border,
                      },
                    ]}
                  >
                    <Text style={[styles.presetText, { color: active ? colors.sendInk : colors.text }]}>
                      {t(p.labelKey)}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <Button
              label={t('createSchedule')}
              onPress={() => void handleCreate()}
              busy={saving}
              disabled={!prompt.trim() || saving}
              style={{ marginTop: 22 }}
            />
          </ScrollView>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  listContent: { padding: 16, gap: 12, paddingBottom: 40 },
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 16,
    padding: 14,
    gap: 10,
  },
  cardTop: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  cardTitle: { fontSize: 16, fontWeight: '600' },
  cardMeta: { fontSize: 12.5 },
  promptText: { fontSize: 14, lineHeight: 20 },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingTop: 10,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  actionPill: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingVertical: 2 },
  actionLabel: { fontSize: 13.5, fontWeight: '500' },
  emptyBox: { paddingVertical: 64, paddingHorizontal: 24, alignItems: 'center', gap: 10 },
  emptyTitle: { fontSize: 17, fontWeight: '600', textAlign: 'center' },
  emptyBody: { fontSize: 14, lineHeight: 20, textAlign: 'center' },
  modalRoot: { flex: 1 },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  modalTitle: { fontSize: 17, fontWeight: '600' },
  modalBody: { padding: 18 },
  fieldLabel: { fontSize: 12.5, fontWeight: '600', marginBottom: 6, textTransform: 'uppercase', letterSpacing: 0.4 },
  input: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 15,
  },
  multilineInput: { minHeight: 110 },
  presetWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  presetChip: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  presetText: { fontSize: 13.5, fontWeight: '500' },
});
