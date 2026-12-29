/**
 * Task Board (/tasks) — native twin of frontend/app/digby/components/TaskBoardDrawer.tsx.
 *
 * State-only view of the user's own work across 4 calm tabs:
 *   1. Running         — live chats & workspace sessions
 *   2. Waiting on you  — pending confirmations (biometric/passcode gated) & open findings
 *   3. Scheduled       — enabled recurring & one-shot jobs with 1-tap Run now & Pause/Resume
 *   4. Done            — completed runs & resolved findings from the last 48h
 *
 * Filters out fleet/supervisor/archived rows via `filterTaskBoardForUser`,
 * scrubs raw UUIDs, and includes the "Show Waiting on you on Home" preference toggle.
 */

import React, { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Redirect, useFocusEffect, useNavigation, useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import {
  AlarmClock,
  AlertTriangle,
  ArrowUpRight,
  CalendarClock,
  Check,
  CheckCircle2,
  Clock,
  ExternalLink,
  Mail,
  MessageSquare,
  Pause,
  Play,
  Plus,
  X,
} from 'lucide-react-native';
import type {
  FleetHiddenIds,
  TaskBoardConfirmationItem,
  TaskBoardFindingActionName,
  TaskBoardFindingItem,
  TaskBoardFindingKind,
  TaskBoardResponse,
} from '@digby/api';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useLocale, useT } from '../lib/i18n';
import { confirmWithDevice } from '../lib/device-auth';
import { openExternalLink } from '../lib/external-links';
import { relativeTime } from '../lib/format';
import { emitTaskBoardChanged, useOnForeground, useOnTaskBoardChanged } from '../lib/app-sync';
import {
  filterTaskBoardForUser,
  isNavigableChatId,
  resolveSafeFindingLink,
  stripRawUuids,
} from '../lib/action-feed-helpers';
import {
  defaultTaskBoardTab,
  formatScheduleCadence,
  type TaskBoardTab,
} from '../lib/task-board-helpers';
import { DigbySpinner } from '../components/DigbySpinner';

export default function TasksScreen() {
  const { user, taskBoard, jobs, workspace, preferences, userPrefs, refreshUserPrefs } = useAuth();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const locale = useLocale();
  const th = useT('home');
  const tc = useT('common');
  const ti = useT('inbox');
  const router = useRouter();
  const navigation = useNavigation();

  const [rawBoard, setRawBoard] = useState<TaskBoardResponse | null>(null);
  const [fleetHidden, setFleetHidden] = useState<FleetHiddenIds | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [activeTab, setActiveTab] = useState<TaskBoardTab>('waitingOnYou');
  const [tabInitialized, setTabInitialized] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [savingHomeToggle, setSavingHomeToggle] = useState(false);

  const showOnHome = userPrefs.homeTaskBoardVisible !== false;

  const showBannerToast = useCallback((msg: string) => {
    setToast(msg);
  }, []);

  const load = useCallback(
    async (isRefresh = false) => {
      if (isRefresh) setRefreshing(true);
      else setLoading((prev) => prev && !rawBoard);
      try {
        const [board, hidden] = await Promise.all([
          taskBoard.get(),
          workspace.getFleetHidden().catch(() => null),
        ]);
        setRawBoard(board);
        setFleetHidden(hidden);
        setLoadError(false);
        const filtered = filterTaskBoardForUser(board, hidden);
        setTabInitialized((already) => {
          if (!already) setActiveTab(defaultTaskBoardTab(filtered));
          return true;
        });
      } catch {
        setLoadError(true);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [rawBoard, taskBoard, workspace]
  );

  useFocusEffect(
    useCallback(() => {
      if (user) void load(false);
    }, [load, user])
  );

  useOnForeground(() => {
    if (user) void load(true);
  });

  useOnTaskBoardChanged(() => {
    if (user) void load(true);
  });

  useLayoutEffect(() => {
    navigation.setOptions({
      headerRight: () => (
        <Pressable
          onPress={() => router.push('/schedules')}
          hitSlop={10}
          style={{ paddingHorizontal: 4, paddingVertical: 4 }}
          accessibilityRole="button"
          accessibilityLabel={th('taskBoardManageSchedules')}
        >
          <Plus size={21} color={colors.text} strokeWidth={1.85} />
        </Pressable>
      ),
    });
  }, [colors.text, navigation, router, th]);

  const data = useMemo(() => filterTaskBoardForUser(rawBoard, fleetHidden), [rawBoard, fleetHidden]);

  const running = data?.running ?? [];
  const waitingOnYou = data?.waitingOnYou ?? [];
  const scheduled = data?.scheduled ?? [];
  const done = data?.done ?? [];

  if (user === undefined) return <Redirect href="/sign-in" />;

  const tabs: Array<{ id: TaskBoardTab; label: string; count: number; highlight?: boolean }> = [
    { id: 'running', label: th('taskBoardTabRunning'), count: running.length },
    {
      id: 'waitingOnYou',
      label: th('taskBoardTabWaiting'),
      count: waitingOnYou.length,
      highlight: waitingOnYou.length > 0,
    },
    { id: 'scheduled', label: th('taskBoardTabScheduled'), count: scheduled.length },
    { id: 'done', label: th('taskBoardTabDone'), count: done.length },
  ];

  const findingKindLabel = (kind: TaskBoardFindingKind): string => {
    switch (kind) {
      case 'deadline':
        return th('findingKindDeadline');
      case 'meeting':
        return th('findingKindMeeting');
      case 'decision':
        return th('findingKindDecision');
      case 'open_loop':
      default:
        return th('findingKindOpenLoop');
    }
  };

  const findingSourceLabel = (source: string): string | null => {
    switch (source) {
      case 'gmail':
        return th('sourceGmail');
      case 'outlook':
        return th('sourceOutlook');
      case 'google_calendar':
        return th('sourceGoogleCalendar');
      case 'outlook_calendar':
        return th('sourceOutlookCalendar');
      case 'google_drive':
        return th('sourceGoogleDrive');
      case 'onedrive':
        return th('sourceOneDrive');
      default:
        return null;
    }
  };

  const handleConfirm = (item: TaskBoardConfirmationItem) => {
    const summary = stripRawUuids(item.approvalPreview?.whatChanges || item.summary);
    Alert.alert(ti('approveTitle'), ti('approveBody', { summary }), [
      { text: tc('cancel'), style: 'cancel' },
      {
        text: th('actionFeedApprove'),
        onPress: () => {
          void (async () => {
            const auth = await confirmWithDevice(ti('deviceAuthPrompt'), tc('cancel'));
            if (auth === 'unavailable') {
              showBannerToast(ti('deviceAuthUnavailable'));
              return;
            }
            if (auth !== 'ok') {
              showBannerToast(ti('deviceAuthFailed'));
              return;
            }
            setBusyId(item.id);
            try {
              const res = await taskBoard.confirmAction(item.id);
              showBannerToast(res.success ? th('actionFeedApproved') : th('actionFeedActionFailed'));
              emitTaskBoardChanged();
              await load(true);
            } catch {
              showBannerToast(th('actionFeedActionFailed'));
            } finally {
              setBusyId(null);
            }
          })();
        },
      },
    ]);
  };

  const handleReject = async (item: TaskBoardConfirmationItem) => {
    setBusyId(item.id);
    try {
      await taskBoard.cancelAction(item.id);
      showBannerToast(item.stale ? th('actionFeedDismissed') : th('actionFeedDenied'));
      emitTaskBoardChanged();
      await load(true);
    } catch {
      showBannerToast(th('actionFeedActionFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const handleFindingAction = async (
    findingId: string,
    action: TaskBoardFindingActionName,
    snoozeHours?: number
  ) => {
    setBusyId(findingId);
    try {
      await taskBoard.actOnFinding(findingId, { action, snoozeHours });
      showBannerToast(
        action === 'done'
          ? th('actionFeedDoneSaved')
          : action === 'snooze'
            ? th('actionFeedSnoozed')
            : th('actionFeedDismissed')
      );
      emitTaskBoardChanged(findingId, action === 'done' ? 'done' : action === 'snooze' ? 'snoozed' : 'dismissed');
      await load(true);
    } catch {
      showBannerToast(th('actionFeedActionFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const handleOpenFindingChat = async (item: TaskBoardFindingItem) => {
    if (isNavigableChatId(item.threadChatId)) {
      router.push(`/chat/${item.threadChatId}`);
      return;
    }
    setBusyId(item.id);
    try {
      const opened = await taskBoard.openFindingChat(item.id);
      emitTaskBoardChanged();
      if (isNavigableChatId(opened.chatId)) {
        router.push(`/chat/${opened.chatId}`);
      }
    } catch {
      showBannerToast(th('actionFeedActionFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const handleRunJobNow = async (jobId: string) => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    setBusyId(jobId);
    try {
      await jobs.runNow(jobId);
      showBannerToast(th('taskBoardToastJobStarted'));
      emitTaskBoardChanged();
      await load(true);
    } catch {
      showBannerToast(th('actionFeedActionFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleJobEnabled = async (jobId: string, enabled: boolean) => {
    void Haptics.selectionAsync().catch(() => {});
    setBusyId(jobId);
    try {
      await jobs.update(jobId, { enabled });
      showBannerToast(enabled ? th('taskBoardToastJobResumed') : th('taskBoardToastJobPaused'));
      emitTaskBoardChanged();
      await load(true);
    } catch {
      showBannerToast(th('actionFeedActionFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleShowOnHome = async (visible: boolean) => {
    if (savingHomeToggle) return;
    setSavingHomeToggle(true);
    try {
      await preferences.update({ homeTaskBoardVisible: visible });
      await refreshUserPrefs();
    } catch {
      showBannerToast(th('actionFeedActionFailed'));
    } finally {
      setSavingHomeToggle(false);
    }
  };

  const now = new Date();

  const cadenceLabels = {
    once: th('taskBoardOnce'),
    recurring: th('taskBoardRecurring'),
    everyDays: (count: number) => th('taskBoardEveryDays', { count }),
    everyHours: (count: number) => th('taskBoardEveryHours', { count }),
    everyMinutes: (count: number) => th('taskBoardEveryMinutes', { count }),
  };

  return (
    <View style={[styles.screen, { backgroundColor: colors.bg }]}>
      {/* Subtitle + 4 state-only pill tabs */}
      <View style={[styles.tabBarWrap, { borderBottomColor: colors.border }]}>
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.tabBar}
        >
          {tabs.map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <Pressable
                key={tab.id}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  setActiveTab(tab.id);
                }}
                style={({ pressed }) => [
                  styles.tabPill,
                  {
                    backgroundColor: selected ? colors.active : pressed ? colors.hover : 'transparent',
                  },
                ]}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
              >
                <Text
                  style={[
                    styles.tabLabel,
                    { color: selected ? colors.text : colors.textMuted, fontWeight: selected ? '600' : '500' },
                  ]}
                >
                  {tab.label}
                </Text>
                <View
                  style={[
                    styles.tabCount,
                    {
                      backgroundColor: tab.highlight
                        ? colors.warningSoft
                        : selected
                          ? colors.raised
                          : colors.surfaceAlt,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.tabCountText,
                      { color: tab.highlight ? colors.warning : selected ? colors.text : colors.textFaint },
                    ]}
                  >
                    {tab.count}
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      {toast ? (
        <View style={[styles.toastBar, { backgroundColor: colors.surfaceAlt, borderColor: colors.border }]}>
          <Text style={[styles.toastText, { color: colors.text }]} numberOfLines={2}>
            {toast}
          </Text>
          <Pressable onPress={() => setToast(null)} hitSlop={8}>
            <X size={14} color={colors.textFaint} strokeWidth={2} />
          </Pressable>
        </View>
      ) : null}

      <ScrollView
        style={styles.flex}
        contentContainerStyle={styles.body}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={() => void load(true)} tintColor={colors.textFaint} />
        }
      >
        {loading && !data ? (
          <View style={styles.centered}>
            <DigbySpinner size={34} />
          </View>
        ) : loadError && !data ? (
          <View style={[styles.errorCard, { borderColor: colors.danger, backgroundColor: colors.dangerSoft }]}>
            <Text style={[styles.errorText, { color: colors.danger }]}>{th('taskBoardLoadError')}</Text>
            <Pressable
              onPress={() => void load(true)}
              style={[styles.outlineBtn, { borderColor: colors.danger }]}
            >
              <Text style={[styles.btnText, { color: colors.danger }]}>{tc('retry')}</Text>
            </Pressable>
          </View>
        ) : activeTab === 'running' ? (
          running.length === 0 ? (
            <Text style={[styles.emptyText, { color: colors.textFaint }]}>{th('taskBoardEmptyRunning')}</Text>
          ) : (
            <View style={styles.stack}>
              {running.map((item) => (
                <Pressable
                  key={item.id}
                  onPress={() => {
                    if (isNavigableChatId(item.chatId)) router.push(`/chat/${item.chatId}`);
                  }}
                  style={({ pressed }) => [
                    styles.card,
                    { backgroundColor: pressed ? colors.hover : colors.raised, borderColor: colors.border },
                  ]}
                >
                  <View style={styles.rowBetween}>
                    <View style={styles.rowTitleWrap}>
                      <View style={[styles.dot, { backgroundColor: colors.success }]} />
                      <Text style={[styles.cardTitle, { color: colors.text }]} numberOfLines={1}>
                        {stripRawUuids(item.title) || tc('appName')}
                      </Text>
                      <View style={[styles.chip, { backgroundColor: colors.surfaceAlt }]}>
                        <Text style={[styles.chipText, { color: colors.textFaint }]}>
                          {item.source === 'coding' ? th('taskBoardSourceCoding') : th('taskBoardSourceChat')}
                        </Text>
                      </View>
                    </View>
                    <ArrowUpRight size={16} color={colors.textFaint} strokeWidth={1.8} />
                  </View>
                  <Text style={[styles.cardSummary, { color: colors.textMuted }]} numberOfLines={2}>
                    {stripRawUuids(item.summary) || th('taskBoardInProgress')}
                  </Text>
                  <Text style={[styles.cardMeta, { color: colors.textFaint }]}>
                    {th('taskBoardStartedAt', {
                      when: relativeTime(item.startedAt, now, locale, tc('justNow')) ?? tc('justNow'),
                    })}
                  </Text>
                </Pressable>
              ))}
            </View>
          )
        ) : activeTab === 'waitingOnYou' ? (
          waitingOnYou.length === 0 ? (
            <Text style={[styles.emptyText, { color: colors.textFaint }]}>{th('taskBoardEmptyWaiting')}</Text>
          ) : (
            <View style={styles.stack}>
              {waitingOnYou.map((item) => {
                const isBusy = busyId === item.id;
                if (item.itemType === 'confirmation') {
                  const preview = item.approvalPreview;
                  const canOpenChat = isNavigableChatId(item.chatId);
                  return (
                    <View
                      key={`conf:${item.id}`}
                      style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}
                    >
                      <View style={styles.rowBetween}>
                        <View style={styles.rowTitleWrap}>
                          <View style={[styles.dot, { backgroundColor: colors.warning }]} />
                          <Text style={[styles.cardTitle, { color: colors.text }]} numberOfLines={1}>
                            {stripRawUuids(item.chatTitle) || tc('appName')}
                          </Text>
                        </View>
                        {canOpenChat ? (
                          <Pressable
                            onPress={() => router.push(`/chat/${item.chatId}`)}
                            hitSlop={8}
                            style={styles.iconBtn}
                          >
                            <ArrowUpRight size={16} color={colors.textFaint} strokeWidth={1.8} />
                          </Pressable>
                        ) : null}
                      </View>
                      {item.summary ? (
                        <Text style={[styles.cardSummary, { color: colors.textMuted }]} numberOfLines={3}>
                          {stripRawUuids(item.summary)}
                        </Text>
                      ) : null}
                      <View style={[styles.previewBox, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
                        {preview.where ? (
                          <Text style={[styles.previewLine, { color: colors.textMuted }]} numberOfLines={1}>
                            {th('actionFeedWhere', { where: stripRawUuids(preview.where) })}
                          </Text>
                        ) : null}
                        {preview.who ? (
                          <Text style={[styles.previewLine, { color: colors.textMuted }]} numberOfLines={1}>
                            {th('actionFeedWho', { who: stripRawUuids(preview.who) })}
                          </Text>
                        ) : null}
                        {preview.amount ? (
                          <Text style={[styles.previewLine, { color: colors.text }]} numberOfLines={1}>
                            {th('actionFeedAmount', { amount: stripRawUuids(preview.amount) })}
                          </Text>
                        ) : null}
                        <Text
                          style={[
                            styles.previewMeta,
                            { color: preview.reversible ? colors.textFaint : colors.warning },
                          ]}
                        >
                          {preview.reversible ? th('actionFeedReversible') : th('actionFeedIrreversible')}
                        </Text>
                      </View>
                      {item.stale ? (
                        <View style={styles.actionsRow}>
                          <Text style={[styles.cardMeta, { color: colors.textFaint, flex: 1 }]}>
                            {th('actionFeedStaleHint')}
                          </Text>
                          <Pressable
                            disabled={isBusy}
                            onPress={() => void handleReject(item)}
                            style={[styles.outlineBtn, { borderColor: colors.border, opacity: isBusy ? 0.5 : 1 }]}
                          >
                            <X size={13} color={colors.textMuted} strokeWidth={2} />
                            <Text style={[styles.btnText, { color: colors.textMuted }]}>
                              {th('actionFeedDismiss')}
                            </Text>
                          </Pressable>
                        </View>
                      ) : (
                        <View style={styles.actionsRow}>
                          <Pressable
                            disabled={isBusy}
                            onPress={() => handleConfirm(item)}
                            style={[
                              styles.approveBtn,
                              {
                                backgroundColor: colors.successSoft,
                                borderColor: colors.success,
                                opacity: isBusy ? 0.5 : 1,
                              },
                            ]}
                          >
                            {isBusy ? (
                              <ActivityIndicator size="small" color={colors.success} />
                            ) : (
                              <>
                                <Check size={13} color={colors.success} strokeWidth={2.2} />
                                <Text style={[styles.btnText, { color: colors.success, fontWeight: '600' }]}>
                                  {th('actionFeedApprove')}
                                </Text>
                              </>
                            )}
                          </Pressable>
                          <Pressable
                            disabled={isBusy}
                            onPress={() => void handleReject(item)}
                            style={[styles.outlineBtn, { borderColor: colors.border, opacity: isBusy ? 0.5 : 1 }]}
                          >
                            <X size={13} color={colors.textMuted} strokeWidth={2} />
                            <Text style={[styles.btnText, { color: colors.textMuted }]}>{th('actionFeedDeny')}</Text>
                          </Pressable>
                        </View>
                      )}
                    </View>
                  );
                }

                // Finding item
                const sourceLabel = findingSourceLabel(item.source);
                const linkInfo = resolveSafeFindingLink(item);
                const dueRel = item.dueAt ? relativeTime(item.dueAt, now, locale, tc('justNow')) : null;
                const hasThread = isNavigableChatId(item.threadChatId);
                return (
                  <View
                    key={`finding:${item.id}`}
                    style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}
                  >
                    <View style={styles.rowBetween}>
                      <View style={styles.metaCluster}>
                        <View
                          style={[
                            styles.chip,
                            {
                              backgroundColor:
                                item.kind === 'deadline'
                                  ? colors.warningSoft
                                  : item.kind === 'meeting'
                                    ? colors.successSoft
                                    : colors.surfaceAlt,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.chipText,
                              {
                                color:
                                  item.kind === 'deadline'
                                    ? colors.warning
                                    : item.kind === 'meeting'
                                      ? colors.success
                                      : colors.textMuted,
                              },
                            ]}
                          >
                            {findingKindLabel(item.kind)}
                          </Text>
                        </View>
                        {sourceLabel ? (
                          <View style={styles.inlineMeta}>
                            {item.source === 'gmail' || item.source === 'outlook' ? (
                              <Mail size={11} color={colors.textFaint} strokeWidth={1.8} />
                            ) : (
                              <CalendarClock size={11} color={colors.textFaint} strokeWidth={1.8} />
                            )}
                            <Text style={[styles.cardMeta, { color: colors.textFaint }]}>{sourceLabel}</Text>
                          </View>
                        ) : null}
                        {dueRel ? (
                          <Text style={[styles.cardMeta, { color: colors.warning, fontWeight: '600' }]}>
                            {th('actionFeedDue', { when: dueRel })}
                          </Text>
                        ) : null}
                      </View>
                      <Pressable
                        disabled={isBusy}
                        onPress={() => void handleOpenFindingChat(item)}
                        style={[
                          styles.outlineBtn,
                          {
                            borderColor: hasThread ? colors.textMuted : colors.border,
                            backgroundColor: colors.bg2,
                            opacity: isBusy ? 0.5 : 1,
                          },
                        ]}
                      >
                        <MessageSquare size={12.5} color={colors.textMuted} strokeWidth={1.85} />
                        <Text style={[styles.btnText, { color: colors.text }]}>
                          {hasThread ? th('actionFeedResumeChat') : th('actionFeedStartChat')}
                        </Text>
                      </Pressable>
                    </View>
                    <Text style={[styles.cardTitle, { color: colors.text }]} numberOfLines={2}>
                      {stripRawUuids(item.title) || th('findingKindOpenLoop')}
                    </Text>
                    {item.summary ? (
                      <Text style={[styles.cardSummary, { color: colors.textMuted }]} numberOfLines={2}>
                        {stripRawUuids(item.summary)}
                      </Text>
                    ) : null}
                    <View style={styles.actionsRow}>
                      {linkInfo ? (
                        <Pressable
                          onPress={() => void openExternalLink(linkInfo.url)}
                          style={[styles.outlineBtn, { borderColor: colors.border, backgroundColor: colors.bg2 }]}
                        >
                          <ExternalLink size={12} color={colors.text} strokeWidth={1.85} />
                          <Text style={[styles.btnText, { color: colors.text }]}>
                            {linkInfo.isDraft ? th('actionFeedOpenDraft') : th('actionFeedOpenLink')}
                          </Text>
                        </Pressable>
                      ) : null}
                      <Pressable
                        disabled={isBusy}
                        onPress={() => void handleFindingAction(item.id, 'done')}
                        style={[
                          styles.approveBtn,
                          { backgroundColor: colors.successSoft, borderColor: colors.success, opacity: isBusy ? 0.5 : 1 },
                        ]}
                      >
                        <Check size={12.5} color={colors.success} strokeWidth={2.2} />
                        <Text style={[styles.btnText, { color: colors.success, fontWeight: '600' }]}>
                          {th('actionFeedMarkDone')}
                        </Text>
                      </Pressable>
                      <Pressable
                        disabled={isBusy}
                        onPress={() => void handleFindingAction(item.id, 'snooze', 24)}
                        style={[styles.outlineBtn, { borderColor: colors.border, opacity: isBusy ? 0.5 : 1 }]}
                      >
                        <AlarmClock size={12} color={colors.textMuted} strokeWidth={1.85} />
                        <Text style={[styles.btnText, { color: colors.textMuted }]}>{th('actionFeedSnooze')}</Text>
                      </Pressable>
                      <Pressable
                        disabled={isBusy}
                        onPress={() => void handleFindingAction(item.id, 'dismiss')}
                        style={[styles.ghostBtn, { opacity: isBusy ? 0.5 : 1 }]}
                      >
                        <X size={12.5} color={colors.textFaint} strokeWidth={2} />
                        <Text style={[styles.btnText, { color: colors.textFaint }]}>{th('actionFeedDismiss')}</Text>
                      </Pressable>
                    </View>
                  </View>
                );
              })}
            </View>
          )
        ) : activeTab === 'scheduled' ? (
          scheduled.length === 0 ? (
            <View style={styles.emptyWrap}>
              <Text style={[styles.emptyText, { color: colors.textFaint }]}>{th('taskBoardEmptyScheduled')}</Text>
              <Pressable
                onPress={() => router.push('/schedules')}
                style={[styles.outlineBtn, { borderColor: colors.border, backgroundColor: colors.raised }]}
              >
                <CalendarClock size={14} color={colors.textMuted} strokeWidth={1.8} />
                <Text style={[styles.btnText, { color: colors.text }]}>{th('taskBoardManageSchedules')}</Text>
              </Pressable>
            </View>
          ) : (
            <View style={styles.stack}>
              {scheduled.map((job) => {
                const isBusy = busyId === job.id;
                const cadence = formatScheduleCadence(job, cadenceLabels);
                return (
                  <View
                    key={job.id}
                    style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}
                  >
                    <View style={styles.rowBetween}>
                      <View style={styles.rowTitleWrap}>
                        <CalendarClock size={14} color={colors.textFaint} strokeWidth={1.8} />
                        <Text style={[styles.cardTitle, { color: colors.text }]} numberOfLines={1}>
                          {stripRawUuids(job.name || job.chatTitle)}
                        </Text>
                        {job.consecFailures > 0 ? (
                          <View style={[styles.chip, { backgroundColor: colors.warningSoft }]}>
                            <AlertTriangle size={10.5} color={colors.warning} strokeWidth={2} />
                            <Text style={[styles.chipText, { color: colors.warning }]}>
                              {th('taskBoardFailuresBadge', { count: job.consecFailures })}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      {isNavigableChatId(job.sessionId) ? (
                        <Pressable
                          onPress={() => router.push(`/chat/${job.sessionId}`)}
                          hitSlop={8}
                          style={styles.iconBtn}
                        >
                          <ArrowUpRight size={16} color={colors.textFaint} strokeWidth={1.8} />
                        </Pressable>
                      ) : null}
                    </View>
                    {job.prompt ? (
                      <Text style={[styles.cardSummary, { color: colors.textMuted }]} numberOfLines={2}>
                        {stripRawUuids(job.prompt)}
                      </Text>
                    ) : null}
                    <View style={styles.metaCluster}>
                      <View style={styles.inlineMeta}>
                        <Clock size={11.5} color={colors.textFaint} strokeWidth={1.8} />
                        <Text style={[styles.cardMeta, { color: colors.textFaint }]}>{cadence}</Text>
                      </View>
                      {job.nextRunAt ? (
                        <Text style={[styles.cardMeta, { color: colors.textFaint }]}>
                          {th('taskBoardNextRun', {
                            when: relativeTime(job.nextRunAt, now, locale, tc('justNow')) ?? tc('justNow'),
                          })}
                        </Text>
                      ) : null}
                    </View>
                    <View style={styles.actionsRow}>
                      <Pressable
                        disabled={isBusy}
                        onPress={() => void handleRunJobNow(job.id)}
                        style={[
                          styles.approveBtn,
                          { backgroundColor: colors.successSoft, borderColor: colors.success, opacity: isBusy ? 0.5 : 1 },
                        ]}
                      >
                        <Play size={12} color={colors.success} strokeWidth={2} />
                        <Text style={[styles.btnText, { color: colors.success, fontWeight: '600' }]}>
                          {th('taskBoardRunNow')}
                        </Text>
                      </Pressable>
                      <Pressable
                        disabled={isBusy}
                        onPress={() => void handleToggleJobEnabled(job.id, !job.enabled)}
                        style={[styles.outlineBtn, { borderColor: colors.border, opacity: isBusy ? 0.5 : 1 }]}
                      >
                        {job.enabled ? (
                          <Pause size={12} color={colors.textMuted} strokeWidth={2} />
                        ) : (
                          <Play size={12} color={colors.textMuted} strokeWidth={2} />
                        )}
                        <Text style={[styles.btnText, { color: colors.textMuted }]}>
                          {job.enabled ? th('taskBoardPause') : th('taskBoardResume')}
                        </Text>
                      </Pressable>
                    </View>
                  </View>
                );
              })}
            </View>
          )
        ) : done.length === 0 ? (
          <Text style={[styles.emptyText, { color: colors.textFaint }]}>{th('taskBoardEmptyDone')}</Text>
        ) : (
          <View style={styles.stack}>
            {done.map((item) => {
              const clickable = isNavigableChatId(item.chatId);
              return (
                <Pressable
                  key={`${item.itemType}:${item.id}`}
                  disabled={!clickable}
                  onPress={() => {
                    if (clickable && item.chatId) router.push(`/chat/${item.chatId}`);
                  }}
                  style={({ pressed }) => [
                    styles.card,
                    {
                      backgroundColor: pressed && clickable ? colors.hover : colors.raised,
                      borderColor: colors.border,
                    },
                  ]}
                >
                  <View style={styles.rowBetween}>
                    <View style={styles.rowTitleWrap}>
                      <CheckCircle2 size={14} color={colors.success} strokeWidth={2} />
                      <Text style={[styles.cardTitle, { color: colors.text }]} numberOfLines={1}>
                        {stripRawUuids(item.title)}
                      </Text>
                    </View>
                    {clickable ? <ArrowUpRight size={16} color={colors.textFaint} strokeWidth={1.8} /> : null}
                  </View>
                  {item.summary ? (
                    <Text style={[styles.cardSummary, { color: colors.textMuted }]} numberOfLines={2}>
                      {stripRawUuids(item.summary)}
                    </Text>
                  ) : null}
                  <Text style={[styles.cardMeta, { color: colors.textFaint }]}>
                    {th('taskBoardCompletedAt', {
                      when: relativeTime(item.completedAt, now, locale, tc('justNow')) ?? tc('justNow'),
                    })}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        )}
      </ScrollView>

      {/* Show Waiting on you on Home toggle (matches web TaskBoardDrawer footer) */}
      <View
        style={[
          styles.footerToggle,
          {
            borderTopColor: colors.border,
            backgroundColor: colors.bg,
            paddingBottom: Math.max(insets.bottom, 12),
          },
        ]}
      >
        <View style={{ flex: 1 }}>
          <Text style={[styles.footerTitle, { color: colors.text }]}>{th('taskBoardShowOnHomeLabel')}</Text>
          <Text style={[styles.footerHint, { color: colors.textFaint }]}>{th('taskBoardShowOnHomeHint')}</Text>
        </View>
        <Switch
          value={showOnHome}
          disabled={savingHomeToggle}
          onValueChange={(v) => void handleToggleShowOnHome(v)}
          trackColor={{ true: colors.send, false: colors.border }}
          accessibilityLabel={th('taskBoardShowOnHomeLabel')}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  flex: { flex: 1 },
  tabBarWrap: { borderBottomWidth: StyleSheet.hairlineWidth },
  tabBar: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, paddingVertical: 10 },
  tabPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  tabLabel: { fontSize: 13 },
  tabCount: {
    minWidth: 20,
    paddingHorizontal: 6,
    paddingVertical: 1.5,
    borderRadius: 999,
    alignItems: 'center',
  },
  tabCountText: { fontSize: 11, fontWeight: '600', fontVariant: ['tabular-nums'] },
  toastBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    marginHorizontal: 14,
    marginTop: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  toastText: { flex: 1, fontSize: 12.5, fontWeight: '500' },
  body: { padding: 14, paddingBottom: 28 },
  centered: { paddingVertical: 56, alignItems: 'center' },
  errorCard: {
    borderWidth: 1,
    borderRadius: 14,
    padding: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  errorText: { flex: 1, fontSize: 13.5 },
  emptyWrap: { alignItems: 'center', gap: 14, paddingVertical: 36 },
  emptyText: { fontSize: 13.5, textAlign: 'center', paddingVertical: 32, lineHeight: 20 },
  stack: { gap: 10 },
  card: {
    borderWidth: 1,
    borderRadius: 16,
    padding: 14,
    gap: 8,
  },
  rowBetween: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  rowTitleWrap: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 7, minWidth: 0, flexWrap: 'wrap' },
  dot: { width: 8, height: 8, borderRadius: 4 },
  cardTitle: { fontSize: 14.5, fontWeight: '600', lineHeight: 20, flexShrink: 1 },
  cardSummary: { fontSize: 13, lineHeight: 19 },
  cardMeta: { fontSize: 11.5, lineHeight: 16 },
  metaCluster: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8, flex: 1, minWidth: 0 },
  inlineMeta: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  chip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2.5,
  },
  chipText: { fontSize: 11, fontWeight: '600' },
  iconBtn: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center', borderRadius: 8 },
  previewBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 4,
  },
  previewLine: { fontSize: 12, lineHeight: 17 },
  previewMeta: { fontSize: 11, fontWeight: '600', marginTop: 1 },
  actionsRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 7, paddingTop: 2 },
  approveBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 11,
    paddingVertical: 6.5,
    minHeight: 33,
  },
  outlineBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 10,
    paddingVertical: 6.5,
    minHeight: 33,
  },
  ghostBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 9,
    paddingHorizontal: 8,
    paddingVertical: 6.5,
    minHeight: 33,
  },
  btnText: { fontSize: 12.5, fontWeight: '500' },
  footerToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 12,
  },
  footerTitle: { fontSize: 13.5, fontWeight: '500' },
  footerHint: { fontSize: 12, marginTop: 1 },
});
