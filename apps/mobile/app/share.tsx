/**
 * Share Sheet / Side-Chat intake screen (`digby://share` & Android `ACTION_SEND`).
 *
 * Lets the user share a URL, text snippet, photo, or PDF straight from Safari,
 * Chrome, Mail, or Photos into a **New Side Chat** (keeping their main thread
 * untouched underneath on the stack) or an existing visible chat.
 *
 * Pure native React Native (no WebView), theme-aware (light & dark), full
 * en-CA / fr-CA localization, and fail-closed validation via `lib/share-intake.ts`.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import { File } from 'expo-file-system';
import * as Haptics from 'expo-haptics';
import { Image as ExpoImage } from 'expo-image';
import * as ExpoImagePicker from 'expo-image-picker';
import {
  AlertTriangle,
  Check,
  Clipboard as ClipboardIcon,
  ExternalLink,
  FileText,
  Image as ImageIcon,
  Link2,
  MessageSquare,
  MessageSquarePlus,
  Send,
  X,
} from 'lucide-react-native';
import { ApiError, uploadAttachment, type CrossModelChat } from '@digby/api';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';
import { useOnline } from '../lib/network';
import { openExternalLink } from '../lib/external-links';
import { computeStackHeaderKeyboardOffset } from '../lib/keyboard-avoidance';
import { buildFolderTree } from '../lib/folder-tree';
import { setPendingSend } from '../lib/pending-send';
import {
  MAX_SHARE_ATTACHMENT_BYTES,
  PENDING_SHARE_SLOT,
  buildSharedMessagePrompt,
  checkPendingShareHandoff,
  deriveSideChatTitle,
  formatAttachmentBytes,
  hasShareContent,
  normalizeSharePayload,
  parseShareSearchParams,
  shareUrlHostname,
  type NormalizedSharePayload,
  type ShareAttachment,
  type ShareRejectReason,
} from '../lib/share-intake';
import { takePendingSharePayload } from '../lib/share-handoff';
import { readSharedString, writeSharedString } from '../lib/widget-storage';
import { CenteredState, OfflineBanner } from '../components/ui';

type DestinationMode = 'new' | 'existing';

interface LocalAttachmentWithBase64 extends ShareAttachment {
  /** Cached base64 when picked interactively via expo-image-picker. */
  base64?: string;
}

export default function ShareIntakeScreen() {
  const params = useLocalSearchParams<{
    url?: string;
    text?: string;
    title?: string;
    fileUri?: string;
    mimeType?: string;
    fileName?: string;
    fileSize?: string;
    handoff?: string;
  }>();
  const { user, api, crossChats, projects, workspace } = useAuth();
  const router = useRouter();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { width: winWidth, height: winHeight } = useWindowDimensions();
  const online = useOnline();
  const t = useT('share');
  const tc = useT('common');

  const [payload, setPayload] = useState<NormalizedSharePayload>(() => ({
    attachments: [],
    rejectedReasons: [],
    source: 'manual',
  }));
  const [attachments, setAttachments] = useState<LocalAttachmentWithBase64[]>([]);
  const [handoffNotice, setHandoffNotice] = useState<string | null>(null);
  const [instruction, setInstruction] = useState('');
  const [destination, setDestination] = useState<DestinationMode>('new');
  const [recentChats, setRecentChats] = useState<CrossModelChat[]>([]);
  const [loadingChats, setLoadingChats] = useState(false);
  const [selectedChatId, setSelectedChatId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submittingStatus, setSubmittingStatus] = useState<string | null>(null);

  // Hydrate incoming share payload from: (1) Android native handoff, (2) iOS App Group handoff, or (3) URL params.
  useEffect(() => {
    const fromNative = takePendingSharePayload();
    if (fromNative) {
      setPayload(fromNative);
      setAttachments(fromNative.attachments);
      return;
    }

    const handoffId = typeof params.handoff === 'string' ? params.handoff.trim() : '';
    if (handoffId) {
      const check = checkPendingShareHandoff(readSharedString(PENDING_SHARE_SLOT), handoffId, Date.now());
      writeSharedString(PENDING_SHARE_SLOT, null); // one-shot
      if (check.ok) {
        setPayload(check.payload);
        setAttachments(check.payload.attachments);
        setHandoffNotice(null);
      } else if (check.reason === 'expired') {
        setHandoffNotice(t('handoffExpired'));
      }
      return;
    }

    const parsed = parseShareSearchParams(params);
    if (hasShareContent(parsed) || parsed.rejectedReasons.length > 0) {
      setPayload(parsed);
      setAttachments(parsed.attachments);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params.url, params.text, params.title, params.fileUri, params.mimeType, params.fileName, params.fileSize, params.handoff]);

  // Load recent visible chats (fleet/framework/supervisor/archived auto-hidden) when user wants an existing chat.
  useEffect(() => {
    if (!user || destination !== 'existing') return;
    let cancelled = false;
    setLoadingChats(true);
    void (async () => {
      try {
        const [page, projRes, hidden] = await Promise.all([
          crossChats.listPage({ page: 1, limit: 25 }),
          projects.list().catch(() => ({ owned: [], shared: [] })),
          workspace.getFleetHidden().catch(() => null),
        ]);
        if (cancelled) return;
        const tree = buildFolderTree(projRes.owned, projRes.shared, page.chats, hidden);
        const allVisible: CrossModelChat[] = [...tree.ungroupedChats];
        const collectFolderChats = (nodes: typeof tree.tree) => {
          for (const node of nodes) {
            allVisible.push(...node.chats);
            if (node.children.length) collectFolderChats(node.children);
          }
        };
        collectFolderChats(tree.tree);
        const deduped = Array.from(new Map(allVisible.map((c) => [c.id, c])).values())
          .sort((a, b) => Date.parse(b.updatedAt || b.createdAt || '') - Date.parse(a.updatedAt || a.createdAt || ''))
          .slice(0, 15);
        setRecentChats(deduped);
        setSelectedChatId((prev) => (prev && deduped.some((c) => c.id === prev) ? prev : deduped[0]?.id ?? null));
      } catch {
        // fail-soft
      } finally {
        if (!cancelled) setLoadingChats(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [crossChats, destination, projects, user, workspace]);

  const effectivePayload = useMemo<NormalizedSharePayload>(
    () => ({
      ...payload,
      attachments,
    }),
    [payload, attachments]
  );

  const hasContent = hasShareContent(effectivePayload);

  const warningMessages = useMemo(() => {
    const msgs: string[] = [];
    if (handoffNotice) msgs.push(handoffNotice);
    const addOnce = (m: string) => {
      if (!msgs.includes(m)) msgs.push(m);
    };
    for (const reason of payload.rejectedReasons) {
      const r: ShareRejectReason = reason;
      if (r === 'unsafe_url') addOnce(t('warningUnsafeUrl'));
      else if (r === 'unsupported_attachment_type' || r === 'unsafe_attachment_uri') {
        addOnce(t('warningUnsupportedFile'));
      } else if (r === 'attachment_too_large' || r === 'invalid_attachment_size') {
        addOnce(t('warningTooLarge'));
      } else if (r === 'too_many_attachments') {
        addOnce(t('warningTooMany'));
      }
    }
    return msgs;
  }, [handoffNotice, payload.rejectedReasons, t]);

  const quickInstructions = useMemo(
    () => [
      t('quickSummarize'),
      t('quickKeyPoints'),
      t('quickAddCalendar'),
      t('quickSaveNote'),
    ],
    [t]
  );

  const handlePasteClipboard = useCallback(async () => {
    try {
      const clip = (await Clipboard.getStringAsync()).trim();
      if (!clip) {
        Alert.alert(t('title'), t('clipboardEmpty'));
        return;
      }
      const next = normalizeSharePayload({
        text: clip,
        source: 'manual',
      });
      setPayload((prev) => ({
        ...next,
        attachments: prev.attachments,
        rejectedReasons: next.rejectedReasons,
      }));
      void Haptics.selectionAsync().catch(() => {});
    } catch {
      Alert.alert(tc('errorTitle'), tc('errorGeneric'));
    }
  }, [t, tc]);

  const handleAttachPhoto = useCallback(async () => {
    try {
      const perm = await ExpoImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) return;
      const res = await ExpoImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 0.75,
        base64: true,
      });
      if (res.canceled || !res.assets?.length) return;
      const asset = res.assets[0];
      if (!asset.uri) return;
      const next: LocalAttachmentWithBase64 = {
        uri: asset.uri,
        mimeType: asset.mimeType ?? 'image/jpeg',
        filename: asset.fileName ?? `photo-${Date.now()}.jpg`,
        kind: 'image',
        sizeBytes: typeof asset.fileSize === 'number' ? asset.fileSize : undefined,
        base64: asset.base64 ?? undefined,
      };
      setAttachments((prev) => [...prev, next].slice(0, 4));
      void Haptics.selectionAsync().catch(() => {});
    } catch {
      Alert.alert(tc('errorTitle'), tc('errorGeneric'));
    }
  }, [tc]);

  const readAttachmentBase64 = useCallback(async (att: LocalAttachmentWithBase64): Promise<string> => {
    if (att.base64) return att.base64;
    const file = new File(att.uri);
    if (typeof file.size === 'number' && file.size > MAX_SHARE_ATTACHMENT_BYTES) {
      throw new Error(t('warningTooLarge'));
    }
    const base64 = await file.base64();
    if (!base64) throw new Error(t('uploadFailed'));
    return base64;
  }, [t]);

  const handleSend = useCallback(async () => {
    if (submitting || !user) return;
    if (!online) {
      Alert.alert(tc('errorTitle'), tc('offlineError'));
      return;
    }
    const prompt = buildSharedMessagePrompt(effectivePayload, instruction);
    if (!prompt && attachments.length === 0) return;
    if (destination === 'existing' && !selectedChatId) return;

    setSubmitting(true);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});

    try {
      let uploadIds: string[] | undefined;
      if (attachments.length > 0) {
        setSubmittingStatus(t('uploadingFiles'));
        uploadIds = [];
        for (const att of attachments) {
          const base64 = await readAttachmentBase64(att);
          const uploaded = await uploadAttachment(api, {
            filename: att.filename,
            mimeType: att.mimeType,
            base64,
          });
          uploadIds.push(uploaded.uploadId);
        }
      }

      setSubmittingStatus(t('sending'));
      let targetChatId = selectedChatId;
      if (destination === 'new' || !targetChatId) {
        const title = deriveSideChatTitle(effectivePayload, instruction);
        const created = await crossChats.create({ title });
        targetChatId = created.id;
      }

      setPendingSend(targetChatId, prompt, uploadIds);
      router.replace(`/chat/${targetChatId}`);
    } catch (err) {
      const msg =
        err instanceof ApiError
          ? err.message
          : err instanceof Error && err.message
            ? err.message
            : attachments.length > 0
              ? t('uploadFailed')
              : t('sendFailed');
      Alert.alert(tc('errorTitle'), msg);
    } finally {
      setSubmitting(false);
      setSubmittingStatus(null);
    }
  }, [
    api,
    attachments,
    crossChats,
    destination,
    effectivePayload,
    instruction,
    online,
    readAttachmentBase64,
    router,
    selectedChatId,
    submitting,
    t,
    tc,
    user,
  ]);

  if (user === null) {
    return (
      <View style={[styles.screen, { backgroundColor: colors.bg }]}>
        <CenteredState loading />
      </View>
    );
  }

  if (user === undefined) {
    return (
      <View style={[styles.screen, { backgroundColor: colors.bg }]}>
        <CenteredState
          title={t('title')}
          body={t('signInFirst')}
          actionLabel={t('signInAction')}
          onAction={() => router.replace('/sign-in')}
        />
      </View>
    );
  }

  const canSend =
    !submitting &&
    online &&
    (hasContent || instruction.trim().length > 0) &&
    (destination === 'new' || Boolean(selectedChatId));

  const urlHost = shareUrlHostname(effectivePayload.url);

  const keyboardOffset = computeStackHeaderKeyboardOffset({
    platform: Platform.OS,
    topInset: insets.top,
    width: winWidth,
    height: winHeight,
    isPad: Platform.OS === 'ios' && Platform.isPad,
  });

  return (
    <KeyboardAvoidingView
      style={[styles.screen, { backgroundColor: colors.bg }]}
      behavior="padding"
      keyboardVerticalOffset={keyboardOffset}
    >
      <OfflineBanner visible={!online} />

      <ScrollView
        style={styles.flex}
        contentContainerStyle={[styles.scrollContent, { paddingBottom: Math.max(insets.bottom, 20) + 12 }]}
        keyboardShouldPersistTaps="handled"
      >
        <Text style={[styles.subtitle, { color: colors.textMuted }]}>{t('subtitle')}</Text>

        {/* Validation warnings (unsafe URL / unsupported file / oversize) */}
        {warningMessages.length > 0 ? (
          <View
            style={[
              styles.warningBox,
              { backgroundColor: colors.bannerBg, borderColor: colors.warning },
            ]}
            accessibilityRole="alert"
          >
            <AlertTriangle size={15} color={colors.bannerText} strokeWidth={2} />
            <View style={styles.warningLines}>
              {warningMessages.map((msg) => (
                <Text key={msg} style={[styles.warningText, { color: colors.bannerText }]}>
                  {msg}
                </Text>
              ))}
            </View>
          </View>
        ) : null}

        {/* Shared content preview */}
        <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{t('sharedContentHeading')}</Text>

        {!hasContent ? (
          <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
            <Text style={[styles.emptyTitle, { color: colors.text }]}>{t('emptyTitle')}</Text>
            <Text style={[styles.emptyBody, { color: colors.textMuted }]}>{t('emptyBody')}</Text>
            <View style={styles.manualActionsRow}>
              <Pressable
                onPress={() => void handlePasteClipboard()}
                style={({ pressed }) => [
                  styles.outlineBtn,
                  { borderColor: colors.border, backgroundColor: pressed ? colors.hover : colors.bg2 },
                ]}
                accessibilityRole="button"
              >
                <ClipboardIcon size={14} color={colors.text} strokeWidth={1.85} />
                <Text style={[styles.outlineBtnText, { color: colors.text }]}>{t('pasteClipboard')}</Text>
              </Pressable>

              <Pressable
                onPress={() => void handleAttachPhoto()}
                style={({ pressed }) => [
                  styles.outlineBtn,
                  { borderColor: colors.border, backgroundColor: pressed ? colors.hover : colors.bg2 },
                ]}
                accessibilityRole="button"
              >
                <ImageIcon size={14} color={colors.text} strokeWidth={1.85} />
                <Text style={[styles.outlineBtnText, { color: colors.text }]}>{t('addPhoto')}</Text>
              </Pressable>
            </View>
          </View>
        ) : (
          <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
            {effectivePayload.title ? (
              <View style={styles.previewRowBetween}>
                <Text style={[styles.sharedTitle, { color: colors.text }]} numberOfLines={2}>
                  {effectivePayload.title}
                </Text>
                <Pressable
                  onPress={() => setPayload((prev) => ({ ...prev, title: undefined }))}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={t('removeItem')}
                >
                  <X size={15} color={colors.textFaint} strokeWidth={2} />
                </Pressable>
              </View>
            ) : null}

            {effectivePayload.url ? (
              <View style={[styles.urlBox, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
                <Link2 size={14} color={colors.textMuted} strokeWidth={1.9} />
                <View style={styles.urlTextWrap}>
                  {urlHost ? (
                    <Text style={[styles.urlHost, { color: colors.text }]} numberOfLines={1}>
                      {urlHost}
                    </Text>
                  ) : null}
                  <Text style={[styles.urlFull, { color: colors.textFaint }]} numberOfLines={2}>
                    {effectivePayload.url}
                  </Text>
                </View>
                <Pressable
                  onPress={() => void openExternalLink(effectivePayload.url!)}
                  hitSlop={6}
                  style={styles.iconTouch}
                  accessibilityRole="link"
                  accessibilityLabel={t('openLink')}
                >
                  <ExternalLink size={14} color={colors.textMuted} strokeWidth={1.9} />
                </Pressable>
                <Pressable
                  onPress={() => setPayload((prev) => ({ ...prev, url: undefined }))}
                  hitSlop={6}
                  style={styles.iconTouch}
                  accessibilityRole="button"
                  accessibilityLabel={t('removeItem')}
                >
                  <X size={14} color={colors.textFaint} strokeWidth={2} />
                </Pressable>
              </View>
            ) : null}

            {effectivePayload.text ? (
              <View style={[styles.snippetBox, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
                <Text style={[styles.snippetText, { color: colors.textMuted }]} numberOfLines={6}>
                  {effectivePayload.text}
                </Text>
                <Pressable
                  onPress={() => setPayload((prev) => ({ ...prev, text: undefined }))}
                  hitSlop={6}
                  style={styles.snippetClearBtn}
                  accessibilityRole="button"
                  accessibilityLabel={t('removeItem')}
                >
                  <X size={14} color={colors.textFaint} strokeWidth={2} />
                </Pressable>
              </View>
            ) : null}

            {attachments.length > 0 ? (
              <View style={styles.attachmentsList}>
                {attachments.map((att, idx) => {
                  const sizeLabel = formatAttachmentBytes(att.sizeBytes);
                  return (
                    <View
                      key={`${att.uri}-${idx}`}
                      style={[styles.attachmentRow, { backgroundColor: colors.bg2, borderColor: colors.border }]}
                    >
                      {att.kind === 'image' ? (
                        <ExpoImage source={{ uri: att.uri }} style={styles.attachmentThumb} contentFit="cover" />
                      ) : (
                        <View style={[styles.pdfIconBox, { backgroundColor: colors.surfaceAlt }]}>
                          <FileText size={18} color={colors.textMuted} strokeWidth={1.85} />
                        </View>
                      )}
                      <View style={styles.attachmentMeta}>
                        <Text style={[styles.attachmentName, { color: colors.text }]} numberOfLines={1}>
                          {att.filename}
                        </Text>
                        <Text style={[styles.attachmentSub, { color: colors.textFaint }]} numberOfLines={1}>
                          {att.kind === 'pdf' ? t('pdfBadge') : t('imageBadge')}
                          {sizeLabel ? ` · ${sizeLabel}` : ''}
                        </Text>
                      </View>
                      <Pressable
                        onPress={() => setAttachments((prev) => prev.filter((_, j) => j !== idx))}
                        hitSlop={8}
                        style={styles.iconTouch}
                        accessibilityRole="button"
                        accessibilityLabel={t('removeItem')}
                      >
                        <X size={15} color={colors.textFaint} strokeWidth={2} />
                      </Pressable>
                    </View>
                  );
                })}
              </View>
            ) : null}
          </View>
        )}

        {/* Instruction input + quick chips */}
        <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{t('instructionHeading')}</Text>
        <View style={styles.quickChipsRow}>
          {quickInstructions.map((preset) => {
            const active = instruction.trim() === preset;
            return (
              <Pressable
                key={preset}
                onPress={() => {
                  void Haptics.selectionAsync().catch(() => {});
                  setInstruction(active ? '' : preset);
                }}
                style={({ pressed }) => [
                  styles.quickChip,
                  {
                    borderColor: active ? colors.accent : colors.border,
                    backgroundColor: active ? colors.accentSoft : pressed ? colors.hover : colors.raised,
                  },
                ]}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
              >
                <Text style={[styles.quickChipText, { color: active ? colors.text : colors.textMuted }]}>
                  {preset}
                </Text>
              </Pressable>
            );
          })}
        </View>

        <TextInput
          value={instruction}
          onChangeText={setInstruction}
          placeholder={t('instructionPlaceholder')}
          placeholderTextColor={colors.textFaint}
          multiline
          maxLength={2000}
          style={[
            styles.instructionInput,
            { color: colors.text, backgroundColor: colors.raised, borderColor: colors.border },
          ]}
        />

        {/* Destination picker: New Side Chat vs Existing Chat */}
        <Text style={[styles.sectionLabel, { color: colors.textFaint }]}>{t('destinationHeading')}</Text>
        <View style={styles.destStack}>
          <Pressable
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              setDestination('new');
            }}
            style={[
              styles.destOption,
              {
                borderColor: destination === 'new' ? colors.accent : colors.border,
                backgroundColor: colors.raised,
              },
            ]}
            accessibilityRole="radio"
            accessibilityState={{ selected: destination === 'new' }}
          >
            <MessageSquarePlus size={18} color={destination === 'new' ? colors.accent : colors.textMuted} strokeWidth={1.85} />
            <View style={styles.destBody}>
              <Text style={[styles.destTitle, { color: colors.text }]}>{t('newSideChat')}</Text>
              <Text style={[styles.destHint, { color: colors.textFaint }]}>{t('newSideChatHint')}</Text>
            </View>
            {destination === 'new' ? <Check size={16} color={colors.accent} strokeWidth={2.3} /> : null}
          </Pressable>

          <Pressable
            onPress={() => {
              void Haptics.selectionAsync().catch(() => {});
              setDestination('existing');
            }}
            style={[
              styles.destOption,
              {
                borderColor: destination === 'existing' ? colors.accent : colors.border,
                backgroundColor: colors.raised,
              },
            ]}
            accessibilityRole="radio"
            accessibilityState={{ selected: destination === 'existing' }}
          >
            <MessageSquare size={18} color={destination === 'existing' ? colors.accent : colors.textMuted} strokeWidth={1.85} />
            <View style={styles.destBody}>
              <Text style={[styles.destTitle, { color: colors.text }]}>{t('existingChat')}</Text>
              <Text style={[styles.destHint, { color: colors.textFaint }]}>{t('existingChatHint')}</Text>
            </View>
            {destination === 'existing' ? <Check size={16} color={colors.accent} strokeWidth={2.3} /> : null}
          </Pressable>
        </View>

        {destination === 'existing' ? (
          <View style={[styles.chatPickerCard, { backgroundColor: colors.raised, borderColor: colors.border }]}>
            {loadingChats ? (
              <View style={styles.chatPickerEmpty}>
                <ActivityIndicator size="small" color={colors.textFaint} />
              </View>
            ) : recentChats.length === 0 ? (
              <Text style={[styles.chatPickerEmptyText, { color: colors.textFaint }]}>
                {t('noRecentChats')}
              </Text>
            ) : (
              recentChats.map((chat, idx) => {
                const selected = selectedChatId === chat.id;
                return (
                  <Pressable
                    key={chat.id}
                    onPress={() => {
                      void Haptics.selectionAsync().catch(() => {});
                      setSelectedChatId(chat.id);
                    }}
                    style={({ pressed }) => [
                      styles.chatPickRow,
                      idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border },
                      (pressed || selected) && { backgroundColor: selected ? colors.accentSoft : colors.hover },
                    ]}
                    accessibilityRole="radio"
                    accessibilityState={{ selected }}
                  >
                    <MessageSquare size={14} color={colors.textFaint} strokeWidth={1.85} />
                    <Text style={[styles.chatPickTitle, { color: colors.text }]} numberOfLines={1}>
                      {chat.title || tc('appName')}
                    </Text>
                    {selected ? <Check size={15} color={colors.accent} strokeWidth={2.3} /> : null}
                  </Pressable>
                );
              })
            )}
          </View>
        ) : null}
      </ScrollView>

      {/* Pinned primary Send CTA */}
      <View
        style={[
          styles.footerBar,
          {
            backgroundColor: colors.bg,
            borderTopColor: colors.border,
            paddingBottom: Math.max(insets.bottom, 12),
          },
        ]}
      >
        <Pressable
          disabled={!canSend}
          onPress={() => void handleSend()}
          style={({ pressed }) => [
            styles.sendBtn,
            {
              backgroundColor: canSend ? (pressed ? colors.accentPressed : colors.send) : colors.surfaceAlt,
            },
          ]}
          accessibilityRole="button"
          accessibilityState={{ disabled: !canSend, busy: submitting }}
        >
          {submitting ? (
            <>
              <ActivityIndicator size="small" color={colors.sendInk} />
              <Text style={[styles.sendBtnText, { color: colors.sendInk }]}>
                {submittingStatus || t('sending')}
              </Text>
            </>
          ) : (
            <>
              <Send size={15} color={canSend ? colors.sendInk : colors.textFaint} strokeWidth={2.1} />
              <Text style={[styles.sendBtnText, { color: canSend ? colors.sendInk : colors.textFaint }]}>
                {destination === 'existing' ? t('sendToSelected') : t('sendToNew')}
              </Text>
            </>
          )}
        </Pressable>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  flex: { flex: 1 },
  scrollContent: {
    paddingHorizontal: 16,
    paddingTop: 10,
    gap: 10,
  },
  subtitle: {
    fontSize: 13.5,
    lineHeight: 19,
  },
  warningBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  warningLines: {
    flex: 1,
    gap: 3,
  },
  warningText: {
    fontSize: 12.5,
    lineHeight: 17.5,
    fontWeight: '500',
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '700',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
    marginTop: 6,
  },
  card: {
    borderWidth: 1,
    borderRadius: 14,
    padding: 13,
    gap: 10,
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: '600',
  },
  emptyBody: {
    fontSize: 13.5,
    lineHeight: 19,
  },
  manualActionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingTop: 2,
  },
  outlineBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    minHeight: 38,
  },
  outlineBtnText: {
    fontSize: 13,
    fontWeight: '500',
  },
  previewRowBetween: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 10,
  },
  sharedTitle: {
    flex: 1,
    fontSize: 15,
    fontWeight: '600',
    lineHeight: 20,
  },
  urlBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 11,
    paddingHorizontal: 10,
    paddingVertical: 9,
  },
  urlTextWrap: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  urlHost: {
    fontSize: 13,
    fontWeight: '600',
  },
  urlFull: {
    fontSize: 11.5,
    lineHeight: 16,
  },
  iconTouch: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  snippetBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 11,
    padding: 10,
  },
  snippetText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 19,
  },
  snippetClearBtn: {
    padding: 2,
  },
  attachmentsList: {
    gap: 8,
  },
  attachmentRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 11,
    padding: 8,
  },
  attachmentThumb: {
    width: 44,
    height: 44,
    borderRadius: 8,
  },
  pdfIconBox: {
    width: 44,
    height: 44,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  attachmentMeta: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  attachmentName: {
    fontSize: 13.5,
    fontWeight: '500',
  },
  attachmentSub: {
    fontSize: 12,
  },
  quickChipsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 7,
  },
  quickChip: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 7,
    minHeight: 34,
    justifyContent: 'center',
  },
  quickChipText: {
    fontSize: 13,
    fontWeight: '500',
  },
  instructionInput: {
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
    minHeight: 68,
    fontSize: 14.5,
    lineHeight: 20,
    textAlignVertical: 'top',
  },
  destStack: {
    gap: 8,
  },
  destOption: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
    borderWidth: 1,
    borderRadius: 13,
    paddingHorizontal: 12,
    paddingVertical: 11,
    minHeight: 54,
  },
  destBody: {
    flex: 1,
    gap: 2,
  },
  destTitle: {
    fontSize: 14.5,
    fontWeight: '600',
  },
  destHint: {
    fontSize: 12,
    lineHeight: 16.5,
  },
  chatPickerCard: {
    borderWidth: 1,
    borderRadius: 12,
    overflow: 'hidden',
  },
  chatPickerEmpty: {
    padding: 16,
    alignItems: 'center',
  },
  chatPickerEmptyText: {
    padding: 14,
    fontSize: 13,
    textAlign: 'center',
  },
  chatPickRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 12,
    paddingVertical: 11,
    minHeight: 44,
  },
  chatPickTitle: {
    flex: 1,
    fontSize: 14,
    fontWeight: '500',
  },
  footerBar: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 16,
    paddingTop: 10,
  },
  sendBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    borderRadius: 12,
    minHeight: 48,
    paddingHorizontal: 18,
  },
  sendBtnText: {
    fontSize: 15.5,
    fontWeight: '600',
  },
});
