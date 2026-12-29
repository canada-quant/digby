/**
 * EmailDraftCards — pure-native interactive email & iMessage draft cards for
 * Digby mobile chat:
 *   1. GmailDraftCard (ticket b6952bd4): wired directly to the real Gmail draft
 *      via GET/POST /google/draft and POST /google/send-draft, with editable
 *      To/Subject/Body, existing/removable attachments, attach from chat files /
 *      generated files / photo library, Save to Gmail, Update-then-Send, and
 *      persisted metadata.emailSent receipt.
 *   2. InlineEmailDraftCard: legacy / in-band [SEND_EMAIL ...] card with From
 *      account picker, Preview/Edit/Reset, Send (stamping chatId+messageId),
 *      Cancel, and persisted metadata.emailSent receipt.
 *   3. ImessageDraftModal: confirm-before-send modal for `imessage-draft` SSE
 *      events (editable To + Message, unresolved contact alert, Send / Cancel).
 */

import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as ExpoImagePicker from 'expo-image-picker';
import * as Haptics from 'expo-haptics';
import {
  AlertCircle,
  Check,
  FileText,
  Mail,
  MessageSquare,
  Paperclip,
  Pencil,
  RefreshCw,
  RotateCcw,
  Send,
  X,
} from 'lucide-react-native';
import type {
  ChatFileMeta,
  GeneratedFileMeta,
  GmailDraftView,
  GoogleAccount,
} from '@digby/api';
import { useAuth } from '../../lib/auth-context';
import {
  resolveEmailCardState,
  type EmailDraft,
  type GmailDraftPart,
} from '../../lib/email-draft';
import { uploadDirectChatFile } from '../../lib/file-download';
import { useTheme } from '../../lib/theme';
import { useT } from '../../lib/i18n';

interface PendingGmailAttachment {
  filename: string;
  sizeLabel?: string;
  spec: Record<string, unknown>;
}

// ── 1. Real Gmail Draft Card (ticket b6952bd4) ──────────────────────────────

export interface GmailDraftCardProps {
  draft: GmailDraftPart;
  chatId?: string;
  messageId?: string;
  sentAt?: string;
}

export const GmailDraftCard = React.memo(function GmailDraftCard({
  draft,
  chatId,
  messageId,
  sentAt,
}: GmailDraftCardProps) {
  const { api, google, workspace, serverUrl } = useAuth();
  const { colors, dark } = useTheme();
  const t = useT('chat');
  const tc = useT('common');

  const [view, setView] = useState<GmailDraftView | null>(null);
  const [phase, setPhase] = useState<'loading' | 'ready' | 'gone' | 'error'>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<'saving' | 'sending' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [localSentAt, setLocalSentAt] = useState<string | null>(null);
  const [savedToast, setSavedToast] = useState(false);

  const [editTo, setEditTo] = useState('');
  const [editSubject, setEditSubject] = useState('');
  const [editBody, setEditBody] = useState('');

  const [dropped, setDropped] = useState<Set<string>>(() => new Set());
  const [pending, setPending] = useState<PendingGmailAttachment[]>([]);
  const [attachOpen, setAttachOpen] = useState(false);
  const [chatFiles, setChatFiles] = useState<ChatFileMeta[]>([]);
  const [generatedFiles, setGeneratedFiles] = useState<GeneratedFileMeta[]>([]);
  const [uploading, setUploading] = useState(false);

  const sentStamp = sentAt ?? localSentAt;

  const load = useCallback(async () => {
    setPhase('loading');
    setLoadError(null);
    try {
      const res = await google.getDraft(draft.draftId, draft.account);
      if (!res.success || !res.draft) {
        const msg = res.error ?? null;
        setLoadError(msg);
        setPhase(/not found|no longer|404/i.test(String(msg ?? '')) ? 'gone' : 'error');
        return;
      }
      setView(res.draft);
      setEditTo(res.draft.to ?? '');
      setEditSubject(res.draft.subject ?? '');
      setEditBody(res.draft.body ?? '');
      setDropped(new Set());
      setPending([]);
      setPhase('ready');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setLoadError(msg);
      setPhase(/not found|no longer|404/i.test(msg) ? 'gone' : 'error');
    }
  }, [draft.account, draft.draftId, google]);

  useEffect(() => {
    if (!sentStamp) void load();
  }, [load, sentStamp]);

  useEffect(() => {
    if (!attachOpen || !chatId) return;
    let alive = true;
    void workspace
      .listChatUploads(chatId)
      .then((files) => {
        if (alive) setChatFiles(files);
      })
      .catch(() => {});
    void workspace
      .listGeneratedFiles(chatId)
      .then((files) => {
        if (alive) setGeneratedFiles(files);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [attachOpen, chatId, workspace]);

  const hasLocalChanges = editing
    ? editTo !== (view?.to ?? '') || editSubject !== (view?.subject ?? '') || editBody !== (view?.body ?? '')
    : false;
  const hasAttachmentChanges = dropped.size > 0 || pending.length > 0;
  const existingShown = view?.attachments?.filter((a) => !dropped.has(a.filename)) ?? [];

  const save = useCallback(async (): Promise<boolean> => {
    if (!view) return false;
    if (editing && (!editTo.trim() || !editSubject.trim())) {
      setActionError(t('emailFieldsRequired'));
      return false;
    }
    setBusy('saving');
    setActionError(null);
    try {
      const res = await google.updateDraft({
        draftId: draft.draftId,
        ...(draft.account ? { label: draft.account } : {}),
        ...(editing ? { to: editTo, subject: editSubject, body: editBody } : {}),
        ...(pending.length ? { attachments: pending.map((p) => p.spec) } : {}),
        ...(dropped.size ? { dropAttachments: [...dropped] } : {}),
      });
      if (!res.success) {
        setActionError(res.error ?? t('draftSaveFailed'));
        return false;
      }
      if (res.draft) {
        setView(res.draft);
        setEditTo(res.draft.to);
        setEditSubject(res.draft.subject);
        setEditBody(res.draft.body);
      }
      setDropped(new Set());
      setPending([]);
      setEditing(false);
      setAttachOpen(false);
      void Haptics.selectionAsync().catch(() => {});
      setSavedToast(true);
      setTimeout(() => setSavedToast(false), 2000);
      return true;
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('draftSaveFailed'));
      return false;
    } finally {
      setBusy(null);
    }
  }, [draft.account, draft.draftId, dropped, editBody, editSubject, editTo, editing, google, pending, t, view]);

  const send = useCallback(async () => {
    if (!view) return;
    setBusy('sending');
    setActionError(null);
    try {
      if ((editing && hasLocalChanges) || hasAttachmentChanges) {
        const ok = await save();
        if (!ok) return;
      }
      const res = await google.sendDraft({
        draftId: draft.draftId,
        ...(draft.account ? { label: draft.account } : {}),
        ...(chatId ? { chatId } : {}),
        ...(messageId ? { messageId } : {}),
      });
      if (!res.success) {
        setActionError(res.error ?? t('emailSendFailed'));
        return;
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      setLocalSentAt(res.emailSent?.at ?? new Date().toISOString());
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('emailSendFailed'));
    } finally {
      setBusy(null);
    }
  }, [
    chatId,
    draft.account,
    draft.draftId,
    editing,
    google,
    hasAttachmentChanges,
    hasLocalChanges,
    messageId,
    save,
    t,
    view,
  ]);

  const attachFromPhotos = useCallback(async () => {
    if (!chatId || uploading) return;
    try {
      const perm = await ExpoImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        Alert.alert(t('attach'), t('photoPermission'));
        return;
      }
      const picked = await ExpoImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 0.85,
      });
      if (picked.canceled || !picked.assets?.length) return;
      const asset = picked.assets[0];
      if (!asset.uri) return;
      setUploading(true);
      const row = await uploadDirectChatFile({
        api,
        serverUrl,
        chatId,
        uri: asset.uri,
        filename: asset.fileName ?? `photo-${Date.now()}.jpg`,
        mimeType: asset.mimeType ?? 'image/jpeg',
      });
      setPending((prev) => [
        ...prev,
        {
          filename: row.filename,
          sizeLabel: `${Math.max(1, Math.round(row.sizeBytes / 1024))} KB`,
          spec: { chatFileId: row.id },
        },
      ]);
    } catch (err) {
      Alert.alert(tc('errorTitle'), err instanceof Error ? err.message : t('uploadFailed'));
    } finally {
      setUploading(false);
    }
  }, [api, chatId, serverUrl, t, tc, uploading]);

  if (sentStamp) {
    return (
      <View
        style={[
          styles.sentBanner,
          {
            backgroundColor: dark ? 'rgba(34,197,94,0.14)' : '#F0FDF4',
            borderColor: dark ? 'rgba(74,222,128,0.35)' : '#BBF7D0',
          },
        ]}
      >
        <Check size={17} color={colors.success} strokeWidth={2.2} />
        <View style={styles.sentTextWrap}>
          <Text style={[styles.sentTitle, { color: colors.success }]}>{t('gmailDraftSent')}</Text>
          {view?.to || draft.account ? (
            <Text style={[styles.sentSub, { color: colors.textMuted }]} numberOfLines={1}>
              {view?.to ? `${t('emailTo')}: ${view.to}` : draft.account}
            </Text>
          ) : null}
        </View>
      </View>
    );
  }

  if (phase === 'loading') {
    return (
      <View style={[styles.statusShell, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
        <ActivityIndicator size="small" color={colors.textMuted} />
        <Text style={[styles.statusText, { color: colors.textMuted }]}>{t('gmailDraftLoading')}</Text>
      </View>
    );
  }

  if (phase === 'gone') {
    return (
      <View style={[styles.statusShell, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
        <X size={15} color={colors.textFaint} strokeWidth={2} />
        <Text style={[styles.statusText, { color: colors.textFaint }]}>
          {t('gmailDraftGone')}
          {draft.account ? ` (${draft.account})` : ''}
        </Text>
      </View>
    );
  }

  if (phase === 'error' || !view) {
    return (
      <View style={[styles.statusShell, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
        <AlertCircle size={15} color={colors.warning} strokeWidth={1.85} />
        <Text style={[styles.statusText, { color: colors.textMuted, flex: 1 }]}>
          {loadError || t('gmailDraftLoadFailed')}
        </Text>
        <Pressable onPress={() => void load()} style={styles.iconBtn} hitSlop={8}>
          <RefreshCw size={15} color={colors.textMuted} strokeWidth={1.85} />
        </Pressable>
      </View>
    );
  }

  const attachmentCount = existingShown.length + pending.length;

  return (
    <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
      <View style={[styles.header, { backgroundColor: colors.bg2, borderBottomColor: colors.border }]}>
        <Mail size={14.5} color={colors.textMuted} strokeWidth={1.85} />
        <Text style={[styles.headerTitle, { color: colors.text }]}>{t('gmailDraftTitle')}</Text>
        {draft.account ? (
          <Text style={[styles.accountLabel, { color: colors.textFaint }]} numberOfLines={1}>
            {draft.account}
          </Text>
        ) : null}
      </View>

      <View style={styles.body}>
        {actionError ? (
          <View
            style={[
              styles.alertBox,
              {
                backgroundColor: dark ? 'rgba(239,68,68,0.14)' : '#FEF2F2',
                borderColor: dark ? 'rgba(248,113,113,0.35)' : '#FECACA',
              },
            ]}
          >
            <AlertCircle size={14} color={colors.danger} strokeWidth={2} />
            <Text style={[styles.alertText, { color: colors.danger }]}>{actionError}</Text>
          </View>
        ) : null}

        {savedToast ? (
          <View
            style={[
              styles.alertBox,
              {
                backgroundColor: dark ? 'rgba(34,197,94,0.14)' : '#F0FDF4',
                borderColor: dark ? 'rgba(74,222,128,0.35)' : '#BBF7D0',
              },
            ]}
          >
            <Check size={14} color={colors.success} strokeWidth={2} />
            <Text style={[styles.alertText, { color: colors.success }]}>{t('gmailDraftSaved')}</Text>
          </View>
        ) : null}

        {view.attachmentsReadFailed ? (
          <View
            style={[
              styles.alertBox,
              {
                backgroundColor: dark ? 'rgba(245,158,11,0.14)' : '#FFFBEB',
                borderColor: dark ? 'rgba(251,191,36,0.35)' : '#FDE68A',
              },
            ]}
          >
            <AlertCircle size={14} color={colors.warning} strokeWidth={2} />
            <Text style={[styles.alertText, { color: colors.warning }]}>
              {t('gmailAttachmentsUnreadable')}
            </Text>
          </View>
        ) : null}

        {editing ? (
          <View style={styles.form}>
            <Text style={[styles.fieldLabel, { color: colors.textFaint }]}>{t('emailTo')}</Text>
            <TextInput
              value={editTo}
              onChangeText={setEditTo}
              autoCapitalize="none"
              keyboardType="email-address"
              style={[styles.input, { color: colors.text, backgroundColor: colors.bg, borderColor: colors.border }]}
              placeholderTextColor={colors.textFaint}
            />
            <Text style={[styles.fieldLabel, { color: colors.textFaint }]}>{t('emailSubject')}</Text>
            <TextInput
              value={editSubject}
              onChangeText={setEditSubject}
              style={[styles.input, { color: colors.text, backgroundColor: colors.bg, borderColor: colors.border }]}
              placeholderTextColor={colors.textFaint}
            />
            <Text style={[styles.fieldLabel, { color: colors.textFaint }]}>{t('emailBody')}</Text>
            <TextInput
              value={editBody}
              onChangeText={setEditBody}
              multiline
              textAlignVertical="top"
              style={[
                styles.input,
                styles.textarea,
                { color: colors.text, backgroundColor: colors.bg, borderColor: colors.border },
              ]}
              placeholderTextColor={colors.textFaint}
            />
          </View>
        ) : (
          <View style={styles.previewWrap}>
            <View style={styles.metaLine}>
              <Text style={[styles.metaKey, { color: colors.textFaint }]}>{t('emailTo')}</Text>
              <Text style={[styles.metaVal, { color: colors.text }]} selectable>
                {view.to}
              </Text>
            </View>
            {view.cc ? (
              <View style={styles.metaLine}>
                <Text style={[styles.metaKey, { color: colors.textFaint }]}>{t('emailCc')}</Text>
                <Text style={[styles.metaVal, { color: colors.text }]} selectable>
                  {view.cc}
                </Text>
              </View>
            ) : null}
            <View style={styles.metaLine}>
              <Text style={[styles.metaKey, { color: colors.textFaint }]}>{t('emailSubject')}</Text>
              <Text style={[styles.metaVal, styles.metaSubject, { color: colors.text }]} selectable>
                {view.subject}
              </Text>
            </View>
            <View style={[styles.bodyDivider, { borderTopColor: colors.border }]}>
              <Text style={[styles.emailBodyText, { color: colors.textMuted }]} selectable>
                {view.body}
              </Text>
            </View>
          </View>
        )}

        {/* Attachments */}
        {attachmentCount > 0 ? (
          <View style={styles.attachList}>
            <Text style={[styles.fieldLabel, { color: colors.textFaint }]}>
              {t('emailAttachments', { count: attachmentCount })}
            </Text>
            {existingShown.map((a) => (
              <View
                key={`ex-${a.filename}`}
                style={[styles.attachRow, { borderColor: colors.border, backgroundColor: colors.bg }]}
              >
                <FileText size={13.5} color={colors.textFaint} strokeWidth={1.75} />
                <Text style={[styles.attachName, { color: colors.text }]} numberOfLines={1}>
                  {a.filename}
                  {a.sizeLabel ? ` · ${a.sizeLabel}` : ''}
                </Text>
                <Pressable
                  onPress={() => setDropped((prev) => new Set([...prev, a.filename]))}
                  hitSlop={8}
                  accessibilityRole="button"
                >
                  <X size={14} color={colors.textFaint} strokeWidth={2} />
                </Pressable>
              </View>
            ))}
            {pending.map((p, idx) => (
              <View
                key={`pend-${idx}-${p.filename}`}
                style={[
                  styles.attachRow,
                  { borderColor: colors.borderStrong, borderStyle: 'dashed', backgroundColor: colors.bg },
                ]}
              >
                <Paperclip size={13.5} color={colors.textFaint} strokeWidth={1.75} />
                <Text style={[styles.attachName, { color: colors.text }]} numberOfLines={1}>
                  {p.filename}
                  {p.sizeLabel ? ` · ${p.sizeLabel}` : ''}
                </Text>
                <Pressable
                  onPress={() => setPending((prev) => prev.filter((_, j) => j !== idx))}
                  hitSlop={8}
                  accessibilityRole="button"
                >
                  <X size={14} color={colors.textFaint} strokeWidth={2} />
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}

        {/* Attach drawer */}
        {attachOpen && chatId ? (
          <View style={[styles.attachDrawer, { borderColor: colors.border, backgroundColor: colors.bg }]}>
            <Pressable
              onPress={() => void attachFromPhotos()}
              disabled={uploading}
              style={({ pressed }) => [
                styles.outlineBtn,
                { borderColor: colors.borderStrong, backgroundColor: pressed ? colors.hover : colors.raised },
              ]}
            >
              {uploading ? (
                <ActivityIndicator size="small" color={colors.textMuted} />
              ) : (
                <Paperclip size={13.5} color={colors.text} strokeWidth={1.85} />
              )}
              <Text style={[styles.outlineBtnText, { color: colors.text }]}>{t('photoLibrary')}</Text>
            </Pressable>

            {chatFiles.length > 0 ? (
              <View style={styles.attachGroup}>
                <Text style={[styles.fieldLabel, { color: colors.textFaint }]}>{t('chatFilesHeading')}</Text>
                {chatFiles.slice(0, 8).map((f) => (
                  <Pressable
                    key={`cf-${f.id}`}
                    onPress={() =>
                      setPending((prev) => [
                        ...prev,
                        {
                          filename: f.filename,
                          sizeLabel: `${Math.max(1, Math.round(f.sizeBytes / 1024))} KB`,
                          spec: { chatFileId: f.id },
                        },
                      ])
                    }
                    style={({ pressed }) => [styles.pickRow, pressed && { backgroundColor: colors.hover }]}
                  >
                    <FileText size={13} color={colors.textFaint} strokeWidth={1.75} />
                    <Text style={[styles.pickRowText, { color: colors.text }]} numberOfLines={1}>
                      {f.filename}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}

            {generatedFiles.length > 0 ? (
              <View style={styles.attachGroup}>
                <Text style={[styles.fieldLabel, { color: colors.textFaint }]}>{t('generatedFilesHeading')}</Text>
                {generatedFiles.slice(0, 8).map((f) => (
                  <Pressable
                    key={`gf-${f.id}`}
                    onPress={() =>
                      setPending((prev) => [
                        ...prev,
                        {
                          filename: f.filename,
                          sizeLabel: `${Math.max(1, Math.round(f.sizeBytes / 1024))} KB`,
                          spec: { fileId: f.id },
                        },
                      ])
                    }
                    style={({ pressed }) => [styles.pickRow, pressed && { backgroundColor: colors.hover }]}
                  >
                    <FileText size={13} color={colors.textFaint} strokeWidth={1.75} />
                    <Text style={[styles.pickRowText, { color: colors.text }]} numberOfLines={1}>
                      {f.filename}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}

        {/* Action row */}
        <View style={styles.btnRow}>
          {editing ? (
            <>
              <Pressable
                onPress={() => void save()}
                disabled={busy !== null}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  { backgroundColor: colors.send, opacity: pressed || busy ? 0.78 : 1 },
                ]}
              >
                {busy === 'saving' ? (
                  <ActivityIndicator size="small" color={colors.sendInk} />
                ) : (
                  <Check size={14} color={colors.sendInk} strokeWidth={2.2} />
                )}
                <Text style={[styles.primaryBtnText, { color: colors.sendInk }]}>{t('saveToGmail')}</Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  setEditing(false);
                  setEditTo(view.to);
                  setEditSubject(view.subject);
                  setEditBody(view.body);
                  setActionError(null);
                }}
                disabled={busy !== null}
                style={({ pressed }) => [styles.ghostBtn, pressed && { backgroundColor: colors.hover }]}
              >
                <Text style={[styles.ghostBtnText, { color: colors.textMuted }]}>{tc('cancel')}</Text>
              </Pressable>
            </>
          ) : (
            <>
              {chatId ? (
                <Pressable
                  onPress={() => setAttachOpen((o) => !o)}
                  disabled={busy !== null}
                  style={({ pressed }) => [
                    styles.outlineBtn,
                    { borderColor: colors.borderStrong, backgroundColor: pressed ? colors.hover : 'transparent' },
                  ]}
                >
                  <Paperclip size={13.5} color={colors.textMuted} strokeWidth={1.85} />
                  <Text style={[styles.outlineBtnText, { color: colors.textMuted }]}>{t('attachShort')}</Text>
                </Pressable>
              ) : null}
              <Pressable
                onPress={() => setEditing(true)}
                disabled={busy !== null || !!view.attachmentsReadFailed}
                style={({ pressed }) => [
                  styles.ghostBtn,
                  pressed && { backgroundColor: colors.hover },
                  (busy !== null || view.attachmentsReadFailed) && { opacity: 0.45 },
                ]}
              >
                <Pencil size={13.5} color={colors.textMuted} strokeWidth={1.85} />
                <Text style={[styles.ghostBtnText, { color: colors.textMuted }]}>{t('edit')}</Text>
              </Pressable>
              <View style={styles.flexSpacer} />
              <Pressable
                onPress={() => void send()}
                disabled={busy !== null}
                style={({ pressed }) => [
                  styles.primaryBtn,
                  { backgroundColor: colors.send, opacity: pressed || busy ? 0.78 : 1 },
                ]}
              >
                {busy === 'sending' ? (
                  <ActivityIndicator size="small" color={colors.sendInk} />
                ) : (
                  <Send size={13.5} color={colors.sendInk} strokeWidth={2} />
                )}
                <Text style={[styles.primaryBtnText, { color: colors.sendInk }]}>{t('send')}</Text>
              </Pressable>
            </>
          )}
        </View>
      </View>
    </View>
  );
});

// ── 2. In-Band [SEND_EMAIL] Card ────────────────────────────────────────────

export interface InlineEmailDraftCardProps {
  draft: EmailDraft;
  chatId?: string;
  messageId?: string;
  sentAt?: string;
}

export const InlineEmailDraftCard = React.memo(function InlineEmailDraftCard({
  draft,
  chatId,
  messageId,
  sentAt,
}: InlineEmailDraftCardProps) {
  const { google } = useAuth();
  const { colors, dark } = useTheme();
  const t = useT('chat');
  const tc = useT('common');

  const [accounts, setAccounts] = useState<GoogleAccount[]>([]);
  const [selectedLabel, setSelectedLabel] = useState<string | undefined>(undefined);
  const [editing, setEditing] = useState(false);
  const [to, setTo] = useState(draft.to);
  const [cc, setCc] = useState(draft.cc ?? '');
  const [bcc, setBcc] = useState(draft.bcc ?? '');
  const [subject, setSubject] = useState(draft.subject);
  const [body, setBody] = useState(draft.body);
  const [localState, setLocalState] = useState<'idle' | 'sending' | 'sent' | 'cancelled'>('idle');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void google
      .listAccounts()
      .then((list) => {
        if (!alive) return;
        setAccounts(list);
        if (list.length > 0) setSelectedLabel((prev) => prev ?? list[0].label);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [google]);

  const effectiveState = resolveEmailCardState(sentAt, localState);

  const handleSend = async () => {
    if (!to.trim()) {
      setError(t('emailFieldsRequired'));
      return;
    }
    setLocalState('sending');
    setError(null);
    try {
      const res = await google.sendEmail({
        to: to.trim(),
        subject: subject.trim(),
        body,
        ...(cc.trim() ? { cc: cc.trim() } : {}),
        ...(bcc.trim() ? { bcc: bcc.trim() } : {}),
        ...(selectedLabel ? { label: selectedLabel } : {}),
        ...(chatId ? { chatId } : {}),
        ...(messageId ? { messageId } : {}),
      });
      if (!res.success) {
        setLocalState('idle');
        setError(res.error ?? t('emailSendFailed'));
        return;
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      setLocalState('sent');
    } catch (err) {
      setLocalState('idle');
      setError(err instanceof Error ? err.message : t('emailSendFailed'));
    }
  };

  if (effectiveState === 'sent') {
    return (
      <View
        style={[
          styles.sentBanner,
          {
            backgroundColor: dark ? 'rgba(34,197,94,0.14)' : '#F0FDF4',
            borderColor: dark ? 'rgba(74,222,128,0.35)' : '#BBF7D0',
          },
        ]}
      >
        <Check size={17} color={colors.success} strokeWidth={2.2} />
        <View style={styles.sentTextWrap}>
          <Text style={[styles.sentTitle, { color: colors.success }]}>{t('emailSentTitle')}</Text>
          <Text style={[styles.sentSub, { color: colors.textMuted }]} numberOfLines={1}>
            {t('emailTo')}: {to}
          </Text>
        </View>
      </View>
    );
  }

  if (effectiveState === 'cancelled') {
    return (
      <View style={[styles.statusShell, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
        <X size={15} color={colors.textFaint} strokeWidth={2} />
        <Text style={[styles.statusText, { color: colors.textFaint }]}>{t('emailCancelled')}</Text>
      </View>
    );
  }

  return (
    <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
      <View style={[styles.header, { backgroundColor: colors.bg2, borderBottomColor: colors.border }]}>
        <Mail size={14.5} color={colors.textMuted} strokeWidth={1.85} />
        <Text style={[styles.headerTitle, { color: colors.text }]}>{t('emailDraftTitle')}</Text>
      </View>

      <View style={styles.body}>
        {error ? (
          <View
            style={[
              styles.alertBox,
              {
                backgroundColor: dark ? 'rgba(239,68,68,0.14)' : '#FEF2F2',
                borderColor: dark ? 'rgba(248,113,113,0.35)' : '#FECACA',
              },
            ]}
          >
            <AlertCircle size={14} color={colors.danger} strokeWidth={2} />
            <Text style={[styles.alertText, { color: colors.danger }]}>{error}</Text>
          </View>
        ) : null}

        {accounts.length > 1 ? (
          <View style={styles.accountPickerWrap}>
            <Text style={[styles.fieldLabel, { color: colors.textFaint }]}>{t('emailFrom')}</Text>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.accountPills}>
              {accounts.map((acc) => {
                const active = selectedLabel === acc.label;
                return (
                  <Pressable
                    key={acc.id}
                    onPress={() => setSelectedLabel(acc.label)}
                    style={[
                      styles.accountPill,
                      {
                        borderColor: active ? colors.accent : colors.border,
                        backgroundColor: active ? colors.accentSoft : colors.bg,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.accountPillText,
                        { color: active ? colors.text : colors.textMuted, fontWeight: active ? '600' : '400' },
                      ]}
                      numberOfLines={1}
                    >
                      {acc.label}
                      {acc.email ? ` (${acc.email})` : ''}
                    </Text>
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        ) : null}

        {editing ? (
          <View style={styles.form}>
            <Text style={[styles.fieldLabel, { color: colors.textFaint }]}>{t('emailTo')}</Text>
            <TextInput
              value={to}
              onChangeText={setTo}
              autoCapitalize="none"
              keyboardType="email-address"
              style={[styles.input, { color: colors.text, backgroundColor: colors.bg, borderColor: colors.border }]}
            />
            {cc || draft.cc ? (
              <>
                <Text style={[styles.fieldLabel, { color: colors.textFaint }]}>{t('emailCc')}</Text>
                <TextInput
                  value={cc}
                  onChangeText={setCc}
                  autoCapitalize="none"
                  keyboardType="email-address"
                  style={[styles.input, { color: colors.text, backgroundColor: colors.bg, borderColor: colors.border }]}
                />
              </>
            ) : null}
            {bcc || draft.bcc ? (
              <>
                <Text style={[styles.fieldLabel, { color: colors.textFaint }]}>{t('emailBcc')}</Text>
                <TextInput
                  value={bcc}
                  onChangeText={setBcc}
                  autoCapitalize="none"
                  keyboardType="email-address"
                  style={[styles.input, { color: colors.text, backgroundColor: colors.bg, borderColor: colors.border }]}
                />
              </>
            ) : null}
            <Text style={[styles.fieldLabel, { color: colors.textFaint }]}>{t('emailSubject')}</Text>
            <TextInput
              value={subject}
              onChangeText={setSubject}
              style={[styles.input, { color: colors.text, backgroundColor: colors.bg, borderColor: colors.border }]}
            />
            <Text style={[styles.fieldLabel, { color: colors.textFaint }]}>{t('emailBody')}</Text>
            <TextInput
              value={body}
              onChangeText={setBody}
              multiline
              textAlignVertical="top"
              style={[
                styles.input,
                styles.textarea,
                { color: colors.text, backgroundColor: colors.bg, borderColor: colors.border },
              ]}
            />
          </View>
        ) : (
          <View style={styles.previewWrap}>
            <View style={styles.metaLine}>
              <Text style={[styles.metaKey, { color: colors.textFaint }]}>{t('emailTo')}</Text>
              <Text style={[styles.metaVal, { color: colors.text }]} selectable>
                {to}
              </Text>
            </View>
            {cc ? (
              <View style={styles.metaLine}>
                <Text style={[styles.metaKey, { color: colors.textFaint }]}>{t('emailCc')}</Text>
                <Text style={[styles.metaVal, { color: colors.text }]} selectable>
                  {cc}
                </Text>
              </View>
            ) : null}
            {bcc ? (
              <View style={styles.metaLine}>
                <Text style={[styles.metaKey, { color: colors.textFaint }]}>{t('emailBcc')}</Text>
                <Text style={[styles.metaVal, { color: colors.text }]} selectable>
                  {bcc}
                </Text>
              </View>
            ) : null}
            <View style={styles.metaLine}>
              <Text style={[styles.metaKey, { color: colors.textFaint }]}>{t('emailSubject')}</Text>
              <Text style={[styles.metaVal, styles.metaSubject, { color: colors.text }]} selectable>
                {subject}
              </Text>
            </View>
            <View style={[styles.bodyDivider, { borderTopColor: colors.border }]}>
              <Text style={[styles.emailBodyText, { color: colors.textMuted }]} selectable>
                {body}
              </Text>
            </View>
          </View>
        )}

        <View style={styles.btnRow}>
          {editing ? (
            <>
              <Pressable
                onPress={() => setEditing(false)}
                style={({ pressed }) => [
                  styles.outlineBtn,
                  { borderColor: colors.borderStrong, backgroundColor: pressed ? colors.hover : 'transparent' },
                ]}
              >
                <Check size={13.5} color={colors.text} strokeWidth={2} />
                <Text style={[styles.outlineBtnText, { color: colors.text }]}>{tc('done')}</Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  setTo(draft.to);
                  setCc(draft.cc ?? '');
                  setBcc(draft.bcc ?? '');
                  setSubject(draft.subject);
                  setBody(draft.body);
                }}
                style={({ pressed }) => [styles.ghostBtn, pressed && { backgroundColor: colors.hover }]}
              >
                <RotateCcw size={13} color={colors.textMuted} strokeWidth={1.85} />
                <Text style={[styles.ghostBtnText, { color: colors.textMuted }]}>{t('reset')}</Text>
              </Pressable>
            </>
          ) : (
            <>
              <Pressable
                onPress={() => setEditing(true)}
                disabled={effectiveState === 'sending'}
                style={({ pressed }) => [styles.ghostBtn, pressed && { backgroundColor: colors.hover }]}
              >
                <Pencil size={13.5} color={colors.textMuted} strokeWidth={1.85} />
                <Text style={[styles.ghostBtnText, { color: colors.textMuted }]}>{t('edit')}</Text>
              </Pressable>
              <Pressable
                onPress={() => setLocalState('cancelled')}
                disabled={effectiveState === 'sending'}
                style={({ pressed }) => [styles.ghostBtn, pressed && { backgroundColor: colors.hover }]}
              >
                <Text style={[styles.ghostBtnText, { color: colors.textFaint }]}>{tc('cancel')}</Text>
              </Pressable>
            </>
          )}
          <View style={styles.flexSpacer} />
          <Pressable
            onPress={() => void handleSend()}
            disabled={effectiveState === 'sending'}
            style={({ pressed }) => [
              styles.primaryBtn,
              { backgroundColor: colors.send, opacity: pressed || effectiveState === 'sending' ? 0.78 : 1 },
            ]}
          >
            {effectiveState === 'sending' ? (
              <ActivityIndicator size="small" color={colors.sendInk} />
            ) : (
              <Send size={13.5} color={colors.sendInk} strokeWidth={2} />
            )}
            <Text style={[styles.primaryBtnText, { color: colors.sendInk }]}>{t('send')}</Text>
          </Pressable>
        </View>
      </View>
    </View>
  );
});

// ── 3. iMessage Confirm-Before-Send Modal ───────────────────────────────────

export interface ImessageDraftPayload {
  to?: string;
  displayName?: string;
  text: string;
  resolved?: boolean;
  decisionId?: string;
}

export function ImessageDraftModal({
  draft,
  onClose,
  onSent,
}: {
  draft: ImessageDraftPayload | null;
  onClose: () => void;
  onSent?: (to: string) => void;
}) {
  const { imessage } = useAuth();
  const { colors, dark } = useTheme();
  const t = useT('chat');
  const tc = useT('common');

  const [to, setTo] = useState('');
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!draft) return;
    setTo(draft.to ?? draft.displayName ?? '');
    setText(draft.text ?? '');
    setError(null);
  }, [draft]);

  if (!draft) return null;

  const handleDismiss = () => {
    if (draft.decisionId) {
      void imessage.draftOutcome(draft.decisionId, 'declined').catch(() => {});
    }
    onClose();
  };

  const handleSend = async () => {
    if (!to.trim() || !text.trim() || sending) return;
    setSending(true);
    setError(null);
    try {
      await imessage.send(to.trim(), text.trim(), { decisionId: draft.decisionId });
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      onSent?.(to.trim());
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('imessageSendFailed'));
    } finally {
      setSending(false);
    }
  };

  return (
    <Modal visible animationType="fade" transparent onRequestClose={handleDismiss}>
      <KeyboardAvoidingView
        style={styles.modalOverlay}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      >
        <View style={[styles.modalCard, { backgroundColor: colors.raised, borderColor: colors.border }]}>
          <View style={styles.modalHeader}>
            <MessageSquare size={17} color={colors.accent} strokeWidth={1.85} />
            <Text style={[styles.modalTitle, { color: colors.text }]}>{t('imessageDraftTitle')}</Text>
            <Pressable onPress={handleDismiss} style={styles.iconBtn} hitSlop={8}>
              <X size={18} color={colors.textFaint} strokeWidth={2} />
            </Pressable>
          </View>
          <Text style={[styles.modalSubtitle, { color: colors.textMuted }]}>
            {t('imessageDraftSubtitle')}
          </Text>

          {draft.resolved === false ? (
            <View
              style={[
                styles.alertBox,
                {
                  backgroundColor: dark ? 'rgba(245,158,11,0.14)' : '#FFFBEB',
                  borderColor: dark ? 'rgba(251,191,36,0.35)' : '#FDE68A',
                },
              ]}
            >
              <AlertCircle size={14} color={colors.warning} strokeWidth={2} />
              <Text style={[styles.alertText, { color: colors.warning }]}>
                {t('imessageUnresolvedContact')}
              </Text>
            </View>
          ) : null}

          {error ? (
            <View
              style={[
                styles.alertBox,
                {
                  backgroundColor: dark ? 'rgba(239,68,68,0.14)' : '#FEF2F2',
                  borderColor: dark ? 'rgba(248,113,113,0.35)' : '#FECACA',
                },
              ]}
            >
              <AlertCircle size={14} color={colors.danger} strokeWidth={2} />
              <Text style={[styles.alertText, { color: colors.danger }]}>{error}</Text>
            </View>
          ) : null}

          <View style={styles.form}>
            <Text style={[styles.fieldLabel, { color: colors.textFaint }]}>{t('emailTo')}</Text>
            <TextInput
              value={to}
              onChangeText={setTo}
              autoCapitalize="none"
              placeholder="+1..."
              placeholderTextColor={colors.textFaint}
              style={[styles.input, { color: colors.text, backgroundColor: colors.bg, borderColor: colors.border }]}
            />
            <Text style={[styles.fieldLabel, { color: colors.textFaint }]}>{t('imessageBody')}</Text>
            <TextInput
              value={text}
              onChangeText={setText}
              multiline
              textAlignVertical="top"
              style={[
                styles.input,
                styles.imsgTextarea,
                { color: colors.text, backgroundColor: colors.bg, borderColor: colors.border },
              ]}
            />
          </View>

          <View style={styles.btnRow}>
            <Pressable
              onPress={handleDismiss}
              disabled={sending}
              style={({ pressed }) => [styles.ghostBtn, pressed && { backgroundColor: colors.hover }]}
            >
              <Text style={[styles.ghostBtnText, { color: colors.textMuted }]}>{tc('cancel')}</Text>
            </Pressable>
            <View style={styles.flexSpacer} />
            <Pressable
              onPress={() => void handleSend()}
              disabled={sending || !to.trim() || !text.trim()}
              style={({ pressed }) => [
                styles.primaryBtn,
                {
                  backgroundColor: colors.send,
                  opacity: pressed || sending || !to.trim() || !text.trim() ? 0.6 : 1,
                },
              ]}
            >
              {sending ? (
                <ActivityIndicator size="small" color={colors.sendInk} />
              ) : (
                <Send size={13.5} color={colors.sendInk} strokeWidth={2} />
              )}
              <Text style={[styles.primaryBtnText, { color: colors.sendInk }]}>{t('send')}</Text>
            </Pressable>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  card: {
    marginTop: 10,
    borderRadius: 14,
    borderWidth: 1,
    overflow: 'hidden',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 13,
    paddingVertical: 9,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  headerTitle: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  accountLabel: {
    marginLeft: 'auto',
    fontSize: 11.5,
    maxWidth: '55%',
  },
  body: {
    padding: 13,
    gap: 10,
  },
  sentBanner: {
    marginTop: 10,
    borderRadius: 13,
    borderWidth: 1,
    paddingHorizontal: 13,
    paddingVertical: 11,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  sentTextWrap: { flex: 1, minWidth: 0 },
  sentTitle: { fontSize: 13.5, fontWeight: '600' },
  sentSub: { fontSize: 12, marginTop: 1 },
  statusShell: {
    marginTop: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  statusText: { fontSize: 12.5 },
  alertBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 7,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  alertText: { flex: 1, fontSize: 12, lineHeight: 17 },
  previewWrap: { gap: 5 },
  metaLine: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  metaKey: { width: 54, fontSize: 12, paddingTop: 1 },
  metaVal: { flex: 1, fontSize: 13.5, lineHeight: 19 },
  metaSubject: { fontWeight: '600' },
  bodyDivider: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 9, marginTop: 4 },
  emailBodyText: { fontSize: 13, lineHeight: 19 },
  form: { gap: 6 },
  fieldLabel: { fontSize: 11.5, fontWeight: '500' },
  input: {
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 14,
  },
  textarea: { minHeight: 120 },
  imsgTextarea: { minHeight: 82 },
  attachList: { gap: 5 },
  attachRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    borderRadius: 9,
    borderWidth: 1,
    paddingHorizontal: 9,
    paddingVertical: 7,
  },
  attachName: { flex: 1, fontSize: 12.5 },
  attachDrawer: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    gap: 8,
  },
  attachGroup: { gap: 4 },
  pickRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 7,
    paddingVertical: 6,
    borderRadius: 7,
  },
  pickRowText: { flex: 1, fontSize: 12.5 },
  accountPickerWrap: { gap: 5 },
  accountPills: { gap: 6 },
  accountPill: {
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
    maxWidth: 230,
  },
  accountPillText: { fontSize: 12 },
  btnRow: { flexDirection: 'row', alignItems: 'center', gap: 7, paddingTop: 2 },
  flexSpacer: { flex: 1 },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderRadius: 9,
    paddingHorizontal: 13,
    paddingVertical: 8,
    minHeight: 34,
  },
  primaryBtnText: { fontSize: 13, fontWeight: '600' },
  outlineBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 10,
    paddingVertical: 7,
    minHeight: 34,
  },
  outlineBtnText: { fontSize: 12.5, fontWeight: '500' },
  ghostBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 9,
    paddingHorizontal: 9,
    paddingVertical: 7,
    minHeight: 34,
  },
  ghostBtnText: { fontSize: 12.5, fontWeight: '500' },
  iconBtn: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center', borderRadius: 8 },
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.52)',
    justifyContent: 'center',
    paddingHorizontal: 18,
  },
  modalCard: {
    borderRadius: 18,
    borderWidth: 1,
    padding: 16,
    gap: 10,
  },
  modalHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  modalTitle: { flex: 1, fontSize: 16, fontWeight: '600' },
  modalSubtitle: { fontSize: 12.5, lineHeight: 18 },
});
