/**
 * FrontierHomeFeed — Digby Frontier home surface matching https://digby.ai:
 *   - Hero: floating spinning Digby propeller hat + serif greeting + date · location · weather
 *   - Personalized suggested prompts (GET /api/digby/suggested-questions) that prefill
 *     the composer + quiet "Start from a template" action
 *   - Today (GET /api/digby/calendar-events): unified Google + Apple/Mac schedule,
 *     done/upcoming summary, live "Now" divider, prep prompt pills, and honest status states
 */

import React, { useMemo } from 'react';
import {
  ActivityIndicator,
  Platform,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import * as Haptics from 'expo-haptics';
import {
  AlarmClock,
  ArrowRight,
  ArrowUpRight,
  CalendarClock,
  CalendarDays,
  Check,
  CheckCircle2,
  Cloud,
  CloudDrizzle,
  CloudFog,
  CloudLightning,
  CloudMoon,
  CloudRain,
  CloudSnow,
  CloudSun,
  ExternalLink,
  EyeOff,
  Landmark,
  LayoutGrid,
  LayoutTemplate,
  ListTodo,
  Mail,
  MapPin,
  MessageSquare,
  Moon,
  PinOff,
  Plug,
  RefreshCw,
  Repeat,
  Sparkles,
  Sun,
  X,
} from 'lucide-react-native';
import type {
  CalendarAppleHalf,
  CalendarEvent,
  HomePanel,
  HomePanelKind,
  HomeWeather,
  TaskBoardConfirmationItem,
  TaskBoardFindingActionName,
  TaskBoardFindingItem,
  TaskBoardFindingKind,
  TaskBoardResponse,
} from '@digby/api';
import {
  isNavigableChatId,
  resolveSafeFindingLink,
  stripRawUuids,
} from '../lib/action-feed-helpers';
import { openExternalLink } from '../lib/external-links';
import { relativeTime } from '../lib/format';
import {
  formatWeatherMeta,
  isEventPast,
  summarizeCalendar,
  type WeatherIconKind,
} from '../lib/home-helpers';
import { useTheme } from '../lib/theme';
import { useLocale, useT } from '../lib/i18n';
import { DigbySpinner } from './DigbySpinner';

function WeatherGlyph({ kind, color }: { kind: WeatherIconKind; color: string }) {
  const props = { size: 13.5, color, strokeWidth: 1.75 };
  switch (kind) {
    case 'sun':
      return <Sun {...props} />;
    case 'moon':
      return <Moon {...props} />;
    case 'cloud-sun':
      return <CloudSun {...props} />;
    case 'cloud-moon':
      return <CloudMoon {...props} />;
    case 'fog':
      return <CloudFog {...props} />;
    case 'drizzle':
      return <CloudDrizzle {...props} />;
    case 'rain':
      return <CloudRain {...props} />;
    case 'snow':
      return <CloudSnow {...props} />;
    case 'lightning':
      return <CloudLightning {...props} />;
    default:
      return <Cloud {...props} />;
  }
}

function PanelKindGlyph({ kind, color }: { kind: HomePanelKind; color: string }) {
  const props = { size: 12, color, strokeWidth: 1.9 };
  switch (kind) {
    case 'commitments':
      return <CheckCircle2 {...props} />;
    case 'routines':
      return <Repeat {...props} />;
    case 'calendar':
      return <CalendarDays {...props} />;
    case 'plaid':
      return <Landmark {...props} />;
    case 'mcp':
      return <Plug {...props} />;
    case 'custom_prompt':
    default:
      return <Sparkles {...props} />;
  }
}

export interface FrontierHomeFeedProps {
  greetingTitle: string;
  heroDate: string;
  isTemplateChat: boolean;
  templateStarters: string[];
  suggestedQuestions: string[];
  weather: HomeWeather | null;
  calendarConnected: boolean;
  calendarLoading: boolean;
  calendarEvents: CalendarEvent[];
  calendarError: 'unavailable' | 'reconnect' | null;
  calendarApple: CalendarAppleHalf | null;
  calendarTick: number;
  refreshing: boolean;
  onRefreshAll: () => void;
  onRetryCalendar: () => void;
  onConnectCalendar: () => void;
  onPrefillPrompt: (prompt: string) => void;
  onSendPrompt: (prompt: string) => void;
  onOpenTemplates: () => void;
  // B9 — Home 1-Tap Action Feed & Live Panels (optional / fail-soft)
  taskBoard?: TaskBoardResponse | null;
  actionBusyId?: string | null;
  actionToast?: string | null;
  onApproveConfirmation?: (item: TaskBoardConfirmationItem) => void;
  onRejectConfirmation?: (item: TaskBoardConfirmationItem) => void;
  onFindingAction?: (findingId: string, action: TaskBoardFindingActionName, snoozeHours?: number) => void;
  onOpenChat?: (chatId: string) => void;
  onOpenFindingChat?: (item: TaskBoardFindingItem) => void;
  onOpenTaskBoard?: () => void;
  onReviewInbox?: (chatId?: string | null) => void;
  onOpenAgentFindings?: (agentId: string) => void;
  homePanels?: HomePanel[];
  homePanelBusyId?: string | null;
  onRefreshHomePanel?: (panelId: string) => void;
  onUnpinHomePanel?: (panelId: string) => void;
  onOpenHomePanel?: (panel: HomePanel) => void;
  showTaskBoard?: boolean;
  showLivePanels?: boolean;
  onHideTaskBoard?: () => void;
  onHideLivePanels?: () => void;
}

export function FrontierHomeFeed({
  greetingTitle,
  heroDate,
  isTemplateChat,
  templateStarters,
  suggestedQuestions,
  weather,
  calendarConnected,
  calendarLoading,
  calendarEvents,
  calendarError,
  calendarApple,
  calendarTick,
  refreshing,
  onRefreshAll,
  onRetryCalendar,
  onConnectCalendar,
  onPrefillPrompt,
  onSendPrompt,
  onOpenTemplates,
  taskBoard = null,
  actionBusyId = null,
  actionToast = null,
  onApproveConfirmation,
  onRejectConfirmation,
  onFindingAction,
  onOpenChat,
  onOpenFindingChat,
  onOpenTaskBoard,
  onReviewInbox,
  onOpenAgentFindings,
  homePanels = [],
  homePanelBusyId = null,
  onRefreshHomePanel,
  onUnpinHomePanel,
  onOpenHomePanel,
  showTaskBoard = true,
  showLivePanels = true,
  onHideTaskBoard,
  onHideLivePanels,
}: FrontierHomeFeedProps) {
  const { colors } = useTheme();
  const locale = useLocale();
  const th = useT('home');
  const tc = useT('common');

  const weatherMeta = useMemo(() => formatWeatherMeta(weather), [weather]);

  const calendarSummary = useMemo(
    () => summarizeCalendar(calendarEvents),
    // calendarTick forces periodic past/upcoming re-evaluation
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [calendarEvents, calendarTick]
  );

  const nowLabel = useMemo(() => {
    try {
      return new Date()
        .toLocaleTimeString(locale === 'fr-CA' ? 'fr-CA' : 'en-CA', { hour: 'numeric', minute: '2-digit' })
        .replace(/\s?[AP]M$/i, '');
    } catch {
      const d = new Date();
      return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locale, calendarTick]);

  const appleNotice = (apple: CalendarAppleHalf): string => {
    const device = apple.device || th('yourMac');
    switch (apple.state) {
      case 'calendar-never-requested':
        return th('appleNotGranted', { device });
      case 'calendar-denied':
        return th('appleDenied', { device });
      case 'no-calendar-account':
        return th('appleNoCalendars', { device });
      case 'calendar-unreachable':
        return th('appleUnreachable', { device });
      case 'unsupported':
        return th('appleUnsupported', { device });
      case 'no-agent':
        return th('appleNoAgent');
      default:
        return '';
    }
  };

  const promptsToShow = isTemplateChat ? templateStarters : suggestedQuestions;
  const waitingItems = taskBoard?.waitingOnYou ?? [];
  const visibleWaiting = waitingItems.slice(0, 4);
  const overflowWaitingCount = Math.max(0, waitingItems.length - visibleWaiting.length);
  const openBoard = onOpenTaskBoard ?? (onReviewInbox ? () => onReviewInbox() : undefined);
  const pinnedPanels = useMemo(() => (Array.isArray(homePanels) ? homePanels : []), [homePanels]);
  const nowDate = useMemo(
    () => new Date(),
    // Re-evaluate relative labels when calendarTick advances or feed updates
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [calendarTick, taskBoard?.generatedAt, pinnedPanels]
  );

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

  const panelKindLabel = (kind: HomePanelKind): string => {
    switch (kind) {
      case 'commitments':
        return th('livePanelsKindCommitments');
      case 'routines':
        return th('livePanelsKindRoutines');
      case 'calendar':
        return th('livePanelsKindCalendar');
      case 'plaid':
        return th('livePanelsKindPlaid');
      case 'mcp':
        return th('livePanelsKindMcp');
      case 'custom_prompt':
      default:
        return th('livePanelsKindCustom');
    }
  };

  const panelEmptyCopy = (kind: HomePanelKind): string => {
    switch (kind) {
      case 'commitments':
        return th('livePanelsEmptyCommitments');
      case 'routines':
        return th('livePanelsEmptyRoutines');
      case 'calendar':
        return th('livePanelsEmptyCalendar');
      case 'plaid':
        return th('livePanelsEmptyPlaid');
      case 'mcp':
        return th('livePanelsEmptyMcp');
      case 'custom_prompt':
      default:
        return th('livePanelsEmptyCustom');
    }
  };

  return (
    <ScrollView
      style={[styles.flex, { backgroundColor: colors.bg }]}
      contentContainerStyle={styles.scrollContent}
      keyboardDismissMode="interactive"
      keyboardShouldPersistTaps="handled"
      refreshControl={
        <RefreshControl refreshing={refreshing} onRefresh={onRefreshAll} tintColor={colors.textFaint} />
      }
    >
      {/* ── Hero (Digby spinning hat + serif greeting + date · location · weather + starters) ── */}
      <View style={styles.heroBlock}>
        <View style={styles.heroTitleRow}>
          <DigbySpinner size={40} float label={tc('appName')} />
          <Text style={[styles.heroGreeting, { color: colors.text }]} accessibilityRole="header">
            {greetingTitle}
          </Text>
        </View>

        <View style={styles.metaRow}>
          <Text style={[styles.metaText, { color: colors.textFaint }]}>{heroDate}</Text>
          {weatherMeta?.locationLabel ? (
            <>
              <Text style={[styles.metaSep, { color: colors.textFaint }]}>·</Text>
              <View style={styles.metaCluster}>
                <MapPin size={12.5} color={colors.textFaint} strokeWidth={1.75} />
                <Text style={[styles.metaText, { color: colors.textFaint }]}>{weatherMeta.locationLabel}</Text>
              </View>
            </>
          ) : null}
          {weatherMeta?.currentText ? (
            <>
              <Text style={[styles.metaSep, { color: colors.textFaint }]}>·</Text>
              <View style={styles.metaCluster}>
                <WeatherGlyph kind={weatherMeta.iconKind} color={colors.textFaint} />
                <Text style={[styles.metaText, { color: colors.textFaint }]}>{weatherMeta.currentText}</Text>
              </View>
            </>
          ) : null}
          {weatherMeta?.highLowText ? (
            <Text style={[styles.metaText, { color: colors.textFaint }]}>{weatherMeta.highLowText}</Text>
          ) : null}
        </View>

        {/* ── Personalized suggested prompts directly under hero (matching digby.ai) ── */}
        {promptsToShow.length > 0 ? (
          <View style={styles.startersWrap}>
            {promptsToShow.map((prompt, idx) => (
              <Pressable
                key={`${idx}-${prompt}`}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  if (isTemplateChat) onSendPrompt(prompt);
                  else onPrefillPrompt(prompt);
                }}
                style={({ pressed }) => [
                  styles.starterPill,
                  { borderColor: colors.border, backgroundColor: pressed ? colors.hover : colors.raised },
                ]}
                accessibilityRole="button"
              >
                <Text style={[styles.starterText, { color: colors.textMuted }]} numberOfLines={2}>
                  {prompt}
                </Text>
              </Pressable>
            ))}
          </View>
        ) : null}

        {/* Quiet "Start from a template" action matching digby.ai */}
        {!isTemplateChat ? (
          <Pressable
            onPress={onOpenTemplates}
            style={({ pressed }) => [
              styles.templateBtn,
              { backgroundColor: pressed ? colors.hover : 'transparent' },
            ]}
            accessibilityRole="button"
          >
            <LayoutTemplate size={14} color={colors.textFaint} strokeWidth={1.75} />
            <Text style={[styles.templateBtnText, { color: colors.textFaint }]}>{th('startFromTemplate')}</Text>
          </Pressable>
        ) : null}
      </View>

      {/* ── G10 Home 1-Tap Action Feed & Pinned Live Panels (below starters, matching digby.ai) ── */}
      {!isTemplateChat && ((showTaskBoard && waitingItems.length > 0) || (showLivePanels && pinnedPanels.length > 0) || !!actionToast) ? (
        <View style={styles.actionFeedRegion}>
          {actionToast ? (
            <View
              style={[styles.actionToast, { backgroundColor: colors.surfaceAlt, borderColor: colors.border }]}
              accessibilityLiveRegion="polite"
              accessibilityRole="alert"
            >
              <Text style={[styles.actionToastText, { color: colors.text }]}>{actionToast}</Text>
            </View>
          ) : null}

          {showTaskBoard && waitingItems.length > 0 ? (
            <View style={styles.actionBlock}>
              {/* Clean Frontier header matching web HomeActionFeed.tsx: amber halo dot · Waiting on you · count · Task board · Hide */}
              <View style={styles.feedHeaderRow}>
                <View style={styles.feedTitleCluster}>
                  <View style={[styles.warnHalo, { backgroundColor: colors.warningSoft }]}>
                    <View style={[styles.statusDot, { backgroundColor: colors.warning }]} />
                  </View>
                  <Text style={[styles.feedTitle, { color: colors.text }]}>{th('actionFeedTitle')}</Text>
                  <View style={[styles.feedCountPill, { backgroundColor: colors.warningSoft }]}>
                    <Text style={[styles.feedCountText, { color: colors.warning }]}>{waitingItems.length}</Text>
                  </View>
                </View>

                <View style={styles.feedActionsCluster}>
                  {openBoard ? (
                    <Pressable
                      onPress={() => {
                        void Haptics.selectionAsync().catch(() => {});
                        openBoard();
                      }}
                      style={({ pressed }) => [
                        styles.openBoardBtn,
                        {
                          borderColor: colors.border,
                          backgroundColor: pressed ? colors.hover : colors.raised,
                        },
                      ]}
                      accessibilityRole="button"
                      hitSlop={6}
                    >
                      <ListTodo size={13} color={colors.textMuted} strokeWidth={1.85} />
                      <Text style={[styles.openBoardText, { color: colors.textMuted }]}>
                        {th('actionFeedOpenBoard')}
                      </Text>
                    </Pressable>
                  ) : null}
                  {onHideTaskBoard ? (
                    <Pressable
                      onPress={() => {
                        void Haptics.selectionAsync().catch(() => {});
                        onHideTaskBoard();
                      }}
                      style={({ pressed }) => [styles.reviewAllBtn, pressed && { backgroundColor: colors.hover }]}
                      accessibilityRole="button"
                      accessibilityLabel={th('actionFeedHide')}
                      hitSlop={6}
                    >
                      <EyeOff size={13} color={colors.textFaint} strokeWidth={1.85} />
                      <Text style={[styles.reviewAllText, { color: colors.textFaint }]}>
                        {th('actionFeedHide')}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>

              {/* Waiting-on-You cards (pending approvals + open commitments/findings) */}
              <View style={styles.waitingStack}>
                {visibleWaiting.map((item) => {
                  const isBusy = actionBusyId === item.id;
                  if (item.itemType === 'confirmation') {
                    const preview = item.approvalPreview;
                    const canOpenChat = isNavigableChatId(item.chatId) && Boolean(onOpenChat);
                    const titleText = stripRawUuids(item.chatTitle) || tc('appName');
                    const summaryText = stripRawUuids(item.summary || preview.whatChanges);
                    const whereText = stripRawUuids(preview.where);
                    const whoText = stripRawUuids(preview.who);
                    const amountText = stripRawUuids(preview.amount);

                    return (
                      <View
                        key={`confirmation:${item.id}`}
                        style={[
                          styles.actionCard,
                          { backgroundColor: colors.raised, borderColor: colors.border },
                        ]}
                      >
                        <View style={styles.actionCardHeader}>
                          <View style={styles.actionCardTitleRow}>
                            <View style={[styles.warnHalo, { backgroundColor: colors.warningSoft }]}>
                              <View style={[styles.statusDot, { backgroundColor: colors.warning }]} />
                            </View>
                            <Text
                              style={[styles.actionCardTitle, { color: colors.text }]}
                              numberOfLines={1}
                            >
                              {titleText}
                            </Text>
                          </View>
                          {canOpenChat ? (
                            <Pressable
                              onPress={() => onOpenChat?.(item.chatId)}
                              style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
                              accessibilityRole="button"
                              accessibilityLabel={th('actionFeedOpenChat')}
                              hitSlop={6}
                            >
                              <ArrowUpRight size={14} color={colors.textFaint} strokeWidth={1.9} />
                            </Pressable>
                          ) : null}
                        </View>

                        {summaryText ? (
                          <Text style={[styles.actionCardSummary, { color: colors.textMuted }]} numberOfLines={3}>
                            {summaryText}
                          </Text>
                        ) : null}

                        <View
                          style={[
                            styles.previewBox,
                            { backgroundColor: colors.bg2, borderColor: colors.border },
                          ]}
                        >
                          {whereText ? (
                            <Text style={[styles.previewLine, { color: colors.textMuted }]} numberOfLines={1}>
                              {th('actionFeedWhere', { where: whereText })}
                            </Text>
                          ) : null}
                          {whoText ? (
                            <Text style={[styles.previewLine, { color: colors.textMuted }]} numberOfLines={1}>
                              {th('actionFeedWho', { who: whoText })}
                            </Text>
                          ) : null}
                          {amountText ? (
                            <Text style={[styles.previewLine, { color: colors.text }]} numberOfLines={1}>
                              {th('actionFeedAmount', { amount: amountText })}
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
                          <View style={styles.actionFooterCol}>
                            <Text style={[styles.staleHintText, { color: colors.textFaint }]}>
                              {th('actionFeedStaleHint')}
                            </Text>
                            <View style={styles.actionButtonsRow}>
                              {onRejectConfirmation ? (
                                <Pressable
                                  disabled={isBusy}
                                  onPress={() => onRejectConfirmation(item)}
                                  style={({ pressed }) => [
                                    styles.actionBtnOutline,
                                    {
                                      borderColor: colors.border,
                                      backgroundColor: pressed ? colors.hover : 'transparent',
                                      opacity: isBusy ? 0.55 : 1,
                                    },
                                  ]}
                                  accessibilityRole="button"
                                >
                                  <X size={13} color={colors.textMuted} strokeWidth={2} />
                                  <Text style={[styles.actionBtnText, { color: colors.textMuted }]}>
                                    {th('actionFeedDismiss')}
                                  </Text>
                                </Pressable>
                              ) : null}
                              {canOpenChat ? (
                                <Pressable
                                  onPress={() => onOpenChat?.(item.chatId)}
                                  style={({ pressed }) => [
                                    styles.actionBtnGhost,
                                    pressed && { backgroundColor: colors.hover },
                                  ]}
                                  accessibilityRole="button"
                                >
                                  <MessageSquare size={12.5} color={colors.textFaint} strokeWidth={1.85} />
                                  <Text style={[styles.actionBtnText, { color: colors.textMuted }]}>
                                    {th('actionFeedOpenChat')}
                                  </Text>
                                </Pressable>
                              ) : null}
                            </View>
                          </View>
                        ) : (
                          <View style={styles.actionButtonsRow}>
                            {onApproveConfirmation ? (
                              <Pressable
                                disabled={isBusy}
                                onPress={() => onApproveConfirmation(item)}
                                style={({ pressed }) => [
                                  styles.actionBtnOutline,
                                  {
                                    borderColor: colors.success,
                                    backgroundColor: pressed ? colors.hover : colors.successSoft,
                                    opacity: isBusy ? 0.55 : 1,
                                  },
                                ]}
                                accessibilityRole="button"
                              >
                                {isBusy ? (
                                  <ActivityIndicator size="small" color={colors.success} />
                                ) : (
                                  <>
                                    <Check size={13} color={colors.success} strokeWidth={2.25} />
                                    <Text style={[styles.actionBtnText, { color: colors.success, fontWeight: '600' }]}>
                                      {th('actionFeedApprove')}
                                    </Text>
                                  </>
                                )}
                              </Pressable>
                            ) : null}

                            {onRejectConfirmation ? (
                              <Pressable
                                disabled={isBusy}
                                onPress={() => onRejectConfirmation(item)}
                                style={({ pressed }) => [
                                  styles.actionBtnOutline,
                                  {
                                    borderColor: colors.border,
                                    backgroundColor: pressed ? colors.hover : 'transparent',
                                    opacity: isBusy ? 0.55 : 1,
                                  },
                                ]}
                                accessibilityRole="button"
                              >
                                <X size={13} color={colors.textMuted} strokeWidth={2} />
                                <Text style={[styles.actionBtnText, { color: colors.textMuted }]}>
                                  {th('actionFeedDeny')}
                                </Text>
                              </Pressable>
                            ) : null}
                          </View>
                        )}
                      </View>
                    );
                  }

                  // Open commitment / NamedAgentFinding card
                  const sourceLabel = findingSourceLabel(item.source);
                  const linkInfo = resolveSafeFindingLink(item);
                  const dueRelative = item.dueAt
                    ? relativeTime(item.dueAt, nowDate, locale, tc('justNow'))
                    : null;
                  const draftSubject = stripRawUuids(item.action?.draft?.subject);
                  const checklistPreview = (item.action?.checklist ?? []).slice(0, 2);
                  const hasFocusedThread = isNavigableChatId(item.threadChatId);
                  const canOpenFindingChat = Boolean(onOpenFindingChat);
                  const canOpenChat = isNavigableChatId(item.chatId) && Boolean(onOpenChat);
                  const canOpenAgent = Boolean(item.agentId) && Boolean(onOpenAgentFindings);
                  const cleanTitle = stripRawUuids(item.title) || th('findingKindOpenLoop');
                  const cleanSummary = stripRawUuids(item.summary);
                  const kindToneColor =
                    item.kind === 'deadline'
                      ? colors.warning
                      : item.kind === 'meeting'
                        ? colors.success
                        : colors.textMuted;
                  const kindToneBg =
                    item.kind === 'deadline'
                      ? colors.warningSoft
                      : item.kind === 'meeting'
                        ? colors.successSoft
                        : colors.surfaceAlt;

                  return (
                    <View
                      key={`finding:${item.id}`}
                      style={[
                        styles.actionCard,
                        { backgroundColor: colors.raised, borderColor: colors.border },
                      ]}
                    >
                      <View style={styles.actionCardHeader}>
                        <View style={styles.badgeMetaRow}>
                          <View
                            style={[
                              styles.kindBadge,
                              { backgroundColor: kindToneBg },
                            ]}
                          >
                            <Text style={[styles.kindBadgeText, { color: kindToneColor }]}>
                              {findingKindLabel(item.kind)}
                            </Text>
                          </View>
                          {sourceLabel ? (
                            <View style={styles.sourceCluster}>
                              {item.source === 'gmail' || item.source === 'outlook' ? (
                                <Mail size={11} color={colors.textFaint} strokeWidth={1.8} />
                              ) : (
                                <CalendarClock size={11} color={colors.textFaint} strokeWidth={1.8} />
                              )}
                              <Text style={[styles.sourceText, { color: colors.textFaint }]}>{sourceLabel}</Text>
                            </View>
                          ) : null}
                          {dueRelative ? (
                            <Text style={[styles.dueText, { color: colors.warning }]}>
                              {th('actionFeedDue', { when: dueRelative })}
                            </Text>
                          ) : null}
                        </View>

                        {canOpenFindingChat ? (
                          <Pressable
                            disabled={isBusy}
                            onPress={() => {
                              void Haptics.selectionAsync().catch(() => {});
                              onOpenFindingChat?.(item);
                            }}
                            style={({ pressed }) => [
                              styles.chatPillBtn,
                              {
                                borderColor: hasFocusedThread ? colors.textMuted : colors.border,
                                backgroundColor: pressed ? colors.hover : colors.bg2,
                                opacity: isBusy ? 0.55 : 1,
                              },
                            ]}
                            accessibilityRole="button"
                            accessibilityLabel={
                              hasFocusedThread ? th('actionFeedResumeChat') : th('actionFeedStartChat')
                            }
                            hitSlop={6}
                          >
                            <MessageSquare
                              size={12}
                              color={colors.textMuted}
                              strokeWidth={1.9}
                            />
                            <Text
                              style={[
                                styles.chatPillText,
                                { color: colors.text },
                              ]}
                            >
                              {hasFocusedThread ? th('actionFeedResumeChat') : th('actionFeedStartChat')}
                            </Text>
                          </Pressable>
                        ) : canOpenChat ? (
                          <Pressable
                            onPress={() => onOpenChat?.(item.chatId!)}
                            style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
                            accessibilityRole="button"
                            accessibilityLabel={th('actionFeedOpenChat')}
                            hitSlop={6}
                          >
                            <MessageSquare size={13.5} color={colors.textFaint} strokeWidth={1.85} />
                          </Pressable>
                        ) : canOpenAgent ? (
                          <Pressable
                            onPress={() => onOpenAgentFindings?.(item.agentId)}
                            style={({ pressed }) => [styles.iconBtn, pressed && { backgroundColor: colors.hover }]}
                            accessibilityRole="button"
                            accessibilityLabel={th('actionFeedReview')}
                            hitSlop={6}
                          >
                            <ArrowUpRight size={14} color={colors.textFaint} strokeWidth={1.9} />
                          </Pressable>
                        ) : null}
                      </View>

                      {canOpenFindingChat ? (
                        <Pressable
                          disabled={isBusy}
                          onPress={() => {
                            void Haptics.selectionAsync().catch(() => {});
                            onOpenFindingChat?.(item);
                          }}
                          accessibilityRole="button"
                          accessibilityLabel={cleanTitle}
                        >
                          <Text style={[styles.actionCardTitle, { color: colors.text }]} numberOfLines={2}>
                            {cleanTitle}
                          </Text>
                        </Pressable>
                      ) : (
                        <Text style={[styles.actionCardTitle, { color: colors.text }]} numberOfLines={2}>
                          {cleanTitle}
                        </Text>
                      )}

                      {cleanSummary ? (
                        <Text style={[styles.actionCardSummary, { color: colors.textMuted }]} numberOfLines={2}>
                          {cleanSummary}
                        </Text>
                      ) : null}

                      {draftSubject ? (
                        <View
                          style={[
                            styles.previewBox,
                            { backgroundColor: colors.bg2, borderColor: colors.border },
                          ]}
                        >
                          <Text style={[styles.previewLine, { color: colors.textMuted }]} numberOfLines={1}>
                            {th('actionFeedDraftLabel', { subject: draftSubject })}
                          </Text>
                        </View>
                      ) : null}

                      {checklistPreview.length > 0 ? (
                        <View
                          style={[
                            styles.previewBox,
                            { backgroundColor: colors.bg2, borderColor: colors.border },
                          ]}
                        >
                          {checklistPreview.map((entry, idx) => (
                            <View key={`${idx}-${entry}`} style={styles.checklistRow}>
                              <CheckCircle2 size={11.5} color={colors.textFaint} strokeWidth={1.85} />
                              <Text
                                style={[styles.previewLine, { color: colors.textMuted, flex: 1 }]}
                                numberOfLines={2}
                              >
                                {stripRawUuids(entry)}
                              </Text>
                            </View>
                          ))}
                        </View>
                      ) : null}

                      <View style={styles.actionButtonsRow}>
                        {linkInfo ? (
                          <Pressable
                            onPress={() => void openExternalLink(linkInfo.url)}
                            style={({ pressed }) => [
                              styles.actionBtnOutline,
                              {
                                borderColor: colors.border,
                                backgroundColor: pressed ? colors.hover : colors.bg2,
                              },
                            ]}
                            accessibilityRole="link"
                          >
                            <ExternalLink size={12} color={colors.text} strokeWidth={1.9} />
                            <Text style={[styles.actionBtnText, { color: colors.text }]}>
                              {linkInfo.isDraft ? th('actionFeedOpenDraft') : th('actionFeedOpenLink')}
                            </Text>
                          </Pressable>
                        ) : null}

                        {onFindingAction ? (
                          <>
                            <Pressable
                              disabled={isBusy}
                              onPress={() => onFindingAction(item.id, 'done')}
                              style={({ pressed }) => [
                                styles.actionBtnOutline,
                                {
                                  borderColor: colors.success,
                                  backgroundColor: pressed ? colors.hover : colors.successSoft,
                                  opacity: isBusy ? 0.55 : 1,
                                },
                              ]}
                              accessibilityRole="button"
                            >
                              {isBusy ? (
                                <ActivityIndicator size="small" color={colors.success} />
                              ) : (
                                <>
                                  <Check size={12.5} color={colors.success} strokeWidth={2.2} />
                                  <Text style={[styles.actionBtnText, { color: colors.success, fontWeight: '600' }]}>
                                    {th('actionFeedMarkDone')}
                                  </Text>
                                </>
                              )}
                            </Pressable>

                            <Pressable
                              disabled={isBusy}
                              onPress={() => onFindingAction(item.id, 'snooze', 24)}
                              style={({ pressed }) => [
                                styles.actionBtnOutline,
                                {
                                  borderColor: colors.border,
                                  backgroundColor: pressed ? colors.hover : 'transparent',
                                  opacity: isBusy ? 0.55 : 1,
                                },
                              ]}
                              accessibilityRole="button"
                            >
                              <AlarmClock size={12} color={colors.textMuted} strokeWidth={1.85} />
                              <Text style={[styles.actionBtnText, { color: colors.textMuted }]}>
                                {th('actionFeedSnooze')}
                              </Text>
                            </Pressable>

                            <Pressable
                              disabled={isBusy}
                              onPress={() => onFindingAction(item.id, 'dismiss')}
                              style={({ pressed }) => [
                                styles.actionBtnGhost,
                                pressed && { backgroundColor: colors.hover },
                              ]}
                              accessibilityRole="button"
                            >
                              <X size={12.5} color={colors.textFaint} strokeWidth={2} />
                              <Text style={[styles.actionBtnText, { color: colors.textFaint }]}>
                                {th('actionFeedDismiss')}
                              </Text>
                            </Pressable>
                          </>
                        ) : null}
                      </View>
                    </View>
                  );
                })}

                {overflowWaitingCount > 0 && openBoard ? (
                  <Pressable
                    onPress={() => openBoard()}
                    style={({ pressed }) => [
                      styles.moreInboxBtn,
                      { borderColor: colors.border, backgroundColor: pressed ? colors.hover : 'transparent' },
                    ]}
                    accessibilityRole="button"
                  >
                    <Text style={[styles.moreInboxText, { color: colors.textMuted }]}>
                      {th('actionFeedViewAll', { count: waitingItems.length })}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : null}

          {/* Pinned Live Home Panels horizontal strip */}
          {showLivePanels && pinnedPanels.length > 0 ? (
            <View style={styles.panelsBlock}>
              <View style={styles.panelsHeaderRow}>
                <LayoutGrid size={13.5} color={colors.textMuted} strokeWidth={1.85} />
                <Text style={[styles.panelsHeaderTitle, { color: colors.text }]}>
                  {th('livePanelsTitle')}
                </Text>
                <View style={[styles.panelsCountPill, { backgroundColor: colors.surfaceAlt }]}>
                  <Text style={[styles.panelsCountText, { color: colors.textMuted }]}>
                    {pinnedPanels.length}
                  </Text>
                </View>
                <View style={{ flex: 1 }} />
                {onHideLivePanels ? (
                  <Pressable
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {});
                      onHideLivePanels();
                    }}
                    style={({ pressed }) => [styles.reviewAllBtn, pressed && { backgroundColor: colors.hover }]}
                    accessibilityRole="button"
                    accessibilityLabel={th('livePanelsHide')}
                    hitSlop={6}
                  >
                    <EyeOff size={12.5} color={colors.textFaint} strokeWidth={1.85} />
                    <Text style={[styles.reviewAllText, { color: colors.textFaint }]}>
                      {th('livePanelsHide')}
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.panelsStripContent}
              >
                {pinnedPanels.map((panel) => {
                  const isBusy = homePanelBusyId === panel.id;
                  const visibleItems = (panel.items ?? []).slice(0, 2);
                  const moreCount = Math.max(0, (panel.items?.length ?? 0) - visibleItems.length);
                  const updatedRel = panel.lastRefreshedAt
                    ? relativeTime(panel.lastRefreshedAt, nowDate, locale, tc('justNow'))
                    : null;
                  const refreshedLabel = updatedRel
                    ? th('livePanelsUpdated', { when: updatedRel })
                    : th('livePanelsNotRefreshed');

                  return (
                    <View
                      key={panel.id}
                      style={[
                        styles.panelCard,
                        { backgroundColor: colors.raised, borderColor: colors.border },
                      ]}
                    >
                      <View style={styles.panelCardTop}>
                        <View style={[styles.panelKindPill, { backgroundColor: colors.surfaceAlt }]}>
                          <PanelKindGlyph kind={panel.kind} color={colors.textMuted} />
                          <Text style={[styles.panelKindText, { color: colors.textMuted }]} numberOfLines={1}>
                            {panelKindLabel(panel.kind)}
                          </Text>
                        </View>
                        <Text style={[styles.panelUpdatedText, { color: colors.textFaint }]} numberOfLines={1}>
                          {refreshedLabel}
                        </Text>
                      </View>

                      <Text style={[styles.panelTitle, { color: colors.text }]} numberOfLines={1}>
                        {stripRawUuids(panel.title) || panelKindLabel(panel.kind)}
                      </Text>

                      <View style={styles.panelBody}>
                        {visibleItems.length > 0 ? (
                          <>
                            {visibleItems.map((it) => (
                              <View
                                key={it.id}
                                style={[
                                  styles.panelItemRow,
                                  { backgroundColor: colors.bg2, borderColor: colors.border },
                                ]}
                              >
                                <Text style={[styles.panelItemTitle, { color: colors.text }]} numberOfLines={1}>
                                  {stripRawUuids(it.title)}
                                </Text>
                                {it.subtitle ? (
                                  <Text
                                    style={[styles.panelItemSub, { color: colors.textFaint }]}
                                    numberOfLines={1}
                                  >
                                    {stripRawUuids(it.subtitle)}
                                  </Text>
                                ) : null}
                              </View>
                            ))}
                            {moreCount > 0 ? (
                              <Text style={[styles.panelMoreText, { color: colors.textFaint }]}>
                                {th('livePanelsMoreItems', { count: moreCount })}
                              </Text>
                            ) : null}
                          </>
                        ) : (
                          <Text style={[styles.panelSummary, { color: colors.textMuted }]} numberOfLines={3}>
                            {stripRawUuids(panel.cachedSummary) || panelEmptyCopy(panel.kind)}
                          </Text>
                        )}
                      </View>

                      <View style={[styles.panelFooter, { borderTopColor: colors.border }]}>
                        <Pressable
                          onPress={() => {
                            void Haptics.selectionAsync().catch(() => {});
                            onOpenHomePanel?.(panel);
                          }}
                          style={({ pressed }) => [
                            styles.actionBtnOutline,
                            {
                              borderColor: colors.border,
                              backgroundColor: pressed ? colors.hover : colors.bg2,
                            },
                          ]}
                          accessibilityRole="button"
                        >
                          <Text style={[styles.actionBtnText, { color: colors.text }]}>
                            {th('livePanelsOpen')}
                          </Text>
                          <ArrowUpRight size={12.5} color={colors.textMuted} strokeWidth={2} />
                        </Pressable>

                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                          <Pressable
                            disabled={isBusy}
                            onPress={() => {
                              void Haptics.selectionAsync().catch(() => {});
                              onRefreshHomePanel?.(panel.id);
                            }}
                            style={({ pressed }) => [
                              styles.actionBtnOutline,
                              {
                                borderColor: colors.border,
                                backgroundColor: pressed ? colors.hover : 'transparent',
                                opacity: isBusy ? 0.55 : 1,
                              },
                            ]}
                            accessibilityRole="button"
                            accessibilityLabel={th('livePanelsRefreshAria', { title: panel.title })}
                          >
                            {isBusy ? (
                              <ActivityIndicator size="small" color={colors.textMuted} />
                            ) : (
                              <>
                                <RefreshCw size={11.5} color={colors.textMuted} strokeWidth={2} />
                                <Text style={[styles.actionBtnText, { color: colors.textMuted }]}>
                                  {th('livePanelsRefresh')}
                                </Text>
                              </>
                            )}
                          </Pressable>
                          {onUnpinHomePanel ? (
                            <Pressable
                              disabled={isBusy}
                              onPress={() => {
                                void Haptics.selectionAsync().catch(() => {});
                                onUnpinHomePanel(panel.id);
                              }}
                              style={({ pressed }) => [
                                styles.actionBtnGhost,
                                {
                                  backgroundColor: pressed ? colors.hover : 'transparent',
                                  opacity: isBusy ? 0.55 : 1,
                                },
                              ]}
                              accessibilityRole="button"
                              accessibilityLabel={th('livePanelsUnpinAria', { title: panel.title })}
                              hitSlop={6}
                            >
                              <PinOff size={12} color={colors.textFaint} strokeWidth={1.9} />
                              <Text style={[styles.actionBtnText, { color: colors.textFaint }]}>
                                {th('livePanelsUnpin')}
                              </Text>
                            </Pressable>
                          ) : null}
                        </View>
                      </View>
                    </View>
                  );
                })}
              </ScrollView>
            </View>
          ) : null}
        </View>
      ) : null}

      {/* ── Today (Calendar) ── */}
      {!isTemplateChat ? (
        <View style={styles.sectionsWrap}>
          {/* ── Today (Calendar) ── */}
          <View style={styles.section}>
            <View style={styles.sectionHeader}>
              <CalendarDays size={15} color={colors.textMuted} strokeWidth={1.75} />
              <Text style={[styles.sectionTitle, { color: colors.textMuted }]}>{th('today')}</Text>
              {calendarConnected && !calendarLoading && calendarEvents.length > 0 ? (
                <Text style={[styles.sectionMeta, { color: colors.textFaint }]}>
                  {calendarSummary.pastCount > 0 && calendarSummary.upcomingCount > 0
                    ? th('doneAndUpcoming', {
                        done: calendarSummary.pastCount,
                        upcoming: calendarSummary.upcomingCount,
                      })
                    : calendarSummary.pastCount > 0
                      ? th('doneCount', { count: calendarSummary.pastCount })
                      : th('eventCount', { count: calendarEvents.length })}
                </Text>
              ) : null}
            </View>

            {calendarLoading ? (
              <View style={styles.statusRow}>
                <DigbySpinner size={20} />
                <Text style={[styles.statusText, { color: colors.textFaint }]}>{th('loadingSchedule')}</Text>
              </View>
            ) : !calendarConnected ? (
              <View style={styles.listStack}>
                <Pressable
                  onPress={onConnectCalendar}
                  style={({ pressed }) => [
                    styles.connectRow,
                    { backgroundColor: pressed ? colors.hover : 'transparent' },
                  ]}
                  accessibilityRole="button"
                >
                  <View style={[styles.connectIconBox, { backgroundColor: colors.hover }]}>
                    <CalendarDays size={18} color={colors.textMuted} strokeWidth={1.75} />
                  </View>
                  <View style={styles.connectTextWrap}>
                    <Text style={[styles.connectTitle, { color: colors.text }]}>{th('connectCalendar')}</Text>
                    <Text style={[styles.connectHint, { color: colors.textFaint }]}>{th('connectCalendarHint')}</Text>
                  </View>
                  <ArrowRight size={16} color={colors.textFaint} strokeWidth={1.75} />
                </Pressable>
                {calendarApple && calendarApple.state !== 'ok' ? (
                  <Text style={[styles.appleNotice, { color: colors.textFaint }]}>{appleNotice(calendarApple)}</Text>
                ) : null}
              </View>
            ) : calendarEvents.length === 0 ? (
              <View style={styles.emptyCalendarRow}>
                {calendarError === 'reconnect' ? (
                  <>
                    <Text style={[styles.statusText, { color: colors.textFaint, flex: 1 }]}>
                      {th('googleReconnect')}
                    </Text>
                    <Pressable
                      onPress={onConnectCalendar}
                      style={[styles.pillOutline, { borderColor: colors.border, marginTop: 0 }]}
                    >
                      <Text style={[styles.pillOutlineText, { color: colors.textMuted }]}>{th('reconnect')}</Text>
                    </Pressable>
                  </>
                ) : calendarError ? (
                  <>
                    <Text style={[styles.statusText, { color: colors.textFaint, flex: 1 }]}>
                      {th('calendarLoadError')}
                    </Text>
                    <Pressable
                      onPress={onRetryCalendar}
                      style={[styles.pillOutline, { borderColor: colors.border, marginTop: 0 }]}
                    >
                      <Text style={[styles.pillOutlineText, { color: colors.textMuted }]}>{tc('retry')}</Text>
                    </Pressable>
                  </>
                ) : calendarApple && calendarApple.state !== 'ok' ? (
                  <Text style={[styles.statusText, { color: colors.textFaint }]}>{appleNotice(calendarApple)}</Text>
                ) : (
                  <Text style={[styles.statusText, { color: colors.textFaint }]}>{th('nothingToday')}</Text>
                )}
              </View>
            ) : (
              <View style={styles.listStack}>
                {calendarEvents.map((event, i) => {
                  const timeDisplay = event.startTime
                    ? event.endTime
                      ? `${event.startTime} – ${event.endTime}`
                      : event.startTime
                    : th('allDay');
                  const past = isEventPast(event);
                  const prompts = event.aiPrompts?.length
                    ? event.aiPrompts
                    : event.aiPrompt
                      ? [event.aiPrompt]
                      : [];
                  const showNowDivider =
                    calendarSummary.nowDividerAfterIndex >= 0 &&
                    i === calendarSummary.nowDividerAfterIndex + 1 &&
                    !past &&
                    calendarSummary.upcomingCount > 0;

                  return (
                    <View key={`${i}-${event.eventId ?? event.title}`}>
                      {showNowDivider ? (
                        <View style={styles.nowDividerRow}>
                          <View style={[styles.nowDot, { backgroundColor: colors.warning }]} />
                          <Text style={[styles.nowLabel, { color: colors.textMuted }]}>
                            {th('nowAt', { time: nowLabel })}
                          </Text>
                          <View style={[styles.nowLine, { backgroundColor: colors.border }]} />
                        </View>
                      ) : null}

                      <View style={[styles.eventRow, past && { opacity: 0.5 }]}>
                        <Text style={[styles.eventTime, { color: colors.textFaint }]} numberOfLines={2}>
                          {timeDisplay}
                        </Text>
                        <View style={styles.eventBody}>
                          <Text
                            style={[
                              styles.eventTitle,
                              { color: colors.text },
                              past && styles.eventTitlePast,
                            ]}
                          >
                            {event.title}
                          </Text>
                          {event.location || event.account || event.source === 'apple' ? (
                            <View style={styles.eventMetaRow}>
                              {event.location ? (
                                <Text style={[styles.eventMeta, { color: colors.textFaint }]} numberOfLines={1}>
                                  {event.location}
                                </Text>
                              ) : null}
                              {event.location && (event.account || event.source === 'apple') ? (
                                <Text style={[styles.eventMeta, { color: colors.textFaint }]}>·</Text>
                              ) : null}
                              {event.account ? (
                                <Text style={[styles.eventMeta, { color: colors.textFaint }]} numberOfLines={1}>
                                  {event.account}
                                </Text>
                              ) : null}
                              {event.source === 'apple' ? (
                                <View style={[styles.macBadge, { borderColor: colors.border }]}>
                                  <Text style={[styles.macBadgeText, { color: colors.textFaint }]}>MAC</Text>
                                </View>
                              ) : null}
                            </View>
                          ) : null}

                          {!past && prompts.length > 0 ? (
                            <View style={styles.eventPromptsWrap}>
                              {prompts.slice(0, 2).map((p, pi) => (
                                <Pressable
                                  key={`${pi}-${p}`}
                                  onPress={() => {
                                    void Haptics.selectionAsync().catch(() => {});
                                    onPrefillPrompt(p);
                                  }}
                                  style={({ pressed }) => [
                                    styles.eventPromptPill,
                                    {
                                      borderColor: colors.border,
                                      backgroundColor: pressed ? colors.hover : colors.raised,
                                    },
                                  ]}
                                  accessibilityRole="button"
                                >
                                  <Text style={[styles.eventPromptText, { color: colors.textMuted }]} numberOfLines={1}>
                                    {p.length > 44 ? `${p.slice(0, 41)}…` : p}
                                  </Text>
                                </Pressable>
                              ))}
                            </View>
                          ) : null}
                        </View>
                      </View>
                    </View>
                  );
                })}
              </View>
            )}
          </View>
        </View>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  scrollContent: {
    paddingHorizontal: 16,
    paddingTop: 32,
    paddingBottom: 28,
  },
  heroBlock: {
    alignItems: 'center',
    paddingHorizontal: 4,
    paddingBottom: 14,
  },
  heroTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 11,
    flexWrap: 'wrap',
  },
  heroGreeting: {
    fontFamily: Platform.OS === 'ios' ? 'Georgia' : 'serif',
    fontSize: 30,
    fontWeight: '400',
    lineHeight: 36,
    textAlign: 'center',
    letterSpacing: -0.4,
    flexShrink: 1,
  },
  metaRow: {
    marginTop: 10,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    columnGap: 6,
    rowGap: 4,
  },
  metaCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  metaText: {
    fontSize: 13,
    lineHeight: 18,
  },
  metaSep: {
    fontSize: 13,
    opacity: 0.55,
  },
  startersWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    gap: 8,
    marginTop: 18,
    width: '100%',
  },
  starterPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 8,
    maxWidth: '100%',
  },
  starterText: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '400',
  },
  templateBtn: {
    marginTop: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  templateBtnText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  sectionsWrap: {
    marginTop: 10,
    gap: 24,
  },
  section: {
    gap: 6,
  },
  sectionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 6,
    paddingBottom: 4,
  },
  sectionTitle: {
    flex: 1,
    fontSize: 13,
    fontWeight: '600',
  },
  sectionMeta: {
    fontSize: 12,
    fontVariant: ['tabular-nums'],
  },
  sectionAction: {
    fontSize: 12,
    fontWeight: '500',
    paddingHorizontal: 4,
  },
  iconBtn: {
    width: 28,
    height: 28,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chatPillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 4,
    minHeight: 26,
  },
  chatPillText: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  statusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 6,
    paddingVertical: 8,
  },
  statusText: {
    fontSize: 13.5,
    lineHeight: 19,
  },
  statusHint: {
    fontSize: 12,
    paddingHorizontal: 6,
    marginTop: -4,
  },
  emptyBlock: {
    paddingVertical: 4,
    gap: 4,
  },
  pillOutline: {
    alignSelf: 'flex-start',
    marginTop: 8,
    marginLeft: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  pillOutlineText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  listStack: {
    gap: 2,
  },
  connectRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderRadius: 12,
    padding: 8,
  },
  connectIconBox: {
    width: 40,
    height: 40,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  connectTextWrap: {
    flex: 1,
    gap: 2,
  },
  connectTitle: {
    fontSize: 14,
    fontWeight: '500',
  },
  connectHint: {
    fontSize: 12.5,
    lineHeight: 17,
  },
  appleNotice: {
    fontSize: 12.5,
    lineHeight: 18,
    paddingHorizontal: 8,
    paddingTop: 2,
  },
  emptyCalendarRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 6,
    paddingVertical: 8,
  },
  nowDividerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  nowDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  nowLabel: {
    fontSize: 11.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  nowLine: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
  },
  eventRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    paddingHorizontal: 8,
    paddingVertical: 8,
    borderRadius: 10,
  },
  eventTime: {
    width: 78,
    fontSize: 12,
    lineHeight: 18,
    fontVariant: ['tabular-nums'],
  },
  eventBody: {
    flex: 1,
    minWidth: 0,
  },
  eventTitle: {
    fontSize: 14,
    lineHeight: 20,
  },
  eventTitlePast: {
    textDecorationLine: 'line-through',
  },
  eventMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 5,
    marginTop: 2,
  },
  eventMeta: {
    fontSize: 12,
    flexShrink: 1,
  },
  macBadge: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  macBadgeText: {
    fontSize: 9.5,
    fontWeight: '600',
    letterSpacing: 0.4,
  },
  eventPromptsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 7,
  },
  eventPromptPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
    maxWidth: '100%',
  },
  eventPromptText: {
    fontSize: 12,
  },
  // ── G10: Action Feed & Pinned Live Panels styles (matches web HomeActionFeed.tsx) ──
  actionFeedRegion: {
    width: '100%',
    marginTop: 14,
    marginBottom: 8,
    gap: 18,
  },
  actionToast: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  actionToastText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  actionBlock: {
    width: '100%',
    gap: 10,
  },
  feedHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 4,
  },
  feedTitleCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    flexShrink: 1,
  },
  warnHalo: {
    width: 14,
    height: 14,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  feedTitle: {
    fontSize: 13.5,
    fontWeight: '600',
    letterSpacing: -0.1,
  },
  feedCountPill: {
    minWidth: 20,
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 999,
    alignItems: 'center',
  },
  feedCountText: {
    fontSize: 11,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  feedActionsCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  openBoardBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  openBoardText: {
    fontSize: 12,
    fontWeight: '500',
  },
  reviewAllBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
  reviewAllText: {
    fontSize: 12,
    fontWeight: '500',
  },
  waitingStack: {
    gap: 10,
  },
  actionCard: {
    borderWidth: 1,
    borderRadius: 16,
    padding: 14,
    gap: 9,
  },
  actionCardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  actionCardTitleRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    minWidth: 0,
  },
  actionCardTitle: {
    fontSize: 14,
    fontWeight: '600',
    lineHeight: 19,
    flexShrink: 1,
  },
  actionCardSummary: {
    fontSize: 13,
    lineHeight: 18.5,
  },
  previewBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 4,
  },
  previewLine: {
    fontSize: 12,
    lineHeight: 17,
  },
  previewMeta: {
    fontSize: 11,
    fontWeight: '600',
    marginTop: 1,
  },
  checklistRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 6,
  },
  badgeMetaRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
    minWidth: 0,
  },
  kindBadge: {
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2.5,
  },
  kindBadgeText: {
    fontSize: 11,
    fontWeight: '600',
  },
  sourceCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  sourceText: {
    fontSize: 11.5,
  },
  dueText: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  actionFooterCol: {
    gap: 6,
  },
  staleHintText: {
    fontSize: 11.5,
    lineHeight: 16,
  },
  actionButtonsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 7,
    paddingTop: 2,
  },
  actionBtnPrimary: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    borderRadius: 9,
    paddingHorizontal: 12,
    paddingVertical: 7,
    minHeight: 34,
  },
  actionBtnPrimaryText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  actionBtnOutline: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 10,
    paddingVertical: 6.5,
    minHeight: 34,
  },
  actionBtnGhost: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    borderRadius: 9,
    paddingHorizontal: 8,
    paddingVertical: 6.5,
    minHeight: 34,
  },
  actionBtnText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  moreInboxBtn: {
    alignSelf: 'center',
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 7,
  },
  moreInboxText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  panelsBlock: {
    width: '100%',
    gap: 8,
  },
  panelsHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 2,
  },
  panelsHeaderTitle: {
    fontSize: 12.5,
    fontWeight: '600',
  },
  panelsCountPill: {
    borderRadius: 999,
    paddingHorizontal: 7,
    paddingVertical: 1.5,
  },
  panelsCountText: {
    fontSize: 11,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  panelsStripContent: {
    gap: 10,
    paddingHorizontal: 2,
    paddingVertical: 2,
  },
  panelCard: {
    width: 272,
    borderWidth: 1,
    borderRadius: 16,
    padding: 13,
    justifyContent: 'space-between',
    gap: 8,
  },
  panelCardTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  panelKindPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
    maxWidth: 138,
  },
  panelKindText: {
    fontSize: 11,
    fontWeight: '600',
  },
  panelUpdatedText: {
    fontSize: 11,
    flexShrink: 1,
    textAlign: 'right',
  },
  panelTitle: {
    fontSize: 14,
    fontWeight: '600',
    lineHeight: 19,
  },
  panelBody: {
    gap: 5,
    minHeight: 42,
  },
  panelItemRow: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    paddingHorizontal: 8,
    paddingVertical: 5,
    gap: 1,
  },
  panelItemTitle: {
    fontSize: 12,
    fontWeight: '500',
  },
  panelItemSub: {
    fontSize: 11,
  },
  panelMoreText: {
    fontSize: 11,
    paddingHorizontal: 4,
  },
  panelSummary: {
    fontSize: 12.5,
    lineHeight: 17.5,
  },
  panelFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
    gap: 8,
  },
});
