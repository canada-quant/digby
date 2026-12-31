/**
 * FrontierMessageRow — Digby Frontier native transcript row (full parity with digby.ai):
 *   - User messages: right-aligned soft neutral pill, local & Bearer-authed persisted
 *     image thumbnails (tap → Lightbox), persisted audio player, tappable Quick Look
 *     file chips, clean news-context badge, Copy + optional one-tap Vault action.
 *   - Assistant messages: full-width clean Frontier prose with RichMarkdownView
 *     (charts, Mermaid diagrams, stat cards, math, syntax-highlighted code with wrap
 *     toggle + copy haptic, file download cards, audio players, authed inline images),
 *     ordered NativeAssistantParts (images, videos, tasks, Python runs, Note edits
 *     with diff + Undo, plans, guard markers, struck drafts), real GmailDraftCard
 *     (ticket b6952bd4), legacy InlineEmailDraftCard ([SEND_EMAIL]), CanvasInlineCards,
 *     OwnerInboxNoteCard, ProjectStatusCardView, VerificationFooter, Sources drawer,
 *     DepthPill, full action bar (Copy, Read Aloud, Thumbs Up/Down, Share, Regenerate,
 *     Branch, Report), and sanitized follow-up chips + "Dig deeper".
 */

import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Pressable,
  Share,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  FileText,
  Flag,
  GitFork,
  Globe,
  KeyRound,
  MoreHorizontal,
  Newspaper,
  Pencil,
  RotateCcw,
  Sparkles,
  Square,
  Telescope,
  ThumbsDown,
  ThumbsUp,
  Wrench,
  Zap,
} from 'lucide-react-native';
import { parseSelfImprovementReviews, type CanvasDocumentSummary, type DepthChip, type FeedbackReason, type TaskEventPayload } from '@digby/api';
import { useAuth } from '../lib/auth-context';
import { openExternalLink } from '../lib/external-links';
import { downloadAndPreviewFile } from '../lib/file-download';
import {
  buildMobileHowRows,
  isDeeperFindingsMeta,
  isResearchMeta,
  type PillState,
} from '../lib/depth-pill';
import {
  formatDurationMs,
  formatUserBubbleText,
  type MessageAttachmentChip,
  type MessageSourceItem,
} from '../lib/message-format';
import {
  extractEmailFromParts,
  extractGmailDraftFromParts,
  parseEmailDraft,
  stripProtocolTags,
} from '../lib/email-draft';
import {
  parseOwnerInboxNote,
  parseProjectStatus,
  parseTaskEvent,
  sanitizeFollowUps,
  splitHarnessChrome,
} from '../lib/rich-message';
import { useTheme } from '../lib/theme';
import { useAppearance } from '../lib/appearance';
import { useT } from '../lib/i18n';
import { DigbySpinner } from './DigbySpinner';
import {
  AudioFilePlayer,
  AuthedChatImage,
  GeneratedVideoCard,
  type LightboxImageItem,
} from './chat/ChatMediaViews';
import { GmailDraftCard, InlineEmailDraftCard } from './chat/EmailDraftCards';
import { CanvasInlineCard } from './chat/CanvasCards';
import {
  NativeAssistantParts,
  NativeTaskCard,
  OwnerInboxNoteCard,
  ProjectStatusCardView,
  RichMarkdownView,
  VerificationFooter,
} from './chat/StructuredPartsView';
import { SelfImprovementReviewsPill } from './chat/SelfImprovementReviewsPill';

export interface FrontierMessageItem {
  key: string;
  role: 'user' | 'assistant';
  text: string;
  kind?: 'normal' | 'machine' | 'minimal-note';
  machineSummary?: string;
  messageId?: string;
  timestamp?: string;
  parts?: Array<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
  emailSentAt?: string;
  credentialPaste?: boolean;
  canvases?: CanvasDocumentSummary[];
  provisionalInterim?: string;
  images?: { uri: string }[];
  attachments?: MessageAttachmentChip[];
  sources?: MessageSourceItem[];
  activitySteps?: string[];
  totalTimeMs?: number;
  pill?: PillState;
  escalateChip?: DepthChip | null;
  followUps?: string[];
  streaming?: boolean;
}

export interface FrontierMessageRowProps {
  item: FrontierMessageItem;
  chatId?: string | null;
  serverUrl: string;
  isLatestAssistant: boolean;
  disabledActions: boolean;
  onReport: (item: FrontierMessageItem) => void;
  onMoreActions?: (item: FrontierMessageItem) => void;
  onRegenerate?: (item: FrontierMessageItem) => void;
  onEditUserMessage?: (item: FrontierMessageItem, nextText: string) => void;
  onBranch?: (item: FrontierMessageItem) => void;
  onFeedback?: (item: FrontierMessageItem, type: 'thumbs_up' | 'thumbs_down', reason?: FeedbackReason) => void;
  onVaultMessage?: (item: FrontierMessageItem) => Promise<void>;
  onOpenLightbox?: (img: LightboxImageItem) => void;
  onOpenCanvas?: (canvas: CanvasDocumentSummary) => void;
  onOpenCanvasById?: (canvasId: string) => void;
  onOpenChat?: (chatId: string) => void;
  onOpenNote?: (noteId: string) => void;
  onStatCardAction?: (label: string) => void;
  isSpeaking?: boolean;
  isLoadingSpeech?: boolean;
  onToggleSpeak?: (key: string, text: string) => void;
  onDigDeeper: (escalationOf: string) => void;
  onFollowUp: (prompt: string) => void;
  /** Render the "New messages" unread separator right above this row. */
  showUnreadDivider?: boolean;
  /** True when unread messages also exist above the currently loaded page. */
  unreadEarlierAbove?: boolean;
  /** Admin-only visibility of raw model IDs inside "How Digby answered". */
  isAdmin?: boolean;
}

function hasInterleavedRichParts(parts: ReadonlyArray<Record<string, unknown>> | undefined): boolean {
  if (!Array.isArray(parts) || parts.length === 0) return false;
  return parts.some((p) => {
    if (!p || typeof p !== 'object') return false;
    const t = typeof p.type === 'string' ? p.type : '';
    if (t === 'image' || t === 'video' || t === 'audio' || t === 'subagent') return true;
    if (t === 'text' && (p.marker === 'guard' || p.struck === true)) return true;
    if (t === 'tool_call' && (p.name === 'run_python' || p.name === 'update_plan')) return true;
    if (t === 'tool_result' && p.name === 'edit_note') return true;
    return false;
  });
}

function extractTaskPayloads(
  parts: ReadonlyArray<Record<string, unknown>> | undefined,
  metadata: Record<string, unknown> | undefined
): TaskEventPayload[] {
  const tasks: TaskEventPayload[] = [];
  const seenIds = new Set<string>();
  if (Array.isArray(parts)) {
    for (const p of parts) {
      if (p && typeof p === 'object' && p.type === 'task') {
        const parsed = parseTaskEvent(p);
        if (parsed && !seenIds.has(parsed.taskId)) {
          seenIds.add(parsed.taskId);
          tasks.push(parsed);
        }
      }
    }
  }
  if (tasks.length === 0 && metadata && typeof metadata === 'object') {
    const metaTask = metadata.task;
    if (metaTask && typeof metaTask === 'object') {
      const parsed = parseTaskEvent(metaTask);
      if (parsed && !seenIds.has(parsed.taskId)) {
        seenIds.add(parsed.taskId);
        tasks.push(parsed);
      }
    }
  }
  return tasks;
}

function FrontierMessageRowInner({
  item,
  chatId,
  serverUrl,
  isLatestAssistant,
  disabledActions,
  onReport,
  onMoreActions,
  onRegenerate,
  onEditUserMessage,
  onBranch,
  onFeedback,
  onVaultMessage,
  onOpenLightbox,
  onOpenCanvas,
  onOpenCanvasById,
  onOpenChat,
  onOpenNote,
  onStatCardAction,
  isSpeaking = false,
  isLoadingSpeech = false,
  onToggleSpeak,
  onDigDeeper,
  onFollowUp,
  showUnreadDivider = false,
  unreadEarlierAbove = false,
  isAdmin = false,
}: FrontierMessageRowProps) {
  const { api, user } = useAuth();
  const { colors } = useTheme();
  const { textScale } = useAppearance();
  const t = useT('chat');
  const tc = useT('common');

  const [copied, setCopied] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [howOpen, setHowOpen] = useState(false);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [stepsOpen, setStepsOpen] = useState(false);
  const [machineOpen, setMachineOpen] = useState(false);
  const [feedbackVote, setFeedbackVote] = useState<'up' | 'down' | null>(null);
  const [vaulting, setVaulting] = useState(false);
  const [vaulted, setVaulted] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState('');

  const safeText = typeof item.text === 'string' ? item.text : '';

  const userDisplay = useMemo(
    () => (item.role === 'user' ? formatUserBubbleText(safeText) : null),
    [item.role, safeText]
  );

  // Extract email drafts (real Gmail draft + legacy [SEND_EMAIL]), strip protocol tags,
  // and peel trailing harness verification chrome for assistant rows.
  const assistantDerived = useMemo(() => {
    if (item.role !== 'assistant') return null;

    const ownerInbox = parseOwnerInboxNote(safeText, item.metadata);
    const projectStatus = parseProjectStatus(item.metadata);
    const gmailDraft = extractGmailDraftFromParts(item.parts);
    const useParts = hasInterleavedRichParts(item.parts);

    if (useParts && item.parts) {
      const { parts: emailCleanParts, emailDraft } = extractEmailFromParts(item.parts, safeText);
      const cleanedParts = emailCleanParts
        .filter((p) => !(p && p.type === 'text' && p.superseded === true))
        .map((p) => {
          if (p && p.type === 'text' && typeof p.text === 'string') {
            const stripped = stripProtocolTags(p.text, { streaming: !!item.streaming });
            return stripped === p.text ? p : { ...p, text: stripped };
          }
          return p;
        });
      let verification: string | null = null;
      if (!item.streaming) {
        for (let i = cleanedParts.length - 1; i >= 0; i--) {
          const part = cleanedParts[i];
          if (part && part.type === 'text' && typeof part.text === 'string' && part.text.trim() && part.marker !== 'guard' && part.struck !== true) {
            const split = splitHarnessChrome(part.text);
            if (split.verification) {
              cleanedParts[i] = { ...part, text: split.body };
              verification = split.verification;
            }
            break;
          }
        }
      }
      // If `parts` holds only non-text blocks (e.g. image/video/audio) while
      // `safeText` still carries the assistant's prose reply, render `safeText`
      // as well instead of dropping it silently.
      const hasVisibleTextPart = cleanedParts.some(
        (p) => p && p.type === 'text' && typeof p.text === 'string' && p.text.trim().length > 0 && p.marker !== 'guard' && p.struck !== true
      );
      let fallbackBody = '';
      if (!hasVisibleTextPart && safeText.trim()) {
        const strippedFallback = stripProtocolTags(safeText, { streaming: !!item.streaming });
        const parsedFallback = item.streaming ? { cleanText: strippedFallback } : parseEmailDraft(strippedFallback);
        const splitFallback = item.streaming
          ? { body: parsedFallback.cleanText, verification: null }
          : splitHarnessChrome(parsedFallback.cleanText);
        fallbackBody = splitFallback.body;
        if (!verification && splitFallback.verification) verification = splitFallback.verification;
      }
      return {
        ownerInbox,
        projectStatus,
        gmailDraft,
        emailDraft,
        useParts: true,
        parts: cleanedParts,
        trailingTasks: [] as TaskEventPayload[],
        bodyMarkdown: fallbackBody,
        verification,
      };
    }

    const trailingTasks = extractTaskPayloads(item.parts, item.metadata);
    const strippedProto = stripProtocolTags(safeText, { streaming: !!item.streaming });
    const { cleanText, emailDraft } = item.streaming
      ? { cleanText: strippedProto, emailDraft: null }
      : parseEmailDraft(strippedProto);
    const { body, verification } = item.streaming
      ? { body: cleanText, verification: null }
      : splitHarnessChrome(cleanText);

    return {
      ownerInbox,
      projectStatus,
      gmailDraft,
      emailDraft,
      useParts: false,
      parts: undefined,
      trailingTasks,
      bodyMarkdown: body,
      verification,
    };
  }, [item.metadata, item.parts, item.role, item.streaming, safeText]);

  const cleanFollowUps = useMemo(
    () => (item.followUps?.length ? sanitizeFollowUps(item.followUps) : []),
    [item.followUps]
  );

  const selfImprovementReviews = useMemo(
    () => (item.role === 'assistant' && !item.streaming ? parseSelfImprovementReviews(item.metadata) : []),
    [item.role, item.streaming, item.metadata]
  );

  const pill = item.pill ?? null;
  const deeperFindings = item.role === 'assistant' && isDeeperFindingsMeta(item.metadata);
  const researchMode = item.role === 'assistant' && isResearchMeta(item.metadata, pill);
  const howRows = useMemo(
    () =>
      item.role === 'assistant'
        ? buildMobileHowRows(item.metadata, pill, { showModels: isAdmin })
        : [],
    [item.role, item.metadata, pill, isAdmin]
  );

  const handleCopy = async (textToCopy = safeText) => {
    try {
      await Clipboard.setStringAsync(textToCopy);
      void Haptics.selectionAsync().catch(() => {});
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  const handleShare = () => {
    void Share.share({ message: safeText }).catch(() => {});
  };

  const unreadDivider = showUnreadDivider ? (
    <View style={styles.unreadDividerWrap} accessibilityRole="text">
      <View style={[styles.unreadDividerLine, { backgroundColor: colors.borderStrong }]} />
      <View style={[styles.unreadDividerPill, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
        <Text style={[styles.unreadDividerText, { color: colors.textMuted }]}>
          {unreadEarlierAbove ? t('newMessagesEarlierAbove') : t('newMessages')}
        </Text>
      </View>
      <View style={[styles.unreadDividerLine, { backgroundColor: colors.borderStrong }]} />
    </View>
  ) : null;

  if (item.kind === 'minimal-note') {
    const label = item.machineSummary
      ? t('messageFrom', { sender: item.machineSummary })
      : t('messageFrom', { sender: t('messageFromOther') });
    return (
      <>
        {unreadDivider}
        <View style={styles.minimalNoteWrap}>
          <View style={[styles.minimalNoteRule, { backgroundColor: colors.border }]} />
          <Text style={[styles.minimalNoteText, { color: colors.textFaint }]} numberOfLines={1}>
            {label}
          </Text>
          <View style={[styles.minimalNoteRule, { backgroundColor: colors.border }]} />
        </View>
      </>
    );
  }

  if (item.kind === 'machine') {
    const summary = item.machineSummary || t('machineActivity');
    return (
      <>
        {unreadDivider}
        <View style={styles.machineWrap}>
        <Pressable
          onPress={() => setMachineOpen((v) => !v)}
          style={({ pressed }) => [
            styles.machineHeader,
            pressed && { opacity: 0.7 },
          ]}
          accessibilityRole="button"
          accessibilityState={{ expanded: machineOpen }}
          hitSlop={6}
        >
          <Wrench size={12.5} color={colors.textFaint} strokeWidth={1.75} />
          <Text style={[styles.machineSummaryText, { color: colors.textFaint }]} numberOfLines={1}>
            {summary}
          </Text>
          {machineOpen ? (
            <ChevronDown size={13} color={colors.textFaint} strokeWidth={2} />
          ) : (
            <ChevronRight size={13} color={colors.textFaint} strokeWidth={2} />
          )}
        </Pressable>
        {machineOpen && safeText.trim() ? (
          <View style={[styles.machineBody, { borderLeftColor: colors.border }]}>
            <Text style={[styles.machineBodyText, { color: colors.textMuted }]} selectable>
              {safeText.trim()}
            </Text>
          </View>
        ) : null}
        </View>
      </>
    );
  }

  // ── User Message Bubble ───────────────────────────────────────────────────
  if (item.role === 'user') {
    const bubbleText = userDisplay?.displayText ?? safeText;
    const newsHeadline = userDisplay?.newsHeadline;
    const persistedAttachments = item.attachments ?? [];
    const persistedImages = persistedAttachments.filter(
      (a) => a.fileId && (a.mimeType?.startsWith('image/') || a.type === 'image')
    );
    const persistedVideos = persistedAttachments.filter(
      (a) => a.fileId && (a.mimeType?.startsWith('video/') || a.type === 'video')
    );
    const persistedAudios = persistedAttachments.filter(
      (a) => a.fileId && (a.mimeType?.startsWith('audio/') || a.type === 'audio')
    );
    const localImgCount = item.images?.length ?? 0;
    // Prefer persisted AuthedChatImage once all images have resolved fileIds so
    // local and persisted thumbnails never double-render; while local previews
    // are standing in for unresolved image attachments, hide those unresolved
    // image chips from `otherAttachments` to eliminate image->grey-chip->image flash.
    const showLocalImages = localImgCount > 0 && persistedImages.length < localImgCount;
    const otherAttachments = persistedAttachments.filter((a) => {
      if (persistedImages.includes(a) || persistedVideos.includes(a) || persistedAudios.includes(a)) {
        return false;
      }
      if (showLocalImages && !a.fileId && (a.mimeType?.startsWith('image/') || a.type === 'image')) {
        return false;
      }
      return true;
    });
    const localThumbSize = localImgCount === 1 ? 168 : 108;
    const persistedThumbSize = persistedImages.length === 1 ? 168 : 108;

    return (
      <>
        {unreadDivider}
        <View
          accessibilityLabel={t('yourMessageA11y')}
          style={styles.userRowWrap}
        >
        <View style={[styles.userBubble, { backgroundColor: colors.bubble }]}>
          {showLocalImages && item.images?.length ? (
            <View style={styles.imageRow}>
              {item.images.map((img, i) => (
                <Pressable
                  key={`${img.uri}-${i}`}
                  onPress={() => onOpenLightbox?.({ uri: img.uri, authed: false })}
                >
                  <Image
                    source={{ uri: img.uri }}
                    style={[
                      styles.thumb,
                      {
                        width: localThumbSize,
                        height: localThumbSize,
                        borderRadius: localImgCount === 1 ? 14 : 12,
                      },
                    ]}
                  />
                </Pressable>
              ))}
            </View>
          ) : null}

          {!showLocalImages && persistedImages.length > 0 ? (
            <View style={styles.imageRow}>
              {persistedImages.map((att, i) => (
                <AuthedChatImage
                  key={`pimg-${att.fileId}-${i}`}
                  uri={`/api/digby/files/${encodeURIComponent(att.fileId!)}/inline`}
                  placeholderUri={item.images?.[i]?.uri}
                  downloadPath={`/api/digby/files/${encodeURIComponent(att.fileId!)}/download`}
                  filename={att.filename}
                  mimeType={att.mimeType}
                  caption={att.filename}
                  authed
                  compact
                  compactSize={persistedThumbSize}
                  cacheKey={att.fileId}
                  onOpenLightbox={onOpenLightbox}
                />
              ))}
            </View>
          ) : null}

          {persistedVideos.length > 0 ? (
            <View style={styles.userMediaWrap}>
              {persistedVideos.map((att, i) => (
                <GeneratedVideoCard
                  key={`pvid-${att.fileId}-${i}`}
                  url={`/api/digby/files/${encodeURIComponent(att.fileId!)}/inline`}
                  filename={att.filename}
                  mediaType={att.mimeType}
                  cacheKey={att.fileId}
                />
              ))}
            </View>
          ) : null}

          {persistedAudios.length > 0 ? (
            <View style={styles.userMediaWrap}>
              {persistedAudios.map((att, i) => (
                <AudioFilePlayer
                  key={`paud-${att.fileId}-${i}`}
                  href={`/api/digby/files/${encodeURIComponent(att.fileId!)}/inline`}
                  filename={att.filename}
                  mimeType={att.mimeType}
                  cacheKey={att.fileId}
                />
              ))}
            </View>
          ) : null}

          {otherAttachments.length > 0 ? (
            <View style={styles.attachChipsWrap}>
              {otherAttachments.map((att, i) => (
                <Pressable
                  key={`${att.filename}-${i}`}
                  disabled={!att.fileId}
                  onPress={() => {
                    if (!att.fileId) return;
                    void downloadAndPreviewFile({
                      api,
                      serverUrl,
                      pathOrUrl: `/api/digby/files/${encodeURIComponent(att.fileId)}/download`,
                      filename: att.filename,
                      mimeType: att.mimeType,
                      cacheKey: att.fileId,
                    }).catch(() => Alert.alert(tc('errorTitle'), t('fileOpenFailed')));
                  }}
                  style={({ pressed }) => [
                    styles.attachChip,
                    {
                      backgroundColor: pressed ? colors.hover : colors.raised,
                      borderColor: colors.border,
                    },
                  ]}
                >
                  <FileText size={12.5} color={colors.textFaint} strokeWidth={1.75} />
                  <Text style={[styles.attachChipText, { color: colors.textMuted }]} numberOfLines={1}>
                    {att.filename}
                  </Text>
                </Pressable>
              ))}
            </View>
          ) : null}

          {newsHeadline ? (
            <View style={[styles.newsRefRow, { borderColor: colors.border }]}>
              <Newspaper size={12} color={colors.textFaint} strokeWidth={1.75} />
              <Text style={[styles.newsRefText, { color: colors.textFaint }]} numberOfLines={1}>
                {newsHeadline}
              </Text>
            </View>
          ) : null}

          {editing ? (
            <View style={styles.editBox}>
              <TextInput
                value={editDraft}
                onChangeText={setEditDraft}
                multiline
                autoFocus
                style={[
                  styles.editInput,
                  { color: colors.text, borderColor: colors.borderStrong, backgroundColor: colors.raised },
                ]}
              />
              <View style={styles.editActions}>
                <Pressable
                  onPress={() => setEditing(false)}
                  style={[styles.editCancelBtn, { borderColor: colors.border }]}
                >
                  <Text style={[styles.editBtnText, { color: colors.textMuted }]}>{tc('cancel')}</Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    const next = editDraft.trim();
                    if (!next) return;
                    setEditing(false);
                    onEditUserMessage?.(item, next);
                  }}
                  disabled={!editDraft.trim()}
                  style={[styles.editSaveBtn, { backgroundColor: colors.send, opacity: editDraft.trim() ? 1 : 0.45 }]}
                >
                  <Text style={[styles.editBtnText, { color: colors.sendInk }]}>{t('editResend')}</Text>
                </Pressable>
              </View>
            </View>
          ) : bubbleText ? (
            <Text
              style={[
                styles.userText,
                { color: colors.text, fontSize: textScale.user, lineHeight: textScale.userLine },
              ]}
              selectable
            >
              {bubbleText}
            </Text>
          ) : null}
        </View>

        <View style={styles.userActionsRow}>
          {item.messageId && onEditUserMessage && !disabledActions && !editing ? (
            <Pressable
              onPress={() => {
                setEditDraft(bubbleText || item.text || '');
                setEditing(true);
              }}
              style={({ pressed }) => [styles.userCopyBtn, pressed && { opacity: 0.6 }]}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={t('editMessage')}
            >
              <Pencil size={12.5} color={colors.textFaint} strokeWidth={1.75} />
            </Pressable>
          ) : null}
          {item.credentialPaste && item.messageId && onVaultMessage && !vaulted ? (
            <Pressable
              disabled={vaulting}
              onPress={async () => {
                setVaulting(true);
                try {
                  await onVaultMessage(item);
                  setVaulted(true);
                } finally {
                  setVaulting(false);
                }
              }}
              style={({ pressed }) => [
                styles.userMiniBtn,
                { borderColor: colors.warning, backgroundColor: pressed ? colors.hover : colors.raised },
              ]}
            >
              {vaulting ? (
                <ActivityIndicator size="small" color={colors.warning} />
              ) : (
                <KeyRound size={12} color={colors.warning} strokeWidth={2} />
              )}
              <Text style={[styles.userMiniText, { color: colors.warning }]}>{t('vaultSecret')}</Text>
            </Pressable>
          ) : null}
          {bubbleText ? (
            <Pressable
              onPress={() => void handleCopy(bubbleText)}
              style={({ pressed }) => [styles.userCopyBtn, pressed && { opacity: 0.6 }]}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel={copied ? t('copied') : t('copy')}
            >
              {copied ? (
                <Check size={12.5} color={colors.success} strokeWidth={2} />
              ) : (
                <Copy size={12.5} color={colors.textFaint} strokeWidth={1.75} />
              )}
            </Pressable>
          ) : null}
        </View>
      </View>
      </>
    );
  }

  // ── Assistant Message Row ─────────────────────────────────────────────────
  const sources = item.sources ?? [];
  const activitySteps = item.activitySteps ?? [];
  const durationLabel = formatDurationMs(item.totalTimeMs);
  const showChips =
    isLatestAssistant && !item.streaming && (!!item.escalateChip || cleanFollowUps.length > 0);
  const canvases = item.canvases ?? [];

  const showGmailDraftCard =
    !item.streaming && !!assistantDerived?.gmailDraft && !assistantDerived?.emailDraft;
  const showInlineEmailCard = !item.streaming && !!assistantDerived?.emailDraft;

  return (
    <>
    {unreadDivider}
    <View
      accessibilityLabel={t('replyA11y')}
      style={styles.assistantWrap}
    >
      {/* Deeper findings eyebrow for 1-step full-autonomy Dig deeper responses (borderless) */}
      {deeperFindings ? (
        <View style={styles.deeperBadge}>
          <Telescope size={12.5} color={colors.textFaint} strokeWidth={1.75} />
          <Text style={[styles.deeperBadgeText, { color: colors.textFaint }]}>
            {t('deeperFindings')}
          </Text>
        </View>
      ) : null}
      {/* Provisional interim-and-supersede block (quiet left rail, no grey box) */}
      {item.streaming && item.provisionalInterim && !safeText.trim() ? (
        <View style={[styles.interimBox, { borderLeftColor: colors.borderStrong }]}>
          <Text style={[styles.interimText, { color: colors.textMuted }]}>
            {item.provisionalInterim}
          </Text>
        </View>
      ) : null}

      {/* Quiet collapsible tool/thinking activity summary (settled rows only — live steps live in the status row) */}
      {!item.streaming && activitySteps.length > 0 ? (
        <View style={styles.activitySection}>
          <Pressable
            onPress={() => setStepsOpen((v) => !v)}
            style={styles.pillRow}
            accessibilityRole="button"
            accessibilityState={{ expanded: stepsOpen }}
          >
            <Wrench size={12.5} color={colors.textFaint} strokeWidth={1.75} />
            <Text style={[styles.metaPillText, { color: colors.textFaint }]}>
              {t('workedSteps', { count: activitySteps.length })}
              {durationLabel ? ` · ${durationLabel}` : ''}
            </Text>
            {stepsOpen ? (
              <ChevronDown size={13} color={colors.textFaint} strokeWidth={2} />
            ) : (
              <ChevronRight size={13} color={colors.textFaint} strokeWidth={2} />
            )}
          </Pressable>
          {stepsOpen ? (
            <View style={[styles.stepsTimeline, { borderLeftColor: colors.border }]}>
              {activitySteps.map((step, idx) => (
                <View key={`${idx}-${step}`} style={styles.stepsTimelineRow}>
                  <Check size={12} color={colors.textFaint} strokeWidth={2} />
                  <Text style={[styles.stepsTimelineText, { color: colors.textMuted }]}>
                    {step}
                  </Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Main Content: OwnerInbox / ProjectStatus / Structured Parts / Rich Markdown */}
      {assistantDerived?.ownerInbox ? (
        <OwnerInboxNoteCard note={assistantDerived.ownerInbox} />
      ) : assistantDerived?.projectStatus ? (
        <ProjectStatusCardView status={assistantDerived.projectStatus} />
      ) : assistantDerived?.useParts && assistantDerived.parts ? (
        <>
          <NativeAssistantParts
            parts={assistantDerived.parts}
            rowKey={item.key}
            currentChatId={chatId}
            streaming={!!item.streaming}
            disabledActions={disabledActions}
            onOpenLightbox={onOpenLightbox}
            onOpenChat={onOpenChat}
            onOpenNote={onOpenNote}
            onOpenCanvasById={onOpenCanvasById}
            onStatCardAction={onStatCardAction}
          />
          {assistantDerived.bodyMarkdown ? (
            <RichMarkdownView
              markdown={assistantDerived.bodyMarkdown}
              resetKey={`${item.key}-body`}
              streaming={!!item.streaming}
              disabledActions={disabledActions}
              onOpenLightbox={onOpenLightbox}
              onOpenChat={onOpenChat}
              onOpenNote={onOpenNote}
              onStatCardAction={onStatCardAction}
            />
          ) : null}
        </>
      ) : (
        <>
          {assistantDerived?.bodyMarkdown ? (
            <RichMarkdownView
              markdown={assistantDerived.bodyMarkdown}
              resetKey={item.key}
              streaming={!!item.streaming}
              disabledActions={disabledActions}
              onOpenLightbox={onOpenLightbox}
              onOpenChat={onOpenChat}
              onOpenNote={onOpenNote}
              onStatCardAction={onStatCardAction}
            />
          ) : null}
          {assistantDerived?.trailingTasks?.length ? (
            assistantDerived.trailingTasks.map((task) => (
              <NativeTaskCard
                key={`task-${task.taskId}`}
                task={task}
                currentChatId={chatId}
                onOpenChat={onOpenChat}
                onOpenCanvasById={onOpenCanvasById}
              />
            ))
          ) : null}
        </>
      )}

      {/* Real Gmail Draft Card (ticket b6952bd4) */}
      {showGmailDraftCard && assistantDerived?.gmailDraft ? (
        <GmailDraftCard
          draft={assistantDerived.gmailDraft}
          chatId={chatId ?? undefined}
          messageId={item.messageId}
          sentAt={item.emailSentAt}
        />
      ) : null}

      {/* In-Band [SEND_EMAIL] Card */}
      {showInlineEmailCard && assistantDerived?.emailDraft ? (
        <InlineEmailDraftCard
          draft={assistantDerived.emailDraft}
          chatId={chatId ?? undefined}
          messageId={item.messageId}
          sentAt={item.emailSentAt}
        />
      ) : null}

      {/* Inline Canvas Artifact Cards */}
      {canvases.length > 0 && onOpenCanvas ? (
        <View style={styles.canvasesWrap}>
          {canvases.map((c) => (
            <CanvasInlineCard key={c.id} canvas={c} onOpen={onOpenCanvas} />
          ))}
        </View>
      ) : null}

      {/* Collapsible Harness Verification Footer */}
      {!item.streaming && assistantDerived?.verification ? (
        <VerificationFooter content={assistantDerived.verification} />
      ) : null}

      {/* Self-improvement review receipts (collapsed pill) */}
      {!item.streaming && selfImprovementReviews.length > 0 ? (
        <SelfImprovementReviewsPill
          reviews={selfImprovementReviews}
          isKid={user?.isChild === true}
        />
      ) : null}

      {/* Cited Sources drawer */}
      {!item.streaming && sources.length > 0 ? (
        <View style={styles.pillSection}>
          <Pressable
            onPress={() => setSourcesOpen((v) => !v)}
            style={({ pressed }) => [
              styles.sourcesToggle,
              { borderColor: colors.border, backgroundColor: pressed ? colors.hover : colors.raised },
            ]}
            accessibilityRole="button"
          >
            <Globe size={13} color={colors.textMuted} strokeWidth={1.75} />
            <Text style={[styles.pillText, { color: colors.textMuted }]}>
              {t('sourcesCount', { count: sources.length })}
            </Text>
            {sourcesOpen ? (
              <ChevronDown size={13} color={colors.textFaint} strokeWidth={2} />
            ) : (
              <ChevronRight size={13} color={colors.textFaint} strokeWidth={2} />
            )}
          </Pressable>
          {sourcesOpen ? (
            <View style={styles.sourcesList}>
              {sources.map((src) => (
                <Pressable
                  key={src.url}
                  onPress={() => void openExternalLink(src.url)}
                  style={({ pressed }) => [
                    styles.sourceRow,
                    { borderColor: colors.border, backgroundColor: pressed ? colors.hover : colors.bg2 },
                  ]}
                  accessibilityRole="link"
                >
                  <View style={styles.sourceBody}>
                    <Text style={[styles.sourceTitle, { color: colors.text }]} numberOfLines={1}>
                      {src.title}
                    </Text>
                    <Text style={[styles.sourceHost, { color: colors.textFaint }]} numberOfLines={1}>
                      {src.host}
                    </Text>
                  </View>
                  <ExternalLink size={13} color={colors.textFaint} strokeWidth={1.75} />
                </Pressable>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {/* DepthPill & expandable "How Digby answered" (autonomous checkers + Dig deeper team) */}
      {pill || (!item.streaming && howRows.length > 1) ? (
        <View style={styles.pillSection}>
          {pill?.kind === 'checking' ? (
            <View style={styles.pillRow}>
              <DigbySpinner size={18} />
              <Text style={[styles.pillText, { color: colors.textMuted }]}>{t('pillChecking')}</Text>
            </View>
          ) : pill?.kind === 'consulted' || (!pill && researchMode && howRows.length > 1) ? (
            <Pressable
              onPress={() => {
                if (howRows.length > 0) setHowOpen((v) => !v);
              }}
              style={styles.pillRow}
              accessibilityRole={howRows.length > 0 ? 'button' : 'text'}
            >
              <Telescope size={14} color={colors.textMuted} strokeWidth={1.75} />
              <Text style={[styles.pillText, { color: colors.textMuted }]}>
                {howOpen
                  ? t('hideHowDigbyAnswered')
                  : howRows.length > 1
                    ? t('researchedByModels', { count: howRows.length })
                    : t('pillConsulted')}
              </Text>
              {howRows.length > 0 ? (
                howOpen ? (
                  <ChevronDown size={13} color={colors.textFaint} strokeWidth={2} />
                ) : (
                  <ChevronRight size={13} color={colors.textFaint} strokeWidth={2} />
                )
              ) : null}
            </Pressable>
          ) : pill?.kind === 'checked' || (!pill && howRows.length > 1) ? (
            <Pressable
              onPress={() => {
                if (howRows.length > 0) setHowOpen((v) => !v);
              }}
              style={styles.pillRow}
              accessibilityRole={howRows.length > 0 ? 'button' : 'text'}
            >
              <CheckCircle2 size={14} color={colors.success} strokeWidth={2} />
              <Text style={[styles.pillText, { color: colors.textMuted }]}>
                {howOpen
                  ? t('hideHowDigbyAnswered')
                  : howRows.length > 1
                    ? t('checkedByModels', { count: howRows.length })
                    : t('pillChecked')}
              </Text>
              {howRows.length > 0 ? (
                howOpen ? (
                  <ChevronDown size={13} color={colors.textFaint} strokeWidth={2} />
                ) : (
                  <ChevronRight size={13} color={colors.textFaint} strokeWidth={2} />
                )
              ) : null}
            </Pressable>
          ) : pill?.kind === 'quick' ? (
            <View style={styles.pillRow}>
              <Zap size={14} color={colors.textFaint} strokeWidth={1.75} />
              <Text style={[styles.pillText, { color: colors.textMuted }]}>{t('pillQuick')}</Text>
            </View>
          ) : pill?.kind === 'interrupted' ? (
            <View style={styles.pillRow}>
              <AlertCircle size={14} color={colors.warning} strokeWidth={1.75} />
              <Text style={[styles.pillText, { color: colors.textMuted }]}>{t('pillInterrupted')}</Text>
            </View>
          ) : pill ? (
            <View>
              <Pressable
                onPress={() => {
                  if (pill.changed.length > 0 || howRows.length > 0) setDiffOpen((v) => !v);
                }}
                style={styles.pillRow}
                accessibilityRole={pill.changed.length > 0 || howRows.length > 0 ? 'button' : 'text'}
              >
                {pill.kind === 'updated' ? (
                  <Sparkles size={14} color={colors.textMuted} strokeWidth={1.75} />
                ) : (
                  <AlertCircle size={14} color={colors.warning} strokeWidth={1.75} />
                )}
                <Text style={[styles.pillText, { color: colors.textMuted }]}>
                  {pill.kind === 'updated' ? t('pillUpdated') : t('pillDisagreed')}
                  {pill.changed.length > 0
                    ? ` · ${pill.kind === 'updated' ? t('whatChanged') : t('whatDiffered')}`
                    : ''}
                </Text>
                {pill.changed.length > 0 || howRows.length > 0 ? (
                  diffOpen ? (
                    <ChevronDown size={13} color={colors.textFaint} strokeWidth={2} />
                  ) : (
                    <ChevronRight size={13} color={colors.textFaint} strokeWidth={2} />
                  )
                ) : null}
              </Pressable>
              {diffOpen && pill.changed.length > 0 ? (
                <View style={[styles.diffCard, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
                  {pill.changed.map((line, i) => (
                    <Text key={i} style={[styles.diffBullet, { color: colors.textMuted }]}>
                      • {line}
                    </Text>
                  ))}
                </View>
              ) : null}
            </View>
          ) : null}
          {(howOpen || (diffOpen && (pill?.kind === 'updated' || pill?.kind === 'disagreed'))) && howRows.length > 0 ? (
            <View style={[styles.howCard, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
              {howRows.map((r, idx) => (
                <View
                  key={r.key}
                  style={[
                    styles.howRow,
                    idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
                  ]}
                >
                  <View style={[styles.howNum, { backgroundColor: colors.hover }]}>
                    <Text style={[styles.howNumText, { color: colors.textMuted }]}>{r.n}</Text>
                  </View>
                  <View style={styles.howBody}>
                    <View style={styles.howHeader}>
                      <Text style={[styles.howName, { color: colors.text }]}>{r.name}</Text>
                      <Text style={[styles.howRole, { color: colors.textFaint }]}> · {r.role}</Text>
                      {r.time ? (
                        <Text style={[styles.howTime, { color: colors.textFaint }]}>{r.time}</Text>
                      ) : null}
                    </View>
                    <Text style={[styles.howNote, { color: colors.textMuted }]}>{r.note}</Text>
                    {r.model ? (
                      <Text style={[styles.howModel, { color: colors.textFaint }]}>{r.model}</Text>
                    ) : null}
                  </View>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Streamlined SOTA Assistant Action Bar: Copy · Thumbs · Retry · More (…) (+ live Stop when speaking) */}
      {!item.streaming && safeText ? (
        <View style={styles.actionsRow}>
          <Pressable
            onPress={() => void handleCopy()}
            style={({ pressed }) => [styles.actionBtn, pressed && { backgroundColor: colors.hover }]}
            accessibilityRole="button"
            accessibilityLabel={copied ? t('copied') : t('copy')}
            hitSlop={8}
          >
            {copied ? (
              <Check size={14.5} color={colors.success} strokeWidth={2} />
            ) : (
              <Copy size={14.5} color={colors.textFaint} strokeWidth={1.75} />
            )}
          </Pressable>

          {onFeedback && item.messageId ? (
            <>
              <Pressable
                onPress={() => {
                  setFeedbackVote('up');
                  void Haptics.selectionAsync().catch(() => {});
                  onFeedback(item, 'thumbs_up');
                }}
                style={({ pressed }) => [styles.actionBtn, pressed && { backgroundColor: colors.hover }]}
                accessibilityRole="button"
                accessibilityLabel={t('helpful')}
                hitSlop={8}
              >
                <ThumbsUp
                  size={14}
                  color={feedbackVote === 'up' ? colors.success : colors.textFaint}
                  strokeWidth={1.85}
                />
              </Pressable>
              <Pressable
                onPress={() => {
                  setFeedbackVote('down');
                  void Haptics.selectionAsync().catch(() => {});
                  onFeedback(item, 'thumbs_down');
                }}
                style={({ pressed }) => [styles.actionBtn, pressed && { backgroundColor: colors.hover }]}
                accessibilityRole="button"
                accessibilityLabel={t('notHelpful')}
                hitSlop={8}
              >
                <ThumbsDown
                  size={14}
                  color={feedbackVote === 'down' ? colors.warning : colors.textFaint}
                  strokeWidth={1.85}
                />
              </Pressable>
            </>
          ) : null}

          {isLatestAssistant && onRegenerate ? (
            <Pressable
              disabled={disabledActions}
              onPress={() => onRegenerate(item)}
              style={({ pressed }) => [
                styles.actionBtn,
                pressed && { backgroundColor: colors.hover },
                disabledActions && { opacity: 0.45 },
              ]}
              accessibilityRole="button"
              accessibilityLabel={t('tryAgain')}
              hitSlop={8}
            >
              <RotateCcw size={14} color={colors.textFaint} strokeWidth={1.75} />
            </Pressable>
          ) : null}

          {onToggleSpeak && (isSpeaking || isLoadingSpeech) ? (
            <Pressable
              onPress={() => onToggleSpeak(item.key, safeText)}
              style={({ pressed }) => [styles.actionBtn, (pressed || isSpeaking) && { backgroundColor: colors.hover }]}
              accessibilityRole="button"
              accessibilityLabel={t('stopReading')}
              accessibilityState={{ busy: isLoadingSpeech, selected: isSpeaking }}
              hitSlop={8}
            >
              {isLoadingSpeech ? (
                <ActivityIndicator size="small" color={colors.textFaint} />
              ) : (
                <Square size={12.5} color={colors.text} fill={colors.text} strokeWidth={0} />
              )}
            </Pressable>
          ) : null}

          {onMoreActions ? (
            <Pressable
              onPress={() => onMoreActions(item)}
              style={({ pressed }) => [styles.actionBtn, pressed && { backgroundColor: colors.hover }]}
              accessibilityRole="button"
              accessibilityLabel={t('moreActions')}
              hitSlop={8}
            >
              <MoreHorizontal size={15} color={colors.textFaint} strokeWidth={1.85} />
            </Pressable>
          ) : (
            <Pressable
              onPress={handleShare}
              style={({ pressed }) => [styles.actionBtn, pressed && { backgroundColor: colors.hover }]}
              accessibilityRole="button"
              accessibilityLabel={t('share')}
              hitSlop={8}
            >
              <MoreHorizontal size={15} color={colors.textFaint} strokeWidth={1.85} />
            </Pressable>
          )}
        </View>
      ) : null}

      {/* Follow-up chips + "Dig deeper" pill */}
      {showChips ? (
        <View style={styles.chipsWrap}>
          {item.escalateChip?.escalationOf ? (
            <Pressable
              disabled={disabledActions}
              onPress={() => onDigDeeper(item.escalateChip!.escalationOf!)}
              style={({ pressed }) => [
                styles.chipPill,
                {
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.hover : 'transparent',
                  opacity: disabledActions ? 0.5 : 1,
                },
              ]}
              accessibilityRole="button"
              accessibilityLabel={item.escalateChip.label || t('digDeeper')}
            >
              <Sparkles size={13} color={colors.textMuted} strokeWidth={1.75} />
              <Text style={[styles.chipText, { color: colors.textMuted }]} numberOfLines={1}>
                {item.escalateChip.label || t('digDeeper')}
              </Text>
            </Pressable>
          ) : null}

          {cleanFollowUps.map((q, i) => (
            <Pressable
              key={`${i}-${q}`}
              disabled={disabledActions}
              onPress={() => onFollowUp(q)}
              style={({ pressed }) => [
                styles.chipPill,
                {
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.hover : 'transparent',
                  opacity: disabledActions ? 0.5 : 1,
                },
              ]}
              accessibilityRole="button"
            >
              <Text style={[styles.chipText, { color: colors.textMuted }]} numberOfLines={2}>
                {q}
              </Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
    </>
  );
}

export const FrontierMessageRow = React.memo(FrontierMessageRowInner);

const styles = StyleSheet.create({
  minimalNoteWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 4,
  },
  minimalNoteRule: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
  },
  minimalNoteText: {
    fontSize: 12,
    fontWeight: '500',
    flexShrink: 1,
  },
  machineWrap: {
    width: '100%',
    paddingVertical: 2,
    gap: 4,
  },
  machineHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 4,
    alignSelf: 'flex-start',
    maxWidth: '100%',
  },
  machineSummaryText: {
    fontSize: 12.5,
    fontWeight: '500',
    flexShrink: 1,
  },
  machineBody: {
    borderLeftWidth: StyleSheet.hairlineWidth,
    marginLeft: 6,
    paddingLeft: 12,
    paddingVertical: 2,
  },
  machineBodyText: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  userRowWrap: {
    alignItems: 'flex-end',
    paddingVertical: 4,
    gap: 3,
  },
  userBubble: {
    maxWidth: '86%',
    borderRadius: 20,
    paddingHorizontal: 15,
    paddingVertical: 10,
    gap: 6,
  },
  userText: {
    fontSize: 15.5,
    lineHeight: 22,
  },
  userActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 6,
  },
  userCopyBtn: {
    padding: 3,
  },
  userMiniBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  userMiniText: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  imageRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  userMediaWrap: {
    width: 248,
    gap: 6,
  },
  thumb: {
    width: 108,
    height: 108,
    borderRadius: 12,
  },
  attachChipsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  attachChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 4,
    maxWidth: '100%',
  },
  attachChipText: {
    fontSize: 12,
    maxWidth: 180,
  },
  newsRefRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingBottom: 5,
  },
  newsRefText: {
    fontSize: 11.5,
    flexShrink: 1,
  },
  assistantWrap: {
    width: '100%',
    paddingVertical: 4,
  },
  interimBox: {
    borderLeftWidth: 2,
    paddingLeft: 10,
    paddingVertical: 2,
    marginBottom: 8,
  },
  interimText: {
    fontSize: 13.5,
    lineHeight: 20,
    fontStyle: 'italic',
  },
  activitySection: {
    marginBottom: 4,
  },
  stepsTimeline: {
    marginTop: 4,
    marginLeft: 5,
    borderLeftWidth: StyleSheet.hairlineWidth,
    paddingLeft: 12,
    gap: 5,
  },
  stepsTimelineRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  stepsTimelineText: {
    flex: 1,
    fontSize: 12.5,
    lineHeight: 18,
  },
  metaPillText: {
    fontSize: 12,
    fontWeight: '500',
  },
  canvasesWrap: {
    gap: 4,
  },
  pillSection: {
    marginTop: 8,
  },
  pillRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'flex-start',
    paddingVertical: 4,
  },
  pillText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  sourcesToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 11,
    paddingVertical: 5,
  },
  sourcesList: {
    marginTop: 6,
    gap: 5,
  },
  sourceRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  sourceBody: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  sourceTitle: {
    fontSize: 13,
    fontWeight: '500',
  },
  sourceHost: {
    fontSize: 11.5,
  },
  diffCard: {
    marginTop: 6,
    borderWidth: 1,
    borderRadius: 12,
    padding: 12,
    gap: 4,
  },
  diffBullet: {
    fontSize: 13,
    lineHeight: 19,
  },
  actionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 2,
    marginTop: 6,
  },
  actionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 8,
    paddingHorizontal: 7,
    paddingVertical: 6,
    minHeight: 32,
  },
  actionLabel: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  chipsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginTop: 12,
  },
  chipPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 13,
    paddingVertical: 8,
    maxWidth: '100%',
  },
  chipText: {
    fontSize: 13.5,
    lineHeight: 18,
    flexShrink: 1,
  },
  editBox: {
    gap: 8,
    minWidth: 220,
  },
  editInput: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 15,
    lineHeight: 21,
    minHeight: 60,
    maxHeight: 180,
    textAlignVertical: 'top',
  },
  editActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
  },
  editCancelBtn: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  editSaveBtn: {
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  editBtnText: {
    fontSize: 13,
    fontWeight: '600',
  },
  unreadDividerWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginVertical: 10,
  },
  unreadDividerLine: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
  },
  unreadDividerPill: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 3,
  },
  unreadDividerText: {
    fontSize: 11.5,
    fontWeight: '600',
  },
  deeperBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 5,
    marginBottom: 6,
  },
  deeperBadgeText: {
    fontSize: 12,
    fontWeight: '500',
  },
  howCard: {
    marginTop: 6,
    borderWidth: 1,
    borderRadius: 12,
    overflow: 'hidden',
  },
  howRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 9,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  howNum: {
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 1,
  },
  howNumText: {
    fontSize: 11,
    fontWeight: '600',
  },
  howBody: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  howHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
  },
  howName: {
    fontSize: 13,
    fontWeight: '600',
  },
  howRole: {
    fontSize: 12.5,
  },
  howTime: {
    marginLeft: 'auto',
    fontSize: 11.5,
  },
  howNote: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  howModel: {
    fontSize: 11,
    fontFamily: 'Courier',
    marginTop: 2,
  },
});
