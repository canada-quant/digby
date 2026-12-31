/**
 * FrontierWorkspace — the primary Digby Frontier surface for iOS & Android
 * (mirrors https://digby.ai):
 *   - Quiet 56px top bar (PanelLeft + SquarePen + active chat title + Ghost badge + PanelRight settings)
 *   - Home hero (Digby propeller hat + editorial greeting using displayName + date + starter chips)
 *   - Full-width Frontier chat transcript (soft neutral user pills, full-width
 *     assistant markdown scaled by textSize pref, DepthPill, Copy/Report actions,
 *     Dig deeper & follow-ups)
 *   - Slide-over FrontierSidebar drawer (New chat, Search, Inbox, nested
 *     Folders/Projects tree, date-grouped Chats, Archived, and footer account
 *     menu with Start from a template, Notes, and Settings)
 *   - Floating rounded-24px FrontierComposer with folder breadcrumb, `/` slash-prompts,
 *     Auto compute policy, image attachments, chatless/folder first send, and Stop generating.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo,
  Alert,
  Animated,
  AppState,
  BackHandler,
  DeviceEventEmitter,
  Easing,
  FlatList,
  Image,
  Keyboard,
  KeyboardAvoidingView,
  Linking,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect, useRouter } from 'expo-router';
import * as ExpoImagePicker from 'expo-image-picker';
import { File } from 'expo-file-system';
import * as Haptics from 'expo-haptics';
import {
  AlertCircle,
  ArrowDown,
  Check,
  ChevronDown,
  ChevronRight,
  CornerUpRight,
  Ghost,
  Globe,
  Inbox as InboxIcon,
  NotebookPen,
  PanelLeft,
  PanelRight,
  Paperclip,
  RotateCcw,
  ScrollText,
  SquarePen,
  X,
} from 'lucide-react-native';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';
import {
  ApiError,
  attachChatStream,
  fetchReports,
  openStreamWithToken,
  queueMessageBehindLive,
  sendMessageStream,
  uploadAttachment,
  type AttachedNoteItem,
  type CalendarAppleHalf,
  type CalendarEvent,
  type CanvasDocumentSummary,
  type ChatReadCursor,
  type CheckState,
  type CrossModelChat,
  type CrossModelChatDetail,
  type DepthChip,
  type FeedbackReason,
  type FleetHiddenIds,
  type HomePanel,
  type HomeWeather,
  type InboxEntry,
  type NoteSummary,
  type Project,
  type ReportReason,
  type SavedPrompt,
  type SharedProject,
  type SseEvent,
  type StartedFromTemplate,
  type StreamHandle,
  type TaskBoardConfirmationItem,
  type TaskBoardFindingActionName,
  type TaskBoardFindingItem,
  type TaskBoardResponse,
} from '@digby/api';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { translate, useLocale, useT } from '../lib/i18n';
import { useOnline } from '../lib/network';
import { openExternalLink } from '../lib/external-links';
import { mimeForFilename } from '../lib/file-download';
import {
  emitTaskBoardChanged,
  INBOX_COUNT_EVENT,
  useOnForeground,
  useOnTaskBoardChanged,
} from '../lib/app-sync';
import {
  extractFindingContextFromMessages,
  filterTaskBoardForUser,
  resolveHomePanelOpenAction,
} from '../lib/action-feed-helpers';
import { taskBoardBadgeCount } from '../lib/task-board-helpers';
import { confirmWithDevice } from '../lib/device-auth';
import { groupInbox } from '../lib/inbox-model';
import { hasMoreChats, mergeChatPages } from '../lib/chat-list-pagination';
import {
  buildPlaceholderChatTitle,
  decideMountAttach,
  decidePreSendChatCreation,
  nextStreamReconnectDelayMs,
  normalizeCompleteDurationMs,
  prepareMountAttach,
  shouldAttemptStreamRecovery,
  shouldResyncOnComplete,
} from '../lib/chat-run-attach';
import {
  decideCappedTurnScroll,
  decideTranscriptPin,
  followsContentGrowth,
  followTarget,
  initialTranscriptPinState,
  isTempTurnKey,
  isTurnAnchorReleased,
  isValidCellTop,
  markProgrammaticScroll,
  NEAR_BOTTOM_PX,
  shouldHoldCappedTurnAnchor,
  shouldScrollToTarget,
  turnAnchorIndex,
  USER_DOWN_GESTURE_WINDOW_MS,
  type TranscriptPinState,
  type TurnAnchorRelease,
} from '../lib/transcript-pin';
import {
  computeFollowOffset,
  reconcileTranscriptRows,
  shouldEnableMaintainVisibleContentPosition,
  shouldFollowContentGrowth,
  upsertTaskInRows,
  withoutInFlightAssistantRow,
} from '../lib/transcript-stability';
import {
  acquireOutboxWorkerToken,
  applyQuestionAnsweredToOutbox,
  applyQueuedEventToOutbox,
  applyUserMessageEvent,
  beginPrimarySendBarrier,
  buildDisplayQueue,
  chatBucketKey,
  decideDrainPollAction,
  decideForegroundRecoveryAction,
  defaultAttachmentPrompt,
  demoteSendingItemToQueuedLocal,
  DRAIN_ATTACH_DELAYS_MS,
  extractServerPendingMessages,
  getOrCreateChatOutboxState,
  hasPendingOrDrainingOutbox,
  hasServerBackedOutbox,
  HOME_CHAT_KEY,
  initialRunMachineState,
  isRunBusy,
  migrateChatOutboxState,
  normalizePendingId,
  normalizeQueueItems,
  prepareRowsForLiveAttach,
  promoteDrainingToTail,
  reconcileChatSnapshot,
  reconcilePendingInteractiveCards,
  reconcileQueueOnlySnapshot,
  releaseOutboxWorkerToken,
  restoreComposerDraft,
  saveComposerDraft,
  transitionRunToDraining,
  transitionRunToIdle,
  transitionRunToReconnecting,
  transitionRunToStarting,
  transitionRunToStreaming,
  type ChatOutboxState,
  type ComposerDraftState,
  type LocalImageRef,
  type LocalOutboxItem,
  type PendingInboxEntryLike,
  type RunMachineState,
  type ServerPendingMessage,
  type SseUserMessagePayload,
} from '../lib/chat-turn-machine';
import {
  computeMobileUnreadResume,
  cursorFromMobileRow,
  isLocalMobileRowId,
  mergeReadCursors,
} from '../lib/read-cursor';
import { readLocalMobileCursor, writeLocalMobileCursor } from '../lib/read-cursor-store';
import { takePendingSendPayload } from '../lib/pending-send';
import { noteChatRunCompleted } from '../lib/push-soft-prompt';
import { refreshWidgets } from '../lib/widget-sync';
import { formatHeroDate, greetingPeriodForHour } from '../lib/chat-groups';
import { folderBreadcrumbs, mergeProjectChats, visibleProjectsFrom } from '../lib/folder-tree';
import { parseEscalateChip, parseFollowUps, pillFromMeta, reduceCheckState } from '../lib/depth-pill';
import {
  isBlankFrontierAssistantRow,
  parseMessageAttachments,
  parseMessageSources,
  type MessageAttachmentChip,
  type MessageSourceItem,
} from '../lib/message-format';
import {
  appendThinkingStep,
  classifyMachineRow,
  extractInterimLine,
  extractTextAndStepsFromParts,
  findActiveBackgroundTask,
  formatElapsedSec,
  formatToolProgressLabel,
  isHeartbeatStatus,
  isMinimalHiddenRow,
  minimalNoteSender,
  resolveLiveStatusDisplay,
  sameBackgroundTask,
  type ActiveBackgroundTask,
} from '../lib/transcript-helpers';
import { useVoice } from '../lib/use-voice';
import { appendTranscript } from '../lib/voice-helpers';
import { shouldParkObservedBrowserRun, type MobileBrowserObservationMarker } from '../lib/mobile-browser-bridge';
import {
  buildAttachMenuSheet,
  buildReportMenuSheet,
  type ActionSheetConfig,
} from '../lib/action-sheet';
import { ActionSheetModal } from './ActionSheetModal';
import { OfflineBanner } from './ui';
import { DigbySpinner } from './DigbySpinner';
import { FrontierComposer, type PendingImageAttachment } from './FrontierComposer';
import { FindingContextBar } from './FindingContextBar';
import { FrontierHomeFeed } from './FrontierHomeFeed';
import { FrontierMessageRow, type FrontierMessageItem } from './FrontierMessageRow';
import { FrontierSidebar } from './FrontierSidebar';
import { TemplatePickerSheet } from './TemplatePickerSheet';
import { FrontierWorkspacePanel } from './FrontierWorkspacePanel';
import { VoiceModeModal } from './VoiceModeModal';
import {
  MobileAgenticBrowser,
  MobileBrowserMiniPill,
  useMobileBrowserController,
} from './MobileAgenticBrowser';
import {
  attachCanvasesToMessages,
  pendingQuestionFromEvent,
  reduceBrowserRunCards,
  upsertCanvasItem,
  type BrowserRunCardsState,
  type PendingQuestion,
} from '../lib/rich-message';
import { AuthedChatImage, ImageLightboxModal, type LightboxImageItem } from './chat/ChatMediaViews';
import { ImessageDraftModal, type ImessageDraftPayload } from './chat/EmailDraftCards';
import { CanvasViewerModal } from './chat/CanvasCards';
import { RichMarkdownView } from './chat/StructuredPartsView';
import {
  AskUserCard,
  BrowserCredentialCard,
  BrowserSavedLoginCard,
  InChatConfirmationCard,
  InChatOwnerQuestionCard,
  LiveApprovalCard,
  type LiveApprovalPrompt,
} from './chat/InChatActionCards';

const SUPPORT_EMAIL = 'digby@digby.ai';
const PAGE_LIMIT = 40;
const MESSAGE_PAGE_LIMIT = 60;

const REASON_KEYS = {
  hate_speech: 'reasonHate',
  harassment: 'reasonHarassment',
  sexual_content: 'reasonSexual',
  violence: 'reasonViolence',
  self_harm: 'reasonSelfHarm',
  dangerous_acts: 'reasonDangerous',
  misinformation: 'reasonMisinformation',
  illegal: 'reasonIllegal',
  spam: 'reasonSpam',
  other: 'reasonOther',
} as const satisfies Record<ReportReason, string>;

const reasonLabel = (r: ReportReason) => translate('chat', REASON_KEYS[r]);

const STREAM_DELTA_FLUSH_MS = 80;
const INTERIM_PROGRESS_THROTTLE_MS = 250;
const keyExtractorRow = (item: FrontierMessageItem) => item.key;

interface OutboxUploadPayload {
  savedPending: PendingImageAttachment[];
  externalUploadIds?: string[];
  interrupt?: boolean;
  clientSurface: 'ios' | 'ipados' | 'android';
  hasWorkspace?: boolean;
}

interface LiveProgressCardProps {
  liveProgress?: string;
  isStreaming: boolean;
  hasLiveText: boolean;
  stopping?: boolean;
  backgroundTask: ActiveBackgroundTask | null;
  awaitingAnswer: boolean;
  runStartedAt: number | null;
  liveSteps: string[];
}

/**
 * Isolated memoized borderless Frontier status footer (mirrors web
 * LiveRunStatus.tsx `ThinkingBlock` + `StreamingDot`). Owns its own 1s
 * elapsed timer, Reduce Motion-aware shimmer/fade animations, and expandable
 * left-rail timeline so ticking elapsed seconds NEVER re-renders
 * FrontierWorkspace or the FlatList of EnrichedMarkdownText rows.
 */
const LiveProgressCard = React.memo(function LiveProgressCard({
  liveProgress,
  isStreaming,
  hasLiveText,
  stopping,
  backgroundTask,
  awaitingAnswer,
  runStartedAt,
  liveSteps,
}: LiveProgressCardProps) {
  const { colors } = useTheme();
  const t = useT('chat');
  const [stepsOpen, setStepsOpen] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [reduceMotion, setReduceMotion] = useState(false);

  const shimmerAnim = useRef(new Animated.Value(1)).current;
  const dotAnim = useRef(new Animated.Value(1)).current;
  const detailFadeAnim = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    let mounted = true;
    void AccessibilityInfo.isReduceMotionEnabled()
      .then((enabled) => {
        if (mounted) setReduceMotion(Boolean(enabled));
      })
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener?.('reduceMotionChanged', (enabled) => {
      setReduceMotion(Boolean(enabled));
    });
    return () => {
      mounted = false;
      sub?.remove?.();
    };
  }, []);

  const timerActive = (runStartedAt !== null || backgroundTask !== null) && !awaitingAnswer;
  const fallbackStartRef = useRef<number | null>(null);
  if (timerActive && runStartedAt === null && fallbackStartRef.current === null) {
    fallbackStartRef.current = Date.now();
  } else if (!timerActive) {
    fallbackStartRef.current = null;
  }

  useEffect(() => {
    if (!timerActive) {
      setElapsedSec(0);
      return;
    }
    const base = runStartedAt ?? fallbackStartRef.current ?? Date.now();
    const tick = () => setElapsedSec(Math.max(0, Math.floor((Date.now() - base) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [timerActive, runStartedAt]);

  const visible = Boolean(liveProgress || isStreaming || backgroundTask || awaitingAnswer);

  const display = useMemo(
    () =>
      resolveLiveStatusDisplay({
        liveProgress,
        liveSteps,
        awaitingAnswer,
        backgroundTaskTitle: backgroundTask?.title ?? null,
        stopping,
        hasLiveText,
        labels: {
          thinking: t('statusThinking'),
          stopping: t('statusStopping'),
          waiting: t('backgroundWaiting'),
          workingInBackground: t('workingInBackground'),
        },
      }),
    [awaitingAnswer, backgroundTask?.title, hasLiveText, liveProgress, liveSteps, stopping, t]
  );

  useEffect(() => {
    if (display.visibleSteps.length <= 1) setStepsOpen(false);
  }, [display.visibleSteps.length]);

  useEffect(() => {
    if (!visible || display.mode !== 'thinking' || awaitingAnswer || reduceMotion) {
      shimmerAnim.setValue(1);
      dotAnim.setValue(1);
      return;
    }
    const textLoop = Animated.loop(
      Animated.sequence([
        Animated.timing(shimmerAnim, {
          toValue: 0.48,
          duration: 850,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(shimmerAnim, {
          toValue: 1,
          duration: 850,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ])
    );
    const dotLoop = Animated.loop(
      Animated.sequence([
        Animated.timing(dotAnim, {
          toValue: 0.35,
          duration: 700,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
        Animated.timing(dotAnim, {
          toValue: 1,
          duration: 700,
          easing: Easing.inOut(Easing.ease),
          useNativeDriver: true,
        }),
      ])
    );
    textLoop.start();
    dotLoop.start();
    return () => {
      textLoop.stop();
      dotLoop.stop();
    };
  }, [awaitingAnswer, display.mode, dotAnim, reduceMotion, shimmerAnim, visible]);

  useEffect(() => {
    if (!display.detailLine || reduceMotion) {
      detailFadeAnim.setValue(1);
      return;
    }
    detailFadeAnim.setValue(0.35);
    const fade = Animated.timing(detailFadeAnim, {
      toValue: 1,
      duration: 180,
      easing: Easing.out(Easing.ease),
      useNativeDriver: true,
    });
    fade.start();
    return () => fade.stop();
  }, [detailFadeAnim, display.detailLine, reduceMotion]);

  if (!visible) return null;

  // Compact borderless trailing indicator once assistant prose is already streaming
  if (display.mode === 'streaming') {
    return (
      <View style={styles.streamingStatusRow} accessibilityLiveRegion="polite">
        <DigbySpinner size={18} animated={!stopping} />
        {display.primaryLabel ? (
          <Text style={[styles.streamingStatusText, { color: colors.textMuted }]} numberOfLines={1}>
            {display.primaryLabel}
          </Text>
        ) : display.detailLine ? (
          <Animated.Text
            style={[styles.streamingStatusText, { color: colors.textFaint, opacity: detailFadeAnim }]}
            numberOfLines={1}
          >
            {display.detailLine}
          </Animated.Text>
        ) : null}
      </View>
    );
  }

  const canExpand = display.visibleSteps.length > 1;
  const headerContent = (
    <View style={styles.thinkingHeaderRow}>
      <DigbySpinner size={18} animated={!awaitingAnswer} />
      <Animated.Text
        style={[
          styles.thinkingPrimary,
          { color: awaitingAnswer ? colors.warning : colors.text, opacity: shimmerAnim },
        ]}
        accessibilityLiveRegion="polite"
        numberOfLines={1}
      >
        {display.primaryLabel}
      </Animated.Text>
      {elapsedSec >= 3 && !awaitingAnswer ? (
        <Text style={[styles.elapsedText, { color: colors.textFaint }]}>
          {formatElapsedSec(elapsedSec)}
        </Text>
      ) : null}
      {canExpand ? (
        <View style={styles.thinkingCountRow}>
          <Text style={[styles.thinkingCountText, { color: colors.textFaint }]}>
            {display.visibleSteps.length}
          </Text>
          {stepsOpen ? (
            <ChevronDown size={13} color={colors.textFaint} strokeWidth={2} />
          ) : (
            <ChevronRight size={13} color={colors.textFaint} strokeWidth={2} />
          )}
        </View>
      ) : null}
    </View>
  );

  return (
    <View style={styles.thinkingBlock}>
      {canExpand ? (
        <Pressable
          onPress={() => setStepsOpen((v) => !v)}
          accessibilityRole="button"
          accessibilityState={{ expanded: stepsOpen }}
          hitSlop={8}
        >
          {headerContent}
        </Pressable>
      ) : (
        headerContent
      )}

      {!stepsOpen && display.detailLine ? (
        <View style={styles.thinkingDetailRow}>
          <Animated.View
            style={[
              styles.thinkingActiveDot,
              { backgroundColor: colors.accent, opacity: dotAnim },
            ]}
          />
          <Animated.Text
            style={[styles.thinkingDetailText, { color: colors.textMuted, opacity: detailFadeAnim }]}
            numberOfLines={2}
          >
            {display.detailLine}
          </Animated.Text>
        </View>
      ) : null}

      {stepsOpen && display.visibleSteps.length > 0 ? (
        <View style={[styles.thinkingTimeline, { borderLeftColor: colors.border }]}>
          {display.visibleSteps.map((step, idx) => {
            const isActive = idx === display.visibleSteps.length - 1;
            return (
              <View key={`${idx}-${step}`} style={styles.thinkingTimelineRow}>
                {isActive ? (
                  <Animated.View
                    style={[
                      styles.thinkingActiveDot,
                      { backgroundColor: colors.accent, opacity: dotAnim },
                    ]}
                  />
                ) : (
                  <Check size={12} color={colors.textFaint} strokeWidth={2.2} />
                )}
                <Text
                  style={[
                    styles.thinkingTimelineText,
                    { color: isActive ? colors.text : colors.textFaint },
                  ]}
                  numberOfLines={2}
                >
                  {step}
                </Text>
              </View>
            );
          })}
        </View>
      ) : null}
    </View>
  );
});

function rowsFromChat(chat: CrossModelChatDetail): FrontierMessageItem[] {
  const msgs = Array.isArray(chat.messages) ? chat.messages : [];
  const items: FrontierMessageItem[] = [];
  const seenKeys = new Set<string>();
  const uniqueKey = (base: string, idx: number): string => {
    if (!seenKeys.has(base)) {
      seenKeys.add(base);
      return base;
    }
    const deduped = `${base}-${idx}`;
    seenKeys.add(deduped);
    return deduped;
  };
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (!m || typeof m !== 'object') continue;
    const meta = (m.metadata ?? undefined) as Record<string, unknown> | undefined;
    // Server-withheld minimal-view stub (backend view/minimal-view.ts):
    // suppress both user & assistant stubs so blank bubbles never render.
    if (isMinimalHiddenRow(meta)) continue;

    const noteSender = minimalNoteSender(meta);
    if (noteSender !== null) {
      items.push({
        key: uniqueKey(m.id ?? `note-${i}`, i),
        role: 'assistant',
        kind: 'minimal-note',
        machineSummary: noteSender || undefined,
        text: '',
        messageId: m.id,
        streaming: false,
      });
      continue;
    }

    const role: 'user' | 'assistant' = m.role === 'user' ? 'user' : 'assistant';
    const rawParts = Array.isArray(m.parts)
      ? m.parts
      : Array.isArray(meta?.parts)
        ? (meta.parts as Array<Record<string, unknown>>)
        : undefined;
    const fromParts = extractTextAndStepsFromParts(rawParts);
    const contentStr = typeof m.content === 'string' ? m.content : '';
    const text = (contentStr.trim() ? contentStr : fromParts.text) ?? '';
    const attachments = role === 'user' ? parseMessageAttachments(meta) : [];
    const sources = role === 'assistant' ? parseMessageSources(meta?.sources) : [];
    const machine = classifyMachineRow(role, text, meta);

    const emailSentRaw = meta?.emailSent;
    const emailSentAt =
      emailSentRaw && typeof emailSentRaw === 'object' && typeof (emailSentRaw as { at?: unknown }).at === 'string'
        ? (emailSentRaw as { at: string }).at
        : undefined;

    const item: FrontierMessageItem = {
      key: uniqueKey(m.id ?? `${role}-${i}`, i),
      role,
      kind: machine.isMachine ? 'machine' : 'normal',
      machineSummary: machine.summary,
      text,
      messageId: m.id,
      timestamp: typeof m.createdAt === 'string' ? m.createdAt : m.timestamp,
      parts: role === 'assistant' && rawParts?.length ? rawParts : undefined,
      metadata: meta,
      emailSentAt,
      credentialPaste: role === 'user' && meta?.credentialPaste === true,
      attachments: attachments.length ? attachments : undefined,
      sources: sources.length ? sources : undefined,
      activitySteps: role === 'assistant' && fromParts.steps.length ? fromParts.steps : undefined,
      totalTimeMs: role === 'assistant' ? normalizeCompleteDurationMs(meta?.totalTime) : undefined,
      pill: role === 'assistant' ? pillFromMeta(meta) : null,
      escalateChip: role === 'assistant' ? parseEscalateChip(meta?.chips) : null,
      followUps: role === 'assistant' ? parseFollowUps(meta?.followUps) : undefined,
      streaming: false,
    };

    // Ticket 89677989: suppress truly empty assistant rows (keep machine/note/step rows).
    if (item.kind === 'normal' && !item.activitySteps?.length && isBlankFrontierAssistantRow(item)) {
      continue;
    }
    if (item.kind === 'normal' && item.role === 'user' && !item.text.trim() && !item.attachments?.length) {
      continue;
    }
    items.push(item);
  }
  return items;
}

export interface FrontierWorkspaceProps {
  initialChatId?: string | null;
  initialDraft?: string;
  initialSidebarOpen?: boolean;
  initialBrowserMode?: 'open' | 'takeover';
}

export function FrontierWorkspace({
  initialChatId = null,
  initialDraft,
  initialSidebarOpen = false,
  initialBrowserMode,
}: FrontierWorkspaceProps) {
  const {
    user,
    api,
    crossChats,
    projects,
    notes,
    prompts,
    home,
    taskBoard,
    homePanels,
    voice,
    workspace,
    inbox,
    feedback,
    preferences,
    userPrefs,
    refreshUserPrefs,
    serverUrl,
  } = useAuth();
  const router = useRouter();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const locale = useLocale();
  const online = useOnline();

  const t = useT('chat');
  const th = useT('home');
  const ti = useT('inbox');
  const ts = useT('sidebar');
  const tc = useT('common');

  // ── Active chat & folder state ──────────────────────────────────────────────
  const [activeChatId, setActiveChatId] = useState<string | null>(initialChatId ?? null);
  const activeChatIdRef = useRef<string | null>(initialChatId ?? null);
  activeChatIdRef.current = activeChatId;

  const [activeFolderId, setActiveFolderId] = useState<string | null>(null);
  const [newChatGhost, setNewChatGhost] = useState<boolean>(false);
  const [chatTitle, setChatTitle] = useState<string>('');
  const [chatProjectId, setChatProjectId] = useState<string | null>(null);
  const [chatGhostMode, setChatGhostMode] = useState<boolean>(false);
  const [chatHasWorkspace, setChatHasWorkspace] = useState<boolean>(false);
  const chatHasWorkspaceRef = useRef<boolean>(false);
  chatHasWorkspaceRef.current = chatHasWorkspace;
  const [filesRefreshKey, setFilesRefreshKey] = useState<number>(0);
  const [findingRefreshTick, setFindingRefreshTick] = useState<number>(0);
  const [chatFollowUpsEnabled, setChatFollowUpsEnabled] = useState<boolean>(true);
  const [attachedNotes, setAttachedNotes] = useState<AttachedNoteItem[]>([]);
  const [notePickerOpen, setNotePickerOpen] = useState<boolean>(false);
  const [availableNotes, setAvailableNotes] = useState<NoteSummary[]>([]);
  const [notesLoading, setNotesLoading] = useState<boolean>(false);
  const [localOutbox, setLocalOutbox] = useState<LocalOutboxItem[]>([]);
  const localOutboxRef = useRef<LocalOutboxItem[]>([]);
  const [unmatchedServerPending, setUnmatchedServerPending] = useState<ServerPendingMessage[]>([]);
  const unmatchedServerPendingRef = useRef<ServerPendingMessage[]>([]);
  const [runMachine, setRunMachine] = useState<RunMachineState>(() => initialRunMachineState());
  const runMachineRef = useRef<RunMachineState>(runMachine);
  const outboxMapRef = useRef<Map<string, ChatOutboxState<OutboxUploadPayload>>>(new Map());
  const composerDraftsRef = useRef<Map<string, ComposerDraftState<PendingImageAttachment>>>(new Map());
  const chatCreationPromiseRef = useRef<Promise<string | null> | null>(null);
  const drainTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const [stagingFilesCount, setStagingFilesCount] = useState<number>(0);
  const stagingFilesRef = useRef<number>(0);
  const prevOnlineRef = useRef<boolean>(online);
  const [chatSystemPrompt, setChatSystemPrompt] = useState<string>('');
  const [templateStarters, setTemplateStarters] = useState<string[]>([]);

  const [rows, setRows] = useState<FrontierMessageItem[]>([]);
  const persistedRowsRef = useRef<FrontierMessageItem[]>([]);
  persistedRowsRef.current = rows;
  const [hasMoreMessages, setHasMoreMessages] = useState<boolean>(false);
  const [nextMessagesBefore, setNextMessagesBefore] = useState<string | undefined>(undefined);
  const [loadingEarlier, setLoadingEarlier] = useState<boolean>(false);
  const [loadingChat, setLoadingChat] = useState<boolean>(!!initialChatId);
  const [chatError, setChatError] = useState<string | undefined>();

  const [draft, setDraft] = useState(typeof initialDraft === 'string' ? initialDraft.slice(0, 8000) : '');
  const [pending, setPending] = useState<PendingImageAttachment[]>([]);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [liveProgress, setLiveProgress] = useState<string | undefined>();
  const [liveSteps, setLiveSteps] = useState<string[]>([]);
  const [runStartedAt, setRunStartedAt] = useState<number | null>(null);
  const runStartedAtRef = useRef<number | null>(null);
  runStartedAtRef.current = runStartedAt;
  const [backgroundTask, setBackgroundTask] = useState<ActiveBackgroundTask | null>(null);
  const [awaitingAnswer, setAwaitingAnswer] = useState(false);

  // ── Rich in-chat interactive state (canvases, lightbox, drafts, approvals, questions) ──
  const [chatCanvases, setChatCanvases] = useState<CanvasDocumentSummary[]>([]);
  const chatCanvasesRef = useRef<CanvasDocumentSummary[]>(chatCanvases);
  chatCanvasesRef.current = chatCanvases;
  const [activeCanvas, setActiveCanvas] = useState<CanvasDocumentSummary | null>(null);
  const [lightboxImage, setLightboxImage] = useState<LightboxImageItem | null>(null);
  const [imsgDraft, setImsgDraft] = useState<ImessageDraftPayload | null>(null);
  const [pendingAskUser, setPendingAskUser] = useState<PendingQuestion | null>(null);
  const pendingAskUserRef = useRef<PendingQuestion | null>(null);
  const [liveApproval, setLiveApproval] = useState<LiveApprovalPrompt | null>(null);
  const liveApprovalRef = useRef<LiveApprovalPrompt | null>(null);
  const cardReconcileSeqRef = useRef<number>(0);
  const askUserSetSeqRef = useRef<number>(0);
  const approvalSetSeqRef = useRef<number>(0);
  const [browserCards, setBrowserCards] = useState<BrowserRunCardsState>({
    savedLogin: null,
    credential: null,
  });
  const [chatInboxEntries, setChatInboxEntries] = useState<InboxEntry[]>([]);
  const livePartsRef = useRef<Array<Record<string, unknown>>>([]);
  const [loadingFolderIds, setLoadingFolderIds] = useState<Set<string>>(() => new Set());
  const folderFetchStampRef = useRef<Map<string, number>>(new Map());
  const sendingRef = useRef(false);
  sendingRef.current = sending;
  const backgroundTaskRef = useRef<ActiveBackgroundTask | null>(null);
  backgroundTaskRef.current = backgroundTask;
  const defaultFollowUpsRef = useRef(userPrefs.followUpSuggestionsEnabled !== false);
  defaultFollowUpsRef.current = userPrefs.followUpSuggestionsEnabled !== false;

  // ── Sidebar & modal sheets state ────────────────────────────────────────────
  const [sidebarOpen, setSidebarOpen] = useState(initialSidebarOpen);
  const [templatesOpen, setTemplatesOpen] = useState(false);
  const [chatSettingsOpen, setChatSettingsOpen] = useState(false);
  const [actionSheet, setActionSheet] = useState<ActionSheetConfig | null>(null);
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  const reportDelayRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    let scrollTimer: ReturnType<typeof setTimeout> | null = null;
    const showSub = Keyboard.addListener(showEvent, () => {
      setKeyboardVisible(true);
      if (followsContentGrowth(pinRef.current) && rowsRef.current.length > 0) {
        if (scrollTimer) clearTimeout(scrollTimer);
        scrollTimer = setTimeout(() => {
          scrollTimer = null;
          scheduleFollowBottomRef.current();
        }, 60);
      }
    });
    const hideSub = Keyboard.addListener(hideEvent, () => setKeyboardVisible(false));
    return () => {
      showSub.remove();
      hideSub.remove();
      if (scrollTimer) clearTimeout(scrollTimer);
      if (reportDelayRef.current) clearTimeout(reportDelayRef.current);
    };
  }, []);

  const [ownedProjects, setOwnedProjects] = useState<Project[]>([]);
  const [sharedProjects, setSharedProjects] = useState<SharedProject[]>([]);
  const [fleetHidden, setFleetHidden] = useState<FleetHiddenIds | null>(null);
  const [savedPrompts, setSavedPrompts] = useState<SavedPrompt[]>([]);
  const [chats, setChats] = useState<CrossModelChat[]>([]);
  const [chatsLoading, setChatsLoading] = useState(true);
  const [chatPage, setChatPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [inboxWaiting, setInboxWaiting] = useState(0);

  // ── Home calendar, suggested prompts & weather ──────────────────────────────
  const [suggestedQuestions, setSuggestedQuestions] = useState<string[]>([]);
  const [homeWeather, setHomeWeather] = useState<HomeWeather | null>(null);
  const [calendarConnected, setCalendarConnected] = useState(false);
  const [calendarLoading, setCalendarLoading] = useState(true);
  const [calendarEvents, setCalendarEvents] = useState<CalendarEvent[]>([]);
  const [calendarError, setCalendarError] = useState<'unavailable' | 'reconnect' | null>(null);
  const [calendarApple, setCalendarApple] = useState<CalendarAppleHalf | null>(null);
  const [calendarTick, setCalendarTick] = useState(0);
  const [homeRefreshing, setHomeRefreshing] = useState(false);
  const [rawTaskBoard, setRawTaskBoard] = useState<TaskBoardResponse | null>(null);
  const [pinnedHomePanels, setPinnedHomePanels] = useState<HomePanel[]>([]);
  const [actionFeedBusyId, setActionFeedBusyId] = useState<string | null>(null);
  const [actionFeedToast, setActionFeedToast] = useState<string | null>(null);
  const [homePanelBusyId, setHomePanelBusyId] = useState<string | null>(null);
  const actionToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suggestionsPollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // ── Streaming & pin-scroll refs ─────────────────────────────────────────────
  const streamRef = useRef<StreamHandle | null>(null);
  const listRef = useRef<FlatList<FrontierMessageItem>>(null);
  const pinRef = useRef<TranscriptPinState>(initialTranscriptPinState());
  const [showJumpToEnd, setShowJumpToEnd] = useState(false);
  const scrolledFromTopRef = useRef(false);
  const [scrolledFromTop, setScrolledFromTop] = useState(false);
  const syncTopFade = useCallback((top: number) => {
    const next = top > 2;
    if (next !== scrolledFromTopRef.current) {
      scrolledFromTopRef.current = next;
      setScrolledFromTop(next);
    }
  }, []);
  const [unreadDividerKey, setUnreadDividerKey] = useState<string | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);
  const [unreadBeforePage, setUnreadBeforePage] = useState(false);
  const preOpenCursorRef = useRef<ChatReadCursor | null>(null);
  const activeReadCursorRef = useRef<ChatReadCursor | null>(null);
  const pendingUnreadScrollIdxRef = useRef<number | null>(null);
  const pendingReadSyncRef = useRef<{ chatId: string; cursor: ChatReadCursor } | null>(null);
  const readSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const rowsRef = useRef<FrontierMessageItem[]>([]);
  const liveModelsRef = useRef<Record<string, unknown>>({});
  const liveModelLabelsRef = useRef<Record<string, string>>({});
  const lastContentHeightRef = useRef(0);
  const lastLayoutHeightRef = useRef(0);
  const actualScrollTopRef = useRef(0);
  const pendingSendKeyRef = useRef<string | null>(null);
  const sendScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const userDraggingRef = useRef(false);
  const dragStartTopRef = useRef(0);
  const downGestureUntilRef = useRef(0);
  const cellLayoutsRef = useRef<Map<string, { top: number; height: number }>>(new Map());
  const capTopRef = useRef<number | null>(null);
  const capAnchorRef = useRef<TurnAnchorRelease | null>(null);
  const capReleaseRef = useRef<TurnAnchorRelease | null>(null);
  const loadingEarlierRef = useRef(false);
  loadingEarlierRef.current = loadingEarlier;
  const followRafRef = useRef<number | null>(null);
  const scheduleFollowBottomRef = useRef<() => void>(() => {});
  const viewabilityConfigRef = useRef({ itemVisiblePercentThreshold: 25 });
  const chatRunActiveRef = useRef(false);
  // Ticket f5af66c9 — parks the in-app browser banner for the browser run the
  // current stream drove, when that SERVER run ends (assigned below).
  const parkMobileBrowserRunRef = useRef<(ended: { chatId: string | null; gen: number }) => void>(() => {});
  const attachModeRef = useRef(false);
  const liveKeyRef = useRef<string | null>(null);
  const liveCheckStateRef = useRef<CheckState | undefined>(undefined);
  const liveStepsRef = useRef<string[]>([]);
  const runGenRef = useRef(0);
  const streamTerminatedGenRef = useRef(0);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptRef = useRef(0);
  const liveProgressRef = useRef<string | undefined>(undefined);
  const pendingDeltaRef = useRef('');
  const deltaFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const interimBufferRef = useRef('');
  const interimLastUpdateRef = useRef(0);
  const stopVoiceRef = useRef<() => void>(() => {});
  const onEventRef = useRef<(ev: SseEvent, gen?: number) => void>(() => {});
  const attachToLiveRunRef = useRef<
    (
      targetChatId: string,
      opts?: {
        progressLabel?: string;
        preserveAttempt?: boolean;
        preserveStartedAt?: boolean;
        sameRunReconnect?: boolean;
      }
    ) => Promise<void>
  >(async () => {});
  const scheduleDrainAttachCheckRef = useRef<(targetChatId: string, expectedGen: number) => void>(() => {});
  const pumpOutboxWorkerRef = useRef<(chatKey?: string) => Promise<void>>(async () => {});
  const recoverFromStreamDropRef = useRef<(targetChatId: string | undefined, gen: number) => void>(() => {});
  const autoSentForIdRef = useRef<string | null>(null);

  const setLiveProgressSafe = useCallback((next: string | undefined) => {
    if (liveProgressRef.current === next) return;
    liveProgressRef.current = next;
    setLiveProgress(next);
  }, []);

  const clearDrainTimers = useCallback(() => {
    for (const id of drainTimersRef.current) clearTimeout(id);
    drainTimersRef.current = [];
  }, []);

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
  }, []);

  const cancelPendingDelta = useCallback(() => {
    clearReconnectTimer();
    clearDrainTimers();
    if (deltaFlushTimerRef.current) {
      clearTimeout(deltaFlushTimerRef.current);
      deltaFlushTimerRef.current = null;
    }
    pendingDeltaRef.current = '';
    interimBufferRef.current = '';
    interimLastUpdateRef.current = 0;
  }, [clearDrainTimers, clearReconnectTimer]);

  useEffect(() => {
    return () => {
      runGenRef.current += 1;
      cancelPendingDelta();
      if (followRafRef.current !== null) {
        cancelAnimationFrame(followRafRef.current);
        followRafRef.current = null;
      }
      if (sendScrollTimerRef.current) {
        clearTimeout(sendScrollTimerRef.current);
        sendScrollTimerRef.current = null;
      }
      streamRef.current?.dispose();
      streamRef.current = null;
    };
  }, [cancelPendingDelta]);

  const nextChatSyncSeq = useCallback((chatId: string | null | undefined): number => {
    const state = getOrCreateChatOutboxState(outboxMapRef.current, chatId);
    state.syncSeq += 1;
    return state.syncSeq;
  }, []);

  const updateChatOutbox = useCallback(
    (
      chatId: string | null | undefined,
      updater: LocalOutboxItem[] | ((prev: LocalOutboxItem[]) => LocalOutboxItem[])
    ) => {
      const key = chatBucketKey(chatId);
      const state = getOrCreateChatOutboxState(outboxMapRef.current, key);
      const next = typeof updater === 'function' ? updater(state.items) : updater;
      state.items = next;
      if (chatBucketKey(activeChatIdRef.current) === key) {
        localOutboxRef.current = next;
        setLocalOutbox(next);
      }
    },
    []
  );

  const updateChatUnmatchedPending = useCallback(
    (
      chatId: string | null | undefined,
      updater: ServerPendingMessage[] | ((prev: ServerPendingMessage[]) => ServerPendingMessage[])
    ) => {
      const key = chatBucketKey(chatId);
      const state = getOrCreateChatOutboxState(outboxMapRef.current, key);
      const next =
        typeof updater === 'function' ? updater(state.unmatchedServerPending) : updater;
      state.unmatchedServerPending = next;
      if (chatBucketKey(activeChatIdRef.current) === key) {
        unmatchedServerPendingRef.current = next;
        setUnmatchedServerPending(next);
      }
    },
    []
  );

  const syncActiveOutboxView = useCallback((chatId: string | null | undefined) => {
    const state = outboxMapRef.current.get(chatBucketKey(chatId));
    const items = state ? state.items : [];
    const unmatched = state ? state.unmatchedServerPending : [];
    localOutboxRef.current = items;
    setLocalOutbox(items);
    unmatchedServerPendingRef.current = unmatched;
    setUnmatchedServerPending(unmatched);
  }, []);

  const kickPendingOutboxWorkers = useCallback(() => {
    for (const [key, state] of outboxMapRef.current.entries()) {
      if (state.items.some((it) => it.phase === 'uploading' || it.phase === 'queued_local')) {
        void pumpOutboxWorkerRef.current(key);
      }
    }
  }, []);

  const setPendingAskUserSafe = useCallback(
    (next: PendingQuestion | null, opts?: { fromSse?: boolean }) => {
      if (opts?.fromSse) {
        askUserSetSeqRef.current = ++cardReconcileSeqRef.current;
      }
      if (pendingAskUserRef.current !== next) {
        pendingAskUserRef.current = next;
        setPendingAskUser(next);
      }
    },
    []
  );

  const setLiveApprovalSafe = useCallback(
    (next: LiveApprovalPrompt | null, opts?: { fromSse?: boolean }) => {
      if (opts?.fromSse) {
        approvalSetSeqRef.current = ++cardReconcileSeqRef.current;
      }
      if (liveApprovalRef.current !== next) {
        liveApprovalRef.current = next;
        setLiveApproval(next);
      }
    },
    []
  );

  const updateRunMachine = useCallback(
    (updater: RunMachineState | ((prev: RunMachineState) => RunMachineState)) => {
      const next = typeof updater === 'function' ? updater(runMachineRef.current) : updater;
      runMachineRef.current = next;
      setRunMachine(next);
      const busy = isRunBusy(next.phase);
      sendingRef.current = busy;
      chatRunActiveRef.current = busy;
      setSending(busy);
    },
    []
  );

  // Switch active view-scoped interactive cards WITHOUT wiping any chat's
  // per-chat outbox map (Bug 4.2: switching Chat A -> Chat B -> Chat A keeps
  // Chat A's background upload/queue worker running safely and restores it).
  const switchChatInteractiveState = useCallback(
    (nextChatId: string | null) => {
      setChatCanvases([]);
      setActiveCanvas(null);
      setImsgDraft(null);
      askUserSetSeqRef.current = 0;
      approvalSetSeqRef.current = 0;
      setPendingAskUserSafe(null);
      setLiveApprovalSafe(null);
      setBrowserCards({ savedLogin: null, credential: null });
      setChatInboxEntries([]);
      setStopping(false);
      livePartsRef.current = [];
      syncActiveOutboxView(nextChatId);
    },
    [setLiveApprovalSafe, setPendingAskUserSafe, syncActiveOutboxView]
  );

  const refreshChatRichData = useCallback(
    async (targetId: string | null) => {
      if (!targetId || !user) {
        setChatCanvases([]);
        setChatInboxEntries([]);
        return;
      }
      const reqCardSeq = ++cardReconcileSeqRef.current;
      const [canvasesRes, pendingRes] = await Promise.all([
        workspace.listCanvases(targetId).catch(() => null),
        inbox.pending().catch(() => null),
      ]);
      if (activeChatIdRef.current !== targetId) return;
      if (canvasesRes) {
        setChatCanvases((prev) => (prev.length === 0 && canvasesRes.length === 0 ? prev : canvasesRes));
      }
      if (pendingRes) {
        setInboxWaiting(groupInbox(pendingRes).needsYouCount);
        const nextEntries = pendingRes.filter(
          (p) =>
            p.chatId === targetId &&
            !p.expired &&
            (p.kind === 'confirmation' || p.kind === 'owner_question')
        );
        setChatInboxEntries((prev) => (prev.length === 0 && nextEntries.length === 0 ? prev : nextEntries));

        // Bug 2.3: Rehydrate missing parked `ask_user` & `permission_request`
        // cards on open/foreground/reconnect AND clear stale cards resolved
        // from another device (guarded against pre-SSE in-flight polls).
        const reconciledCards = reconcilePendingInteractiveCards({
          targetChatId: targetId,
          pendingEntries: pendingRes as ReadonlyArray<PendingInboxEntryLike>,
          prevAskUser: pendingAskUserRef.current,
          prevApproval: liveApprovalRef.current,
          isCodingSession: chatHasWorkspaceRef.current,
          allowClearAskUser: reqCardSeq >= askUserSetSeqRef.current,
          allowClearApproval: reqCardSeq >= approvalSetSeqRef.current,
        });
        setPendingAskUserSafe(reconciledCards.nextAskUser);
        setLiveApprovalSafe(reconciledCards.nextApproval);
        setAwaitingAnswer(reconciledCards.awaitingInput);
      }
    },
    [inbox, setLiveApprovalSafe, setPendingAskUserSafe, user, workspace]
  );

  // Bounded 20s poll for in-chat pending confirmations & owner questions while a chat is open
  useEffect(() => {
    if (!activeChatId || !user) {
      setChatInboxEntries([]);
      return;
    }
    void refreshChatRichData(activeChatId);
    const id = setInterval(() => {
      if (AppState.currentState === 'active' && activeChatIdRef.current === activeChatId) {
        void refreshChatRichData(activeChatId);
      }
    }, 20_000);
    return () => clearInterval(id);
  }, [activeChatId, refreshChatRichData, user]);

  useEffect(() => {
    if (initialChatId !== undefined && initialChatId !== activeChatIdRef.current) {
      const prevId = activeChatIdRef.current;
      const nextId = initialChatId ?? null;
      saveComposerDraft(composerDraftsRef.current, prevId, {
        draft: draftRef.current,
        pending: pendingRef.current,
      });
      runGenRef.current += 1;
      cancelPendingDelta();
      streamRef.current?.dispose();
      streamRef.current = null;
      liveKeyRef.current = null;
      chatRunActiveRef.current = false;
      attachModeRef.current = false;
      liveStepsRef.current = [];
      activeChatIdRef.current = nextId;
      switchChatInteractiveState(nextId);
      const restored = restoreComposerDraft(composerDraftsRef.current, nextId);
      setDraft(restored.draft);
      setPending(restored.pending);
      setLiveProgressSafe(undefined);
      setLiveSteps([]);
      setRunStartedAt(null);
      setBackgroundTask(null);
      setAwaitingAnswer(false);
      updateRunMachine(initialRunMachineState());
      setActiveChatId(nextId);
    }
  }, [cancelPendingDelta, initialChatId, setLiveProgressSafe, switchChatInteractiveState, updateRunMachine]);

  // ── Sidebar data loaders (folders + chats + prompts + inbox) ────────────────
  const loadSidebarData = useCallback(async () => {
    if (!user) return;
    try {
      const [first, projRes, pendingInbox, promptList, hiddenRes] = await Promise.all([
        crossChats.listPage({ page: 1, limit: PAGE_LIMIT }),
        projects.list().catch(() => null),
        inbox.pending().catch(() => null),
        prompts.list().catch(() => null),
        workspace.getFleetHidden().catch(() => null),
      ]);
      // Preserve folder-expanded chats not in global page 1 while refreshing page 1
      setChats((prev) => {
        const fetchedFolders = folderFetchStampRef.current;
        if (fetchedFolders.size === 0) return first.chats;
        const freshIds = new Set(first.chats.map((c) => c.id));
        const kept = prev.filter(
          (c) => !freshIds.has(c.id) && !c.archivedAt && !!c.projectId && fetchedFolders.has(c.projectId)
        );
        return kept.length ? [...first.chats, ...kept] : first.chats;
      });
      setChatPage(1);
      setHasMore(
        hasMoreChats({ page: 1, loaded: first.chats.length, limit: PAGE_LIMIT, pages: first.pagination?.pages })
      );
      if (projRes) {
        setOwnedProjects(projRes.owned);
        setSharedProjects(projRes.shared);
      }
      if (pendingInbox) setInboxWaiting(groupInbox(pendingInbox).needsYouCount);
      if (promptList) setSavedPrompts(promptList.prompts);
      if (hiddenRes) setFleetHidden(hiddenRes);
    } catch {
      // offline — keep previous state
    } finally {
      setChatsLoading(false);
    }
  }, [user, crossChats, projects, inbox, prompts, workspace]);

  // Mirrors web frontend/app/digby/page.tsx: expanding a folder fetches that
  // folder's full chat list so older project sessions (including Project
  // Supervisors and child sub-sessions) are always reachable in the sidebar.
  const expandFolder = useCallback(
    async (folderId: string) => {
      if (!user || !folderId) return;
      const lastFetched = folderFetchStampRef.current.get(folderId) ?? 0;
      if (Date.now() - lastFetched < 15_000) return;
      folderFetchStampRef.current.set(folderId, Date.now());
      setLoadingFolderIds((prev) => {
        if (prev.has(folderId)) return prev;
        const next = new Set(prev);
        next.add(folderId);
        return next;
      });
      try {
        const detail = await projects.get(folderId);
        if (Array.isArray(detail?.chats) && detail.chats.length > 0) {
          setChats((prev) => mergeProjectChats(prev, folderId, detail.chats!));
        }
      } catch {
        // Allow retry on next expand
        folderFetchStampRef.current.delete(folderId);
      } finally {
        setLoadingFolderIds((prev) => {
          if (!prev.has(folderId)) return prev;
          const next = new Set(prev);
          next.delete(folderId);
          return next;
        });
      }
    },
    [projects, user]
  );

  const loadMoreChats = useCallback(async () => {
    if (loadingMore || !hasMore) return;
    setLoadingMore(true);
    const next = chatPage + 1;
    try {
      const result = await crossChats.listPage({ page: next, limit: PAGE_LIMIT });
      setChats((prev) => mergeChatPages(prev, result.chats));
      setChatPage(next);
      setHasMore(
        hasMoreChats({ page: next, loaded: result.chats.length, limit: PAGE_LIMIT, pages: result.pagination?.pages })
      );
    } catch {
      // retryable
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, hasMore, chatPage, crossChats]);

  useFocusEffect(
    useCallback(() => {
      void loadSidebarData();
    }, [loadSidebarData])
  );

  const loadCalendar = useCallback(async () => {
    if (!user) return;
    setCalendarLoading(true);
    try {
      const res = await home.getCalendarEvents();
      setCalendarConnected(res.connected);
      setCalendarEvents(res.events);
      setCalendarError(res.error ?? null);
      setCalendarApple(res.apple ?? null);
    } catch {
      setCalendarError('unavailable');
    } finally {
      setCalendarLoading(false);
    }
  }, [home, user]);

  const loadSuggestions = useCallback(
    async (attempt = 0) => {
      if (!user) return;
      if (suggestionsPollTimerRef.current) {
        clearTimeout(suggestionsPollTimerRef.current);
        suggestionsPollTimerRef.current = null;
      }
      try {
        const res = await home.getSuggestedQuestions();
        if (res.questions.length > 0) setSuggestedQuestions(res.questions);
        if (res.pending && !res.unconfigured && attempt < 12) {
          suggestionsPollTimerRef.current = setTimeout(() => void loadSuggestions(attempt + 1), 10_000);
        }
      } catch {
        // non-critical
      }
    },
    [home, user]
  );

  const loadWeather = useCallback(async () => {
    if (!user) return;
    try {
      const w = await home.getWeather();
      setHomeWeather(w);
    } catch {
      // non-critical
    }
  }, [home, user]);

  const showActionToast = useCallback((msg: string) => {
    setActionFeedToast(msg);
    if (actionToastTimerRef.current) clearTimeout(actionToastTimerRef.current);
    actionToastTimerRef.current = setTimeout(() => {
      actionToastTimerRef.current = null;
      setActionFeedToast(null);
    }, 3500);
  }, []);

  const loadTaskBoard = useCallback(async () => {
    if (!user) return;
    try {
      const data = await taskBoard.get();
      setRawTaskBoard(data);
    } catch {
      // fail-soft if offline or endpoint absent on older self-hosted servers
    }
  }, [taskBoard, user]);

  const loadHomePanels = useCallback(async () => {
    if (!user) return;
    try {
      const panels = await homePanels.list();
      setPinnedHomePanels(panels);
    } catch {
      // fail-soft if offline or endpoint absent
    }
  }, [homePanels, user]);

  const refreshHomeAll = useCallback(async () => {
    setHomeRefreshing(true);
    try {
      await Promise.all([
        loadTaskBoard(),
        loadHomePanels(),
        loadCalendar(),
        loadSuggestions(0),
        loadWeather(),
        loadSidebarData(),
      ]);
    } finally {
      setHomeRefreshing(false);
    }
  }, [loadCalendar, loadHomePanels, loadSidebarData, loadSuggestions, loadTaskBoard, loadWeather]);

  useEffect(() => {
    if (!user) return;
    void loadTaskBoard();
    void loadHomePanels();
    void loadCalendar();
    void loadSuggestions(0);
    void loadWeather();
    return () => {
      if (suggestionsPollTimerRef.current) clearTimeout(suggestionsPollTimerRef.current);
      if (actionToastTimerRef.current) clearTimeout(actionToastTimerRef.current);
    };
  }, [user, loadTaskBoard, loadHomePanels, loadCalendar, loadSuggestions, loadWeather]);

  useEffect(() => {
    if (!calendarConnected || calendarEvents.length === 0) return;
    const timer = setInterval(() => setCalendarTick((n) => n + 1), 60_000);
    return () => clearInterval(timer);
  }, [calendarConnected, calendarEvents.length]);

  useOnForeground(() => {
    void loadSidebarData();
    void loadTaskBoard();
    void loadHomePanels();
    void loadCalendar();
    void loadWeather();
  });

  useOnTaskBoardChanged((findingId, status) => {
    if (findingId && (!status || status !== 'open')) {
      setRawTaskBoard((prev) => {
        if (!prev) return prev;
        const waitingOnYou = prev.waitingOnYou.filter(
          (w) => !(w.itemType === 'finding' && w.id === findingId)
        );
        return {
          ...prev,
          waitingOnYou,
          counts: { ...prev.counts, waitingOnYou: waitingOnYou.length },
        };
      });
    }
    void loadTaskBoard();
  });

  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(INBOX_COUNT_EVENT, (n: number) => {
      if (typeof n === 'number') setInboxWaiting(n);
    });
    return () => sub.remove();
  }, []);

  // ── Read-cursor persistence (cross-client sync with web, macOS, Windows) ───
  const flushReadCursor = useCallback(() => {
    if (readSyncTimerRef.current) {
      clearTimeout(readSyncTimerRef.current);
      readSyncTimerRef.current = null;
    }
    const pendingSync = pendingReadSyncRef.current;
    if (!pendingSync) return;
    pendingReadSyncRef.current = null;
    void crossChats
      .markRead(pendingSync.chatId, {
        lastReadMessageId: pendingSync.cursor.lastReadMessageId || undefined,
        lastReadAt: pendingSync.cursor.lastReadAt,
      })
      .catch(() => {});
  }, [crossChats]);

  const advanceReadCursor = useCallback(
    (targetChatId: string | null | undefined, candidate: ChatReadCursor | null, opts?: { immediate?: boolean }) => {
      if (!targetChatId || !candidate) return;
      const prev = activeReadCursorRef.current;
      const merged = mergeReadCursors(prev, candidate);
      if (!merged) return;
      const unchanged =
        prev &&
        prev.lastReadMessageId === merged.lastReadMessageId &&
        prev.lastReadAt === merged.lastReadAt;
      activeReadCursorRef.current = merged;
      if (unchanged) return;
      writeLocalMobileCursor(targetChatId, merged);
      pendingReadSyncRef.current = { chatId: targetChatId, cursor: merged };
      if (opts?.immediate) {
        flushReadCursor();
      } else if (!readSyncTimerRef.current) {
        readSyncTimerRef.current = setTimeout(() => flushReadCursor(), 1200);
      }
    },
    [flushReadCursor]
  );

  const newestPersistedRow = useCallback((list: readonly FrontierMessageItem[]): FrontierMessageItem | null => {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const r = list[i];
      if (!r || r.streaming || isLocalMobileRowId(r.messageId)) continue;
      return r;
    }
    return null;
  }, []);

  // ── Transcript hydration (unified snapshot reconciliation) ──────────────────
  const applyChatDetail = useCallback(
    (
      chat: CrossModelChatDetail,
      opts?: { preserveNonEmptyRows?: boolean; initialOpen?: boolean; reqSeq?: number }
    ): {
      applied: boolean;
      matchedOutboxIds: string[];
      serverPending: ServerPendingMessage[];
      serverPendingAuthoritative: boolean;
      persistedMessageCount: number;
      persistedUserCount: number;
    } => {
      const chatKey = chatBucketKey(chat.id);
      const chatState = getOrCreateChatOutboxState(outboxMapRef.current, chatKey);
      const reqSeq = opts?.reqSeq ?? ++chatState.syncSeq;
      const { authoritative: pendingAuthoritative, items: chatPending } =
        extractServerPendingMessages(chat);
      const rawNextRows = rowsFromChat(chat);
      const nextRows =
        chat.mode === 'code' &&
        chat.running === true &&
        !opts?.initialOpen &&
        liveKeyRef.current &&
        runStartedAtRef.current !== null
          ? withoutInFlightAssistantRow(rawNextRows, {
              liveRunning: true,
              runStartedAt: runStartedAtRef.current,
            })
          : rawNextRows;
      const prevPersisted = opts?.initialOpen ? [] : persistedRowsRef.current;
      const preserveEmpty =
        !opts?.initialOpen &&
        Boolean(opts?.preserveNonEmptyRows) &&
        nextRows.length === 0 &&
        prevPersisted.length > 0;

      const reconciled = reconcileChatSnapshot({
        prevRows: prevPersisted,
        // Always reconcile against this chat's per-chat outbox (even on initialOpen)
        // so switching Chat A -> Chat B -> Chat A preserves live in-flight items!
        localOutbox: chatState.items,
        serverMessages: preserveEmpty ? prevPersisted : nextRows,
        serverPending: chatPending,
        serverPendingAuthoritative: pendingAuthoritative,
        serverRunning: chat.running === true,
        activeLiveKey: opts?.initialOpen ? null : liveKeyRef.current,
        reqSeq,
        latestAppliedSeq: chatState.latestAppliedSeq,
      });

      if (!reconciled.applied) {
        return {
          applied: false,
          matchedOutboxIds: [],
          serverPending: chatPending,
          serverPendingAuthoritative: pendingAuthoritative,
          persistedMessageCount: nextRows.length,
          persistedUserCount: nextRows.filter((r) => r.role === 'user').length,
        };
      }

      chatState.latestAppliedSeq = reconciled.latestAppliedSeq;
      setChatTitle(chat.title || t('title'));
      setChatProjectId(chat.projectId ?? null);
      setChatGhostMode(!!chat.ghostMode);
      setChatHasWorkspace(chat.mode === 'code' || !!chat.hasWorkspaceState);
      setChatFollowUpsEnabled(
        chat.followUpsEnabled !== undefined && chat.followUpsEnabled !== null
          ? !!chat.followUpsEnabled
          : defaultFollowUpsRef.current
      );
      setChatSystemPrompt(chat.systemPrompt ?? '');
      setHasMoreMessages(!!chat.hasMoreMessages);
      setNextMessagesBefore(chat.nextMessagesBefore);
      setAwaitingAnswer(!!chat.awaitingInput);
      const nextTask = findActiveBackgroundTask(chat.messages);
      setBackgroundTask((prev) => (sameBackgroundTask(prev, nextTask) ? prev : nextTask));

      persistedRowsRef.current = reconciled.rows;
      if (cellLayoutsRef.current.size > 0) {
        const activeKeys = new Set(reconciled.rows.map((r) => r.key));
        for (const k of cellLayoutsRef.current.keys()) {
          if (!activeKeys.has(k)) cellLayoutsRef.current.delete(k);
        }
      }
      setRows(reconciled.rows);
      updateChatOutbox(chatKey, reconciled.nextOutbox);
      updateChatUnmatchedPending(chatKey, reconciled.unmatchedServerPending);

      const effectiveRows = reconciled.rows;

      if (opts?.initialOpen) {
        const mergedPre = mergeReadCursors(preOpenCursorRef.current, chat.readCursor);
        preOpenCursorRef.current = mergedPre;
        activeReadCursorRef.current = mergeReadCursors(activeReadCursorRef.current, mergedPre);
        const plan = computeMobileUnreadResume(
          effectiveRows.map((r) => ({ id: r.messageId, key: r.key, role: r.role, timestamp: r.timestamp })),
          mergedPre
        );
        if (plan.mode === 'unread' && plan.firstUnreadKey && plan.firstUnreadIndex >= 0) {
          pinRef.current = initialTranscriptPinState(false);
          pendingUnreadScrollIdxRef.current = plan.firstUnreadIndex;
          setUnreadDividerKey(plan.firstUnreadKey);
          setUnreadCount(plan.unreadCount);
          setUnreadBeforePage(plan.cursorBeforePage);
          setShowJumpToEnd(true);
        } else {
          pendingUnreadScrollIdxRef.current = null;
          setUnreadDividerKey(null);
          setUnreadCount(0);
          setUnreadBeforePage(false);
          if (effectiveRows.length > 0) {
            pendingSendKeyRef.current = '__initial_open__';
            scheduleFollowBottomRef.current();
          }
          const newest = newestPersistedRow(effectiveRows);
          if (newest) {
            advanceReadCursor(chat.id, cursorFromMobileRow({ id: newest.messageId, timestamp: newest.timestamp }));
          }
        }
      } else if (effectiveRows.length > 0) {
        const mergedCursor = mergeReadCursors(activeReadCursorRef.current, chat.readCursor);
        activeReadCursorRef.current = mergedCursor;
        if (pinRef.current.pinned && AppState.currentState === 'active') {
          const newest = newestPersistedRow(effectiveRows);
          if (newest) {
            advanceReadCursor(chat.id, cursorFromMobileRow({ id: newest.messageId, timestamp: newest.timestamp }));
          }
          setUnreadCount(0);
        } else if (mergedCursor) {
          const plan = computeMobileUnreadResume(
            effectiveRows.map((r) => ({ id: r.messageId, key: r.key, role: r.role, timestamp: r.timestamp })),
            mergedCursor
          );
          setUnreadCount(plan.unreadCount);
          if (plan.unreadCount > 0 && plan.firstUnreadKey) {
            setUnreadDividerKey((prev) => prev ?? plan.firstUnreadKey);
            setShowJumpToEnd(true);
          }
        }
      }

      void refreshChatRichData(chat.id);
      return {
        applied: true,
        matchedOutboxIds: reconciled.matchedOutboxIds,
        serverPending: chatPending,
        serverPendingAuthoritative: pendingAuthoritative,
        persistedMessageCount: nextRows.length,
        persistedUserCount: nextRows.filter((r) => r.role === 'user').length,
      };
    },
    [
      advanceReadCursor,
      newestPersistedRow,
      refreshChatRichData,
      t,
      updateChatOutbox,
      updateChatUnmatchedPending,
    ]
  );

  const pollQueueSnapshot = useCallback(
    async (targetId: string): Promise<ServerPendingMessage[] | null> => {
      const chatState = getOrCreateChatOutboxState(outboxMapRef.current, targetId);
      const reqSeq = ++chatState.syncSeq;
      try {
        const raw = await crossChats.listQueue(targetId);
        const normalized = normalizeQueueItems(raw);
        const serverBusy =
          activeChatIdRef.current === targetId ? isRunBusy(runMachineRef.current.phase) : true;
        const reconciled = reconcileQueueOnlySnapshot({
          localOutbox: chatState.items,
          serverPending: normalized,
          serverRunning: serverBusy,
          reqSeq,
          latestAppliedSeq: chatState.latestAppliedSeq,
        });
        if (!reconciled.applied) return null;
        chatState.latestAppliedSeq = reconciled.latestAppliedSeq;
        updateChatOutbox(targetId, reconciled.nextOutbox);
        updateChatUnmatchedPending(targetId, reconciled.unmatchedServerPending);
        return normalized;
      } catch {
        return null;
      }
    },
    [crossChats, updateChatOutbox, updateChatUnmatchedPending]
  );

  const syncTranscript = useCallback(
    async (
      chatIdToLoad?: string | null,
      opts?: { preserveNonEmptyRows?: boolean }
    ): Promise<CrossModelChatDetail | null> => {
      const targetId = chatIdToLoad ?? activeChatIdRef.current;
      if (!targetId) return null;
      const reqSeq = nextChatSyncSeq(targetId);
      const chat = await crossChats.get(targetId, { messageLimit: MESSAGE_PAGE_LIMIT });
      if (activeChatIdRef.current !== targetId) return null;
      applyChatDetail(chat, { ...opts, reqSeq });
      return chat;
    },
    [applyChatDetail, crossChats, nextChatSyncSeq]
  );

  // ── Live turn helpers (batched delta commits + generation-guarded attach) ──
  const appendLivePart = useCallback((part: Record<string, unknown>) => {
    // Synchronously flush any buffered text deltas before inserting a non-text
    // part so livePartsRef captures earlier streamed prose in chronological
    // order (never erasing pre-tool/pre-task prose mid-stream).
    if (deltaFlushTimerRef.current) {
      clearTimeout(deltaFlushTimerRef.current);
      deltaFlushTimerRef.current = null;
    }
    const buffered = pendingDeltaRef.current;
    pendingDeltaRef.current = '';

    const liveKey = liveKeyRef.current;
    if (!liveKey) {
      livePartsRef.current = [...livePartsRef.current, part];
      return;
    }
    setRows((prev) => {
      const idx = prev.findIndex((r) => r.key === liveKey);
      if (idx !== -1) {
        const row = prev[idx];
        const nextText = buffered ? row.text + buffered : row.text;
        let baseParts = livePartsRef.current.slice();
        if (baseParts.length === 0 && nextText.trim()) {
          baseParts = [{ type: 'text', text: nextText }];
        } else if (buffered) {
          const last = baseParts[baseParts.length - 1];
          if (last && last.type === 'text') {
            baseParts[baseParts.length - 1] = { ...last, text: `${String(last.text ?? '')}${buffered}` };
          } else {
            baseParts.push({ type: 'text', text: buffered });
          }
        }
        const nextParts = [...baseParts, part];
        livePartsRef.current = nextParts;
        return [
          ...prev.slice(0, idx),
          { ...row, text: nextText, parts: nextParts, provisionalInterim: undefined, streaming: true },
          ...prev.slice(idx + 1),
        ];
      }
      const initialParts = buffered ? [{ type: 'text', text: buffered }, part] : [...livePartsRef.current, part];
      livePartsRef.current = initialParts;
      const stepsSnapshot = liveStepsRef.current.length ? [...liveStepsRef.current] : undefined;
      return [
        ...prev,
        { key: liveKey, role: 'assistant', text: buffered, parts: initialParts, activitySteps: stepsSnapshot, streaming: true },
      ];
    });
  }, []);

  const recordLiveStep = useCallback((rawStep: string) => {
    const prevSteps = liveStepsRef.current;
    const nextSteps = appendThinkingStep(prevSteps, rawStep);
    if (nextSteps.length === prevSteps.length && nextSteps.every((s, i) => s === prevSteps[i])) return;
    liveStepsRef.current = nextSteps;
    setLiveSteps(nextSteps);
    const liveKey = liveKeyRef.current;
    if (!liveKey) return;
    setRows((prev) => {
      const idx = prev.findIndex((r) => r.key === liveKey);
      if (idx === -1) return prev;
      return [...prev.slice(0, idx), { ...prev[idx], activitySteps: nextSteps }, ...prev.slice(idx + 1)];
    });
  }, []);

  const flushPendingDelta = useCallback(() => {
    if (deltaFlushTimerRef.current) {
      clearTimeout(deltaFlushTimerRef.current);
      deltaFlushTimerRef.current = null;
    }
    const buffered = pendingDeltaRef.current;
    if (!buffered) return;
    pendingDeltaRef.current = '';
    setLiveProgressSafe(undefined);
    setRows((prev) => {
      const liveKey = liveKeyRef.current;
      if (!liveKey) return prev;
      const idx = prev.findIndex((r) => r.key === liveKey);
      if (idx !== -1) {
        const row = prev[idx];
        const nextText = row.text + buffered;
        // Also keep livePartsRef's trailing text part in sync when structured parts are streaming
        if (livePartsRef.current.length > 0) {
          const lp = livePartsRef.current.slice();
          const last = lp[lp.length - 1];
          if (last && last.type === 'text') {
            lp[lp.length - 1] = { ...last, text: `${String(last.text ?? '')}${buffered}` };
          } else {
            lp.push({ type: 'text', text: buffered });
          }
          livePartsRef.current = lp;
          return [
            ...prev.slice(0, idx),
            { ...row, text: nextText, parts: lp, provisionalInterim: undefined, streaming: true },
            ...prev.slice(idx + 1),
          ];
        }
        return [
          ...prev.slice(0, idx),
          { ...row, text: nextText, provisionalInterim: undefined, streaming: true },
          ...prev.slice(idx + 1),
        ];
      }
      const stepsSnapshot = liveStepsRef.current.length ? [...liveStepsRef.current] : undefined;
      return [
        ...prev,
        { key: liveKey, role: 'assistant', text: buffered, activitySteps: stepsSnapshot, streaming: true },
      ];
    });
  }, [setLiveProgressSafe]);

  const appendLiveDelta = useCallback(
    (delta: string) => {
      if (!delta) return;
      pendingDeltaRef.current += delta;
      if (!deltaFlushTimerRef.current) {
        deltaFlushTimerRef.current = setTimeout(flushPendingDelta, STREAM_DELTA_FLUSH_MS);
      }
    },
    [flushPendingDelta]
  );

  const freezeLiveRow = useCallback(
    (opts?: {
      messageId?: string;
      finalText?: string;
      followUps?: string[];
      escalateChip?: DepthChip | null;
      sources?: MessageSourceItem[];
      totalTimeMs?: number;
      metadata?: Record<string, unknown>;
    }) => {
      // Drain any buffered streaming tokens synchronously BEFORE freezing.
      if (deltaFlushTimerRef.current) {
        clearTimeout(deltaFlushTimerRef.current);
        deltaFlushTimerRef.current = null;
      }
      const buffered = pendingDeltaRef.current;
      pendingDeltaRef.current = '';
      interimBufferRef.current = '';
      interimLastUpdateRef.current = 0;

      const liveKey = liveKeyRef.current;
      if (!liveKey) return;
      liveKeyRef.current = null;
      const finalPill = pillFromMeta(opts?.metadata, liveCheckStateRef.current);
      const stepsSnapshot = liveStepsRef.current.length ? [...liveStepsRef.current] : undefined;
      const partsSnapshot = livePartsRef.current.length ? [...livePartsRef.current] : undefined;
      livePartsRef.current = [];
      liveModelsRef.current = {};
      liveModelLabelsRef.current = {};
      setRows((prev) => {
        const idx = prev.findIndex((r) => r.key === liveKey);
        if (idx === -1) {
          const fallbackText =
            buffered.trim() || (typeof opts?.finalText === 'string' ? opts.finalText.trim() : '');
          if (!fallbackText && !partsSnapshot?.length) return prev;
          return [
            ...prev,
            {
              key: opts?.messageId ?? `a-${liveKey}`,
              role: 'assistant',
              text: buffered || fallbackText,
              parts: partsSnapshot,
              metadata: opts?.metadata,
              messageId: opts?.messageId,
              pill: finalPill,
              followUps: opts?.followUps?.length ? opts.followUps : undefined,
              escalateChip: opts?.escalateChip ?? null,
              sources: opts?.sources?.length ? opts.sources : undefined,
              totalTimeMs: opts?.totalTimeMs,
              activitySteps: stepsSnapshot,
              streaming: false,
            },
          ];
        }
        const row = prev[idx];
        const combined = row.text + buffered;
        const authoritativeFinal =
          typeof opts?.finalText === 'string' && opts.finalText.trim() ? opts.finalText : undefined;
        const nextText = authoritativeFinal ?? combined;
        let nextParts = partsSnapshot ?? row.parts;
        if (authoritativeFinal && nextParts?.length && authoritativeFinal !== combined) {
          // Keep structured parts consistent when `complete.finalText` supersedes
          // streamed prose (e.g. restatement/scaffolding cleanup or continuation swap).
          const nonText = nextParts.filter((p) => p.type !== 'text' || p.marker === 'guard' || p.struck === true);
          nextParts = [{ type: 'text', text: authoritativeFinal }, ...nonText];
        }
        return [
          ...prev.slice(0, idx),
          {
            ...row,
            text: nextText,
            parts: nextParts,
            metadata: opts?.metadata ? { ...(row.metadata ?? {}), ...opts.metadata } : row.metadata,
            provisionalInterim: undefined,
            // Preserve the live row's React key across streaming -> settled so
            // FlatList never unmounts/remounts the row (zero height-0 jump).
            key: row.key,
            messageId: opts?.messageId ?? row.messageId,
            pill: finalPill ?? row.pill,
            followUps: opts?.followUps?.length ? opts.followUps : row.followUps,
            escalateChip: opts?.escalateChip !== undefined ? opts.escalateChip : row.escalateChip,
            sources: opts?.sources?.length ? opts.sources : row.sources,
            totalTimeMs: opts?.totalTimeMs ?? row.totalTimeMs,
            activitySteps: stepsSnapshot ?? row.activitySteps,
            streaming: false,
          },
          ...prev.slice(idx + 1),
        ];
      });
    },
    []
  );

  const recoverFromStreamDrop = useCallback(
    (targetChatId: string | undefined, gen: number) => {
      if (runGenRef.current !== gen) return;
      const attempt = reconnectAttemptRef.current;
      if (
        !shouldAttemptStreamRecovery({
          streamTerminated: streamTerminatedGenRef.current === gen,
          targetChatId,
          attempt,
        }) ||
        !targetChatId ||
        activeChatIdRef.current !== targetChatId
      ) {
        freezeLiveRow();
        attachModeRef.current = false;
        updateRunMachine((prev) => transitionRunToIdle(prev, { gen }));
        setStopping(false);
        setLiveProgressSafe(undefined);
        if (!backgroundTaskRef.current) setRunStartedAt(null);
        if (targetChatId && activeChatIdRef.current === targetChatId) {
          // Stream died without a complete event and recovery is over on this
          // same chat: the server run is gone — park what it was driving.
          parkMobileBrowserRunRef.current({ chatId: targetChatId, gen });
          void syncTranscript(targetChatId, { preserveNonEmptyRows: true }).catch(() => {});
        }
        return;
      }

      const delayMs = nextStreamReconnectDelayMs(attempt)!;
      reconnectAttemptRef.current = attempt + 1;
      updateRunMachine((prev) => transitionRunToReconnecting(prev, { gen }));
      setLiveProgressSafe(t('reconnecting'));
      clearReconnectTimer();
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null;
        if (runGenRef.current !== gen || activeChatIdRef.current !== targetChatId) return;
        void (async () => {
          try {
            const reqSeq = nextChatSyncSeq(targetChatId);
            const refreshed = await crossChats.get(targetChatId, { messageLimit: MESSAGE_PAGE_LIMIT });
            if (runGenRef.current !== gen || activeChatIdRef.current !== targetChatId) return;
            if (decideMountAttach(refreshed) === 'attach') {
              // Server confirms the detached run is still executing: hydrate
              // persisted rows (never wiping optimistic user bubble if GET
              // raced ahead of insert) and seamlessly re-attach to replay.
              applyChatDetail(refreshed, { preserveNonEmptyRows: true, reqSeq });
              void attachToLiveRunRef.current(targetChatId, {
                progressLabel: t('reconnecting'),
                preserveAttempt: true,
                preserveStartedAt: true,
                sameRunReconnect: true,
              });
              return;
            }
            const nextRows = rowsFromChat(refreshed);
            const hasAssistant = nextRows.some((r) => r.role === 'assistant');
            if (!hasAssistant && attempt === 0) {
              // Brief handoff window between stream close and DB commit / busy flag.
              recoverFromStreamDropRef.current(targetChatId, gen);
              return;
            }
            streamTerminatedGenRef.current = gen;
            liveKeyRef.current = null;
            attachModeRef.current = false;
            applyChatDetail(refreshed, { preserveNonEmptyRows: true, reqSeq });
            const dropState = getOrCreateChatOutboxState(outboxMapRef.current, targetChatId);
            if (hasPendingOrDrainingOutbox(dropState.items, dropState.unmatchedServerPending)) {
              const drainGen = ++runGenRef.current;
              updateRunMachine((prev) => transitionRunToDraining(prev, { gen: drainGen }));
              setStopping(false);
              setLiveProgressSafe(t('startingNextMessage'));
              scheduleDrainAttachCheckRef.current(targetChatId, drainGen);
            } else {
              updateRunMachine((prev) => transitionRunToIdle(prev, { gen }));
              setStopping(false);
              setLiveProgressSafe(undefined);
              // The saved answer ends this run without a complete event: park
              // what this stream was driving (same keyed guard).
              parkMobileBrowserRunRef.current({ chatId: targetChatId, gen });
              if (!backgroundTaskRef.current) setRunStartedAt(null);
            }
            void loadSidebarData();
          } catch {
            if (runGenRef.current !== gen || activeChatIdRef.current !== targetChatId) return;
            recoverFromStreamDropRef.current(targetChatId, gen);
          }
        })();
      }, delayMs);
    },
    [
      applyChatDetail,
      clearReconnectTimer,
      crossChats,
      freezeLiveRow,
      loadSidebarData,
      nextChatSyncSeq,
      setLiveProgressSafe,
      syncTranscript,
      t,
      updateRunMachine,
    ]
  );

  recoverFromStreamDropRef.current = recoverFromStreamDrop;

  const attachToLiveRun = useCallback(
    async (
      targetChatId: string,
      opts?: {
        progressLabel?: string;
        preserveAttempt?: boolean;
        preserveStartedAt?: boolean;
        sameRunReconnect?: boolean;
      }
    ) => {
      if (!targetChatId || activeChatIdRef.current !== targetChatId) return;
      const gen = ++runGenRef.current;
      if (!opts?.preserveAttempt) reconnectAttemptRef.current = 0;
      cancelPendingDelta();
      streamRef.current?.dispose();
      streamRef.current = null;

      // Guarantee zero lingering `streaming: true` rows before opening a new live stream (Bugs #7 & 2.1).
      const isSameRunReconnect = Boolean(opts?.sameRunReconnect ?? opts?.preserveAttempt);
      const priorLiveKey = liveKeyRef.current;
      setRows((prev) => {
        const cleaned = prepareRowsForLiveAttach(prev, {
          sameRunReconnect: isSameRunReconnect,
          activeLiveKey: priorLiveKey,
        });
        persistedRowsRef.current = cleaned;
        return cleaned;
      });

      const prep = prepareMountAttach();
      liveKeyRef.current = prep.liveKey;
      attachModeRef.current = prep.attachMode;
      liveCheckStateRef.current = undefined;
      liveStepsRef.current = [];
      livePartsRef.current = [];
      setLiveSteps([]);
      if (!opts?.preserveStartedAt) setRunStartedAt(Date.now());
      updateRunMachine((prev) => transitionRunToStreaming(prev, { gen, liveKey: prep.liveKey }));
      setLiveProgressSafe(opts?.progressLabel || t('workingInBackground'));

      try {
        const handle = await attachChatStream(api, targetChatId, (ev) => onEventRef.current(ev, gen));
        if (runGenRef.current !== gen || activeChatIdRef.current !== targetChatId) {
          handle.dispose();
          return;
        }
        streamRef.current = handle;
        void handle.done.finally(() => {
          if (runGenRef.current !== gen) return;
          if (streamRef.current === handle) streamRef.current = null;
          // If the attach stream closed cleanly or dropped WITHOUT delivering a
          // terminal `complete` / server `error` frame, check server truth and
          // seamlessly re-attach while `running === true` instead of leaving
          // the chat frozen or silently abandoning the turn.
          if (streamTerminatedGenRef.current !== gen) {
            recoverFromStreamDropRef.current(targetChatId, gen);
          }
        });
      } catch {
        if (runGenRef.current !== gen) return;
        recoverFromStreamDropRef.current(targetChatId, gen);
      }
    },
    [api, cancelPendingDelta, setLiveProgressSafe, t, updateRunMachine]
  );

  attachToLiveRunRef.current = attachToLiveRun;

  // Bounded generation-guarded drain attach schedule after Turn 1 completes or
  // is stopped/promoted while messages are queued behind it (Bugs #3 & #4).
  const scheduleDrainAttachCheck = useCallback(
    (targetChatId: string, expectedGen: number) => {
      clearDrainTimers();
      DRAIN_ATTACH_DELAYS_MS.forEach((delay, idx) => {
        const isFinalAttempt = idx === DRAIN_ATTACH_DELAYS_MS.length - 1;
        const timer = setTimeout(() => {
          if (
            activeChatIdRef.current !== targetChatId ||
            runGenRef.current !== expectedGen ||
            streamRef.current ||
            runMachineRef.current.phase !== 'draining'
          ) {
            return;
          }
          void (async () => {
            try {
              const reqSeq = nextChatSyncSeq(targetChatId);
              const refreshed = await crossChats.get(targetChatId, { messageLimit: MESSAGE_PAGE_LIMIT });
              if (
                activeChatIdRef.current !== targetChatId ||
                runGenRef.current !== expectedGen ||
                streamRef.current ||
                runMachineRef.current.phase !== 'draining'
              ) {
                return;
              }
              const detail = applyChatDetail(refreshed, { preserveNonEmptyRows: true, reqSeq });
              let effectivePending = detail.serverPending;
              let effectiveAuth = detail.serverPendingAuthoritative;
              // When Stop/Promote is waiting on a specific head pendingId and
              // GET /chats/:id omitted `pendingMessages` (empty queue or older server),
              // verify authoritative queue state via `listQueue` before deciding.
              if (runMachineRef.current.stoppingPendingHeadId && !effectiveAuth) {
                const freshQueue = await pollQueueSnapshot(targetChatId);
                if (
                  activeChatIdRef.current !== targetChatId ||
                  runGenRef.current !== expectedGen ||
                  streamRef.current ||
                  runMachineRef.current.phase !== 'draining'
                ) {
                  return;
                }
                if (freshQueue !== null) {
                  effectivePending = freshQueue;
                  effectiveAuth = true;
                }
              }

              const decision = decideDrainPollAction({
                runState: runMachineRef.current,
                serverRunning: decideMountAttach(refreshed) === 'attach',
                persistedMessageCount: detail.persistedMessageCount,
                persistedUserCount: detail.persistedUserCount,
                serverPending: effectivePending,
                serverPendingAuthoritative: effectiveAuth,
                matchedOutboxIds: detail.matchedOutboxIds,
                hasRemainingQueuedOrDraining: hasPendingOrDrainingOutbox(
                  localOutboxRef.current,
                  unmatchedServerPendingRef.current
                ),
                isFinalAttempt,
              });

              if (decision.action === 'attach') {
                clearDrainTimers();
                void attachToLiveRunRef.current(targetChatId, { progressLabel: t('thinking') });
                return;
              }
              if (decision.action === 'wait') {
                runMachineRef.current = {
                  ...runMachineRef.current,
                  sawIdleAfterStop: decision.sawIdleAfterStop,
                  drainAttempt: idx + 1,
                };
                return;
              }
              // Settled — Turn 2 already finished quickly or queue is empty.
              clearDrainTimers();
              await pollQueueSnapshot(targetChatId);
              if (
                activeChatIdRef.current !== targetChatId ||
                runGenRef.current !== expectedGen ||
                streamRef.current
              ) {
                return;
              }
              updateRunMachine((prev) => transitionRunToIdle(prev, { gen: expectedGen }));
              setStopping(false);
              setLiveProgressSafe(undefined);
              if (!backgroundTaskRef.current) setRunStartedAt(null);
              void loadSidebarData();
            } catch {
              if (isFinalAttempt && runGenRef.current === expectedGen && !streamRef.current) {
                updateRunMachine((prev) => transitionRunToIdle(prev, { gen: expectedGen }));
                setStopping(false);
                setLiveProgressSafe(undefined);
                if (!backgroundTaskRef.current) setRunStartedAt(null);
              }
            }
          })();
        }, delay);
        drainTimersRef.current.push(timer);
      });
    },
    [
      applyChatDetail,
      clearDrainTimers,
      crossChats,
      loadSidebarData,
      nextChatSyncSeq,
      pollQueueSnapshot,
      setLiveProgressSafe,
      t,
      updateRunMachine,
    ]
  );

  scheduleDrainAttachCheckRef.current = scheduleDrainAttachCheck;

  const loadEarlierMessages = useCallback(async () => {
    const targetId = activeChatIdRef.current;
    if (!targetId || !nextMessagesBefore || loadingEarlier) return;
    setLoadingEarlier(true);
    try {
      const older = await crossChats.get(targetId, {
        messageLimit: MESSAGE_PAGE_LIMIT,
        messagesBefore: nextMessagesBefore,
      });
      if (activeChatIdRef.current !== targetId) return;
      const olderRows = rowsFromChat(older);
      setHasMoreMessages(!!older.hasMoreMessages);
      setNextMessagesBefore(older.nextMessagesBefore);
      setRows((prev) => {
        const seen = new Set(prev.map((r) => r.key));
        const fresh = olderRows.filter((r) => !seen.has(r.key));
        if (!fresh.length) return prev;
        const merged = reconcileTranscriptRows(prev, [...fresh, ...prev]);
        persistedRowsRef.current = merged;
        return merged;
      });
    } catch {
      // retryable
    } finally {
      setLoadingEarlier(false);
    }
  }, [crossChats, loadingEarlier, nextMessagesBefore]);

  useEffect(() => {
    if (!activeChatId) {
      setLoadingChat(false);
      setChatError(undefined);
      setChatTitle('');
      setChatProjectId(null);
      setChatGhostMode(false);
      setChatHasWorkspace(false);
      setChatSystemPrompt('');
      setHasMoreMessages(false);
      setNextMessagesBefore(undefined);
      if (!liveKeyRef.current) {
        persistedRowsRef.current = [];
        setRows([]);
      }
      return;
    }
    if (liveKeyRef.current && chatRunActiveRef.current) return;

    let cancelled = false;
    setLoadingChat(true);
    setChatError(undefined);
    const localSeed = readLocalMobileCursor(activeChatId);
    preOpenCursorRef.current = localSeed;
    activeReadCursorRef.current = localSeed;
    pendingUnreadScrollIdxRef.current = null;
    setUnreadDividerKey(null);
    setUnreadCount(0);
    setUnreadBeforePage(false);
    pinRef.current = initialTranscriptPinState(true);
    actualScrollTopRef.current = 0;
    pendingSendKeyRef.current = null;
    if (sendScrollTimerRef.current) {
      clearTimeout(sendScrollTimerRef.current);
      sendScrollTimerRef.current = null;
    }
    cellLayoutsRef.current.clear();
    capTopRef.current = null;
    capAnchorRef.current = null;
    capReleaseRef.current = null;
    downGestureUntilRef.current = 0;
    setShowJumpToEnd(false);
    syncTopFade(0);

    (async () => {
      try {
        const reqSeq = nextChatSyncSeq(activeChatId);
        const chat = await crossChats.get(activeChatId, { messageLimit: MESSAGE_PAGE_LIMIT });
        if (cancelled) return;
        applyChatDetail(chat, { initialOpen: true, reqSeq });
        setLoadingChat(false);

        const chatState = getOrCreateChatOutboxState(outboxMapRef.current, activeChatId);
        if (chatState.items.some((it) => it.phase === 'uploading' || it.phase === 'queued_local')) {
          void pumpOutboxWorkerRef.current(activeChatId);
        }
        if (decideMountAttach(chat) === 'attach') {
          void attachToLiveRun(activeChatId);
        } else if (
          hasPendingOrDrainingOutbox(chatState.items, chatState.unmatchedServerPending)
        ) {
          const drainGen = ++runGenRef.current;
          updateRunMachine((prev) => transitionRunToDraining(prev, { gen: drainGen }));
          setLiveProgressSafe(t('startingNextMessage'));
          scheduleDrainAttachCheck(activeChatId, drainGen);
        }
      } catch {
        if (!cancelled) {
          setLoadingChat(false);
          setChatError(t('loadFailed'));
        }
      }
    })();

    return () => {
      cancelled = true;
      flushReadCursor();
      runGenRef.current += 1;
      cancelPendingDelta();
      streamRef.current?.dispose();
      streamRef.current = null;
    };
  }, [
    activeChatId,
    applyChatDetail,
    attachToLiveRun,
    cancelPendingDelta,
    crossChats,
    flushReadCursor,
    nextChatSyncSeq,
    scheduleDrainAttachCheck,
    setLiveProgressSafe,
    syncTopFade,
    t,
    updateRunMachine,
  ]);

  const recoverChatSession = useCallback(
    async (targetId: string, opts: { reason: 'foreground' | 'reconnect' }) => {
      if (!targetId || activeChatIdRef.current !== targetId) return;
      reconnectAttemptRef.current = 0;

      if (opts.reason === 'reconnect') {
        runGenRef.current += 1;
        cancelPendingDelta();
        streamRef.current?.dispose();
        streamRef.current = null;
      }

      let refreshed: CrossModelChatDetail | null = null;
      try {
        refreshed = await syncTranscript(targetId, { preserveNonEmptyRows: true });
      } catch {
        /* offline */
      }
      if (activeChatIdRef.current !== targetId) return;

      // Bug 3.1: explicitly verify `/queue` on foreground/reconnect whenever
      // local outbox holds server-backed (`queued_server` / `draining`) items.
      const chatState = getOrCreateChatOutboxState(outboxMapRef.current, targetId);
      if (hasServerBackedOutbox(chatState.items, chatState.unmatchedServerPending)) {
        await pollQueueSnapshot(targetId);
        if (activeChatIdRef.current !== targetId) return;
      }

      // Resume any per-chat local outbox uploads/deliveries (including Q1 demoted during backgrounding).
      kickPendingOutboxWorkers();

      const latestState = getOrCreateChatOutboxState(outboxMapRef.current, targetId);
      const recovery = decideForegroundRecoveryAction({
        refreshed,
        hasActiveStream: Boolean(streamRef.current),
        runPhase: runMachineRef.current.phase,
        hasPendingOrDraining: hasPendingOrDrainingOutbox(
          latestState.items,
          latestState.unmatchedServerPending
        ),
      });

      if (recovery.action === 'attach') {
        // Bug 2.1: pass `sameRunReconnect: true` so `prepareRowsForLiveAttach`
        // replaces the existing live streaming row instead of duplicating it.
        void attachToLiveRun(targetId, {
          sameRunReconnect: recovery.sameRunReconnect,
          preserveStartedAt: true,
        });
      } else if (recovery.action === 'drain') {
        // Bug 2.4: foregrounded/reconnected during Turn 1 -> Turn 2 drain gap;
        // stay in `draining` and schedule attach polling instead of going idle.
        const drainGen = ++runGenRef.current;
        liveKeyRef.current = null;
        attachModeRef.current = false;
        updateRunMachine((prev) => transitionRunToDraining(prev, { gen: drainGen }));
        setStopping(false);
        setLiveProgressSafe(t('startingNextMessage'));
        scheduleDrainAttachCheck(targetId, drainGen);
      } else if (recovery.action === 'idle') {
        liveKeyRef.current = null;
        attachModeRef.current = false;
        updateRunMachine((prev) => transitionRunToIdle(prev));
        setStopping(false);
        setLiveProgressSafe(undefined);
        if (!backgroundTaskRef.current) setRunStartedAt(null);
      }
    },
    [
      attachToLiveRun,
      cancelPendingDelta,
      kickPendingOutboxWorkers,
      pollQueueSnapshot,
      scheduleDrainAttachCheck,
      setLiveProgressSafe,
      syncTranscript,
      t,
      updateRunMachine,
    ]
  );

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      const targetId = activeChatIdRef.current;
      if (state === 'active') {
        if (!targetId) {
          kickPendingOutboxWorkers();
          return;
        }
        void recoverChatSession(targetId, { reason: 'foreground' });
      } else if (state === 'background') {
        if (targetId) flushReadCursor();
        runGenRef.current += 1;
        cancelPendingDelta();
        streamRef.current?.dispose();
        streamRef.current = null;
      }
    });
    return () => sub.remove();
  }, [cancelPendingDelta, flushReadCursor, kickPendingOutboxWorkers, recoverChatSession]);

  // Bug 2.2: `online` false -> true network recovery (dispose dead socket,
  // sync transcript, re-attach/drain active run, and resume local outbox).
  useEffect(() => {
    const wasOffline = !prevOnlineRef.current;
    prevOnlineRef.current = online;
    if (!wasOffline || !online) return;
    const targetId = activeChatIdRef.current;
    if (!targetId) {
      kickPendingOutboxWorkers();
      void loadSidebarData();
      return;
    }
    void recoverChatSession(targetId, { reason: 'reconnect' });
  }, [kickPendingOutboxWorkers, loadSidebarData, online, recoverChatSession]);

  // ── Background follow-through poll (bounded & never cancels its own attach) ─
  const hasBackgroundTask = backgroundTask !== null;
  useEffect(() => {
    if (!activeChatId || !hasBackgroundTask) return;
    let alive = true;
    let idlePolls = 0;
    const poll = async () => {
      if (!alive || AppState.currentState !== 'active') return;
      if (sendingRef.current || chatRunActiveRef.current || streamRef.current) return;
      try {
        const refreshed = await syncTranscript(activeChatId);
        if (!alive || !refreshed || activeChatIdRef.current !== activeChatId) return;
        if (decideMountAttach(refreshed) === 'attach') {
          idlePolls = 0;
          if (!streamRef.current && !chatRunActiveRef.current) {
            void attachToLiveRun(activeChatId, {
              progressLabel: backgroundTaskRef.current?.title,
            });
          }
          return;
        }
        idlePolls += 1;
        // Stop polling settled chats after 3 consecutive idle ticks (~15s).
        if (idlePolls >= 3) {
          setBackgroundTask(null);
        }
      } catch {
        // retry on next tick
      }
    };
    const timer = setInterval(() => void poll(), 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [activeChatId, hasBackgroundTask, attachToLiveRun, syncTranscript]);

  const onEvent = useCallback(
    (ev: SseEvent, gen?: number) => {
      if (gen !== undefined && gen !== runGenRef.current) return;

      if (ev.type === 'started') {
        const startedAt = (ev as { data?: { startedAt?: unknown } }).data?.startedAt;
        if (typeof startedAt === 'number' && Number.isFinite(startedAt) && startedAt > 0) {
          runStartedAtRef.current = startedAt;
          setRunStartedAt(startedAt);
          // Prune any persisted partial assistant row already hydrated from GET
          // before the attached stream's `started` frame delivered `startedAt`.
          const pruned = withoutInFlightAssistantRow(persistedRowsRef.current, {
            liveRunning: true,
            runStartedAt: startedAt,
          });
          if (pruned !== persistedRowsRef.current) {
            persistedRowsRef.current = pruned;
            setRows((prev) =>
              withoutInFlightAssistantRow(prev, { liveRunning: true, runStartedAt: startedAt })
            );
          }
        }
      } else if (ev.type === 'chunk') {
        const delta = (ev as { type: 'chunk'; data?: { content?: string } }).data?.content ?? '';
        appendLiveDelta(delta);
      } else if (ev.type === 'text') {
        const delta = (ev as { type: 'text'; data?: { delta?: string } }).data?.delta ?? '';
        appendLiveDelta(delta);
      } else if (ev.type === 'interim_text') {
        const delta = (ev as { type: 'interim_text'; data?: { delta?: string } }).data?.delta;
        if (typeof delta === 'string' && delta) {
          interimBufferRef.current = (interimBufferRef.current + delta).slice(-600);
          const now = Date.now();
          if (now - interimLastUpdateRef.current >= INTERIM_PROGRESS_THROTTLE_MS) {
            interimLastUpdateRef.current = now;
            const line = extractInterimLine(interimBufferRef.current);
            if (line && !isHeartbeatStatus(line)) setLiveProgressSafe(line);
          }
        }
      } else if (ev.type === 'chat-title') {
        const data = (ev as { type: 'chat-title'; data?: { chatId?: string; title?: string } }).data;
        if (typeof data?.title === 'string' && data.title.trim()) {
          setChatTitle(data.title.trim());
        }
        if (typeof data?.chatId === 'string' && data.chatId && !activeChatIdRef.current) {
          activeChatIdRef.current = data.chatId;
          setActiveChatId(data.chatId);
          void loadSidebarData();
        }
      } else if (ev.type === 'progress') {
        const msg = (ev as { type: 'progress'; data?: { message?: string } }).data?.message;
        const clean = typeof msg === 'string' ? msg.trim() : '';
        if (clean && !isHeartbeatStatus(clean)) {
          setLiveProgressSafe(clean);
          recordLiveStep(clean);
        }
      } else if (ev.type === 'thinking-summary') {
        const summary = (ev as { type: string; data?: { summary?: string } }).data?.summary;
        const clean = typeof summary === 'string' ? summary.trim() : '';
        if (clean && !isHeartbeatStatus(clean)) {
          setLiveProgressSafe(clean);
          recordLiveStep(clean);
        }
      } else if (ev.type === 'agent-activity') {
        const data = (ev as { type: 'agent-activity'; data?: { kind?: string; label?: string; name?: string; detail?: string } }).data;
        if (data?.kind === 'sub_start') {
          const who = (data.detail || data.label || '').trim();
          const line = who ? `${who}…` : t('workingInBackground');
          setLiveProgressSafe(line);
          recordLiveStep(line);
        } else if (data?.kind === 'sub_end') {
          const who = (data.label || '').trim();
          if (who) recordLiveStep(`${who} finished`);
        } else {
          const label = formatToolProgressLabel(data?.name, data?.label);
          if (label) {
            setLiveProgressSafe(label);
            recordLiveStep(label);
          }
        }
      } else if (ev.type === 'subagent_start' || ev.type === 'subagent_end') {
        const data = (ev as { data?: { role?: string; title?: string; persona?: string } }).data;
        const who = (data?.persona || data?.title || data?.role || '').trim();
        if (who) {
          const step = ev.type === 'subagent_start' ? `${who} working…` : `${who} finished`;
          setLiveProgressSafe(step);
          recordLiveStep(step);
        }
      } else if (ev.type === 'model-response') {
        const d = (ev as { data?: { model?: string; persona?: string; modelUsed?: string; time?: number; response?: string; webSearchUsed?: boolean; error?: string } }).data;
        if (d?.model) {
          liveModelsRef.current = { ...liveModelsRef.current, [d.model]: d };
          if (d.persona) {
            liveModelLabelsRef.current = { ...liveModelLabelsRef.current, [d.model]: d.persona };
          }
        }
      } else if (ev.type === 'interim-supersede' || ev.type === 'interim_supersede') {
        // Quick→Lead mid-turn escalation supersede: clear interim Quick-lane text before Lead streams.
        pendingDeltaRef.current = '';
        if (deltaFlushTimerRef.current) {
          clearTimeout(deltaFlushTimerRef.current);
          deltaFlushTimerRef.current = null;
        }
        interimBufferRef.current = '';
        livePartsRef.current = livePartsRef.current.filter((p) => p.type !== 'text');
        const liveKey = liveKeyRef.current;
        if (liveKey) {
          setRows((prev) => {
            const idx = prev.findIndex((r) => r.key === liveKey);
            if (idx === -1) return prev;
            const row = prev[idx];
            const nextParts = row.parts ? row.parts.filter((p) => p.type !== 'text') : undefined;
            return [
              ...prev.slice(0, idx),
              { ...row, text: '', parts: nextParts, provisionalInterim: undefined },
              ...prev.slice(idx + 1),
            ];
          });
        }
      } else if (ev.type === 'interim') {
        const d = (ev as { data?: { phase?: string; delta?: string; content?: string } }).data;
        const liveKey = liveKeyRef.current;
        if (d?.phase === 'supersede') {
          if (liveKey) {
            setRows((prev) => {
              const idx = prev.findIndex((r) => r.key === liveKey);
              if (idx === -1) return prev;
              return [...prev.slice(0, idx), { ...prev[idx], provisionalInterim: undefined }, ...prev.slice(idx + 1)];
            });
          }
        } else if ((d?.delta || d?.content) && liveKey) {
          const piece = String(d.delta ?? d.content ?? '');
          setRows((prev) => {
            const idx = prev.findIndex((r) => r.key === liveKey);
            if (idx !== -1) {
              const nextInterim = `${prev[idx].provisionalInterim ?? ''}${piece}`;
              return [...prev.slice(0, idx), { ...prev[idx], provisionalInterim: nextInterim }, ...prev.slice(idx + 1)];
            }
            return [...prev, { key: liveKey, role: 'assistant', text: '', provisionalInterim: piece, streaming: true }];
          });
        }
      } else if (ev.type === 'tool_call') {
        const data = (ev as { type: 'tool_call'; data?: { name?: string; label?: string; args?: unknown } }).data;
        const label = formatToolProgressLabel(data?.name, data?.label);
        if (label) {
          setLiveProgressSafe(label);
          recordLiveStep(label);
        }
        if (data?.name === 'run_python' || data?.name === 'update_plan' || data?.name === 'edit_note') {
          appendLivePart({ type: 'tool_call', name: data.name, args: data.args });
        }
      } else if (ev.type === 'tool_result') {
        const data = (ev as { type: 'tool_result'; data?: { name?: string; label?: string; result?: unknown } }).data;
        const label = formatToolProgressLabel(data?.name, data?.label);
        if (label) setLiveProgressSafe(label);
        if (
          data?.name === 'run_python' ||
          data?.name === 'edit_note' ||
          data?.name === 'gmail_create_draft' ||
          data?.name === 'gmail_manage_draft'
        ) {
          appendLivePart({ type: 'tool_result', name: data.name, result: data.result });
        }
      } else if (ev.type === 'image') {
        const data = (ev as { data?: Record<string, unknown> }).data;
        if (data && (data.data || data.fileId || data.url)) {
          appendLivePart({ type: 'image', ...data });
        }
      } else if (ev.type === 'video') {
        const data = (ev as { data?: Record<string, unknown> }).data;
        if (data && (data.fileId || data.url || data.data)) {
          appendLivePart({ type: 'video', ...data });
        }
      } else if (ev.type === 'audio') {
        const data = (ev as { data?: Record<string, unknown> }).data;
        if (data && (data.fileId || data.url || data.data)) {
          appendLivePart({ type: 'audio', ...data });
        }
      } else if (ev.type === 'canvas') {
        const data = (ev as {
          data?: {
            id?: string;
            title?: string;
            type?: string;
            language?: string | null;
            content?: string;
            version?: number;
            createdAt?: string;
            updatedAt?: string;
          };
        }).data;
        if (data && (data.id || data.content || data.title)) {
          setChatCanvases((prev) => upsertCanvasItem(prev, data, `canvas-${Date.now()}`).canvases);
        }
      } else if (ev.type === 'imessage-draft') {
        const data = (ev as { data?: ImessageDraftPayload }).data;
        if (data && typeof data.text === 'string') {
          setImsgDraft(data);
        }
      } else if (ev.type === 'permission_request') {
        const data = (ev as { data?: { approvalId?: string; tool?: string; args?: unknown } }).data;
        if (data?.approvalId && data?.tool) {
          setLiveApprovalSafe(
            { approvalId: data.approvalId, tool: data.tool, args: data.args },
            { fromSse: true }
          );
          setAwaitingAnswer(true);
        }
      } else if (ev.type === 'permission_resolved') {
        setLiveApprovalSafe(null, { fromSse: true });
        setAwaitingAnswer(false);
      } else if (
        ev.type === 'browser-observation' ||
        ev.type === 'browser_observation' ||
        ev.type === 'computer-observation'
      ) {
        const data = (ev as { data?: Record<string, unknown> }).data;
        setBrowserCards((prev) => reduceBrowserRunCards(prev, data));
        mobileBrowserObservationRef.current?.(data);
      } else if (ev.type === 'reasoning') {
        const label = (ev as { type: 'reasoning'; data?: { label?: string } }).data?.label;
        const clean = typeof label === 'string' ? label.trim() : '';
        if (clean && !isHeartbeatStatus(clean)) {
          setLiveProgressSafe(clean);
        } else if (!liveProgressRef.current) {
          setLiveProgressSafe(t('thinking'));
        }
      } else if (ev.type === 'task_card' || ev.type === 'task') {
        const data = (ev as { data?: Record<string, unknown> }).data;
        const status = typeof data?.status === 'string' ? data.status.toLowerCase() : '';
        const title =
          (typeof data?.title === 'string' && data.title.trim()) ||
          (typeof data?.summary === 'string' && data.summary.trim()) ||
          t('workingInBackground');
        if (data) {
          // Web parity (CodeSessionView messagesHaveTask): if an earlier
          // persisted row already owns this taskId (e.g. 15 s background digest
          // ticks for a prior turn's continuation), update THAT row in place
          // instead of appending duplicate task cards onto the current live turn.
          const existingOwned = upsertTaskInRows(persistedRowsRef.current, data, {
            skipKey: liveKeyRef.current,
          });
          if (existingOwned.updated) {
            persistedRowsRef.current = existingOwned.rows;
            setRows((prev) => {
              const res = upsertTaskInRows(prev, data, { skipKey: liveKeyRef.current });
              return res.updated ? res.rows : prev;
            });
          } else {
            // Upsert or append live task part on the active live turn
            const taskId = typeof data.taskId === 'string' ? data.taskId : undefined;
            const existingIdx = taskId
              ? livePartsRef.current.findIndex(
                  (p) => p.type === 'task' && (p.taskId === taskId || (p.task as { taskId?: string } | undefined)?.taskId === taskId)
                )
              : -1;
            if (existingIdx !== -1) {
              const nextParts = livePartsRef.current.slice();
              nextParts[existingIdx] = { type: 'task', task: { ...(nextParts[existingIdx].task as Record<string, unknown> | undefined), ...data } };
              livePartsRef.current = nextParts;
              const liveKey = liveKeyRef.current;
              if (liveKey) {
                setRows((prev) => {
                  const idx = prev.findIndex((r) => r.key === liveKey);
                  if (idx === -1) return prev;
                  return [...prev.slice(0, idx), { ...prev[idx], parts: nextParts }, ...prev.slice(idx + 1)];
                });
              }
            } else {
              appendLivePart({ type: 'task', task: data });
            }
          }
        }
        if (status === 'running' || status === 'pending' || status === 'queued' || status === 'in_progress' || status === 'working') {
          const nextTask: ActiveBackgroundTask = {
            taskId: typeof data?.taskId === 'string' ? data.taskId : undefined,
            title,
            status,
          };
          setBackgroundTask((prev) => (sameBackgroundTask(prev, nextTask) ? prev : nextTask));
          setLiveProgressSafe(title);
        } else if (status === 'completed' || status === 'done' || status === 'failed' || status === 'cancelled') {
          setBackgroundTask(null);
        }
      } else if (ev.type === 'ask-user' || ev.type === 'ask_user') {
        const parsedQ = pendingQuestionFromEvent((ev as { data?: unknown }).data);
        if (parsedQ) setPendingAskUserSafe(parsedQ, { fromSse: true });
        setAwaitingAnswer(true);
        setLiveProgressSafe(t('backgroundWaiting'));
      } else if (ev.type === 'ask-user-resolved' || ev.type === 'ask_user_resolved') {
        setPendingAskUserSafe(null, { fromSse: true });
        setAwaitingAnswer(false);
      } else if (ev.type === 'check_state') {
        const nextCheck = reduceCheckState(liveCheckStateRef.current, (ev as { data?: unknown }).data);
        liveCheckStateRef.current = nextCheck;
        const nextPill = pillFromMeta(undefined, nextCheck);
        const targetMessageId = (ev as { data?: { messageId?: string } }).data?.messageId;
        setRows((prev) => {
          const liveKey = liveKeyRef.current;
          const idx = liveKey
            ? prev.findIndex((r) => r.key === liveKey)
            : targetMessageId
              ? prev.findIndex((r) => r.messageId === targetMessageId)
              : prev.length - 1;
          if (idx < 0 || prev[idx]?.role !== 'assistant') return prev;
          return [...prev.slice(0, idx), { ...prev[idx], pill: nextPill }, ...prev.slice(idx + 1)];
        });
      } else if (ev.type === 'revision' || ev.type === 'answer-updated') {
        const data = (ev as { data?: { content?: string; revisedContent?: string; messageId?: string; changed?: string[] } }).data;
        const revised = data?.revisedContent ?? data?.content;
        if (typeof revised === 'string' && revised.trim()) {
          setRows((prev) => {
            const idx = data?.messageId
              ? prev.findIndex((r) => r.messageId === data.messageId)
              : prev.length - 1;
            if (idx < 0 || prev[idx]?.role !== 'assistant') return prev;
            const changed = Array.isArray(data?.changed) ? data.changed : [];
            return [
              ...prev.slice(0, idx),
              { ...prev[idx], text: revised, pill: { kind: 'updated', changed } },
              ...prev.slice(idx + 1),
            ];
          });
        }
      } else if (ev.type === 'followups' || ev.type === 'chips') {
        const data = (ev as { data?: { followUps?: unknown; chips?: unknown } }).data;
        const followUps = parseFollowUps(data?.followUps);
        const escalateChip = parseEscalateChip(data?.chips);
        if (followUps.length || escalateChip) {
          setRows((prev) => {
            const liveKey = liveKeyRef.current;
            const idx = liveKey ? prev.findIndex((r) => r.key === liveKey) : prev.length - 1;
            if (idx < 0 || prev[idx]?.role !== 'assistant') return prev;
            return [
              ...prev.slice(0, idx),
              {
                ...prev[idx],
                ...(followUps.length ? { followUps } : {}),
                ...(escalateChip ? { escalateChip } : {}),
              },
              ...prev.slice(idx + 1),
            ];
          });
        }
      } else if (ev.type === 'queued') {
        // Busy-chat queue ack on an idle sendMessageStream (e.g. another device
        // started a run in the race window): transition the optimistic outbox
        // item cleanly to `queued_server`, hydrate Device B's Turn-1 prompt via
        // `syncTranscript`, and attach to the active run (Bugs #8 & 3.3).
        const qData = (ev as { data?: { id?: string; position?: number } }).data;
        const targetChatId = activeChatIdRef.current;
        const chatState = getOrCreateChatOutboxState(outboxMapRef.current, targetChatId);
        const ackSeq = ++chatState.syncSeq;
        chatState.latestAppliedSeq = Math.max(chatState.latestAppliedSeq, ackSeq);
        updateChatOutbox(targetChatId, (prev) =>
          applyQueuedEventToOutbox(prev, {
            pendingId: qData?.id,
            position: qData?.position,
            seq: ackSeq,
          })
        );
        streamTerminatedGenRef.current = gen ?? runGenRef.current;
        const handedOffStream = streamRef.current;
        streamRef.current = null;
        handedOffStream?.dispose();
        liveKeyRef.current = null;
        attachModeRef.current = false;
        if (targetChatId) {
          void attachToLiveRunRef.current(targetChatId, { progressLabel: t('thinking') });
          void syncTranscript(targetChatId, { preserveNonEmptyRows: true }).catch(() => {});
        }
      } else if (ev.type === 'question_answered') {
        // Parked ask_user card answered inline via send: transition outbox item
        // to `draining` (preserving bubble + thumbnails until REST adopts the
        // persisted question_answer row) and attach to the resuming run (Bug #8).
        const targetChatId = activeChatIdRef.current;
        const chatState = getOrCreateChatOutboxState(outboxMapRef.current, targetChatId);
        const ackSeq = ++chatState.syncSeq;
        chatState.latestAppliedSeq = Math.max(chatState.latestAppliedSeq, ackSeq);
        setPendingAskUserSafe(null, { fromSse: true });
        setAwaitingAnswer(false);
        updateChatOutbox(targetChatId, (prev) => applyQuestionAnsweredToOutbox(prev, { seq: ackSeq }));
        streamTerminatedGenRef.current = gen ?? runGenRef.current;
        const handedOffStream = streamRef.current;
        streamRef.current = null;
        handedOffStream?.dispose();
        liveKeyRef.current = null;
        attachModeRef.current = false;
        if (targetChatId) {
          void syncTranscript(targetChatId, { preserveNonEmptyRows: true }).catch(() => {});
          void attachToLiveRunRef.current(targetChatId, { progressLabel: t('thinking') });
        }
      } else if (ev.type === 'user_message') {
        // Drained queued user message emitted by live stream: immediately
        // promote/reconcile it into a persisted transcript row above the live reply.
        const payload = (ev as { data?: SseUserMessagePayload }).data;
        const res = applyUserMessageEvent({
          rows: persistedRowsRef.current,
          localOutbox: localOutboxRef.current,
          activeLiveKey: liveKeyRef.current,
          payload,
        });
        if (res.rows !== persistedRowsRef.current) {
          persistedRowsRef.current = res.rows;
          setRows(res.rows);
        }
        if (res.nextOutbox !== localOutboxRef.current) {
          updateChatOutbox(activeChatIdRef.current, res.nextOutbox);
        }
      } else if (ev.type === 'error') {
        // Ignore late transport disconnect errors after `complete` already landed
        // on this stream (e.g. post-complete Double Checker socket dropping).
        if (gen !== undefined && streamTerminatedGenRef.current === gen) return;
        const errData = (
          ev as { type: 'error'; data?: { message?: string; transport?: boolean } }
        ).data;
        // Transient network / socket drop on a persisted chat: let `stream.done`
        // hand off to `recoverFromStreamDrop` (check server truth + re-attach)
        // instead of popping a modal error while the detached run keeps working.
        if (
          errData?.transport === true &&
          activeChatIdRef.current &&
          nextStreamReconnectDelayMs(reconnectAttemptRef.current) !== null
        ) {
          setLiveProgressSafe(t('reconnecting'));
          return;
        }
        streamTerminatedGenRef.current = gen ?? runGenRef.current;
        const msg = errData?.message;
        setLiveProgressSafe(undefined);
        setRunStartedAt(null);
        attachModeRef.current = false;
        freezeLiveRow();
        updateRunMachine((prev) => transitionRunToIdle(prev, { gen: gen ?? runGenRef.current }));
        parkMobileBrowserRunRef.current({ chatId: activeChatIdRef.current, gen: gen ?? runGenRef.current });
        Alert.alert(translate('common', 'errorTitle'), msg || translate('chat', 'streamError'));
      } else if (ev.type === 'complete') {
        const completeGen = gen ?? runGenRef.current;
        streamTerminatedGenRef.current = completeGen;
        reconnectAttemptRef.current = 0;
        const c = (ev as {
          type: 'complete';
          data?: {
            messageId?: string;
            finalText?: string;
            autoTitle?: string;
            followUps?: unknown;
            chips?: unknown;
            sources?: unknown;
            models?: Record<string, unknown>;
            modelLabels?: Record<string, string>;
            check?: unknown;
            kind?: string;
            mode?: string;
            totalTime?: number;
            pendingCrossCheck?: boolean;
            handedOff?: boolean;
            queuedCount?: number;
          };
        }).data;
        if (typeof c?.autoTitle === 'string' && c.autoTitle.trim()) {
          setChatTitle(c.autoTitle.trim());
        }
        if (c?.check) {
          liveCheckStateRef.current = reduceCheckState(liveCheckStateRef.current, c.check);
        }
        if (c?.pendingCrossCheck && !liveCheckStateRef.current) {
          liveCheckStateRef.current = { state: 'checking' };
        }
        const mergedModels = {
          ...(c?.models && typeof c.models === 'object' && !Array.isArray(c.models) ? c.models : {}),
          ...liveModelsRef.current,
        };
        const mergedLabels = {
          ...(c?.modelLabels && typeof c.modelLabels === 'object' ? c.modelLabels : {}),
          ...liveModelLabelsRef.current,
        };
        const completeMeta: Record<string, unknown> | undefined =
          Object.keys(mergedModels).length || Object.keys(mergedLabels).length || c?.kind || c?.mode || c?.check
            ? {
                ...(Object.keys(mergedModels).length ? { models: mergedModels } : {}),
                ...(Object.keys(mergedLabels).length ? { modelLabels: mergedLabels } : {}),
                ...(c?.kind ? { kind: c.kind } : {}),
                ...(c?.mode ? { mode: c.mode } : {}),
                ...(c?.check ? { check: c.check } : {}),
              }
            : undefined;
        const wasAttach = attachModeRef.current;
        attachModeRef.current = false;
        // The run handed off to a background task keeps its hosted tab: no park.
        if (c?.handedOff !== true) parkMobileBrowserRunRef.current({ chatId: activeChatIdRef.current, gen: completeGen });
        if (c?.handedOff === true) {
          const fallbackTask: ActiveBackgroundTask = { title: t('workingInBackground'), status: 'running' };
          setBackgroundTask((prev) => prev ?? fallbackTask);
        }
        freezeLiveRow({
          messageId: c?.messageId,
          finalText: typeof c?.finalText === 'string' ? c.finalText : undefined,
          followUps: parseFollowUps(c?.followUps),
          escalateChip: parseEscalateChip(c?.chips),
          sources: parseMessageSources(c?.sources),
          totalTimeMs: normalizeCompleteDurationMs(c?.totalTime),
          metadata: completeMeta,
        });
        setPendingAskUserSafe(null, { fromSse: true });
        setLiveApprovalSafe(null, { fromSse: true });
        setBrowserCards({ savedLogin: null, credential: null });

        const targetChatId = activeChatIdRef.current;
        const evQueuedCount = typeof c?.queuedCount === 'number' ? c.queuedCount : 0;
        const hadQueued =
          hasPendingOrDrainingOutbox(localOutboxRef.current, unmatchedServerPendingRef.current) ||
          evQueuedCount > 0;

        if (hadQueued && targetChatId) {
          // Bug #3 root fix: synchronously dispose Turn 1's SSE stream and clear
          // `streamRef.current = null` BEFORE starting the drain attach schedule
          // (eliminating the `if (streamRef.current) return` deadlock!), advance
          // `runGenRef` so Turn 1's `send()` finally cannot clobber us back to
          // idle, and transition directly to `draining` so `isStreaming` never
          // flashes false or wipes queued messages / local thumbnails!
          const finishedStream = streamRef.current;
          streamRef.current = null;
          finishedStream?.dispose();
          const drainGen = ++runGenRef.current;
          updateRunMachine((prev) => transitionRunToDraining(prev, { gen: drainGen }));
          setLiveProgressSafe(t('startingNextMessage'));
          void syncTranscript(targetChatId, { preserveNonEmptyRows: true })
            .then((refreshed) => {
              if (
                activeChatIdRef.current !== targetChatId ||
                runGenRef.current !== drainGen ||
                streamRef.current ||
                runMachineRef.current.phase !== 'draining'
              ) {
                return;
              }
              if (refreshed && decideMountAttach(refreshed) === 'attach') {
                clearDrainTimers();
                void attachToLiveRunRef.current(targetChatId, { progressLabel: t('thinking') });
              }
            })
            .catch(() => {});
          scheduleDrainAttachCheck(targetChatId, drainGen);
        } else {
          setLiveProgressSafe(undefined);
          if (c?.handedOff !== true) setRunStartedAt(null);
          updateRunMachine((prev) => transitionRunToIdle(prev, { gen: completeGen }));
          if (
            c?.handedOff === true ||
            shouldResyncOnComplete({ wasAttach, hasMessageId: !!c?.messageId }) ||
            !!targetChatId
          ) {
            void syncTranscript(targetChatId, { preserveNonEmptyRows: true })
              .then((refreshed) => {
                if (
                  !targetChatId ||
                  activeChatIdRef.current !== targetChatId ||
                  runGenRef.current !== completeGen ||
                  streamRef.current ||
                  isRunBusy(runMachineRef.current.phase)
                ) {
                  return;
                }
                if (refreshed && decideMountAttach(refreshed) === 'attach') {
                  void attachToLiveRunRef.current(targetChatId, { progressLabel: t('thinking') });
                }
              })
              .catch(() => {});
          }
        }
        void refreshChatRichData(activeChatIdRef.current);
        setFilesRefreshKey((k) => k + 1);
        setFindingRefreshTick((k) => k + 1);
        emitTaskBoardChanged();
        void loadSidebarData();
        noteChatRunCompleted();
      }
    },
    [
      appendLiveDelta,
      appendLivePart,
      clearDrainTimers,
      freezeLiveRow,
      loadSidebarData,
      recordLiveStep,
      refreshChatRichData,
      scheduleDrainAttachCheck,
      setLiveApprovalSafe,
      setLiveProgressSafe,
      setPendingAskUserSafe,
      syncTranscript,
      t,
      updateChatOutbox,
      updateRunMachine,
    ]
  );

  onEventRef.current = onEvent;

  // ── Queue controls (Cancel / Promote / Retry) + non-blocking FIFO outbox ───
  const handlePromoteQueueItem = useCallback(
    async (pendingId: string) => {
      const cid = activeChatIdRef.current;
      if (!cid) return;
      const normId = normalizePendingId(pendingId);
      const persisted = persistedRowsRef.current.filter((r) => !r.streaming && Boolean(r.messageId));
      const stoppingFromTurnCount = persisted.length;
      const stoppingFromUserCount = persisted.filter((r) => r.role === 'user').length;

      // Bug #4 root fix: immediately dispose Turn 1's stream, freeze its live
      // row, mark `draining` with Turn 1's turn counts + promoted pendingId so
      // drain polling waits for Turn 2 instead of re-attaching to dying Turn 1.
      const promoteGen = ++runGenRef.current;
      cancelPendingDelta();
      const oldStream = streamRef.current;
      streamRef.current = null;
      oldStream?.dispose();
      attachModeRef.current = false;
      freezeLiveRow();
      updateRunMachine((prev) =>
        transitionRunToDraining(prev, {
          gen: promoteGen,
          stoppingFromTurnCount,
          stoppingFromUserCount,
          stoppingPendingHeadId: normId,
        })
      );
      setLiveProgressSafe(t('startingNextMessage'));

      try {
        const chatState = getOrCreateChatOutboxState(outboxMapRef.current, cid);
        const reqSeq = ++chatState.syncSeq;
        const next = await crossChats.promoteQueueItem(cid, normId);
        const reconciled = reconcileQueueOnlySnapshot({
          localOutbox: chatState.items,
          serverPending: normalizeQueueItems(next),
          serverRunning: true,
          reqSeq,
          latestAppliedSeq: chatState.latestAppliedSeq,
        });
        if (reconciled.applied) {
          chatState.latestAppliedSeq = reconciled.latestAppliedSeq;
          updateChatOutbox(cid, reconciled.nextOutbox);
          updateChatUnmatchedPending(cid, reconciled.unmatchedServerPending);
        }
        await crossChats.stop(cid).catch(() => {});
        if (activeChatIdRef.current === cid && runGenRef.current === promoteGen) {
          scheduleDrainAttachCheck(cid, promoteGen);
        }
      } catch {
        if (activeChatIdRef.current === cid && runGenRef.current === promoteGen) {
          scheduleDrainAttachCheck(cid, promoteGen);
        }
      }
    },
    [
      cancelPendingDelta,
      crossChats,
      freezeLiveRow,
      scheduleDrainAttachCheck,
      setLiveProgressSafe,
      t,
      updateChatOutbox,
      updateChatUnmatchedPending,
      updateRunMachine,
    ]
  );

  const handleCancelQueueItem = useCallback(
    async (itemId: string) => {
      const cid = activeChatIdRef.current;
      if (!cid) return;
      const chatState = getOrCreateChatOutboxState(outboxMapRef.current, cid);
      const normId = normalizePendingId(itemId);
      const matchedLocal = chatState.items.find(
        (it) => it.localId === itemId || it.serverPendingId === normId
      );
      const serverPendingId =
        matchedLocal?.serverPendingId ?? (!itemId.startsWith('u-') ? normId : undefined);

      if (matchedLocal) {
        chatState.payloads.delete(matchedLocal.localId);
        updateChatOutbox(cid, (prev) => prev.filter((it) => it.localId !== matchedLocal.localId));
      }
      if (serverPendingId) {
        updateChatUnmatchedPending(cid, (prev) =>
          prev.filter((p) => normalizePendingId(p.id) !== serverPendingId)
        );
      }
      if (!serverPendingId) return;
      try {
        const reqSeq = ++chatState.syncSeq;
        const next = await crossChats.cancelQueueItem(cid, serverPendingId);
        const serverBusy =
          activeChatIdRef.current === cid ? isRunBusy(runMachineRef.current.phase) : true;
        const reconciled = reconcileQueueOnlySnapshot({
          localOutbox: chatState.items,
          serverPending: normalizeQueueItems(next),
          serverRunning: serverBusy,
          reqSeq,
          latestAppliedSeq: chatState.latestAppliedSeq,
        });
        if (reconciled.applied) {
          chatState.latestAppliedSeq = reconciled.latestAppliedSeq;
          updateChatOutbox(cid, reconciled.nextOutbox);
          updateChatUnmatchedPending(cid, reconciled.unmatchedServerPending);
        }
      } catch {
        // ignore
      }
    },
    [crossChats, updateChatOutbox, updateChatUnmatchedPending]
  );

  const pumpOutboxWorker = useCallback(
    async (chatKeyArg?: string) => {
      let currentKey = chatBucketKey(chatKeyArg ?? activeChatIdRef.current);
      let state = getOrCreateChatOutboxState(outboxMapRef.current, currentKey);
      const initialToken = acquireOutboxWorkerToken(state);
      if (initialToken === null) return;
      let activeToken = initialToken;
      try {
        for (;;) {
          // Bug 1.1: NEVER let Q2 overtake an in-flight primary idle send (Q1).
          if (state.primarySendBarrier) {
            await state.primarySendBarrier;
          }
          // Pause new deliveries while backgrounded; foreground recovery kicks us back on.
          if (AppState.currentState !== 'active') break;

          const nextItem = state.items.find(
            (it) => it.phase === 'uploading' || it.phase === 'queued_local'
          );
          if (!nextItem) break;

          const payload = state.payloads.get(nextItem.localId);
          let targetChatId =
            nextItem.chatId ??
            (currentKey !== HOME_CHAT_KEY ? currentKey : activeChatIdRef.current);
          if (!targetChatId && chatCreationPromiseRef.current) {
            targetChatId = await chatCreationPromiseRef.current;
          }
          if (!targetChatId) {
            updateChatOutbox(currentKey, (prev) =>
              prev.map((it) =>
                it.localId === nextItem.localId
                  ? { ...it, phase: 'failed', errorMessage: t('queueFailed') }
                  : it
              )
            );
            continue;
          }

          // Follow migrated Home bucket -> created chatId seamlessly.
          if (currentKey === HOME_CHAT_KEY && targetChatId) {
            const migrated = migrateChatOutboxState(outboxMapRef.current, HOME_CHAT_KEY, targetChatId);
            currentKey = targetChatId;
            if (migrated !== state) {
              releaseOutboxWorkerToken(state, activeToken);
              const nextToken = acquireOutboxWorkerToken(migrated);
              if (nextToken === null) return;
              activeToken = nextToken;
              state = migrated;
            }
          }

          // Stamp resolved chatId onto the outbox item if it arrived after Home pre-creation.
          if (nextItem.chatId !== targetChatId) {
            updateChatOutbox(targetChatId, (prev) =>
              prev.map((it) =>
                it.localId === nextItem.localId ? { ...it, chatId: targetChatId } : it
              )
            );
          }

          // 1. Upload any un-uploaded attachments (caching uploadId onto payload for safe retries).
          //    Runs safely even if the user switched to another chat (Bug 4.2)!
          let uploadIds: string[] = payload?.externalUploadIds
            ? [...payload.externalUploadIds]
            : [...nextItem.uploadIds];
          if (payload && payload.savedPending.length > 0) {
            try {
              const uploadedIds = await Promise.all(
                payload.savedPending.map((att) =>
                  att.uploadId
                    ? Promise.resolve(att.uploadId)
                    : uploadAttachment(api, {
                        filename: att.filename,
                        mimeType: att.mimeType,
                        base64: att.base64,
                      }).then((r) => {
                        att.uploadId = r.uploadId;
                        return r.uploadId;
                      })
                )
              );
              uploadIds = Array.from(new Set([...uploadIds, ...uploadedIds]));
              updateChatOutbox(targetChatId, (prev) =>
                prev.map((it) =>
                  it.localId === nextItem.localId
                    ? { ...it, phase: 'queued_local', uploadIds }
                    : it
                )
              );
            } catch (err) {
              const errMsg = err instanceof ApiError ? err.message : t('uploadFailed');
              updateChatOutbox(targetChatId, (prev) =>
                prev.map((it) =>
                  it.localId === nextItem.localId
                    ? { ...it, phase: 'failed', errorMessage: errMsg }
                    : it
                )
              );
              continue;
            }
          }

          // Verify item wasn't cancelled while uploading.
          if (!state.items.some((it) => it.localId === nextItem.localId)) {
            state.payloads.delete(nextItem.localId);
            continue;
          }

          // 2. Deliver to server: workspace-backed coding chats use `/steer` while busy (Bug #8).
          try {
            let handledBySteer = false;
            const isTargetActive = activeChatIdRef.current === targetChatId;
            const targetHasWorkspace =
              payload?.hasWorkspace ?? (isTargetActive ? chatHasWorkspaceRef.current : false);
            const targetMightBeBusy = !isTargetActive || isRunBusy(runMachineRef.current.phase);
            if (targetHasWorkspace && targetMightBeBusy) {
              const steerImages = (payload?.savedPending ?? [])
                .filter((p) => p.mimeType.startsWith('image/'))
                .map((p) => ({
                  name: p.filename,
                  mediaType: p.mimeType,
                  data: p.base64.replace(/^data:[^;]+;base64,/, ''),
                }));
              const nonImageUploadIds = (payload?.savedPending ?? [])
                .filter((p) => !p.mimeType.startsWith('image/') && p.uploadId)
                .map((p) => p.uploadId!)
                .concat(payload?.externalUploadIds ?? []);
              try {
                await api.request(
                  `/api/digby/coding/sessions/${encodeURIComponent(targetChatId)}/steer`,
                  {
                    method: 'POST',
                    body: {
                      message: nextItem.wireText,
                      ...(steerImages.length ? { images: steerImages } : {}),
                      ...(nonImageUploadIds.length ? { uploadIds: nonImageUploadIds } : {}),
                    },
                  }
                );
                const ackSeq = ++state.syncSeq;
                state.latestAppliedSeq = Math.max(state.latestAppliedSeq, ackSeq);
                updateChatOutbox(targetChatId, (prev) =>
                  prev.map((it) =>
                    it.localId === nextItem.localId
                      ? {
                          ...it,
                          phase: 'draining',
                          uploadIds,
                          confirmedAtSeq: ackSeq,
                          errorMessage: undefined,
                        }
                      : it
                  )
                );
                state.payloads.delete(nextItem.localId);
                if (activeChatIdRef.current === targetChatId) {
                  void syncTranscript(targetChatId, { preserveNonEmptyRows: true }).catch(() => {});
                }
                handledBySteer = true;
              } catch (steerErr) {
                const status = steerErr instanceof ApiError ? steerErr.status : 0;
                if (status !== 409 && status !== 404) {
                  throw steerErr;
                }
              }
            }
            if (handledBySteer) continue;

            const res = await queueMessageBehindLive(api, {
              message: nextItem.wireText,
              chatId: targetChatId,
              mode: 'auto',
              webSearch: true,
              uploadIds: uploadIds.length ? uploadIds : undefined,
              browserClientId: mobileBrowserClientIdRef.current,
              clientSurface: payload?.clientSurface ?? (Platform.OS === 'ios' ? 'ios' : 'android'),
            });

            if (res.outcome === 'queued') {
              const normPendingId = res.pendingId ? normalizePendingId(res.pendingId) : undefined;
              const ackSeq = ++state.syncSeq;
              state.latestAppliedSeq = Math.max(state.latestAppliedSeq, ackSeq);
              updateChatOutbox(targetChatId, (prev) =>
                prev.map((it) =>
                  it.localId === nextItem.localId
                    ? {
                        ...it,
                        phase: 'queued_server',
                        serverPendingId: normPendingId ?? it.serverPendingId,
                        position: res.position ?? it.position,
                        uploadIds,
                        confirmedAtSeq: ackSeq,
                        errorMessage: undefined,
                      }
                    : it
                )
              );
              state.payloads.delete(nextItem.localId);
              if (payload?.interrupt && normPendingId) {
                if (activeChatIdRef.current === targetChatId) {
                  await handlePromoteQueueItem(normPendingId);
                } else {
                  await crossChats.promoteQueueItem(targetChatId, normPendingId).catch(() => {});
                  await crossChats.stop(targetChatId).catch(() => {});
                }
              } else if (activeChatIdRef.current === targetChatId) {
                void pollQueueSnapshot(targetChatId);
              }
            } else if (res.outcome === 'question_answered') {
              const ackSeq = ++state.syncSeq;
              state.latestAppliedSeq = Math.max(state.latestAppliedSeq, ackSeq);
              updateChatOutbox(targetChatId, (prev) =>
                applyQuestionAnsweredToOutbox(
                  prev.map((it) => (it.localId === nextItem.localId ? { ...it, uploadIds } : it)),
                  { localId: nextItem.localId, seq: ackSeq }
                )
              );
              state.payloads.delete(nextItem.localId);
              if (activeChatIdRef.current === targetChatId) {
                setPendingAskUserSafe(null, { fromSse: true });
                setAwaitingAnswer(false);
                void syncTranscript(targetChatId, { preserveNonEmptyRows: true }).catch(() => {});
              }
            } else {
              // Bug #1 defense-in-depth: `started_immediately` MUST NEVER delete
              // the outbox item! Transition to `draining` (preserving text & local
              // image thumbnails) and reconcile via `syncTranscript` + queue poll.
              const ackSeq = ++state.syncSeq;
              state.latestAppliedSeq = Math.max(state.latestAppliedSeq, ackSeq);
              updateChatOutbox(targetChatId, (prev) =>
                prev.map((it) =>
                  it.localId === nextItem.localId
                    ? {
                        ...it,
                        phase: 'draining',
                        uploadIds,
                        confirmedAtSeq: ackSeq,
                        errorMessage: undefined,
                      }
                    : it
                )
              );
              state.payloads.delete(nextItem.localId);
              if (activeChatIdRef.current === targetChatId) {
                void syncTranscript(targetChatId, { preserveNonEmptyRows: true })
                  .then((refreshed) => {
                    if (activeChatIdRef.current !== targetChatId) return;
                    if (refreshed && decideMountAttach(refreshed) === 'attach' && !streamRef.current) {
                      void attachToLiveRunRef.current(targetChatId, { progressLabel: t('thinking') });
                    }
                    void pollQueueSnapshot(targetChatId);
                  })
                  .catch(() => {
                    void pollQueueSnapshot(targetChatId);
                  });
              }
            }
          } catch (err) {
            const errMsg = err instanceof ApiError ? err.message : t('queueFailed');
            updateChatOutbox(targetChatId, (prev) =>
              prev.map((it) =>
                it.localId === nextItem.localId
                  ? { ...it, phase: 'failed', errorMessage: errMsg }
                  : it
              )
            );
          }
        }
      } finally {
        releaseOutboxWorkerToken(state, activeToken);
      }
    },
    [
      api,
      crossChats,
      handlePromoteQueueItem,
      pollQueueSnapshot,
      setPendingAskUserSafe,
      syncTranscript,
      t,
      updateChatOutbox,
    ]
  );

  pumpOutboxWorkerRef.current = pumpOutboxWorker;

  const handleRetryOutboxItem = useCallback(
    (localId: string) => {
      const targetKey = chatBucketKey(activeChatIdRef.current);
      const state = getOrCreateChatOutboxState(outboxMapRef.current, targetKey);
      const payload = state.payloads.get(localId);
      const hasUnuploaded = Boolean(payload?.savedPending.some((a) => !a.uploadId));
      updateChatOutbox(targetKey, (prev) =>
        prev.map((it) =>
          it.localId === localId
            ? { ...it, phase: hasUnuploaded ? 'uploading' : 'queued_local', errorMessage: undefined }
            : it
        )
      );
      void pumpOutboxWorker(targetKey);
    },
    [pumpOutboxWorker, updateChatOutbox]
  );

  // ── Send & Stop ─────────────────────────────────────────────────────────────
  const send = useCallback(
    async (
      override?: string,
      opts?: { escalationOf?: string; uploadIds?: string[]; interrupt?: boolean }
    ) => {
      // P2 Bug 1.4: block send while pickFile is still reading async base64().
      if (stagingFilesRef.current > 0) return;

      const currentDraft = draftRef.current;
      const currentPending = pendingRef.current;
      const message = (override ?? currentDraft).trim();
      const savedDraft = !override ? currentDraft : undefined;
      const savedPending = !override ? currentPending : [];
      const hasExternalUploads = Boolean(opts?.uploadIds && opts.uploadIds.length > 0);
      if (!message && savedPending.length === 0 && !hasExternalUploads) return;

      // Bug #2: always compute non-empty wireText for image/audio/file-only sends
      // while keeping `text` clean (`''`) for UI display.
      const wireMessage =
        message ||
        defaultAttachmentPrompt(savedPending) ||
        (hasExternalUploads ? 'Analyze the attached file(s).' : '');

      const clientSurface: 'ios' | 'ipados' | 'android' =
        Platform.OS === 'ios'
          ? ((Platform as { isPad?: boolean }).isPad ? 'ipados' : 'ios')
          : 'android';

      const attachedImages: LocalImageRef[] = !override
        ? savedPending
            .filter((p) => p.mimeType.startsWith('image/'))
            .map((p) => ({
              uri: p.localUri,
              uploadId: p.uploadId,
              filename: p.filename,
              mimeType: p.mimeType,
            }))
        : [];
      const attachedFiles: MessageAttachmentChip[] = !override
        ? savedPending
            .filter((p) => !p.mimeType.startsWith('image/'))
            .map((p) => ({
              filename: p.filename,
              mimeType: p.mimeType,
              type: p.mimeType.startsWith('audio/') ? 'audio' : 'file',
              uploadId: p.uploadId,
            }))
        : [];

      // Busy path: non-blocking per-chat FIFO outbox (Bug #8, #9, 1.1 & 4.2).
      // Never locks the composer and never drops sends while Home POST /chats is in flight.
      if (
        isRunBusy(runMachineRef.current.phase) ||
        sendingRef.current ||
        chatRunActiveRef.current ||
        chatCreationPromiseRef.current !== null
      ) {
        void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});

        const outboxKey = chatBucketKey(activeChatIdRef.current);
        const chatState = getOrCreateChatOutboxState(outboxMapRef.current, outboxKey);
        const localId = `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const newItem: LocalOutboxItem = {
          localId,
          chatId: activeChatIdRef.current,
          phase: savedPending.length > 0 ? 'uploading' : 'queued_local',
          text: message,
          wireText: wireMessage,
          localImages: attachedImages,
          localAttachments: attachedFiles,
          uploadIds: opts?.uploadIds ? [...opts.uploadIds] : [],
          createdAt: Date.now(),
        };
        chatState.payloads.set(localId, {
          savedPending: savedPending.map((a) => ({ ...a })),
          externalUploadIds: opts?.uploadIds ? [...opts.uploadIds] : undefined,
          interrupt: opts?.interrupt,
          clientSurface,
          hasWorkspace: chatHasWorkspaceRef.current,
        });
        updateChatOutbox(outboxKey, (prev) => [...prev, newItem]);
        if (!override) {
          composerDraftsRef.current.delete(outboxKey);
          setDraft('');
          setPending([]);
        }

        // Bug #9: release capped turn anchor on queued send and scroll to bottom
        // so the user immediately sees their queued bubble + image thumbnails.
        capTopRef.current = null;
        capAnchorRef.current = null;
        capReleaseRef.current = null;
        downGestureUntilRef.current = 0;
        pinRef.current = markProgrammaticScroll(
          initialTranscriptPinState(true),
          actualScrollTopRef.current,
          Date.now(),
          {
            pinned: true,
            clientHeight: lastLayoutHeightRef.current || pinRef.current.lastClientHeight,
          }
        );
        setShowJumpToEnd(false);
        scheduleFollowBottomRef.current();
        if (sendScrollTimerRef.current) clearTimeout(sendScrollTimerRef.current);
        sendScrollTimerRef.current = setTimeout(() => {
          sendScrollTimerRef.current = null;
          if (!userDraggingRef.current) scheduleFollowBottomRef.current();
        }, 120);

        void pumpOutboxWorker(outboxKey);
        return;
      }

      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});

      // Advance generation and dispose any prior lingering stream (e.g. a
      // post-complete Double Checker SSE) so Turn 1's `finally` can NEVER
      // clobber Turn 2 mid-stream.
      const gen = ++runGenRef.current;
      reconnectAttemptRef.current = 0;
      cancelPendingDelta();
      streamRef.current?.dispose();
      streamRef.current = null;

      setChatError(undefined);
      setTemplateStarters([]);

      // Reserve live-run flags BEFORE creating a chat + calling setActiveChatId
      // so the activeChatId hydration effect never overwrites our optimistic
      // user bubble or tears down the outgoing stream.
      const pendingLiveKey = `live-${Date.now()}`;
      liveKeyRef.current = pendingLiveKey;
      attachModeRef.current = false;
      liveCheckStateRef.current = undefined;
      liveStepsRef.current = [];
      livePartsRef.current = [];
      setLiveSteps([]);
      setBackgroundTask(null);
      setAwaitingAnswer(false);
      setRunStartedAt(Date.now());
      updateRunMachine((prev) => transitionRunToStarting(prev, { gen, liveKey: pendingLiveKey }));

      let outboxKey = chatBucketKey(activeChatIdRef.current);
      const initialChatState = getOrCreateChatOutboxState(outboxMapRef.current, outboxKey);
      // Bug 1.1: serialize queued follow-ups behind Q1's upload & server admission.
      const releasePrimaryBarrier = beginPrimarySendBarrier(initialChatState);
      let barrierReleased = false;
      let admissionTimer: ReturnType<typeof setTimeout> | null = null;
      const releaseBarrierOnce = () => {
        if (admissionTimer) {
          clearTimeout(admissionTimer);
          admissionTimer = null;
        }
        if (barrierReleased) return;
        barrierReleased = true;
        releasePrimaryBarrier();
      };

      const optimisticUserKey = `u-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const primaryPayload: OutboxUploadPayload = {
        savedPending: savedPending.map((a) => ({ ...a })),
        externalUploadIds: opts?.uploadIds ? [...opts.uploadIds] : undefined,
        clientSurface,
        hasWorkspace: chatHasWorkspaceRef.current,
      };
      initialChatState.payloads.set(optimisticUserKey, primaryPayload);
      const initialOutboxItem: LocalOutboxItem = {
        localId: optimisticUserKey,
        chatId: activeChatIdRef.current,
        phase: 'sending',
        text: message,
        wireText: wireMessage,
        localImages: attachedImages,
        localAttachments: attachedFiles,
        uploadIds: opts?.uploadIds ? [...opts.uploadIds] : [],
        createdAt: Date.now(),
      };
      updateChatOutbox(outboxKey, (prev) => [...prev, initialOutboxItem]);
      if (!override) {
        composerDraftsRef.current.delete(outboxKey);
        setDraft('');
        setPending([]);
      }
      setLiveProgressSafe(t('thinking'));
      pendingUnreadScrollIdxRef.current = null;
      setUnreadDividerKey(null);
      setUnreadCount(0);
      setUnreadBeforePage(false);
      cellLayoutsRef.current.delete(optimisticUserKey);
      pendingSendKeyRef.current = optimisticUserKey;
      pinRef.current = markProgrammaticScroll(
        initialTranscriptPinState(true),
        actualScrollTopRef.current,
        Date.now(),
        {
          pinned: true,
          clientHeight: lastLayoutHeightRef.current || pinRef.current.lastClientHeight,
        }
      );
      capTopRef.current = null;
      capAnchorRef.current = null;
      capReleaseRef.current = null;
      downGestureUntilRef.current = 0;
      setShowJumpToEnd(false);
      scheduleFollowBottomRef.current();
      if (sendScrollTimerRef.current) clearTimeout(sendScrollTimerRef.current);
      sendScrollTimerRef.current = setTimeout(() => {
        sendScrollTimerRef.current = null;
        if (pendingSendKeyRef.current === optimisticUserKey && !userDraggingRef.current) {
          scheduleFollowBottomRef.current();
        }
      }, 120);
      liveModelsRef.current = {};
      liveModelLabelsRef.current = {};

      const rollbackPreSend = () => {
        releaseBarrierOnce();
        getOrCreateChatOutboxState(outboxMapRef.current, outboxKey).payloads.delete(
          optimisticUserKey
        );
        liveKeyRef.current = null;
        attachModeRef.current = false;
        setLiveProgressSafe(undefined);
        setRunStartedAt(null);
        updateRunMachine((prev) => transitionRunToIdle(prev, { gen }));
        updateChatOutbox(outboxKey, (prev) => prev.filter((it) => it.localId !== optimisticUserKey));
        if (!override) {
          if (savedDraft !== undefined) setDraft(savedDraft);
          if (savedPending.length > 0) setPending(savedPending);
        }
      };

      // Bug 1.1: if `runGenRef` changes (e.g. iOS backgrounds mid-upload or user
      // switches chats) before Q1 reaches the server, demote Q1 from `'sending'`
      // to `'queued_local'` keeping its payload intact so Q1 delivers in strict
      // FIFO order ahead of Q2 instead of becoming a permanent ghost bubble!
      const demotePrimaryToOutbox = (chatKey: string) => {
        updateChatOutbox(chatKey, (prev) =>
          demoteSendingItemToQueuedLocal(prev, optimisticUserKey)
        );
        releaseBarrierOnce();
        if (chatKey !== HOME_CHAT_KEY && AppState.currentState === 'active') {
          void pumpOutboxWorker(chatKey);
        }
      };

      // ALWAYS create a persistent chat row before streaming when starting from
      // Home (folder, Ghost, OR normal unfoldered chat) — matching web page.tsx.
      // Store the creation promise in `chatCreationPromiseRef` so any rapid
      // follow-up queued while POST /chats is in flight awaits this chatId (Bug #8).
      let targetChatId = activeChatIdRef.current ?? undefined;
      const createKind = decidePreSendChatCreation({
        activeChatId: targetChatId,
        activeFolderId,
      });
      if (createKind !== 'existing') {
        const placeholderTitle = buildPlaceholderChatTitle(wireMessage, ts('newChat'));
        let lastCreateErr: unknown = null;
        const creationPromise = (async (): Promise<string | null> => {
          let createdChat: CrossModelChat | null = null;
          for (let attempt = 0; attempt < 2 && !createdChat; attempt++) {
            try {
              if (createKind === 'folder' && activeFolderId) {
                createdChat = await projects.createChat(activeFolderId, { title: placeholderTitle });
              } else {
                createdChat = await crossChats.create({
                  title: placeholderTitle,
                  mode: 'auto',
                  ...(newChatGhost ? { ghostMode: true } : {}),
                });
              }
            } catch (err) {
              lastCreateErr = err;
            }
          }
          if (!createdChat) return null;
          // Migrate the Home outbox bucket (preserving barrier + worker token + payloads).
          migrateChatOutboxState(outboxMapRef.current, HOME_CHAT_KEY, createdChat.id);
          setChats((prev) => [createdChat!, ...prev.filter((c) => c.id !== createdChat!.id)]);
          if (runGenRef.current !== gen) {
            // If user stayed on Home (e.g. backgrounded mid-create), still land them on the new chat.
            if (activeChatIdRef.current === null) {
              activeChatIdRef.current = createdChat.id;
              setActiveChatId(createdChat.id);
              setChatTitle(createdChat.title || placeholderTitle);
              syncActiveOutboxView(createdChat.id);
            }
            return createdChat.id;
          }
          activeChatIdRef.current = createdChat.id;
          setActiveChatId(createdChat.id);
          setChatTitle(createdChat.title || placeholderTitle);
          if (createKind === 'folder' && activeFolderId) {
            setChatProjectId(activeFolderId);
            if (newChatGhost) {
              await crossChats.update(createdChat.id, { ghostMode: true }).catch(() => {});
              setChatGhostMode(true);
              setNewChatGhost(false);
            }
          } else if (newChatGhost) {
            setChatGhostMode(true);
            setNewChatGhost(false);
          }
          syncActiveOutboxView(createdChat.id);
          return createdChat.id;
        })();
        chatCreationPromiseRef.current = creationPromise;
        const createdId = await creationPromise.finally(() => {
          if (chatCreationPromiseRef.current === creationPromise) {
            chatCreationPromiseRef.current = null;
          }
        });
        if (!createdId) {
          if (runGenRef.current === gen) {
            rollbackPreSend();
            Alert.alert(
              tc('errorTitle'),
              lastCreateErr instanceof ApiError ? lastCreateErr.message : t('sendFailed')
            );
          } else {
            releaseBarrierOnce();
            getOrCreateChatOutboxState(outboxMapRef.current, outboxKey).payloads.delete(
              optimisticUserKey
            );
            updateChatOutbox(outboxKey, (prev) =>
              prev.filter((it) => it.localId !== optimisticUserKey)
            );
            if (activeChatIdRef.current === null && !override) {
              if (savedDraft !== undefined) setDraft(savedDraft);
              if (savedPending.length > 0) setPending(savedPending);
            }
          }
          return;
        }
        targetChatId = createdId;
        outboxKey = createdId;
        if (runGenRef.current !== gen) {
          demotePrimaryToOutbox(outboxKey);
          return;
        }
      }

      let uploadIds: string[] | undefined =
        opts?.uploadIds && opts.uploadIds.length > 0 ? [...opts.uploadIds] : undefined;
      if (primaryPayload.savedPending.length > 0 && !override) {
        try {
          const uploaded = await Promise.all(
            primaryPayload.savedPending.map((att) =>
              att.uploadId
                ? Promise.resolve(att.uploadId)
                : uploadAttachment(api, {
                    filename: att.filename,
                    mimeType: att.mimeType,
                    base64: att.base64,
                  }).then((r) => {
                    att.uploadId = r.uploadId;
                    return r.uploadId;
                  })
            )
          );
          uploadIds = Array.from(new Set([...(uploadIds ?? []), ...uploaded]));
          updateChatOutbox(outboxKey, (prev) =>
            prev.map((it) =>
              it.localId === optimisticUserKey ? { ...it, uploadIds: uploadIds! } : it
            )
          );
          if (runGenRef.current !== gen) {
            demotePrimaryToOutbox(outboxKey);
            return;
          }
        } catch (err) {
          if (runGenRef.current !== gen) {
            if (outboxKey !== HOME_CHAT_KEY) {
              demotePrimaryToOutbox(outboxKey);
            } else {
              releaseBarrierOnce();
            }
            return;
          }
          rollbackPreSend();
          Alert.alert(tc('errorTitle'), err instanceof ApiError ? err.message : t('uploadFailed'));
          return;
        }
      }

      let myStream: StreamHandle | null = null;
      let sendFailedBeforeStream = false;
      let streamOpened = false;
      try {
        const { stream, chatId: chatIdPromise } = await sendMessageStream(
          api,
          {
            message: wireMessage,
            chatId: targetChatId,
            mode: 'auto',
            webSearch: true,
            uploadIds,
            escalationOf: opts?.escalationOf,
            browserClientId: mobileBrowserClientIdRef.current,
            clientSurface,
          },
          (ev) => {
            // First SSE event confirms server admission of Q1: release barrier
            // so Q2 can register behind Q1, and drop local retry payload.
            getOrCreateChatOutboxState(outboxMapRef.current, outboxKey).payloads.delete(
              optimisticUserKey
            );
            releaseBarrierOnce();
            onEventRef.current(ev, gen);
          }
        );
        if (runGenRef.current !== gen) {
          stream.dispose();
          demotePrimaryToOutbox(outboxKey);
          return;
        }
        streamOpened = true;
        myStream = stream;
        streamRef.current = stream;
        // Bounded safety release so a silent stream can never stall queued items.
        admissionTimer = setTimeout(releaseBarrierOnce, 4_000);
        updateRunMachine((prev) => transitionRunToStreaming(prev, { gen, liveKey: pendingLiveKey }));

        void chatIdPromise.then((resolvedId) => {
          if (runGenRef.current !== gen) return;
          if (resolvedId && !activeChatIdRef.current) {
            activeChatIdRef.current = resolvedId;
            setActiveChatId(resolvedId);
            void loadSidebarData();
          }
        });

        await stream.done;
      } catch (err) {
        if (runGenRef.current !== gen) {
          if (!streamOpened && outboxKey !== HOME_CHAT_KEY) {
            demotePrimaryToOutbox(outboxKey);
          } else {
            releaseBarrierOnce();
          }
          return;
        }
        sendFailedBeforeStream = true;
        streamTerminatedGenRef.current = gen;
        releaseBarrierOnce();
        const msg =
          err instanceof ApiError ? err.message : err instanceof Error ? err.message : t('sendFailed');
        // Mark Q1 failed (retaining payload for 1-tap retry) instead of leaving
        // a permanent `'sending'` ghost bubble.
        updateChatOutbox(outboxKey, (prev) =>
          prev.map((it) =>
            it.localId === optimisticUserKey ? { ...it, phase: 'failed', errorMessage: msg } : it
          )
        );
        setRows((prev) => {
          const next = [...prev, { key: `e-${Date.now()}`, role: 'assistant' as const, text: msg }];
          persistedRowsRef.current = next;
          return next;
        });
      } finally {
        releaseBarrierOnce();
        if (streamOpened) {
          getOrCreateChatOutboxState(outboxMapRef.current, outboxKey).payloads.delete(
            optimisticUserKey
          );
        }
        if (runGenRef.current === gen) {
          if (streamRef.current === myStream) streamRef.current = null;
          if (!sendFailedBeforeStream && streamTerminatedGenRef.current !== gen) {
            // Stream closed/dropped BEFORE delivering `complete` or a server
            // `error` frame. Hand off to bounded auto-recovery (checks server
            // truth and re-attaches while `running === true`, or hydrates the
            // saved answer if the turn already settled).
            recoverFromStreamDropRef.current(targetChatId, gen);
          } else if (runMachineRef.current.phase !== 'draining') {
            freezeLiveRow();
            updateRunMachine((prev) => transitionRunToIdle(prev, { gen }));
            setStopping(false);
            setLiveProgressSafe(undefined);
            if (!backgroundTaskRef.current) setRunStartedAt(null);
          }
        }
      }
    },
    [
      activeFolderId,
      api,
      cancelPendingDelta,
      crossChats,
      freezeLiveRow,
      loadSidebarData,
      newChatGhost,
      projects,
      pumpOutboxWorker,
      setLiveProgressSafe,
      syncActiveOutboxView,
      t,
      tc,
      ts,
      updateChatOutbox,
      updateRunMachine,
    ]
  );

  const handleRegenerate = useCallback(
    async (row: FrontierMessageItem) => {
      if (sendingRef.current) return;
      const cid = activeChatIdRef.current;
      if (cid && row.messageId) {
        const gen = ++runGenRef.current;
        reconnectAttemptRef.current = 0;
        cancelPendingDelta();
        streamRef.current?.dispose();
        streamRef.current = null;
        const liveKey = `regen-${Date.now()}`;
        liveKeyRef.current = liveKey;
        attachModeRef.current = false;
        liveCheckStateRef.current = undefined;
        liveStepsRef.current = [];
        livePartsRef.current = [];
        setLiveSteps([]);
        setRunStartedAt(Date.now());
        updateRunMachine((prev) => transitionRunToStarting(prev, { gen, liveKey }));
        setLiveProgressSafe(t('thinking'));
        // Remove the old assistant row optimistically while streaming the replacement
        setRows((prev) => {
          const next = prev.filter((r) => r.key !== row.key);
          persistedRowsRef.current = next;
          return next;
        });
        try {
          const { streamToken } = await crossChats.regenerate(cid, row.messageId);
          if (runGenRef.current !== gen) return;
          const handle = await openStreamWithToken(api, streamToken, (ev) => onEventRef.current(ev, gen));
          if (runGenRef.current !== gen) {
            handle.dispose();
            return;
          }
          streamRef.current = handle;
          updateRunMachine((prev) => transitionRunToStreaming(prev, { gen, liveKey }));
          await handle.done;
          return;
        } catch {
          // Fall back to re-sending the last user prompt if regenerate route is unsupported
          if (runGenRef.current !== gen) return;
          liveKeyRef.current = null;
          updateRunMachine((prev) => transitionRunToIdle(prev, { gen }));
          setLiveProgressSafe(undefined);
          setRunStartedAt(null);
        }
      }
      const currentRows = rowsRef.current;
      for (let i = currentRows.length - 1; i >= 0; i--) {
        if (currentRows[i].role === 'user' && currentRows[i].text.trim()) {
          void send(currentRows[i].text);
          return;
        }
      }
    },
    [api, cancelPendingDelta, crossChats, send, setLiveProgressSafe, t, updateRunMachine]
  );

  const handleEditUserMessage = useCallback(
    async (row: FrontierMessageItem, nextText: string) => {
      if (sendingRef.current) return;
      const cid = activeChatIdRef.current;
      if (!cid || !row.messageId) return;
      const gen = ++runGenRef.current;
      reconnectAttemptRef.current = 0;
      cancelPendingDelta();
      streamRef.current?.dispose();
      streamRef.current = null;
      const liveKey = `edit-${Date.now()}`;
      liveKeyRef.current = liveKey;
      attachModeRef.current = false;
      liveCheckStateRef.current = undefined;
      liveStepsRef.current = [];
      livePartsRef.current = [];
      setLiveSteps([]);
      setRunStartedAt(Date.now());
      updateRunMachine((prev) => transitionRunToStarting(prev, { gen, liveKey }));
      setLiveProgressSafe(t('thinking'));
      // Update edited user row and truncate all subsequent messages optimistically
      setRows((prev) => {
        const idx = prev.findIndex((r) => r.key === row.key);
        if (idx === -1) return prev;
        const next = [...prev.slice(0, idx), { ...prev[idx], text: nextText }];
        persistedRowsRef.current = next;
        return next;
      });
      try {
        const { streamToken } = await crossChats.editMessage(cid, row.messageId, nextText);
        if (runGenRef.current !== gen) return;
        const handle = await openStreamWithToken(api, streamToken, (ev) => onEventRef.current(ev, gen));
        if (runGenRef.current !== gen) {
          handle.dispose();
          return;
        }
        streamRef.current = handle;
        updateRunMachine((prev) => transitionRunToStreaming(prev, { gen, liveKey }));
        await handle.done;
      } catch (err) {
        if (runGenRef.current !== gen) return;
        liveKeyRef.current = null;
        updateRunMachine((prev) => transitionRunToIdle(prev, { gen }));
        setLiveProgressSafe(undefined);
        setRunStartedAt(null);
        Alert.alert(tc('errorTitle'), err instanceof ApiError ? err.message : t('editFailed'));
      }
    },
    [api, cancelPendingDelta, crossChats, setLiveProgressSafe, t, tc, updateRunMachine]
  );

  const handleBranch = useCallback(
    async (row: FrontierMessageItem) => {
      const cid = activeChatIdRef.current;
      if (!cid || !row.messageId || sendingRef.current) return;
      try {
        const branched = await crossChats.branch(cid, row.messageId);
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
        void loadSidebarData();
        saveComposerDraft(composerDraftsRef.current, cid, {
          draft: draftRef.current,
          pending: pendingRef.current,
        });
        activeChatIdRef.current = branched.chatId;
        switchChatInteractiveState(branched.chatId);
        const restored = restoreComposerDraft(composerDraftsRef.current, branched.chatId);
        setDraft(restored.draft);
        setPending(restored.pending);
        setActiveChatId(branched.chatId);
      } catch (err) {
        Alert.alert(tc('errorTitle'), err instanceof ApiError ? err.message : t('branchFailed'));
      }
    },
    [crossChats, loadSidebarData, switchChatInteractiveState, t, tc]
  );

  const handleFeedback = useCallback(
    (row: FrontierMessageItem, type: 'thumbs_up' | 'thumbs_down', reason?: FeedbackReason) => {
      const cid = activeChatIdRef.current ?? undefined;
      void feedback
        .submit({
          type,
          reason,
          chatId: cid,
          messageId: row.messageId,
          responsePreview: row.text.slice(0, 500),
        })
        .catch(() => {});
    },
    [feedback]
  );

  const handleVaultMessage = useCallback(
    async (row: FrontierMessageItem) => {
      const cid = activeChatIdRef.current;
      if (!cid || !row.messageId) return;
      try {
        const res = await crossChats.vaultMessage(cid, row.messageId);
        if (!res?.success) {
          Alert.alert(tc('errorTitle'), res?.error || t('vaultFailed'));
          return;
        }
        void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
        void syncTranscript(cid, { preserveNonEmptyRows: true }).catch(() => {});
      } catch {
        Alert.alert(tc('errorTitle'), t('vaultFailed'));
      }
    },
    [crossChats, syncTranscript, t, tc]
  );

  const handleOpenNote = useCallback(
    (noteId: string) => {
      router.push(`/notes?note=${encodeURIComponent(noteId)}`);
    },
    [router]
  );

  const handleOpenCanvasById = useCallback(
    (canvasId: string) => {
      const found = chatCanvasesRef.current.find((c) => c.id === canvasId);
      if (found) {
        setActiveCanvas(found);
        return;
      }
      const cid = activeChatIdRef.current;
      if (!cid) return;
      void workspace
        .listCanvases(cid)
        .then((list) => {
          setChatCanvases(list);
          const match = list.find((c) => c.id === canvasId);
          if (match) setActiveCanvas(match);
        })
        .catch(() => {});
    },
    [workspace]
  );

  const handleStatCardAction = useCallback(
    (label: string) => {
      void send(label);
    },
    [send]
  );

  const handleToggleComposerGhost = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
    const cid = activeChatIdRef.current;
    if (!cid) {
      setNewChatGhost((prev) => !prev);
      return;
    }
    if (chatHasWorkspace) return;
    const next = !chatGhostMode;
    setChatGhostMode(next);
    setChats((prev) => prev.map((c) => (c.id === cid ? { ...c, ghostMode: next } : c)));
    void crossChats.update(cid, { ghostMode: next }).catch(() => {
      setChatGhostMode(!next);
      setChats((prev) => prev.map((c) => (c.id === cid ? { ...c, ghostMode: !next } : c)));
    });
  }, [chatGhostMode, chatHasWorkspace, crossChats]);

  const handleStop = useCallback(async () => {
    if (stopping) return;
    setStopping(true);
    void Haptics.selectionAsync().catch(() => {});
    const cid = activeChatIdRef.current;
    const hadQueued = hasPendingOrDrainingOutbox(
      localOutboxRef.current,
      unmatchedServerPendingRef.current
    );
    const persisted = persistedRowsRef.current.filter((r) => !r.streaming && Boolean(r.messageId));
    const stoppingFromTurnCount = persisted.length;
    const stoppingFromUserCount = persisted.filter((r) => r.role === 'user').length;
    const headPendingId =
      localOutboxRef.current.find((it) => it.phase === 'queued_server' && it.serverPendingId)
        ?.serverPendingId ??
      unmatchedServerPendingRef.current[0]?.id ??
      null;

    const stopGen = ++runGenRef.current;
    cancelPendingDelta();
    const oldStream = streamRef.current;
    streamRef.current = null;
    oldStream?.dispose();
    attachModeRef.current = false;
    freezeLiveRow();
    liveStepsRef.current = [];
    setLiveSteps([]);
    setBackgroundTask(null);
    setAwaitingAnswer(false);

    if (cid && hadQueued) {
      updateRunMachine((prev) =>
        transitionRunToDraining(prev, {
          gen: stopGen,
          stoppingFromTurnCount,
          stoppingFromUserCount,
          stoppingPendingHeadId: headPendingId,
        })
      );
      setLiveProgressSafe(t('startingNextMessage'));
    } else {
      setLiveProgressSafe(undefined);
      setRunStartedAt(null);
      updateRunMachine((prev) => transitionRunToIdle(prev, { gen: stopGen }));
    }

    if (cid) await crossChats.stop(cid).catch(() => {});
    setStopping(false);
    if (cid && hadQueued && activeChatIdRef.current === cid && runGenRef.current === stopGen) {
      scheduleDrainAttachCheck(cid, stopGen);
    }
  }, [
    cancelPendingDelta,
    crossChats,
    freezeLiveRow,
    scheduleDrainAttachCheck,
    setLiveProgressSafe,
    stopping,
    t,
    updateRunMachine,
  ]);

  useEffect(() => {
    if (!activeChatId || loadingChat || autoSentForIdRef.current === activeChatId) return;
    autoSentForIdRef.current = activeChatId;
    const queued = takePendingSendPayload(activeChatId);
    if (queued) void send(queued.text, { uploadIds: queued.uploadIds });
  }, [activeChatId, loadingChat, send]);

  // ── Attachment picker (Photo library + Camera + Files) ─────────────────────
  // Ticket fa744957: an asset the picker hands back without base64/uri used to
  // be dropped SILENTLY — no chip, no warning — and the next send went out as
  // text only ("here's the photo" with no photo). Returns whether it staged so
  // the caller can tell the user when it did not.
  const appendPickedAsset = useCallback((asset: ExpoImagePicker.ImagePickerAsset) => {
    if (!asset.base64 || !asset.uri) return false;
    setPending((prev) => [
      ...prev,
      {
        localUri: asset.uri,
        filename: asset.fileName ?? `image-${Date.now()}.jpg`,
        mimeType: asset.mimeType ?? 'image/jpeg',
        base64: asset.base64!,
      },
    ]);
    return true;
  }, []);

  const pickFromLibrary = useCallback(async () => {
    try {
      const perm = await ExpoImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        Alert.alert(t('attach'), t('photoPermission'));
        return;
      }
      const result = await ExpoImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsMultipleSelection: true,
        selectionLimit: 6,
        quality: 0.75,
        base64: true,
      });
      if (result.canceled || !result.assets?.length) return;
      const dropped = result.assets.filter((a) => !appendPickedAsset(a)).length;
      if (dropped > 0) Alert.alert(t('attach'), t('photoUnreadable', { count: dropped }));
    } catch {
      Alert.alert(tc('errorTitle'), t('pickFailed'));
    }
  }, [appendPickedAsset, t, tc]);

  const pickFromCamera = useCallback(async () => {
    try {
      const perm = await ExpoImagePicker.requestCameraPermissionsAsync();
      if (!perm.granted) {
        Alert.alert(t('attach'), t('cameraPermission'));
        return;
      }
      const result = await ExpoImagePicker.launchCameraAsync({
        mediaTypes: ['images'],
        quality: 0.75,
        base64: true,
      });
      if (result.canceled || !result.assets?.length) return;
      if (!appendPickedAsset(result.assets[0])) Alert.alert(t('attach'), t('photoUnreadable', { count: 1 }));
    } catch {
      Alert.alert(tc('errorTitle'), t('pickFailed'));
    }
  }, [appendPickedAsset, t, tc]);

  const pickFile = useCallback(async () => {
    try {
      const picked = await File.pickFileAsync({ multipleFiles: true });
      if (picked.canceled || !picked.result?.length) return;
      stagingFilesRef.current += 1;
      setStagingFilesCount(stagingFilesRef.current);
      try {
        const next: PendingImageAttachment[] = [];
        let tooLarge = false;
        let unreadable = 0;
        for (const f of picked.result.slice(0, 6)) {
          if ((f.size ?? 0) > 20 * 1024 * 1024) {
            tooLarge = true;
            continue;
          }
          const b64 = await f.base64();
          if (!b64) { unreadable += 1; continue; }
          const rawType =
            typeof f.type === 'string' && f.type && f.type !== 'application/octet-stream'
              ? f.type
              : mimeForFilename(f.name);
          next.push({
            localUri: f.uri,
            filename: f.name || `file-${Date.now()}`,
            mimeType: rawType,
            base64: b64,
          });
        }
        if (tooLarge) {
          Alert.alert(t('attach'), t('fileTooLarge'));
        }
        if (unreadable > 0) {
          Alert.alert(t('attach'), t('fileUnreadable', { count: unreadable }));
        }
        if (next.length > 0) {
          setPending((prev) => [...prev, ...next]);
        }
      } finally {
        stagingFilesRef.current = Math.max(0, stagingFilesRef.current - 1);
        setStagingFilesCount(stagingFilesRef.current);
      }
    } catch {
      Alert.alert(tc('errorTitle'), t('pickFailed'));
    }
  }, [t, tc]);

  const openNotePicker = useCallback(async () => {
    setNotePickerOpen(true);
    setNotesLoading(true);
    try {
      const list = await notes.list({ limit: 50 });
      setAvailableNotes(list.notes ?? []);
    } catch {
      setAvailableNotes([]);
    } finally {
      setNotesLoading(false);
    }
  }, [notes]);

  const handleAttachNote = useCallback(
    async (noteId: string) => {
      const cid = activeChatIdRef.current;
      if (!cid) return;
      setNotePickerOpen(false);
      try {
        const updated = await notes.attachToChat(cid, noteId);
        setAttachedNotes(updated);
      } catch {
        Alert.alert(tc('errorTitle'), t('attachNoteFailed'));
      }
    },
    [notes, t, tc]
  );

  const handleDetachNote = useCallback(
    async (noteId: string) => {
      const cid = activeChatIdRef.current;
      if (!cid) return;
      setAttachedNotes((prev) => prev.filter((n) => n.id !== noteId));
      try {
        const updated = await notes.detachFromChat(cid, noteId);
        setAttachedNotes(updated);
      } catch {
        // restore best-effort on next load
      }
    },
    [notes]
  );

  useEffect(() => {
    if (!activeChatId) {
      setAttachedNotes([]);
      return;
    }
    let alive = true;
    void notes
      .listForChat(activeChatId)
      .then((list) => {
        if (alive) setAttachedNotes(list);
      })
      .catch(() => {
        if (alive) setAttachedNotes([]);
      });
    return () => {
      alive = false;
    };
  }, [activeChatId, notes]);

  const pickImage = useCallback(() => {
    setActionSheet(
      buildAttachMenuSheet({
        title: t('attach'),
        labels: {
          photoLibrary: t('photoLibrary'),
          takePhoto: t('takePhoto'),
          chooseFile: t('chooseFile'),
          ...(activeChatIdRef.current ? { attachNote: t('attachNote') } : {}),
        },
        handlers: {
          onPhotoLibrary: () => void pickFromLibrary(),
          onTakePhoto: () => void pickFromCamera(),
          onChooseFile: () => void pickFile(),
          ...(activeChatIdRef.current ? { onAttachNote: () => void openNotePicker() } : {}),
        },
      })
    );
  }, [openNotePicker, pickFile, pickFromCamera, pickFromLibrary, t]);

  // ── Reporting & support (App Store 1.2 / 1.4 — pinned by marketing-pins.ad9ef768.test.ts) ──
  const fileReport = useCallback(
    async (row: FrontierMessageItem, reason: ReportReason) => {
      const cid = activeChatIdRef.current;
      if (!cid || !row.messageId) return;
      try {
        await fetchReports(api).report({
          chatId: cid,
          messageId: row.messageId,
          reason,
          surface: 'mobile',
        });
        Alert.alert(t('reportedTitle'), t('reported'));
      } catch (err) {
        Alert.alert(tc('errorTitle'), err instanceof ApiError ? err.message : t('reportFailed'));
      }
    },
    [api, t, tc]
  );

  const reportMessage = useCallback(
    (row: FrontierMessageItem) => {
      if (!row.messageId) {
        Alert.alert(t('reportTitle'), t('reportUnavailable'));
        return;
      }
      setActionSheet(
        buildReportMenuSheet({
          title: t('reportTitle'),
          message: t('reportWhy'),
          labelForReason: reasonLabel,
          onSelect: (reason) => void fileReport(row, reason),
        })
      );
    },
    [fileReport, t]
  );

  const reportLatest = useCallback(() => {
    const lastAssistant = [...rows].reverse().find((r) => r.role === 'assistant');
    if (lastAssistant) {
      // Wait for FrontierWorkspacePanel's slide-out Modal to finish dismissing
      // so iOS/Android never drop the incoming ActionSheetModal transition.
      if (reportDelayRef.current) clearTimeout(reportDelayRef.current);
      reportDelayRef.current = setTimeout(() => {
        reportDelayRef.current = null;
        reportMessage(lastAssistant);
      }, 260);
    } else {
      void Linking.openURL(`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(t('reportTitle'))}`).catch(() => {
        Alert.alert(t('contactSupport'), t('emailUs', { email: SUPPORT_EMAIL }));
      });
    }
  }, [reportMessage, rows, t]);

  // ── Chat & Folder management callbacks ──────────────────────────────────────
  const startNewChat = useCallback((folderId: string | null = null) => {
    const outgoingChatId = activeChatIdRef.current;
    if (outgoingChatId) {
      saveComposerDraft(composerDraftsRef.current, outgoingChatId, {
        draft: draftRef.current,
        pending: pendingRef.current,
      });
    } else {
      composerDraftsRef.current.delete(HOME_CHAT_KEY);
    }
    stopVoiceRef.current();
    runGenRef.current += 1;
    cancelPendingDelta();
    streamRef.current?.dispose();
    streamRef.current = null;
    liveKeyRef.current = null;
    chatRunActiveRef.current = false;
    attachModeRef.current = false;
    setActiveChatId(null);
    activeChatIdRef.current = null;
    setActiveFolderId(folderId ?? null);
    setNewChatGhost(false);
    setChatTitle('');
    setChatProjectId(folderId ?? null);
    setChatGhostMode(false);
    setChatSystemPrompt('');
    setTemplateStarters([]);
    setHasMoreMessages(false);
    setNextMessagesBefore(undefined);
    liveStepsRef.current = [];
    setLiveSteps([]);
    setRunStartedAt(null);
    setBackgroundTask(null);
    setAwaitingAnswer(false);
    switchChatInteractiveState(null);
    persistedRowsRef.current = [];
    setRows([]);
    setDraft('');
    setPending([]);
    setLiveProgressSafe(undefined);
    updateRunMachine(initialRunMachineState());
    setChatError(undefined);
    if (!folderId) void loadTaskBoard();
    void Haptics.selectionAsync().catch(() => {});
  }, [cancelPendingDelta, loadTaskBoard, setLiveProgressSafe, switchChatInteractiveState, updateRunMachine]);

  // Android hardware Back inside a root-screen chat returns to Home instead of
  // abruptly exiting the app (pushed /chat/[id] routes keep normal stack pop).
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (actionSheet) {
        setActionSheet(null);
        return true;
      }
      if (sidebarOpen || chatSettingsOpen || templatesOpen) return false;
      if (activeChatId && !initialChatId && !router.canGoBack()) {
        startNewChat(null);
        return true;
      }
      return false;
    });
    return () => sub.remove();
  }, [actionSheet, activeChatId, chatSettingsOpen, initialChatId, router, sidebarOpen, startNewChat, templatesOpen]);

  const selectChat = useCallback((chatId: string) => {
    if (chatId === activeChatIdRef.current) return;
    const outgoingChatId = activeChatIdRef.current;
    saveComposerDraft(composerDraftsRef.current, outgoingChatId, {
      draft: draftRef.current,
      pending: pendingRef.current,
    });
    flushReadCursor();
    stopVoiceRef.current();
    runGenRef.current += 1;
    cancelPendingDelta();
    streamRef.current?.dispose();
    streamRef.current = null;
    liveKeyRef.current = null;
    chatRunActiveRef.current = false;
    attachModeRef.current = false;
    activeChatIdRef.current = chatId;
    setActiveFolderId(null);
    setNewChatGhost(false);
    setTemplateStarters([]);
    setHasMoreMessages(false);
    setNextMessagesBefore(undefined);
    liveStepsRef.current = [];
    setLiveSteps([]);
    setRunStartedAt(null);
    setBackgroundTask(null);
    setAwaitingAnswer(false);
    switchChatInteractiveState(chatId);
    const restored = restoreComposerDraft(composerDraftsRef.current, chatId);
    setDraft(restored.draft);
    setPending(restored.pending);
    setLiveProgressSafe(undefined);
    updateRunMachine(initialRunMachineState());
    setActiveChatId(chatId);
  }, [cancelPendingDelta, flushReadCursor, setLiveProgressSafe, switchChatInteractiveState, updateRunMachine]);

  const handleStartedFromTemplate = useCallback(
    (started: StartedFromTemplate) => {
      setTemplateStarters(started.template?.starters ?? []);
      selectChat(started.chatId);
      void loadSidebarData();
    },
    [loadSidebarData, selectChat]
  );

  const renameChat = useCallback(
    async (chatId: string, title: string) => {
      await crossChats.update(chatId, { title });
      setChats((prev) => prev.map((c) => (c.id === chatId ? { ...c, title } : c)));
      if (activeChatIdRef.current === chatId) setChatTitle(title);
    },
    [crossChats]
  );

  const moveChat = useCallback(
    async (chatId: string, projectId: string | null) => {
      await crossChats.update(chatId, { projectId });
      setChats((prev) => prev.map((c) => (c.id === chatId ? { ...c, projectId } : c)));
      if (activeChatIdRef.current === chatId) setChatProjectId(projectId);
    },
    [crossChats]
  );

  const archiveChat = useCallback(
    async (chatId: string) => {
      await crossChats.archive(chatId);
      setChats((prev) => prev.filter((c) => c.id !== chatId));
      if (activeChatIdRef.current === chatId) startNewChat(null);
    },
    [crossChats, startNewChat]
  );

  const deleteChat = useCallback(
    async (chatId: string) => {
      await crossChats.remove(chatId);
      composerDraftsRef.current.delete(chatId);
      outboxMapRef.current.delete(chatId);
      setChats((prev) => prev.filter((c) => c.id !== chatId));
      if (activeChatIdRef.current === chatId) startNewChat(null);
    },
    [crossChats, startNewChat]
  );

  const createFolder = useCallback(
    async (data: { name: string; systemPrompt?: string; parentId?: string | null }) => {
      const created = await projects.create(data);
      setOwnedProjects((prev) => [...prev, created]);
    },
    [projects]
  );

  const updateFolder = useCallback(
    async (id: string, data: { name?: string; systemPrompt?: string }) => {
      const updated = await projects.update(id, data);
      setOwnedProjects((prev) => prev.map((p) => (p.id === id ? { ...p, ...updated } : p)));
    },
    [projects]
  );

  const archiveFolder = useCallback(
    async (id: string) => {
      await projects.archive(id);
      setOwnedProjects((prev) => prev.filter((p) => p.id !== id));
      if (activeFolderId === id) setActiveFolderId(null);
      void loadSidebarData();
    },
    [activeFolderId, loadSidebarData, projects]
  );

  const deleteFolder = useCallback(
    async (id: string) => {
      await projects.remove(id);
      setOwnedProjects((prev) => prev.filter((p) => p.id !== id));
      if (activeFolderId === id) setActiveFolderId(null);
      void loadSidebarData();
    },
    [activeFolderId, loadSidebarData, projects]
  );

  const loadArchived = useCallback(async () => {
    const [archChats, archFolders] = await Promise.all([
      crossChats.list({ archived: true, limit: 50 }).catch(() => []),
      projects.listArchived().catch(() => ({ owned: [], shared: [] })),
    ]);
    return { chats: archChats, folders: archFolders.owned };
  }, [crossChats, projects]);

  const restoreChat = useCallback(
    async (chatId: string) => {
      await crossChats.restore(chatId);
      void loadSidebarData();
    },
    [crossChats, loadSidebarData]
  );

  const restoreFolder = useCallback(
    async (folderId: string) => {
      await projects.restore(folderId);
      void loadSidebarData();
    },
    [loadSidebarData, projects]
  );

  // ── Pin-gated transcript scroll + unread-resume anchor ──────────────────────
  useEffect(() => {
    const idx = pendingUnreadScrollIdxRef.current;
    if (idx === null || loadingChat || rows.length === 0) return;
    if (idx < 0 || idx >= rows.length) {
      pendingUnreadScrollIdxRef.current = null;
      return;
    }
    pendingUnreadScrollIdxRef.current = null;
    const timer = setTimeout(() => {
      pinRef.current = markProgrammaticScroll(pinRef.current, pinRef.current.lastTop, Date.now(), {
        pinned: false,
        clientHeight: lastLayoutHeightRef.current || undefined,
      });
      try {
        listRef.current?.scrollToIndex({ index: idx, animated: false, viewPosition: 0.12 });
      } catch {
        // handled by onScrollToIndexFailed
      }
    }, 40);
    return () => clearTimeout(timer);
  }, [loadingChat, rows.length]);

  const readMobileTurnAnchor = useCallback((): {
    key: string;
    role: string;
    top: number;
    height: number;
    index: number;
  } | null => {
    const list = rowsRef.current;
    const i = turnAnchorIndex(list.map((r) => r.role));
    if (i < 0) return null;
    const row = list[i];
    const box = cellLayoutsRef.current.get(row.key);
    if (!box) return null;
    return { key: row.messageId || row.key, role: row.role, top: box.top, height: box.height, index: i };
  }, []);

  const releaseMobileTurnAnchor = useCallback(() => {
    const a = readMobileTurnAnchor();
    capReleaseRef.current = a ? { key: a.key, index: a.index, isTemp: isTempTurnKey(a.key) } : null;
    capTopRef.current = null;
    capAnchorRef.current = null;
  }, [readMobileTurnAnchor]);

  const onListScroll = useCallback(
    (ev: NativeSyntheticEvent<NativeScrollEvent>) => {
      const ne = ev.nativeEvent;
      const scrollTop = ne.contentOffset?.y ?? 0;
      const scrollHeight = ne.contentSize?.height ?? 0;
      const clientHeight = ne.layoutMeasurement?.height ?? 0;
      const now = Date.now();
      actualScrollTopRef.current = scrollTop;
      syncTopFade(scrollTop);
      lastContentHeightRef.current = scrollHeight;
      lastLayoutHeightRef.current = clientHeight;
      if (userDraggingRef.current && scrollTop > dragStartTopRef.current + 2) {
        downGestureUntilRef.current = now + USER_DOWN_GESTURE_WINDOW_MS;
      }
      // While scrolling to a freshly sent message or initial open without user
      // drag, never let stale pre-scroll or composer-resize events unpin the
      // transcript or flash "Jump to latest".
      if (pendingSendKeyRef.current !== null && !userDraggingRef.current) {
        const maxScroll = Math.max(0, scrollHeight - clientHeight);
        const clampedTop = Math.max(0, Math.min(scrollTop, maxScroll));
        pinRef.current = {
          ...pinRef.current,
          pinned: true,
          lastTop: clampedTop,
          lastClientHeight: clientHeight,
        };
        setShowJumpToEnd(false);
        const pendingKey = pendingSendKeyRef.current;
        const sentRowMeasured =
          pendingKey === '__initial_open__' || cellLayoutsRef.current.has(pendingKey);
        const targetFloor = capTopRef.current ?? maxScroll;
        if (sentRowMeasured && (maxScroll <= 1 || clampedTop >= targetFloor - 24)) {
          pendingSendKeyRef.current = null;
        }
        return;
      }
      const decision = decideTranscriptPin(pinRef.current, {
        scrollTop,
        scrollHeight,
        clientHeight,
        now,
      });
      const capped = decideCappedTurnScroll({
        pinDecision: decision,
        scrollTop,
        scrollHeight,
        clientHeight,
        capTop: capTopRef.current,
        now,
        programmaticUntil: pinRef.current.programmaticUntil ?? 0,
        downGestureUntil: downGestureUntilRef.current,
      });
      if (capped.releaseAnchor) releaseMobileTurnAnchor();
      pinRef.current = { ...decision.next, pinned: capped.pinned };
      setShowJumpToEnd(capped.showJump);

      const maxScroll = Math.max(0, scrollHeight - clientHeight);
      const dist = maxScroll - Math.max(0, Math.min(scrollTop, maxScroll));
      if (capped.pinned && capTopRef.current === null && dist <= NEAR_BOTTOM_PX && activeChatIdRef.current) {
        const newest = newestPersistedRow(rowsRef.current);
        if (newest) {
          advanceReadCursor(
            activeChatIdRef.current,
            cursorFromMobileRow({ id: newest.messageId, timestamp: newest.timestamp })
          );
          setUnreadCount(0);
        }
      }
    },
    [advanceReadCursor, newestPersistedRow, releaseMobileTurnAnchor, syncTopFade]
  );

  const onViewableItemsChangedRef = useRef(
    ({
      viewableItems,
    }: {
      viewableItems: ReadonlyArray<{
        item: FrontierMessageItem;
        index?: number | null;
        isViewable?: boolean;
      }>;
    }) => {
      const targetId = activeChatIdRef.current;
      if (!targetId || AppState.currentState !== 'active' || !viewableItems.length) return;
      let highestIdx = -1;
      let highestRow: FrontierMessageItem | null = null;
      for (const tok of viewableItems) {
        if (!tok.isViewable || !tok.item || tok.item.streaming || isLocalMobileRowId(tok.item.messageId)) continue;
        const idx = typeof tok.index === 'number' ? tok.index : -1;
        if (idx >= highestIdx) {
          highestIdx = idx;
          highestRow = tok.item;
        }
      }
      if (!highestRow) return;
      const candidate = cursorFromMobileRow({ id: highestRow.messageId, timestamp: highestRow.timestamp });
      if (!candidate) return;
      const prev = activeReadCursorRef.current;
      const merged = mergeReadCursors(prev, candidate);
      if (merged && (!prev || prev.lastReadMessageId !== merged.lastReadMessageId || prev.lastReadAt !== merged.lastReadAt)) {
        activeReadCursorRef.current = merged;
        writeLocalMobileCursor(targetId, merged);
        pendingReadSyncRef.current = { chatId: targetId, cursor: merged };
        if (!readSyncTimerRef.current) {
          readSyncTimerRef.current = setTimeout(() => {
            const p = pendingReadSyncRef.current;
            readSyncTimerRef.current = null;
            if (!p) return;
            pendingReadSyncRef.current = null;
            void crossChats
              .markRead(p.chatId, {
                lastReadMessageId: p.cursor.lastReadMessageId || undefined,
                lastReadAt: p.cursor.lastReadAt,
              })
              .catch(() => {});
          }, 1200);
        }
        const plan = computeMobileUnreadResume(
          rowsRef.current.map((r) => ({ id: r.messageId, key: r.key, role: r.role, timestamp: r.timestamp })),
          merged
        );
        setUnreadCount(plan.unreadCount);
      }
    }
  );

  const scheduleFollowBottom = useCallback(() => {
    if (followRafRef.current !== null) return;
    followRafRef.current = requestAnimationFrame(() => {
      followRafRef.current = null;
      if (
        !shouldFollowContentGrowth(pinRef.current, {
          appActive: AppState.currentState === 'active',
          userDragging: userDraggingRef.current,
          loadingEarlier: loadingEarlierRef.current,
        })
      ) {
        return;
      }
      const maxOffset = computeFollowOffset(lastContentHeightRef.current, lastLayoutHeightRef.current);
      if (maxOffset === null) {
        if (pendingSendKeyRef.current !== null) {
          const pendingKey = pendingSendKeyRef.current;
          if (pendingKey === '__initial_open__' || cellLayoutsRef.current.has(pendingKey)) {
            pendingSendKeyRef.current = null;
          }
          setShowJumpToEnd(false);
        }
        return;
      }
      const pendingKey = pendingSendKeyRef.current;
      // When the user just sent a new message whose cell hasn't finished
      // laying out yet (e.g. off-screen below in a long virtualized list),
      // jump directly to the bottom instead of capping on an older turn.
      if (pendingKey && pendingKey !== '__initial_open__' && !cellLayoutsRef.current.has(pendingKey)) {
        capTopRef.current = null;
        capAnchorRef.current = null;
        pinRef.current = markProgrammaticScroll(pinRef.current, maxOffset, Date.now(), {
          pinned: true,
          clientHeight: lastLayoutHeightRef.current,
        });
        listRef.current?.scrollToOffset({ offset: maxOffset, animated: false });
        setShowJumpToEnd(false);
        return;
      }
      const anchor = readMobileTurnAnchor();
      const released = isTurnAnchorReleased(capReleaseRef.current, anchor);
      if (!released && capReleaseRef.current && anchor) {
        capReleaseRef.current = null;
      }
      if (
        !pendingKey &&
        capTopRef.current != null &&
        !released &&
        shouldHoldCappedTurnAnchor(capAnchorRef.current, anchor)
      ) {
        setShowJumpToEnd(maxOffset - Math.max(actualScrollTopRef.current, pinRef.current.lastTop) > NEAR_BOTTOM_PX);
        return;
      }
      const useAnchor = anchor && !released ? anchor : null;
      const t = followTarget(
        { scrollHeight: lastContentHeightRef.current, clientHeight: lastLayoutHeightRef.current },
        useAnchor
      );
      capTopRef.current = t.capped ? t.top : null;
      capAnchorRef.current =
        t.capped && anchor ? { key: anchor.key, index: anchor.index, isTemp: isTempTurnKey(anchor.key) } : null;
      if (
        shouldScrollToTarget({
          targetTop: t.top,
          actualScrollTop: actualScrollTopRef.current,
          trackedLastTop: pinRef.current.lastTop,
          pendingSend: pendingKey !== null,
        })
      ) {
        pinRef.current = markProgrammaticScroll(pinRef.current, t.top, Date.now(), {
          pinned: true,
          clientHeight: lastLayoutHeightRef.current,
        });
        listRef.current?.scrollToOffset({ offset: t.top, animated: false });
      }
      if (pendingKey !== null && Math.abs(actualScrollTopRef.current - t.top) <= 24) {
        pendingSendKeyRef.current = null;
      }
      setShowJumpToEnd(
        pendingSendKeyRef.current === null &&
          t.capped &&
          maxOffset - Math.max(actualScrollTopRef.current, t.top) > NEAR_BOTTOM_PX
      );
    });
  }, [readMobileTurnAnchor]);
  scheduleFollowBottomRef.current = scheduleFollowBottom;

  const onListLayout = useCallback(
    (ev: LayoutChangeEvent) => {
      const h = ev.nativeEvent.layout.height;
      if (h > 0 && Math.abs(h - lastLayoutHeightRef.current) > 0.5) {
        lastLayoutHeightRef.current = h;
        if (
          shouldFollowContentGrowth(pinRef.current, {
            appActive: AppState.currentState === 'active',
            userDragging: userDraggingRef.current,
            loadingEarlier: loadingEarlierRef.current,
          }) &&
          lastContentHeightRef.current > h + 1
        ) {
          scheduleFollowBottom();
        }
      }
    },
    [scheduleFollowBottom]
  );

  const onListScrollBeginDrag = useCallback((ev: NativeSyntheticEvent<NativeScrollEvent>) => {
    userDraggingRef.current = true;
    pendingSendKeyRef.current = null;
    if (sendScrollTimerRef.current) {
      clearTimeout(sendScrollTimerRef.current);
      sendScrollTimerRef.current = null;
    }
    dragStartTopRef.current = ev.nativeEvent.contentOffset?.y ?? pinRef.current.lastTop;
    if (followRafRef.current !== null) {
      cancelAnimationFrame(followRafRef.current);
      followRafRef.current = null;
    }
  }, []);

  const onListScrollEndDrag = useCallback(() => {
    userDraggingRef.current = false;
  }, []);

  const onListMomentumScrollEnd = useCallback(() => {
    userDraggingRef.current = false;
  }, []);

  const onContentGrowth = useCallback(
    (_w: number, h: number) => {
      lastContentHeightRef.current = h;
      if (
        shouldFollowContentGrowth(pinRef.current, {
          appActive: AppState.currentState === 'active',
          userDragging: userDraggingRef.current,
          loadingEarlier: loadingEarlierRef.current,
        })
      ) {
        scheduleFollowBottom();
      }
    },
    [scheduleFollowBottom]
  );

  const jumpToLatest = useCallback(() => {
    if (followRafRef.current !== null) {
      cancelAnimationFrame(followRafRef.current);
      followRafRef.current = null;
    }
    if (sendScrollTimerRef.current) {
      clearTimeout(sendScrollTimerRef.current);
      sendScrollTimerRef.current = null;
    }
    pendingSendKeyRef.current = null;
    userDraggingRef.current = false;
    releaseMobileTurnAnchor();
    const computed = computeFollowOffset(lastContentHeightRef.current, lastLayoutHeightRef.current);
    const targetTop = computed ?? Math.max(0, lastContentHeightRef.current - lastLayoutHeightRef.current);
    pinRef.current = markProgrammaticScroll(initialTranscriptPinState(true), targetTop, Date.now(), {
      pinned: true,
      clientHeight: lastLayoutHeightRef.current || undefined,
    });
    pendingUnreadScrollIdxRef.current = null;
    setShowJumpToEnd(false);
    setUnreadCount(0);
    setUnreadDividerKey(null);
    setUnreadBeforePage(false);
    // Instant measured offset scroll avoids variable-height scrollToEnd overshoot
    // and never races live onContentSizeChange chunks during streaming.
    if (computed !== null) {
      listRef.current?.scrollToOffset({ offset: computed, animated: false });
    } else {
      listRef.current?.scrollToEnd({ animated: false });
    }
    if (activeChatIdRef.current) {
      const newest = newestPersistedRow(rowsRef.current);
      if (newest) {
        advanceReadCursor(
          activeChatIdRef.current,
          cursorFromMobileRow({ id: newest.messageId, timestamp: newest.timestamp }),
          { immediate: true }
        );
      }
    }
  }, [advanceReadCursor, newestPersistedRow, releaseMobileTurnAnchor]);

  const onScrollToIndexFailed = useCallback(
    (info: { index: number; averageItemLength: number }) => {
      const offset = Math.max(0, info.averageItemLength * info.index - 48);
      pinRef.current = markProgrammaticScroll(pinRef.current, offset, Date.now(), {
        pinned: false,
        clientHeight: lastLayoutHeightRef.current || undefined,
      });
      listRef.current?.scrollToOffset({ offset, animated: false });
      setTimeout(() => {
        try {
          listRef.current?.scrollToIndex({ index: info.index, animated: false, viewPosition: 0.12 });
        } catch {
          // offset fallback already landed near the unread divider
        }
      }, 90);
    },
    []
  );

  // ── B9: Home 1-Tap Action Feed & Live Panels handlers ──────────────────────
  const visibleTaskBoard = useMemo(
    () => filterTaskBoardForUser(rawTaskBoard, fleetHidden),
    [rawTaskBoard, fleetHidden]
  );
  const taskBoardBadge = useMemo(
    () => taskBoardBadgeCount(visibleTaskBoard),
    [visibleTaskBoard]
  );

  const handleApproveConfirmation = useCallback(
    (item: TaskBoardConfirmationItem) => {
      if (actionFeedBusyId) return;
      if (!online) {
        showActionToast(tc('offlineError'));
        return;
      }
      const summary = item.summary || item.approvalPreview.whatChanges;
      Alert.alert(ti('approveTitle'), ti('approveBody', { summary }), [
        { text: tc('cancel'), style: 'cancel' },
        {
          text: ti('approve'),
          onPress: async () => {
            const auth = await confirmWithDevice(ti('deviceAuthPrompt'), tc('cancel'));
            if (auth === 'unavailable') {
              showActionToast(ti('deviceAuthUnavailable'));
              return;
            }
            if (auth !== 'ok') {
              showActionToast(ti('deviceAuthFailed'));
              return;
            }
            setActionFeedBusyId(item.id);
            try {
              const res = await taskBoard.confirmAction(item.id);
              if (res?.success) {
                void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
                showActionToast(th('actionFeedApproved'));
              } else {
                showActionToast(res?.error || th('actionFeedActionFailed'));
              }
            } catch {
              showActionToast(th('actionFeedActionFailed'));
            } finally {
              setActionFeedBusyId(null);
              void loadTaskBoard();
              void loadSidebarData();
              void refreshWidgets(api);
            }
          },
        },
      ]);
    },
    [actionFeedBusyId, api, loadSidebarData, loadTaskBoard, online, showActionToast, taskBoard, tc, th, ti]
  );

  const handleRejectConfirmation = useCallback(
    async (item: TaskBoardConfirmationItem) => {
      if (actionFeedBusyId) return;
      if (!online) {
        showActionToast(tc('offlineError'));
        return;
      }
      setActionFeedBusyId(item.id);
      try {
        const res = await taskBoard.cancelAction(item.id);
        if (res?.success) {
          void Haptics.selectionAsync().catch(() => {});
          showActionToast(item.stale ? th('actionFeedDismissed') : th('actionFeedDenied'));
        } else {
          showActionToast(res?.error || th('actionFeedActionFailed'));
        }
      } catch {
        showActionToast(th('actionFeedActionFailed'));
      } finally {
        setActionFeedBusyId(null);
        void loadTaskBoard();
        void loadSidebarData();
        void refreshWidgets(api);
      }
    },
    [actionFeedBusyId, api, loadSidebarData, loadTaskBoard, online, showActionToast, taskBoard, tc, th]
  );

  const handleOpenFindingChat = useCallback(
    async (item: TaskBoardFindingItem) => {
      if (actionFeedBusyId) return;
      if (!online) {
        showActionToast(tc('offlineError'));
        return;
      }
      setActionFeedBusyId(item.id);
      try {
        const res = await taskBoard.openFindingChat(item.id);
        if (res?.chatId) {
          setRawTaskBoard((prev) => {
            if (!prev) return prev;
            return {
              ...prev,
              waitingOnYou: prev.waitingOnYou.map((w) =>
                w.itemType === 'finding' && w.id === item.id ? { ...w, threadChatId: res.chatId } : w
              ),
            };
          });
          selectChat(res.chatId);
          void loadSidebarData();
          void loadTaskBoard();
        }
      } catch {
        showActionToast(th('actionFeedActionFailed'));
      } finally {
        setActionFeedBusyId(null);
      }
    },
    [actionFeedBusyId, loadSidebarData, loadTaskBoard, online, selectChat, showActionToast, taskBoard, tc, th]
  );

  const handleFindingAction = useCallback(
    async (findingId: string, action: TaskBoardFindingActionName, snoozeHours?: number) => {
      if (actionFeedBusyId) return;
      if (!online) {
        showActionToast(tc('offlineError'));
        return;
      }
      setActionFeedBusyId(findingId);
      try {
        await taskBoard.actOnFinding(findingId, { action, snoozeHours });
        void Haptics.selectionAsync().catch(() => {});
        showActionToast(
          action === 'done'
            ? th('actionFeedDoneSaved')
            : action === 'snooze'
              ? th('actionFeedSnoozed')
              : th('actionFeedDismissed')
        );
      } catch {
        showActionToast(th('actionFeedActionFailed'));
      } finally {
        setActionFeedBusyId(null);
        void loadTaskBoard();
        void refreshWidgets(api);
      }
    },
    [actionFeedBusyId, api, loadTaskBoard, online, showActionToast, taskBoard, tc, th]
  );

  const handleRefreshHomePanel = useCallback(
    async (panelId: string) => {
      if (homePanelBusyId) return;
      if (!online) {
        showActionToast(tc('offlineError'));
        return;
      }
      setHomePanelBusyId(panelId);
      try {
        const updated = await homePanels.refresh(panelId);
        setPinnedHomePanels((prev) => prev.map((p) => (p.id === panelId ? updated : p)));
        showActionToast(th('livePanelsRefreshed'));
      } catch {
        showActionToast(th('livePanelsRefreshFailed'));
      } finally {
        setHomePanelBusyId(null);
      }
    },
    [homePanelBusyId, homePanels, online, showActionToast, tc, th]
  );

  const [homeTaskBoardOverride, setHomeTaskBoardOverride] = useState<boolean | null>(null);
  const [homeLivePanelsOverride, setHomeLivePanelsOverride] = useState<boolean | null>(null);

  useEffect(() => {
    setHomeTaskBoardOverride(null);
    setHomeLivePanelsOverride(null);
  }, [userPrefs.homeTaskBoardVisible, userPrefs.homeLivePanelsVisible]);

  const showHomeTaskBoard = homeTaskBoardOverride ?? (userPrefs.homeTaskBoardVisible !== false);
  const showHomeLivePanels = homeLivePanelsOverride ?? (userPrefs.homeLivePanelsVisible !== false);

  const handleUnpinHomePanel = useCallback(
    async (panelId: string) => {
      if (homePanelBusyId) return;
      if (!online) {
        showActionToast(tc('offlineError'));
        return;
      }
      setHomePanelBusyId(panelId);
      try {
        await homePanels.unpin(panelId);
        setPinnedHomePanels((prev) => prev.filter((p) => p.id !== panelId));
        showActionToast(th('livePanelsUnpinned'));
      } catch {
        showActionToast(th('livePanelsUnpinFailed'));
      } finally {
        setHomePanelBusyId(null);
      }
    },
    [homePanelBusyId, homePanels, online, showActionToast, tc, th]
  );

  const handleHideHomeTaskBoard = useCallback(async () => {
    if (!online) {
      showActionToast(tc('offlineError'));
      return;
    }
    setHomeTaskBoardOverride(false);
    try {
      await preferences.update({ homeTaskBoardVisible: false });
      await refreshUserPrefs();
      showActionToast(th('actionFeedHidden'));
    } catch {
      setHomeTaskBoardOverride(null);
      showActionToast(th('actionFeedActionFailed'));
    }
  }, [online, preferences, refreshUserPrefs, showActionToast, tc, th]);

  const handleHideHomeLivePanels = useCallback(async () => {
    if (!online) {
      showActionToast(tc('offlineError'));
      return;
    }
    setHomeLivePanelsOverride(false);
    try {
      await preferences.update({ homeLivePanelsVisible: false });
      await refreshUserPrefs();
      showActionToast(th('livePanelsHidden'));
    } catch {
      setHomeLivePanelsOverride(null);
      showActionToast(th('livePanelsUnpinFailed'));
    }
  }, [online, preferences, refreshUserPrefs, showActionToast, tc, th]);

  const handleOpenHomePanel = useCallback(
    (panel: HomePanel) => {
      const target = resolveHomePanelOpenAction(panel);
      if (target.kind === 'inbox') {
        router.push('/inbox');
        return;
      }
      if (target.kind === 'chat') {
        selectChat(target.chatId);
        return;
      }
      if (target.kind === 'integrations') {
        const base = serverUrl.replace(/\/+$/, '');
        void openExternalLink(`${base}/account?tab=integrations`);
        return;
      }
      void send(target.prompt);
    },
    [router, selectChat, send, serverUrl]
  );

  // ── Derived display values ──────────────────────────────────────────────────
  const visibleProjects = useMemo(
    () => visibleProjectsFrom(ownedProjects, sharedProjects, fleetHidden),
    [ownedProjects, sharedProjects, fleetHidden]
  );

  const activeBreadcrumbs = useMemo(
    () => folderBreadcrumbs(activeChatId ? chatProjectId : activeFolderId, visibleProjects),
    [activeChatId, activeFolderId, chatProjectId, visibleProjects]
  );

  const rowsWithOutbox = useMemo(
    () => promoteDrainingToTail(rows, localOutbox, runMachine.liveKey ?? liveKeyRef.current),
    [localOutbox, rows, runMachine.liveKey]
  );
  rowsRef.current = rowsWithOutbox;

  const inHome =
    (!activeChatId && rowsWithOutbox.length === 0 && !loadingChat) ||
    (!!activeChatId && rowsWithOutbox.length === 0 && !loadingChat && templateStarters.length > 0);

  const heroGreeting = useMemo(() => {
    const period = greetingPeriodForHour(new Date().getHours());
    const base =
      period === 'morning'
        ? th('greetingMorning')
        : period === 'afternoon'
          ? th('greetingAfternoon')
          : th('greetingEvening');
    const name = userPrefs.displayName?.trim() || user?.firstName?.trim();
    return name ? th('greetingWithName', { greeting: base, name }) : base;
  }, [th, user?.firstName, userPrefs.displayName]);

  const heroDate = useMemo(() => formatHeroDate(new Date(), locale), [locale]);

  const latestAssistantReply = useMemo(() => {
    for (let i = rowsWithOutbox.length - 1; i >= 0; i--) {
      if (rowsWithOutbox[i].role === 'assistant') {
        return { key: rowsWithOutbox[i].key, text: rowsWithOutbox[i].text, streaming: !!rowsWithOutbox[i].streaming };
      }
    }
    return null;
  }, [rowsWithOutbox]);

  const latestAssistantKey = latestAssistantReply?.key ?? null;
  const isStreaming = isRunBusy(runMachine.phase) || sending || !!liveKeyRef.current;

  const hasLiveText = useMemo(() => {
    if (!isStreaming) return false;
    const liveRow = rows.find((r) => r.streaming);
    return Boolean(liveRow && liveRow.text.trim().length > 0);
  }, [isStreaming, rows]);

  // Poll queued user messages while a run is live using monotonic seq reconciliation (Bug #5).
  useEffect(() => {
    if (!activeChatId || !isStreaming) return;
    let alive = true;
    const poll = () => {
      if (!alive || AppState.currentState !== 'active') return;
      void pollQueueSnapshot(activeChatId);
    };
    poll();
    const timer = setInterval(poll, 3500);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [activeChatId, isStreaming, pollQueueSnapshot]);

  const displayQueuedItems = useMemo(
    () => buildDisplayQueue(localOutbox, unmatchedServerPending),
    [localOutbox, unmatchedServerPending]
  );

  const voiceScope = useMemo(
    () => ({
      chatId: activeChatId,
      ghost: activeChatId ? chatGhostMode : newChatGhost,
    }),
    [activeChatId, chatGhostMode, newChatGhost]
  );

  const handleVoiceDictation = useCallback((spoken: string) => {
    setDraft((prev) => appendTranscript(prev, spoken).slice(0, 8000));
  }, []);

  const handleHandsFreeSend = useCallback(
    (spoken: string) => {
      void send(spoken);
    },
    [send]
  );

  const settledLatestAssistantReply = useMemo(
    () =>
      latestAssistantReply && !latestAssistantReply.streaming
        ? { key: latestAssistantReply.key, text: latestAssistantReply.text }
        : null,
    [latestAssistantReply]
  );

  const voiceCtl = useVoice({
    voice,
    scope: voiceScope,
    isStreaming,
    latestAssistantReply: settledLatestAssistantReply,
    onDictation: handleVoiceDictation,
    onHandsFreeSend: handleHandsFreeSend,
  });
  stopVoiceRef.current = voiceCtl.stopAllVoice;

  const mobileBrowser = useMobileBrowserController({
    api,
    signedIn: Boolean(user),
    activeChatId,
    initialBrowserMode,
  });
  const mobileBrowserClientIdRef = useRef<string | undefined>(undefined);
  mobileBrowserClientIdRef.current = mobileBrowser.state.connected ? mobileBrowser.clientId : undefined;
  const mobileBrowserObservationRef = useRef<(d: Record<string, unknown> | undefined) => void>(() => {});
  // Ticket f5af66c9 — the run that was driving the in-app browser ended: park
  // its stale Take over banner (the run's hosted tab is closed by then).
  // Raised ONLY on a server-run end signal for the stream that carried a
  // browser observation (complete / stream error / recovery abandoned on the
  // same chat) — never on a chat-local streaming teardown such as switching
  // chats, which leaves the server run alive on the other chat.
  const mobileBrowserRunEndedRef = useRef<(runId?: string | null) => void>(() => {});
  // Ticket f5af66c9 — the observation marker is keyed to (chatId, stream
  // generation): a park only fires when the ENDING stream itself recorded the
  // observation. Switching chats / a pre-send rollback tears the local stream
  // down while the server run lives on, and a handed-off run's marker must not
  // be consumed by a later unrelated completion on another chat.
  const mobileBrowserObservedRunRef = useRef<MobileBrowserObservationMarker | null>(null);
  mobileBrowserRunEndedRef.current = mobileBrowser.onChatRunEnded;
  parkMobileBrowserRunRef.current = (ended) => {
    const marker = mobileBrowserObservedRunRef.current;
    if (!marker) return;
    if (!shouldParkObservedBrowserRun(marker, ended)) return;
    mobileBrowserObservedRunRef.current = null;
    mobileBrowserRunEndedRef.current(marker.runId);
  };
  mobileBrowserObservationRef.current = (data) => {
    if (data && typeof data === 'object' && typeof data.runId === 'string') {
      mobileBrowserObservedRunRef.current = {
        runId: data.runId,
        chatId: activeChatIdRef.current,
        gen: runGenRef.current,
      };
    }
    mobileBrowser.onChatBrowserObservation(data);
  };

  const handleDigDeeper = useCallback(
    (escalationOf: string) => {
      void send(t('digDeeper'), { escalationOf });
    },
    [send, t]
  );

  const handleFollowUp = useCallback(
    (prompt: string) => {
      void send(prompt);
    },
    [send]
  );

  const rowsWithCanvases = useMemo(() => {
    if (!chatCanvases.length || !rowsWithOutbox.length) return rowsWithOutbox;
    const map = attachCanvasesToMessages(
      rowsWithOutbox.map((r) => ({
        id: r.messageId,
        key: r.key,
        role: r.role,
        timestamp: r.timestamp,
        text: r.text,
      })),
      chatCanvases
    );
    if (map.size === 0) {
      // Fallback: if canvases exist on the chat without matching message timestamps
      // (e.g. created live on a streaming message), attach to the latest assistant row.
      const lastAssistantIdx = rowsWithOutbox.reduce((acc, r, idx) => (r.role === 'assistant' ? idx : acc), -1);
      if (lastAssistantIdx === -1) return rowsWithOutbox;
      return rowsWithOutbox.map((r, idx) => (idx === lastAssistantIdx ? { ...r, canvases: chatCanvases } : r));
    }
    return rowsWithOutbox.map((r) => {
      const attached = map.get(r.messageId ?? r.key);
      return attached?.length ? { ...r, canvases: attached } : r;
    });
  }, [chatCanvases, rowsWithOutbox]);

  const voiceSpeakingKey = voiceCtl.speakingKey;
  const voiceToggleSpeak = voiceCtl.toggleSpeak;

  const openMessageMoreActions = useCallback(
    (item: FrontierMessageItem) => {
      const options: ActionSheetConfig['options'] = [];
      if (item.text) {
        const speakingThis = voiceSpeakingKey === item.key;
        options.push({
          label: speakingThis ? t('stopReading') : t('readAloud'),
          onPress: () => voiceToggleSpeak(item.key, item.text),
        });
        options.push({
          label: t('share'),
          onPress: () => {
            void Share.share({ message: item.text }).catch(() => {});
          },
        });
      }
      if (!isStreaming && item.messageId) {
        options.push({
          label: t('branchChat'),
          onPress: () => void handleBranch(item),
        });
      }
      if (item.messageId) {
        options.push({
          label: t('reportTitle'),
          onPress: () => reportMessage(item),
        });
      }
      if (options.length > 0) {
        setActionSheet({ title: t('moreActions'), options });
      }
    },
    [handleBranch, isStreaming, reportMessage, t, voiceSpeakingKey, voiceToggleSpeak]
  );

  const onRegenerateRow = useCallback(
    (row: FrontierMessageItem) => {
      void handleRegenerate(row);
    },
    [handleRegenerate]
  );

  const onEditUserRow = useCallback(
    (row: FrontierMessageItem, nextText: string) => {
      void handleEditUserMessage(row, nextText);
    },
    [handleEditUserMessage]
  );

  const onBranchRow = useCallback(
    (row: FrontierMessageItem) => {
      void handleBranch(row);
    },
    [handleBranch]
  );

  const openSidebarGestureRef = useRef<() => void>(() => {});
  openSidebarGestureRef.current = () => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    setSidebarOpen(true);
    void loadSidebarData();
  };
  const leftEdgePanResponder = useRef(
    PanResponder.create({
      onMoveShouldSetPanResponder: (_evt, g) => g.dx > 14 && Math.abs(g.dx) > Math.abs(g.dy) * 1.4,
      onPanResponderRelease: (_evt, g) => {
        if (g.dx > 28 || g.vx > 0.35) {
          openSidebarGestureRef.current();
        }
      },
    })
  ).current;

  const renderTranscriptCell = useCallback(
    ({
      item,
      index,
      onLayout,
      children,
      style,
    }: Readonly<{
      item: FrontierMessageItem;
      index: number;
      onLayout?: (e: LayoutChangeEvent) => void;
      children: React.ReactNode;
      style?: StyleProp<ViewStyle>;
    }>) => (
      <View
        style={style}
        onLayout={(e) => {
          onLayout?.(e);
          if (item?.key) {
            const { y, height } = e.nativeEvent.layout;
            if (isValidCellTop(index, y)) {
              cellLayoutsRef.current.set(item.key, { top: y, height });
              if (
                followsContentGrowth(pinRef.current) &&
                !userDraggingRef.current &&
                (item.key === pendingSendKeyRef.current ||
                  (pendingSendKeyRef.current === '__initial_open__' && index === rowsRef.current.length - 1))
              ) {
                scheduleFollowBottomRef.current();
              }
            }
          }
        }}
      >
        {children}
      </View>
    ),
    []
  );

  const renderMessageRow = useCallback(
    ({ item }: { item: FrontierMessageItem }) => (
      <FrontierMessageRow
        item={item}
        chatId={activeChatId}
        serverUrl={serverUrl}
        isLatestAssistant={item.key === latestAssistantKey}
        disabledActions={isStreaming}
        onReport={reportMessage}
        onMoreActions={openMessageMoreActions}
        onRegenerate={item.key === latestAssistantKey && !isStreaming ? onRegenerateRow : undefined}
        onEditUserMessage={!isStreaming ? onEditUserRow : undefined}
        onBranch={!isStreaming ? onBranchRow : undefined}
        onFeedback={handleFeedback}
        onVaultMessage={handleVaultMessage}
        onOpenLightbox={setLightboxImage}
        onOpenCanvas={setActiveCanvas}
        onOpenCanvasById={handleOpenCanvasById}
        onOpenChat={selectChat}
        onOpenNote={handleOpenNote}
        onStatCardAction={handleStatCardAction}
        isSpeaking={voiceCtl.speakingKey === item.key}
        isLoadingSpeech={voiceCtl.loadingSpeechKey === item.key}
        onToggleSpeak={
          item.role === 'assistant' && !item.streaming && item.text ? voiceToggleSpeak : undefined
        }
        onDigDeeper={handleDigDeeper}
        onFollowUp={handleFollowUp}
        showUnreadDivider={!!unreadDividerKey && item.key === unreadDividerKey}
        unreadEarlierAbove={unreadBeforePage}
        isAdmin={String(user?.role ?? '').toUpperCase() === 'ADMIN'}
      />
    ),
    [
      activeChatId,
      handleDigDeeper,
      handleFeedback,
      handleFollowUp,
      handleOpenCanvasById,
      handleOpenNote,
      handleStatCardAction,
      handleVaultMessage,
      isStreaming,
      latestAssistantKey,
      onBranchRow,
      onEditUserRow,
      onRegenerateRow,
      openMessageMoreActions,
      reportMessage,
      selectChat,
      serverUrl,
      unreadBeforePage,
      unreadDividerKey,
      user?.role,
      voiceCtl.loadingSpeechKey,
      voiceCtl.speakingKey,
      voiceToggleSpeak,
    ]
  );

  const listHeaderElement = useMemo(
    () =>
      hasMoreMessages ? (
        <View style={styles.earlierWrap}>
          <Pressable
            onPress={() => void loadEarlierMessages()}
            disabled={loadingEarlier}
            style={({ pressed }) => [
              styles.earlierBtn,
              {
                borderColor: colors.border,
                backgroundColor: pressed ? colors.hover : colors.raised,
              },
            ]}
            accessibilityRole="button"
            accessibilityLabel={t('loadEarlier')}
          >
            {loadingEarlier ? (
              <DigbySpinner size={16} />
            ) : (
              <Text style={[styles.earlierText, { color: colors.textMuted }]}>
                {t('loadEarlier')}
              </Text>
            )}
          </Pressable>
        </View>
      ) : undefined,
    [colors.border, colors.hover, colors.raised, colors.textMuted, hasMoreMessages, loadEarlierMessages, loadingEarlier, t]
  );

  const listFooterElement = useMemo(
    () => (
      <View>
        <LiveProgressCard
          liveProgress={liveProgress}
          isStreaming={isStreaming}
          hasLiveText={hasLiveText}
          stopping={stopping}
          backgroundTask={backgroundTask}
          awaitingAnswer={awaitingAnswer}
          runStartedAt={runStartedAt}
          liveSteps={liveSteps}
        />

        {displayQueuedItems.map((q, idx) => {
          const serverImages = q.attachments.filter(
            (a) => a.fileId && (a.mimeType?.startsWith('image/') || a.type === 'image')
          );
          const showLocalThumbs = q.localImages.length > 0;
          const showServerThumbs = !showLocalThumbs && serverImages.length > 0;
          const nonImageFiles = q.attachments.filter(
            (a) => !(a.mimeType?.startsWith('image/') || a.type === 'image')
          );
          const renderedMediaCount =
            (showLocalThumbs ? q.localImages.length : showServerThumbs ? serverImages.length : 0) +
            nonImageFiles.length;
          const showAttachCountBadge = q.attachmentCount > 0 && renderedMediaCount === 0;
          const posLabel =
            displayQueuedItems.length > 1 && q.position
              ? t('queuedCaptionPos', { pos: String(q.position) })
              : displayQueuedItems.length > 1
                ? t('queuedCaptionPos', { pos: String(idx + 1) })
                : t('queuedCaption');

          return (
            <View key={q.key} style={styles.queuedRowWrap}>
              <View
                style={[
                  styles.queuedBubble,
                  { backgroundColor: colors.bubble },
                  q.phase === 'failed' && { borderWidth: 1, borderColor: colors.danger },
                ]}
              >
                {showLocalThumbs ? (
                  <View style={styles.queuedImagesRow}>
                    {q.localImages.map((img, i) => (
                      <Pressable
                        key={`${q.key}-img-${i}`}
                        onPress={() => setLightboxImage({ uri: img.uri, authed: false })}
                      >
                        <Image
                          source={{ uri: img.uri }}
                          style={[styles.queuedThumb, { borderColor: colors.border }]}
                          resizeMode="cover"
                        />
                      </Pressable>
                    ))}
                  </View>
                ) : null}
                {showServerThumbs ? (
                  <View style={styles.queuedImagesRow}>
                    {serverImages.map((att, i) => (
                      <AuthedChatImage
                        key={`${q.key}-simg-${att.fileId}-${i}`}
                        uri={`/api/digby/files/${encodeURIComponent(att.fileId!)}/inline`}
                        downloadPath={`/api/digby/files/${encodeURIComponent(att.fileId!)}/download`}
                        filename={att.filename}
                        mimeType={att.mimeType}
                        caption={att.filename}
                        authed
                        compact
                        compactSize={64}
                        cacheKey={att.fileId}
                        onOpenLightbox={setLightboxImage}
                      />
                    ))}
                  </View>
                ) : null}
                {nonImageFiles.length > 0 ? (
                  <Text
                    style={[styles.queuedCaptionText, { color: colors.textMuted }]}
                    numberOfLines={1}
                  >
                    {nonImageFiles.map((a) => a.filename).join(', ')}
                  </Text>
                ) : null}
                {showAttachCountBadge ? (
                  <View style={styles.queuedAttachBadge}>
                    <Paperclip size={12} color={colors.textMuted} strokeWidth={1.85} />
                    <Text style={[styles.queuedCaptionText, { color: colors.textMuted }]}>
                      {t('queuedAttachments', { count: q.attachmentCount })}
                    </Text>
                  </View>
                ) : null}
                {q.text ? (
                  <Text style={[styles.queuedBubbleText, { color: colors.text }]}>
                    {q.text}
                  </Text>
                ) : null}
              </View>
              <View style={styles.queuedMetaRow}>
                {q.phase === 'failed' ? (
                  <>
                    <AlertCircle size={13} color={colors.danger} strokeWidth={2} />
                    <Text
                      style={[styles.queuedCaptionText, { color: colors.danger }]}
                      numberOfLines={1}
                    >
                      {q.errorMessage || t('queuedFailed')}
                    </Text>
                    {q.localId ? (
                      <Pressable
                        onPress={() => handleRetryOutboxItem(q.localId!)}
                        style={({ pressed }) => [styles.queuedActionBtn, pressed && { opacity: 0.6 }]}
                        accessibilityRole="button"
                        accessibilityLabel={t('queuedRetry')}
                        hitSlop={8}
                      >
                        <RotateCcw size={13} color={colors.textMuted} strokeWidth={2} />
                        <Text style={[styles.queuedActionText, { color: colors.textMuted }]}>
                          {t('queuedRetry')}
                        </Text>
                      </Pressable>
                    ) : null}
                  </>
                ) : (
                  <>
                    <DigbySpinner size={13} />
                    <Text style={[styles.queuedCaptionText, { color: colors.textFaint }]}>
                      {q.phase === 'uploading'
                        ? t('queuedUploading')
                        : q.phase === 'queued_local'
                          ? t('queuedSending')
                          : posLabel}
                    </Text>
                    {q.phase === 'queued_server' && q.serverPendingId ? (
                      <Pressable
                        onPress={() => void handlePromoteQueueItem(q.serverPendingId!)}
                        style={({ pressed }) => [styles.queuedActionBtn, pressed && { opacity: 0.6 }]}
                        accessibilityRole="button"
                        accessibilityLabel={t('queueRunNow')}
                        hitSlop={8}
                      >
                        <CornerUpRight size={13} color={colors.textMuted} strokeWidth={2} />
                        <Text style={[styles.queuedActionText, { color: colors.textMuted }]}>
                          {t('queueRunNow')}
                        </Text>
                      </Pressable>
                    ) : null}
                  </>
                )}
                <Pressable
                  onPress={() => void handleCancelQueueItem(q.serverPendingId ?? q.localId ?? q.key)}
                  style={({ pressed }) => [styles.queuedActionBtn, pressed && { opacity: 0.6 }]}
                  accessibilityRole="button"
                  accessibilityLabel={t('queueCancel')}
                  hitSlop={8}
                >
                  <X size={13} color={colors.textFaint} strokeWidth={2} />
                </Pressable>
              </View>
            </View>
          );
        })}

        {pendingAskUser && activeChatId ? (
          <AskUserCard
            question={pendingAskUser}
            chatId={activeChatId}
            onResolved={() => {
              setPendingAskUserSafe(null, { fromSse: true });
              setAwaitingAnswer(false);
            }}
          />
        ) : null}

        {liveApproval ? (
          <LiveApprovalCard
            approval={liveApproval}
            onResolved={() => {
              setLiveApprovalSafe(null, { fromSse: true });
              setAwaitingAnswer(false);
            }}
          />
        ) : null}

        {browserCards.savedLogin ? (
          <BrowserSavedLoginCard
            prompt={browserCards.savedLogin}
            onResolved={() => setBrowserCards((prev) => ({ ...prev, savedLogin: null }))}
          />
        ) : null}

        {browserCards.credential ? (
          <BrowserCredentialCard
            prompt={browserCards.credential}
            ghostMode={chatGhostMode}
            onResolved={() => setBrowserCards((prev) => ({ ...prev, credential: null }))}
          />
        ) : null}

        {chatInboxEntries.map((entry) =>
          entry.kind === 'confirmation' ? (
            <InChatConfirmationCard
              key={`conf-${entry.id}`}
              entry={entry}
              onResolved={() => {
                setChatInboxEntries((prev) => prev.filter((e) => e.id !== entry.id));
                void refreshChatRichData(activeChatId);
                void loadSidebarData();
              }}
            />
          ) : (
            <InChatOwnerQuestionCard
              key={`oq-${entry.id}`}
              entry={entry}
              onResolved={() => {
                setChatInboxEntries((prev) => prev.filter((e) => e.id !== entry.id));
                void refreshChatRichData(activeChatId);
                void loadSidebarData();
              }}
            />
          )
        )}
      </View>
    ),
    [
      activeChatId,
      awaitingAnswer,
      backgroundTask,
      browserCards.credential,
      browserCards.savedLogin,
      chatGhostMode,
      chatInboxEntries,
      colors.border,
      colors.bubble,
      colors.danger,
      colors.text,
      colors.textFaint,
      colors.textMuted,
      displayQueuedItems,
      handleCancelQueueItem,
      handlePromoteQueueItem,
      handleRetryOutboxItem,
      hasLiveText,
      isStreaming,
      liveApproval,
      liveProgress,
      liveSteps,
      loadSidebarData,
      pendingAskUser,
      refreshChatRichData,
      runStartedAt,
      setLiveApprovalSafe,
      setPendingAskUserSafe,
      stopping,
      t,
    ]
  );

  const maintainVisiblePos = useMemo(
    () =>
      shouldEnableMaintainVisibleContentPosition({ hasMoreMessages, loadingEarlier })
        ? { minIndexForVisible: 0 }
        : undefined,
    [hasMoreMessages, loadingEarlier]
  );

  const handleExpandFolder = useCallback(
    (folderId: string) => {
      void expandFolder(folderId);
    },
    [expandFolder]
  );

  return (
    <View style={[styles.screen, { backgroundColor: colors.bg }]}>
      {/* Quiet 56px Digby Frontier top chrome (FloatingChrome twin) */}
      <View
        style={[
          styles.header,
          { paddingTop: insets.top, height: 56 + insets.top, backgroundColor: colors.bg },
        ]}
      >
        <View style={styles.headerLeft}>
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              setSidebarOpen(true);
              void loadSidebarData();
            }}
            style={({ pressed }) => [styles.headerBtn, pressed && { backgroundColor: colors.hover }]}
            accessibilityRole="button"
            accessibilityLabel={ts('openSidebar')}
            hitSlop={6}
          >
            <PanelLeft size={19} color={colors.textMuted} strokeWidth={1.75} />
            {inboxWaiting > 0 ? <View style={[styles.headerDot, { backgroundColor: colors.warning }]} /> : null}
          </Pressable>

          <Pressable
            onPress={() => startNewChat(null)}
            style={({ pressed }) => [styles.headerBtn, pressed && { backgroundColor: colors.hover }]}
            accessibilityRole="button"
            accessibilityLabel={ts('newChat')}
            hitSlop={6}
          >
            <SquarePen size={18} color={colors.textMuted} strokeWidth={1.75} />
          </Pressable>

          {activeChatId && chatTitle ? (
            <View style={styles.titleCluster}>
              <Text style={[styles.headerTitle, { color: colors.text }]} numberOfLines={1}>
                {chatTitle}
              </Text>
              {chatGhostMode ? (
                <View style={[styles.headerPillBadge, { borderColor: colors.border, backgroundColor: colors.raised }]}>
                  <Ghost size={12} color={colors.textFaint} strokeWidth={1.75} />
                  <Text style={[styles.headerPillBadgeText, { color: colors.textFaint }]}>{t('ghostBadge')}</Text>
                </View>
              ) : null}
              {chatSystemPrompt.trim().length > 0 ? (
                <View style={[styles.headerPillBadge, { borderColor: colors.border, backgroundColor: colors.raised }]}>
                  <ScrollText size={12} color={colors.textFaint} strokeWidth={1.75} />
                  <Text style={[styles.headerPillBadgeText, { color: colors.textFaint }]}>{t('standingRules')}</Text>
                </View>
              ) : null}
            </View>
          ) : null}
        </View>

        <View style={styles.headerRight}>
          {mobileBrowser.state.agentStatus !== 'idle' || mobileBrowser.state.detent !== 'closed' ? (
            <Pressable
              onPress={() => {
                void Haptics.selectionAsync().catch(() => {});
                mobileBrowser.toggleBrowser();
              }}
              style={({ pressed }) => [
                styles.headerBtn,
                (pressed || mobileBrowser.state.detent !== 'closed') && { backgroundColor: colors.hover },
              ]}
              accessibilityRole="button"
              accessibilityLabel={mobileBrowser.state.agentStatus === 'takeover' ? 'Browser takeover' : 'In-App Browser'}
              hitSlop={6}
            >
              <Globe
                size={18.5}
                color={
                  mobileBrowser.state.agentStatus === 'takeover'
                    ? colors.warning
                    : mobileBrowser.state.detent !== 'closed'
                      ? colors.text
                      : colors.textMuted
                }
                strokeWidth={1.75}
              />
              {mobileBrowser.state.agentStatus !== 'idle' ? (
                <View
                  style={[
                    styles.headerDot,
                    {
                      backgroundColor:
                        mobileBrowser.state.agentStatus === 'takeover' ? colors.warning : colors.success,
                    },
                  ]}
                />
              ) : null}
            </Pressable>
          ) : null}

          {activeChatId ? (
            <Pressable
              onPress={() => setChatSettingsOpen(true)}
              style={({ pressed }) => [styles.headerBtn, pressed && { backgroundColor: colors.hover }]}
              accessibilityRole="button"
              accessibilityLabel={t('options')}
              hitSlop={6}
            >
              <PanelRight size={19} color={colors.textMuted} strokeWidth={1.75} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <OfflineBanner visible={!online} />

      <KeyboardAvoidingView
        style={[styles.flex, mobileBrowser.isSplitLayout && { flexDirection: 'row' }]}
        behavior="padding"
        keyboardVerticalOffset={0}
      >
        <View style={styles.flex}>
        {!sidebarOpen ? (
          <View
            {...leftEdgePanResponder.panHandlers}
            pointerEvents="box-only"
            style={{ position: 'absolute', left: 0, top: 0, bottom: 90, width: 20, zIndex: 5 }}
          />
        ) : null}
        {chatError && rowsWithOutbox.length === 0 ? (
          <View style={styles.center}>
            <Text style={[styles.errorTitle, { color: colors.text }]}>{tc('errorTitle')}</Text>
            <Text style={[styles.errorBody, { color: colors.textMuted }]}>{chatError}</Text>
            <Pressable onPress={() => void syncTranscript()} style={[styles.retryBtn, { backgroundColor: colors.send }]}>
              <Text style={[styles.retryText, { color: colors.sendInk }]}>{tc('retry')}</Text>
            </Pressable>
          </View>
        ) : loadingChat ? (
          <View style={styles.center}>
            <DigbySpinner size={48} label={tc('loading')} />
          </View>
        ) : inHome ? (
          <FrontierHomeFeed
            greetingTitle={activeChatId && chatTitle ? chatTitle : heroGreeting}
            heroDate={heroDate}
            isTemplateChat={!!activeChatId && templateStarters.length > 0}
            templateStarters={templateStarters}
            suggestedQuestions={suggestedQuestions}
            weather={homeWeather}
            calendarConnected={calendarConnected}
            calendarLoading={calendarLoading}
            calendarEvents={calendarEvents}
            calendarError={calendarError}
            calendarApple={calendarApple}
            calendarTick={calendarTick}
            refreshing={homeRefreshing}
            onRefreshAll={() => void refreshHomeAll()}
            onRetryCalendar={() => void loadCalendar()}
            onConnectCalendar={() => {
              const base = serverUrl.replace(/\/+$/, '');
              void openExternalLink(`${base}/account?tab=integrations`);
            }}
            onPrefillPrompt={(prompt) => setDraft(prompt)}
            onSendPrompt={(prompt) => void send(prompt)}
            onOpenTemplates={() => setTemplatesOpen(true)}
            taskBoard={visibleTaskBoard}
            actionBusyId={actionFeedBusyId}
            actionToast={actionFeedToast}
            onApproveConfirmation={handleApproveConfirmation}
            onRejectConfirmation={(item) => void handleRejectConfirmation(item)}
            onFindingAction={(findingId, action, snoozeHours) =>
              void handleFindingAction(findingId, action, snoozeHours)
            }
            onOpenChat={(chatId) => selectChat(chatId)}
            onOpenFindingChat={(item) => void handleOpenFindingChat(item)}
            onOpenTaskBoard={() => router.push('/tasks')}
            onReviewInbox={(chatId) => router.push(chatId ? `/inbox?chat=${encodeURIComponent(chatId)}` : '/inbox')}
            onOpenAgentFindings={(agentId) => router.push(`/agent/${encodeURIComponent(agentId)}?tab=findings`)}
            homePanels={pinnedHomePanels}
            homePanelBusyId={homePanelBusyId}
            onRefreshHomePanel={(panelId) => void handleRefreshHomePanel(panelId)}
            onUnpinHomePanel={(panelId) => void handleUnpinHomePanel(panelId)}
            onOpenHomePanel={handleOpenHomePanel}
            showTaskBoard={showHomeTaskBoard}
            showLivePanels={showHomeLivePanels}
            onHideTaskBoard={() => void handleHideHomeTaskBoard()}
            onHideLivePanels={() => void handleHideHomeLivePanels()}
          />
        ) : (
          <View style={[styles.flex, { backgroundColor: colors.bg }]}>
            {(() => {
              const findingCtx = extractFindingContextFromMessages(rowsWithCanvases);
              if (!findingCtx) return null;
              const assistantCount = rowsWithCanvases.reduce(
                (n, r) => (r.role === 'assistant' ? n + 1 : n),
                0
              );
              return (
                <FindingContextBar
                  meta={findingCtx}
                  refreshKey={`${findingRefreshTick}:${assistantCount}`}
                />
              );
            })()}
            <View style={styles.transcriptWrap}>
              <FlatList
                ref={listRef}
                style={{ backgroundColor: colors.bg }}
                data={rowsWithCanvases}
                keyExtractor={keyExtractorRow}
                onLayout={onListLayout}
                onContentSizeChange={onContentGrowth}
                onScroll={onListScroll}
                onScrollBeginDrag={onListScrollBeginDrag}
                onScrollEndDrag={onListScrollEndDrag}
                onMomentumScrollEnd={onListMomentumScrollEnd}
                onScrollToIndexFailed={onScrollToIndexFailed}
                onViewableItemsChanged={onViewableItemsChangedRef.current}
                viewabilityConfig={viewabilityConfigRef.current}
                maintainVisibleContentPosition={maintainVisiblePos}
                scrollEventThrottle={16}
                initialNumToRender={20}
                maxToRenderPerBatch={10}
                windowSize={15}
                updateCellsBatchingPeriod={50}
                removeClippedSubviews={false}
                keyboardDismissMode="interactive"
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={styles.listContent}
                CellRendererComponent={renderTranscriptCell}
                ListHeaderComponent={listHeaderElement}
                renderItem={renderMessageRow}
                ListFooterComponent={listFooterElement}
              />
              {/* Subtle scroll-gated top fade scrim (14px < 16px paddingTop and TURN_ANCHOR_GAP_PX) */}
              <View
                pointerEvents="none"
                style={[styles.transcriptTopFade, { opacity: scrolledFromTop ? 1 : 0 }]}
              >
                <Svg width="100%" height={14}>
                  <Defs>
                    <LinearGradient id="transcriptTopFadeGrad" x1="0" y1="0" x2="0" y2="1">
                      <Stop offset="0" stopColor={colors.bg} stopOpacity={1} />
                      <Stop offset="1" stopColor={colors.bg} stopOpacity={0} />
                    </LinearGradient>
                  </Defs>
                  <Rect x="0" y="0" width="100%" height={14} fill="url(#transcriptTopFadeGrad)" />
                </Svg>
              </View>
            </View>

            {showJumpToEnd ? (
              <Pressable
                style={[styles.jumpPill, { backgroundColor: colors.raised, borderColor: colors.border }]}
                onPress={jumpToLatest}
                accessibilityRole="button"
                accessibilityLabel={t('jumpToLatest')}
                hitSlop={10}
              >
                <ArrowDown size={14} color={colors.text} strokeWidth={2.25} />
                <Text style={[styles.jumpText, { color: colors.text }]}>
                  {unreadCount > 0
                    ? isStreaming
                      ? t('jumpToLatestNewLive', { count: unreadCount > 99 ? '99+' : String(unreadCount) })
                      : t('jumpToLatestNew', { count: unreadCount > 99 ? '99+' : String(unreadCount) })
                    : t('jumpToLatest')}
                </Text>
              </Pressable>
            ) : null}
          </View>
        )}

        <MobileBrowserMiniPill controller={mobileBrowser} />

        <FrontierComposer
          draft={draft}
          onChangeDraft={setDraft}
          placeholder={inHome ? t('askAnything') : t('composerPlaceholder')}
          pending={pending}
          onRemovePending={(idx) => setPending((prev) => prev.filter((_, j) => j !== idx))}
          onPickImage={() => void pickImage()}
          onSend={() => void send()}
          onInterrupt={isStreaming ? () => void send(undefined, { interrupt: true }) : undefined}
          onStop={isStreaming ? () => void handleStop() : undefined}
          isStreaming={isStreaming}
          submitPending={stagingFilesCount > 0}
          sending={sending}
          stopping={stopping}
          bottomInset={keyboardVisible ? 0 : insets.bottom}
          variant={inHome ? 'home' : 'chat'}
          folderBreadcrumbs={activeBreadcrumbs}
          onClearFolder={!activeChatId && activeFolderId ? () => setActiveFolderId(null) : undefined}
          savedPrompts={savedPrompts}
          ghostOn={activeChatId ? chatGhostMode : newChatGhost}
          onToggleGhost={!chatHasWorkspace ? handleToggleComposerGhost : undefined}
          isRecording={voiceCtl.isRecording}
          isTranscribing={voiceCtl.isTranscribing}
          recordingSeconds={voiceCtl.recordingSeconds}
          audioLevel={voiceCtl.audioLevel}
          onToggleMic={voiceCtl.toggleMic}
          onCancelMic={voiceCtl.cancelMic}
          handsFreeActive={voiceCtl.handsFreeActive}
          handsFreePhase={voiceCtl.handsFreePhase}
          onToggleHandsFree={voiceCtl.toggleHandsFree}
          attachedNotes={attachedNotes}
          onOpenNote={handleOpenNote}
          onDetachNote={(nid) => void handleDetachNote(nid)}
        />
        </View>

      {mobileBrowser.isSplitLayout ? (
        <MobileAgenticBrowser
          api={api}
          workspace={workspace}
          controller={mobileBrowser}
          isRecordingVoice={voiceCtl.isRecording}
          isTranscribingVoice={voiceCtl.isTranscribing}
          onToggleVoiceMic={voiceCtl.toggleMic}
        />
      ) : null}
      </KeyboardAvoidingView>

      {!mobileBrowser.isSplitLayout ? (
        <MobileAgenticBrowser
          api={api}
          workspace={workspace}
          controller={mobileBrowser}
          isRecordingVoice={voiceCtl.isRecording}
          isTranscribingVoice={voiceCtl.isTranscribing}
          onToggleVoiceMic={voiceCtl.toggleMic}
        />
      ) : null}

      <FrontierSidebar
        visible={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        user={user}
        displayNameOverride={userPrefs.displayName}
        activeChatId={activeChatId}
        activeFolderId={activeFolderId}
        ownedProjects={ownedProjects}
        sharedProjects={sharedProjects}
        fleetHidden={fleetHidden}
        chats={chats}
        chatsLoading={chatsLoading}
        hasMoreChats={hasMore}
        loadingMoreChats={loadingMore}
        onLoadMoreChats={() => void loadMoreChats()}
        onExpandFolder={handleExpandFolder}
        loadingFolderIds={loadingFolderIds}
        inboxWaiting={inboxWaiting}
        taskBoardBadgeCount={taskBoardBadge}
        onNewChat={startNewChat}
        onOpenTemplates={() => setTemplatesOpen(true)}
        onOpenTasks={() => router.push('/tasks')}
        onOpenNotes={() => router.push('/notes')}
        onOpenFiles={() => router.push('/files')}
        onSelectChat={selectChat}
        onRenameChat={renameChat}
        onMoveChat={moveChat}
        onArchiveChat={archiveChat}
        onDeleteChat={deleteChat}
        onCreateFolder={createFolder}
        onUpdateFolder={updateFolder}
        onArchiveFolder={archiveFolder}
        onDeleteFolder={deleteFolder}
        onLoadArchived={loadArchived}
        onRestoreChat={restoreChat}
        onRestoreFolder={restoreFolder}
        onSearchChats={(q) => crossChats.search(q)}
        onOpenInbox={() => router.push('/inbox')}
        onOpenSettings={() => router.push('/settings')}
      />

      <TemplatePickerSheet
        visible={templatesOpen}
        onClose={() => setTemplatesOpen(false)}
        onStarted={handleStartedFromTemplate}
      />

      {activeChatId ? (
        <FrontierWorkspacePanel
          visible={chatSettingsOpen}
          onClose={() => setChatSettingsOpen(false)}
          chatId={activeChatId}
          hasWorkspace={chatHasWorkspace}
          filesRefreshKey={filesRefreshKey}
          title={chatTitle}
          projectId={chatProjectId}
          ghostMode={chatGhostMode}
          followUpsEnabled={chatFollowUpsEnabled}
          systemPrompt={chatSystemPrompt}
          visibleProjects={visibleProjects}
          onUpdated={(patch) => {
            if (patch.title !== undefined) {
              setChatTitle(patch.title);
              setChats((prev) => prev.map((c) => (c.id === activeChatId ? { ...c, title: patch.title! } : c)));
            }
            if (patch.projectId !== undefined) {
              setChatProjectId(patch.projectId);
              setChats((prev) => prev.map((c) => (c.id === activeChatId ? { ...c, projectId: patch.projectId } : c)));
            }
            if (patch.ghostMode !== undefined) {
              setChatGhostMode(patch.ghostMode);
              setChats((prev) => prev.map((c) => (c.id === activeChatId ? { ...c, ghostMode: patch.ghostMode } : c)));
            }
            if (patch.followUpsEnabled !== undefined) setChatFollowUpsEnabled(patch.followUpsEnabled);
            if (patch.systemPrompt !== undefined) setChatSystemPrompt(patch.systemPrompt);
          }}
          onArchive={() => archiveChat(activeChatId)}
          onDelete={() => deleteChat(activeChatId)}
          onReportLatest={reportLatest}
          onWorkspaceAttached={() => {
            setChatHasWorkspace(true);
            setChats((prev) =>
              prev.map((c) => (c.id === activeChatId ? { ...c, hasWorkspaceState: true, mode: 'code' } : c))
            );
          }}
          onOpenLiveBrowser={(url) => {
            setChatSettingsOpen(false);
            mobileBrowser.openBrowser({ url, mode: mobileBrowser.hasNativeView ? 'native' : 'cloud', detent: 'full' });
          }}
        />
      ) : null}

      <ActionSheetModal
        visible={!!actionSheet}
        title={actionSheet?.title}
        message={actionSheet?.message}
        options={actionSheet?.options ?? []}
        onClose={() => setActionSheet(null)}
      />

      <ImessageDraftModal
        draft={imsgDraft}
        onClose={() => setImsgDraft(null)}
        onSent={(to) => Alert.alert(t('imessageSentTitle'), t('imessageSentToast', { to }))}
      />

      <CanvasViewerModal
        canvas={activeCanvas}
        onClose={() => setActiveCanvas(null)}
        renderMarkdown={(content) => (
          <RichMarkdownView
            markdown={content}
            resetKey={`canvas-${activeCanvas?.id ?? 'v'}-${activeCanvas?.version ?? 1}`}
            disabledActions={isStreaming}
            onOpenLightbox={setLightboxImage}
            onOpenChat={(cid) => {
              setActiveCanvas(null);
              selectChat(cid);
            }}
            onOpenNote={(nid) => {
              setActiveCanvas(null);
              handleOpenNote(nid);
            }}
            onStatCardAction={(label) => {
              setActiveCanvas(null);
              handleStatCardAction(label);
            }}
          />
        )}
      />

      <ImageLightboxModal
        item={lightboxImage}
        onClose={() => setLightboxImage(null)}
      />

      <VoiceModeModal
        visible={voiceCtl.handsFreeActive}
        chatTitle={activeChatId ? chatTitle || null : null}
        phase={voiceCtl.handsFreePhase}
        muted={voiceCtl.handsFreeMuted}
        audioLevel={voiceCtl.audioLevel}
        hasMetering={voiceCtl.hasMetering}
        lastUserTranscript={voiceCtl.lastUserTranscript}
        assistantPreview={latestAssistantReply?.text ?? ''}
        errorMessage={voiceCtl.lastVoiceError}
        voicePrefs={voiceCtl.voicePrefs}
        onChangePrefs={voiceCtl.setVoicePrefs}
        onCommitNow={voiceCtl.commitHandsFreeNow}
        onCancelTranscribing={voiceCtl.cancelHandsFreeTranscription}
        onInterrupt={voiceCtl.interruptSpeaking}
        onToggleMute={voiceCtl.toggleHandsFreeMute}
        onClose={voiceCtl.toggleHandsFree}
      />

      <Modal
        visible={notePickerOpen}
        animationType="slide"
        presentationStyle="pageSheet"
        onRequestClose={() => setNotePickerOpen(false)}
      >
        <View style={{ flex: 1, backgroundColor: colors.bg }}>
          <View
            style={{
              flexDirection: 'row',
              alignItems: 'center',
              justifyContent: 'space-between',
              paddingHorizontal: 18,
              paddingVertical: 14,
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderBottomColor: colors.border,
            }}
          >
            <Text style={{ fontSize: 17, fontWeight: '600', color: colors.text }}>{t('attachNote')}</Text>
            <Pressable onPress={() => setNotePickerOpen(false)} hitSlop={10}>
              <X size={20} color={colors.textMuted} strokeWidth={2} />
            </Pressable>
          </View>
          {notesLoading ? (
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
              <DigbySpinner size={30} />
            </View>
          ) : (
            <ScrollView contentContainerStyle={{ padding: 16, gap: 8 }}>
              {availableNotes.length === 0 ? (
                <Text style={{ color: colors.textMuted, textAlign: 'center', paddingVertical: 40 }}>
                  {t('noNotesAvailable')}
                </Text>
              ) : (
                availableNotes.map((n) => {
                  const alreadyAttached = attachedNotes.some((a) => a.id === n.id);
                  return (
                    <Pressable
                      key={n.id}
                      disabled={alreadyAttached}
                      onPress={() => void handleAttachNote(n.id)}
                      style={({ pressed }) => ({
                        flexDirection: 'row',
                        alignItems: 'center',
                        gap: 10,
                        padding: 12,
                        borderRadius: 12,
                        borderWidth: StyleSheet.hairlineWidth,
                        borderColor: colors.border,
                        backgroundColor: pressed ? colors.hover : colors.raised,
                        opacity: alreadyAttached ? 0.5 : 1,
                      })}
                    >
                      <NotebookPen size={17} color={colors.textMuted} strokeWidth={1.8} />
                      <View style={{ flex: 1 }}>
                        <Text style={{ fontSize: 15, fontWeight: '500', color: colors.text }} numberOfLines={1}>
                          {n.title || t('untitledNote')}
                        </Text>
                        {n.excerpt ? (
                          <Text style={{ fontSize: 12.5, color: colors.textFaint }} numberOfLines={1}>
                            {n.excerpt}
                          </Text>
                        ) : null}
                      </View>
                    </Pressable>
                  );
                })
              )}
            </ScrollView>
          )}
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 10 },
  headerLeft: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 2, minWidth: 0 },
  headerRight: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  headerBtn: { width: 40, height: 40, borderRadius: 10, alignItems: 'center', justifyContent: 'center', position: 'relative' },
  headerDot: { position: 'absolute', top: 9, right: 9, width: 7, height: 7, borderRadius: 3.5 },
  titleCluster: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 6, marginLeft: 6, marginRight: 8, minWidth: 0 },
  headerTitle: { flexShrink: 1, fontSize: 14.5, fontWeight: '500' },
  headerPillBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    height: 24,
  },
  headerPillBadgeText: { fontSize: 11.5, fontWeight: '500' },
  transcriptWrap: { flex: 1, position: 'relative' },
  transcriptTopFade: { position: 'absolute', top: 0, left: 0, right: 0, height: 14, zIndex: 4 },
  inboxPill: { flexDirection: 'row', alignItems: 'center', gap: 5, borderWidth: 1, borderRadius: 999, paddingHorizontal: 10, height: 32 },
  inboxPillText: { fontSize: 12.5, fontWeight: '600' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 32, gap: 10 },
  errorTitle: { fontSize: 18, fontWeight: '600' },
  errorBody: { fontSize: 14, textAlign: 'center' },
  retryBtn: { marginTop: 6, borderRadius: 10, paddingHorizontal: 20, paddingVertical: 10 },
  retryText: { fontSize: 14.5, fontWeight: '600' },
  listContent: { paddingHorizontal: 16, paddingTop: 16, paddingBottom: 24, gap: 16 },
  earlierWrap: { alignItems: 'center', paddingTop: 2, paddingBottom: 6 },
  earlierBtn: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 7,
    minHeight: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  earlierText: { fontSize: 12.5, fontWeight: '500' },
  streamingStatusRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 30,
    paddingVertical: 6,
  },
  streamingStatusText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  thinkingBlock: {
    minHeight: 30,
    paddingVertical: 6,
    gap: 6,
  },
  thinkingHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  thinkingPrimary: {
    fontSize: 14,
    fontWeight: '500',
    letterSpacing: -0.1,
  },
  elapsedText: { fontSize: 12, fontVariant: ['tabular-nums'] },
  thinkingCountRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    marginLeft: 2,
  },
  thinkingCountText: {
    fontSize: 12,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },
  thinkingDetailRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingLeft: 26,
  },
  thinkingActiveDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  thinkingDetailText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  thinkingTimeline: {
    borderLeftWidth: StyleSheet.hairlineWidth,
    marginLeft: 8,
    paddingLeft: 14,
    paddingVertical: 2,
    gap: 7,
  },
  thinkingTimelineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  thinkingTimelineText: {
    flex: 1,
    fontSize: 12.5,
    lineHeight: 17,
  },
  queuedRowWrap: {
    alignItems: 'flex-end',
    paddingTop: 12,
    gap: 5,
  },
  queuedBubble: {
    maxWidth: '86%',
    borderRadius: 20,
    paddingHorizontal: 15,
    paddingVertical: 10,
    gap: 6,
    opacity: 0.9,
  },
  queuedImagesRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  queuedThumb: {
    width: 64,
    height: 64,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
  },
  queuedAttachBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  queuedBubbleText: {
    fontSize: 15.5,
    lineHeight: 22,
  },
  queuedMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 6,
  },
  queuedCaptionText: {
    fontSize: 12,
    fontWeight: '500',
  },
  queuedActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingVertical: 2,
    paddingHorizontal: 2,
  },
  queuedActionText: {
    fontSize: 12,
    fontWeight: '500',
  },
  jumpPill: {
    position: 'absolute',
    bottom: 12,
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 8,
    shadowColor: '#000',
    shadowOpacity: 0.14,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 2 },
    elevation: 4,
  },
  jumpText: { fontSize: 13, fontWeight: '600' },
});
