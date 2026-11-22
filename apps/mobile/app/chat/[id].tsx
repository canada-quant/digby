/**
 * Chat detail — the M0 streaming surface.
 *
 * Loads the transcript (GET /api/ai-chats/:id), then LIVE-streams the run over
 * SSE via @digby/api's sendMessageStream (expo/fetch body reader, Bearer auth
 * on both the /stream/register leg and the /stream?streamToken= leg — pinned
 * by backend route-posture tests). Markdown/code render through
 * react-native-enriched-markdown (StreamingConfig keeps partial-code-fence
 * rendering sane mid-stream). Image attachments upload via the existing
 * POST /api/crossmodel/upload (base64 JSON) and ride the send as uploadIds.
 *
 * Roadmap §3.2 item 3 (backgrounding) is M1: this screen keeps the stream
 * open for the session's lifetime; AppState handling lands with push.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  DeviceEventEmitter,
  FlatList,
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useLocalSearchParams, useNavigation } from 'expo-router';
import * as ExpoImagePicker from 'expo-image-picker';
import { Linking } from 'react-native';
import { EnrichedMarkdownText } from 'react-native-enriched-markdown';
import { useAuth } from '../../lib/auth-context';
import { noteChatRunCompleted } from '../../lib/push-soft-prompt';
import {
  sendMessageStream,
  uploadImage,
  ApiError,
  fetchReports,
} from '@digby/api';
import { REPORT_REASONS } from '@digby/api';
import type { SseEvent, StreamHandle, ReportReason } from '@digby/api';
import { translate, useT } from '../../lib/i18n';
import { useTheme } from '../../lib/theme';
import { takePendingSend } from '../../lib/pending-send';

/** Support contact (guideline 1.2/1.4 — reviewer-reachable contact surface). */
const SUPPORT_EMAIL = 'digby@digby.ai';

/** Human labels for the report reasons (REPORT_REASONS order), in the app language. */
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

/** One rendered row: a persisted message, or the in-flight live turn. */
interface ChatRow {
  key: string;
  role: 'user' | 'assistant';
  text: string;
  /** The DB message id — set for rows loaded from the transcript (reporting). */
  messageId?: string;
  /** Pending image attachments shown as thumbnails (user rows). */
  images?: { uri: string }[];
}

/** A picked-but-not-yet-sent attachment. */
interface PendingImage {
  localUri: string;
  filename: string;
  mimeType: string;
  base64: string;
  uploadId?: string; // set once uploaded
}

export default function ChatDetail() {
  const { crossChats, api } = useAuth();
  const { id, draft: draftParam } = useLocalSearchParams<{ id: string; draft?: string }>();
  const navigation = useNavigation();
  const t = useT('chat');
  const tc = useT('common');
  const { colors } = useTheme();

  const [rows, setRows] = useState<ChatRow[] | null>(null);
  const [title, setTitle] = useState<string>(t('title'));
  const [error, setError] = useState<string | undefined>();
  // digby://new-chat?text= pre-fills the composer; the USER sends it.
  const [draft, setDraft] = useState(typeof draftParam === 'string' ? draftParam.slice(0, 8000) : '');
  const [pending, setPending] = useState<PendingImage[]>([]);
  const [sending, setSending] = useState(false);
  const [liveProgress, setLiveProgress] = useState<string | undefined>();

  const streamRef = useRef<StreamHandle | null>(null);
  const listRef = useRef<FlatList<ChatRow>>(null);
  // True while a live run is expected on this screen (set on send, cleared on
  // terminal/background) — gates the foreground RE-ATTACH: no run → no attach.
  const chatRunActiveRef = useRef(false);
  // The CURRENT live row's key — unique per turn (review B2: a constant
  // 'live' key meant a turn that ended without `complete` left a stale row
  // and the NEXT turn created a second one → duplicate FlatList keys).
  const liveKeyRef = useRef<string | null>(null);

  // Wire expo/fetch as the streaming transport once — the SDK-57 native
  // streaming fetch (resp.body.getReader()). @digby/api is transport-agnostic;
  // this is the ONE mobile-specific injection point.
  const streamClient = api;

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        setError(undefined);
        // /api/crossmodel/chats/:id — the SAME table the stream's chatId
        // resolves (crossModelChat). The legacy /api/ai-chats surface 404s
        // on stream sends.
        const chat = await crossChats.get(id);
        if (cancelled) return;
        setTitle(chat.title);
        setRows(
          (Array.isArray(chat.messages) ? chat.messages : []).map((m, i) => ({
            key: m.id ?? `${m.role}-${i}`,
            role: m.role === 'user' ? 'user' : 'assistant',
            text: m.content,
            messageId: m.id,
          }))
        );
      } catch (err) {
        if (!cancelled) setError(t('loadFailed'));
      }
    })();
    return () => {
      cancelled = true;
      streamRef.current?.dispose();
    };
  }, [crossChats, id]);

  useEffect(() => {
    navigation.setOptions({ title });
  }, [navigation, title]);

  // ── M1 backgrounding/reconnect (roadmap §3.2 item 3) ──────────────────────
  // iOS suspends the app and kills sockets seconds after backgrounding; Android
  // 15 cuts background network in 3–5s. Pattern: CLOSE the stream on
  // background (the run survives server-side — detached runs; push carries the
  // "finished" signal), then on foreground RE-ATTACH to the live run and resync
  // the transcript from REST (the source of truth). Declared BEFORE onEvent —
  // it closes over the callback via a ref set after definition.
  const onEventRef = useRef<(ev: SseEvent) => void>(() => {});

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        // Foreground: resync the transcript from REST unconditionally (the
        // run may have finished while backgrounded — push or not), then
        // re-attach IF a run is still live.
        (async () => {
          try {
            const chat = await crossChats.get(id);
            setTitle(chat.title);
            setRows(
              (Array.isArray(chat.messages) ? chat.messages : []).map((m, i) => ({
                key: m.id ?? `${m.role}-${i}`,
                role: m.role === 'user' ? 'user' : 'assistant',
                text: m.content,
              }))
            );
          } catch { /* offline — the next foreground retries */ }
          // Live run → tail it (attachChatStream is viewer-only; a disconnect
          // never cancels the run).
          if (chatRunActiveRef.current && !streamRef.current) {
            try {
              const { attachChatStream } = await import('@digby/api');
              const handle = await attachChatStream(streamClient, id, (ev) => onEventRef.current(ev));
              if (!streamRef.current) streamRef.current = handle;
              else handle.dispose();
            } catch { /* attach is best-effort */ }
          }
        })();
      } else if (state === 'background') {
        // Background: close the viewer stream (sockets die anyway); the run
        // keeps executing server-side.
        streamRef.current?.dispose();
        streamRef.current = null;
      }
    });
    return () => sub.remove();
  }, [crossChats, id, streamClient]);

  const onEvent = useCallback((ev: SseEvent) => {
    if (ev.type === 'chunk') {
      const delta = (ev as { type: 'chunk'; data: { content: string } }).data?.content ?? '';
      if (!delta) return;
      setRows((prev) => {
        const next = prev ?? [];
        const liveKey = liveKeyRef.current;
        if (!liveKey) return next; // no live turn — drop stray chunks
        const idx = next.findIndex((r) => r.key === liveKey);
        if (idx !== -1) {
          const row = next[idx];
          return [...next.slice(0, idx), { ...row, text: row.text + delta }, ...next.slice(idx + 1)];
        }
        return [...next, { key: liveKey, role: 'assistant', text: delta }];
      });
    } else if (ev.type === 'progress') {
      const p = ev as { type: 'progress'; data: { message: string } };
      setLiveProgress(p.data?.message || undefined);
    } else if (ev.type === 'error') {
      const e = ev as { type: 'error'; data: { message: string } };
      setLiveProgress(undefined);
      chatRunActiveRef.current = false;
      freezeLiveRow();
      Alert.alert(translate('common', 'errorTitle'), e.data?.message || translate('chat', 'streamError'));
    } else if (ev.type === 'complete') {
      setLiveProgress(undefined);
      chatRunActiveRef.current = false;
      freezeLiveRow();
      // M1.5 item G — the value moment for the notification soft-prompt:
      // the overlay (root layout) asks once per install on the first
      // completed run; this screen never handles the prompt itself.
      noteChatRunCompleted();
    }
  }, []);

  // The AppState foreground re-attach routes events through this ref (declared
  // above onEvent to avoid a use-before-declaration — see the M1 note there).
  onEventRef.current = onEvent;

  /** Freeze the live row into a stable unique key (terminal or error path). */
  const freezeLiveRow = useCallback(() => {
    const liveKey = liveKeyRef.current;
    if (!liveKey) return;
    liveKeyRef.current = null;
    setRows((prev) => {
      const next = prev ?? [];
      const idx = next.findIndex((r) => r.key === liveKey);
      if (idx === -1) return next;
      const row = next[idx];
      return [...next.slice(0, idx), { ...row, key: `a-${liveKey}` }, ...next.slice(idx + 1)];
    });
  }, []);

  const send = useCallback(async (override?: string) => {
    const message = (override ?? draft).trim();
    if ((!message && pending.length === 0) || sending) return;
    setSending(true);
    setError(undefined);

    // 1. Upload pending images (base64 JSON — the browser path's shape).
    let uploadIds: string[] | undefined;
    if (pending.length > 0) {
      try {
        const uploaded = await Promise.all(
          pending.map((img) =>
            img.uploadId
              ? Promise.resolve(img.uploadId)
              : uploadImage(streamClient, {
                  filename: img.filename,
                  mimeType: img.mimeType,
                  base64: img.base64,
                }).then((r) => r.uploadId)
          )
        );
        uploadIds = uploaded;
      } catch (err) {
        setSending(false);
        Alert.alert(tc('errorTitle'), err instanceof ApiError ? err.message : t('uploadFailed'));
        return;
      }
    }

    // 2. Render the user row immediately (optimistic).
    setRows((prev) => [
      ...(prev ?? []),
      {
        key: `u-${Date.now()}`,
        role: 'user',
        text: message,
        images: pending.map((p) => ({ uri: p.localUri })),
      },
    ]);
    setDraft('');
    setPending([]);
    setLiveProgress(t('thinking')); // status voice (2026-10-04) — the server's lines follow (backend chat-agent/status-voice.ts)

    // 3. Send + stream (Bearer on both legs; chat-title→id handled server-side).
    try {
      // Start a NEW live turn: unique key (review B2), cleared on freeze. A
      // live run is now expected — the foreground re-attach will tail it if
      // the app backgrounds mid-run.
      liveKeyRef.current = `live-${Date.now()}`;
      chatRunActiveRef.current = true;
      const { stream } = await sendMessageStream(
        streamClient,
        { message, chatId: id, uploadIds },
        onEvent
      );
      streamRef.current = stream;
      await stream.done;
    } catch (err) {
      // A 401 that survived refresh, or a register failure — surface it.
      const msg =
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : t('sendFailed');
      setRows((prev) => [...(prev ?? []), { key: `e-${Date.now()}`, role: 'assistant', text: `⚠︎ ${msg}` }]);
    } finally {
      freezeLiveRow();
      setSending(false);
      setLiveProgress(undefined);
      streamRef.current = null;
    }
  }, [draft, pending, sending, id, onEvent, freezeLiveRow, streamClient, t, tc]);

  // "Ask Digby" (iOS Shortcut, verified in app/intent/[id].tsx): send the
  // handed-over text once the transcript has loaded — an in-memory hand-over,
  // never a URL parameter.
  const autoSent = useRef(false);
  useEffect(() => {
    if (autoSent.current || rows === null) return;
    autoSent.current = true;
    const text = takePendingSend(String(id));
    if (text) void send(text);
  }, [rows, id, send]);

  // ── Report content (M2-prep — guidelines 1.2/1.4) ──────────────────────────
  // Long-press any transcript message → Alert with the reason vocabulary →
  // POST /api/crossmodel/reports. Reports only transcript rows that carry a
  // DB message id (live rows finalize before they are reportable).
  const reportMessage = useCallback(
    (row: ChatRow) => {
      if (!row.messageId) {
        Alert.alert(t('reportTitle'), t('reportUnavailable'));
        return;
      }
      Alert.alert(
        t('reportTitle'),
        t('reportWhy'),
        [
          { text: tc('cancel'), style: 'cancel' },
          ...REPORT_REASONS.slice(0, 4).map((reason) => ({
            text: reasonLabel(reason),
            onPress: () => void fileReport(row, reason),
          })),
          {
            text: t('reportMore'),
            onPress: () =>
              Alert.alert(
                t('reportTitle'),
                t('reportWhy'),
                [
                  { text: tc('cancel'), style: 'cancel' },
                  ...REPORT_REASONS.slice(4).map((r) => ({
                    text: reasonLabel(r),
                    onPress: () => void fileReport(row, r),
                  })),
                ]
              ),
          },
        ]
      );
    },
    // fileReport is stable (uses refs + id); keep deps minimal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id, streamClient]
  );

  const fileReport = async (row: ChatRow, reason: ReportReason) => {
    try {
      const reports = fetchReports(streamClient);
      await reports.report({
        chatId: String(id),
        messageId: row.messageId!,
        reason,
        surface: 'mobile',
      });
      Alert.alert(t('reportedTitle'), t('reported'));
    } catch (err) {
      Alert.alert(tc('errorTitle'), err instanceof ApiError ? err.message : t('reportFailed'));
    }
  };

  const contactSupport = useCallback(() => {
    void Linking.openURL(
      `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(t('reportTitle'))}`
    ).catch(() => {
      Alert.alert(t('contactSupport'), t('emailUs', { email: SUPPORT_EMAIL }));
    });
  }, [t]);

  /** The report/contact entry point (guideline 1.2/1.4). */
  const openMenu = useCallback(() => {
    Alert.alert(
      t('options'),
      undefined,
      [
        {
          text: t('contactSupport'),
          onPress: () => void contactSupport(),
        },
        {
          text: t('reportLatest'),
          onPress: () => {
            const lastAssistant = [...(rows ?? [])].reverse().find((r) => r.role === 'assistant');
            if (lastAssistant) reportMessage(lastAssistant);
          },
        },
        { text: tc('cancel'), style: 'cancel' },
      ],
      { cancelable: true }
    );
  }, [rows, reportMessage, contactSupport, t, tc]);

  // Header menu (guidelines 1.2/1.4): report/contact surface is reachable
  // without a long-press too — a ⋯ entry opens the report+contact sheet.
  // (Lives AFTER openMenu's declaration.)
  useEffect(() => {
    navigation.setOptions({
      headerRight: () => (
        <Pressable onPress={openMenu} accessibilityLabel={t('options')} accessibilityRole="button" hitSlop={8} style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}>
          <Text style={[styles.menuDot, { color: colors.onHeader }]}>⋯</Text>
        </Pressable>
      ),
    });
  }, [navigation, openMenu, t, colors.onHeader]);

  const pickImage = useCallback(async () => {    try {
      const perm = await ExpoImagePicker.requestMediaLibraryPermissionsAsync();
      if (!perm.granted) {
        Alert.alert(t('attach'), t('photoPermission'));
        return;
      }
      const result = await ExpoImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 0.7,
        base64: true,
      });
      if (result.canceled || !result.assets?.length) return;
      const asset = result.assets[0];
      if (!asset.base64 || !asset.uri) return;
      const base64 = asset.base64;
      setPending((prev) => [
        ...prev,
        {
          localUri: asset.uri,
          filename: asset.fileName ?? `image-${Date.now()}.jpg`,
          mimeType: asset.mimeType ?? 'image/jpeg',
          base64,
        },
      ]);
    } catch {
      Alert.alert(tc('errorTitle'), t('pickFailed'));
    }
  }, [t, tc]);

  const data = rows ?? [];

  return (
    <KeyboardAvoidingView
      style={[styles.container, { backgroundColor: colors.bg }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={Platform.OS === 'ios' ? 88 : 0}
    >
      {error && rows === null ? (
        <View style={styles.empty}>
          <Text style={[styles.emptyTitle, { color: colors.text }]} accessibilityRole="header">{tc('errorTitle')}</Text>
          <Text style={[styles.emptyBody, { color: colors.textMuted }]}>{error}</Text>
        </View>
      ) : rows === null ? (
        <View style={styles.empty}>
          <ActivityIndicator size="large" color={colors.accent} accessibilityLabel={tc('loading')} />
        </View>
      ) : (
        <FlatList
          ref={listRef}
          data={data}
          keyExtractor={(item) => item.key}
          onContentSizeChange={() =>
            listRef.current?.scrollToEnd({ animated: true })
          }
          renderItem={({ item }) => (
            <Pressable
              onLongPress={() => reportMessage(item)}
              delayLongPress={350}
              accessibilityLabel={item.role === 'user' ? t('yourMessageA11y') : t('replyA11y')}
            >
              <View
                style={[
                  styles.bubble,
                  item.role === 'user' ? [styles.bubbleUser, { backgroundColor: colors.accent }] : [styles.bubbleOther, { backgroundColor: colors.surfaceAlt }],
                ]}
              >
                {item.images?.length ? (
                  <View style={styles.imageRow}>
                    {item.images.map((img, i) => (
                      <Image key={i} source={{ uri: img.uri }} style={styles.thumb} />
                    ))}
                  </View>
                ) : null}
                {item.role === 'assistant' ? (
                  <EnrichedMarkdownText
                    markdown={item.text}
                    streamingAnimation
                    streamingConfig={{ tableMode: 'progressive', codeBlockMode: 'progressive' }}
                    containerStyle={{ ...styles.markdownAssistant, color: colors.text }}
                  />
                ) : (
                  <Text style={[styles.messageUser, { color: colors.onAccent }]}>{item.text}</Text>
                )}
              </View>
            </Pressable>
          )}
          ListFooterComponent={
            liveProgress ? (
              <View style={styles.progressRow}>
                <ActivityIndicator size="small" color={colors.accent} />
                <Text style={[styles.progressText, { color: colors.accent }]} accessibilityLiveRegion="polite">{liveProgress}</Text>
              </View>
            ) : null
          }
          contentContainerStyle={{ padding: 16, gap: 10 }}
        />
      )}

      {/* Composer */}
      <View style={[styles.composer, { backgroundColor: colors.surface, borderTopColor: colors.border }]}>
        {pending.length > 0 ? (
          <View style={styles.pendingRow}>
            {pending.map((p, i) => (
              <View key={i} style={styles.pendingWrap}>
                <Image source={{ uri: p.localUri }} style={styles.thumb} />
                <Pressable
                  style={styles.pendingRemove}
                  accessibilityRole="button"
                  accessibilityLabel={t('removeAttachment')}
                  hitSlop={12}
                  onPress={() =>
                    setPending((prev) => prev.filter((_, j) => j !== i))
                  }
                >
                  <Text style={styles.pendingRemoveText}>×</Text>
                </Pressable>
              </View>
            ))}
          </View>
        ) : null}
        <View style={styles.composerRow}>
          <Pressable style={[styles.attachBtn, { backgroundColor: colors.surfaceAlt }]} onPress={pickImage} disabled={sending} accessibilityRole="button" accessibilityLabel={t('attach')}>
            <Text style={[styles.attachBtnText, { color: colors.text }]}>＋</Text>
          </Pressable>
          <TextInput
            style={[styles.input, { backgroundColor: colors.surfaceAlt, color: colors.text }]}
            placeholder={t('composerPlaceholder')}
            accessibilityLabel={t('composerPlaceholder')}
            placeholderTextColor={colors.textFaint}
            value={draft}
            onChangeText={setDraft}
            multiline
            editable={!sending}
          />
          <Pressable
            style={[styles.sendBtn, { backgroundColor: colors.accent }, sending && styles.sendBtnDisabled]}
            onPress={() => void send()}
            disabled={sending || (!draft.trim() && pending.length === 0)}
            accessibilityRole="button"
            accessibilityLabel={t('sendA11y')}
            accessibilityState={{ disabled: sending || (!draft.trim() && pending.length === 0), busy: sending }}
          >
            {sending ? (
              <ActivityIndicator size="small" color="#fff" />
            ) : (
              <Text style={[styles.sendBtnText, { color: colors.onAccent }]}>↑</Text>
            )}
          </Pressable>
        </View>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#fff' },
  menuDot: { color: '#fff', fontSize: 22, fontWeight: '600', lineHeight: 26, paddingHorizontal: 4 },
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 32,
    gap: 8,
  },
  emptyTitle: { fontSize: 18, fontWeight: '600', color: '#0F172A' },
  emptyBody: { fontSize: 14, color: '#64748B', textAlign: 'center' },
  bubble: { maxWidth: '85%', borderRadius: 14, padding: 12 },
  bubbleUser: { alignSelf: 'flex-end', backgroundColor: '#7C3AED' },
  bubbleOther: { alignSelf: 'flex-start', backgroundColor: '#F1F5F9' },
  messageUser: { fontSize: 15, lineHeight: 21, color: '#fff' },
  markdownAssistant: { fontSize: 15, color: '#0F172A' },
  imageRow: { flexDirection: 'row', gap: 6, marginBottom: 8, flexWrap: 'wrap' },
  thumb: { width: 64, height: 64, borderRadius: 8 },
  progressRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 6,
  },
  progressText: { fontSize: 13, color: '#7C3AED' },
  composer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: '#E2E8F0',
    padding: 10,
    paddingBottom: Platform.OS === 'ios' ? 24 : 12,
    backgroundColor: '#fff',
  },
  pendingRow: { flexDirection: 'row', gap: 8, marginBottom: 8 },
  pendingWrap: { position: 'relative' },
  pendingRemove: {
    position: 'absolute',
    top: -6,
    right: -6,
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: '#0F172A',
    alignItems: 'center',
    justifyContent: 'center',
  },
  pendingRemoveText: { color: '#fff', fontSize: 12, lineHeight: 14 },
  composerRow: { flexDirection: 'row', alignItems: 'flex-end', gap: 8 },
  attachBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: '#F1F5F9',
    alignItems: 'center',
    justifyContent: 'center',
  },
  attachBtnText: { fontSize: 20, color: '#0F172A', lineHeight: 24 },
  input: {
    flex: 1,
    minHeight: 40,
    maxHeight: 120,
    borderRadius: 20,
    backgroundColor: '#F1F5F9',
    paddingHorizontal: 14,
    paddingTop: 10,
    paddingBottom: 10,
    fontSize: 15,
    color: '#0F172A',
  },
  sendBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: '#7C3AED',
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendBtnDisabled: { opacity: 0.5 },
  sendBtnText: { color: '#fff', fontSize: 18, lineHeight: 22 },
});
