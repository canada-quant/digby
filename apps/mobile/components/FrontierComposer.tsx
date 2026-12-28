/**
 * FrontierComposer — Digby Frontier floating rounded-24px composer box
 * (matching frontend/app/digby/components/ChatComposer.tsx):
 *   - raised card, 1px hairline border, subtle shadow
 *   - pending image attachments strip inside the top of the card
 *   - borderless multiline TextInput on top
 *   - compact toolbar underneath: left = 34px outlined `+` attach circle;
 *     right = 36px solid Send (`ArrowUp`) or Stop (`Square`) circle.
 */

import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import {
  ArrowUp,
  AudioLines,
  ChevronRight,
  CornerUpRight,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Ghost,
  ListEnd,
  Mic,
  MicOff,
  NotebookPen,
  Plus,
  Square,
  Volume2,
  X,
} from 'lucide-react-native';
import type { AttachedNoteItem, Project, SavedPrompt } from '@digby/api';
import type { HandsFreePhase } from '../lib/voice-helpers';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';

export interface PendingImageAttachment {
  localUri: string;
  filename: string;
  mimeType: string;
  base64: string;
  uploadId?: string;
}

export interface FrontierComposerProps {
  draft: string;
  onChangeDraft: (text: string) => void;
  placeholder: string;
  pending: PendingImageAttachment[];
  onRemovePending: (index: number) => void;
  onPickImage: () => void;
  onSend: () => void;
  /** Stop the live run and send the current draft immediately (mirrors web ChatComposer onInterrupt). */
  onInterrupt?: () => void;
  onStop?: () => void;
  /** True while an assistant reply is currently streaming (typing, attaching, mic & queuing stay enabled). */
  isStreaming: boolean;
  /** Brief pre-send / attachment-upload / queue-register submission in flight. */
  submitPending?: boolean;
  /** @deprecated Backwards-compatible alias for `isStreaming`; never locks text entry. */
  sending?: boolean;
  stopping?: boolean;
  bottomInset: number;
  variant?: 'home' | 'chat';
  folderBreadcrumbs?: Project[];
  onClearFolder?: () => void;
  savedPrompts?: SavedPrompt[];
  /** Optional Ghost mode quick-toggle (Home + plain chats — omitted for workspace sessions). */
  ghostOn?: boolean;
  onToggleGhost?: () => void;
  /** Native microphone dictation + Hands-free voice controls. */
  isRecording?: boolean;
  isTranscribing?: boolean;
  recordingSeconds?: number;
  audioLevel?: number;
  onToggleMic?: () => void;
  onCancelMic?: () => void;
  handsFreeActive?: boolean;
  handsFreePhase?: HandsFreePhase;
  onToggleHandsFree?: () => void;
  /** CHAT-15 attached notes chips above composer. */
  attachedNotes?: AttachedNoteItem[];
  onOpenNote?: (noteId: string) => void;
  onDetachNote?: (noteId: string) => void;
}

export function FrontierComposer({
  draft,
  onChangeDraft,
  placeholder,
  pending,
  onRemovePending,
  onPickImage,
  onSend,
  onInterrupt,
  onStop,
  isStreaming,
  submitPending = false,
  sending: _sending = false,
  stopping,
  bottomInset,
  variant = 'chat',
  folderBreadcrumbs,
  onClearFolder,
  savedPrompts,
  ghostOn = false,
  onToggleGhost,
  isRecording = false,
  isTranscribing = false,
  recordingSeconds = 0,
  audioLevel = 0,
  onToggleMic,
  onCancelMic,
  handsFreeActive = false,
  handsFreePhase = 'off',
  onToggleHandsFree,
  attachedNotes,
  onOpenNote,
  onDetachNote,
}: FrontierComposerProps) {
  const { colors, dark } = useTheme();
  const t = useT('chat');
  const [focused, setFocused] = useState(false);

  const slashMatches = useMemo(() => {
    if (!savedPrompts?.length || !draft.startsWith('/')) return [];
    if (draft.includes('\n') || draft.includes(' ')) return [];
    const needle = draft.slice(1).toLowerCase();
    return savedPrompts
      .filter(
        (p) =>
          !needle ||
          p.command.toLowerCase().startsWith(needle) ||
          p.name.toLowerCase().includes(needle)
      )
      .slice(0, 6);
  }, [draft, savedPrompts]);

  const hasContent = draft.trim().length > 0 || pending.length > 0;
  const busySubmit = !!submitPending;
  const stopAsPrimary = isStreaming && !!onStop && !hasContent && !busySubmit;
  const canSend = hasContent && !busySubmit;
  const showInterrupt = isStreaming && hasContent && !!onInterrupt && !busySubmit;

  return (
    <View
      style={[
        styles.outer,
        {
          paddingBottom: Math.max(bottomInset, 10),
          backgroundColor: colors.bg,
        },
      ]}
    >
      {/* Attached notes chips (CHAT-15) */}
      {attachedNotes && attachedNotes.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.attachedNotesRow}
          keyboardShouldPersistTaps="handled"
        >
          {attachedNotes.map((note) => (
            <View
              key={note.id}
              style={[styles.attachedNoteChip, { backgroundColor: colors.raised, borderColor: colors.border }]}
            >
              <Pressable
                onPress={() => onOpenNote?.(note.id)}
                style={styles.attachedNoteMain}
                accessibilityRole="button"
              >
                <NotebookPen size={12.5} color={colors.textMuted} strokeWidth={1.85} />
                <Text style={[styles.attachedNoteTitle, { color: colors.text }]} numberOfLines={1}>
                  {note.title || t('untitledNote')}
                </Text>
              </Pressable>
              {onDetachNote ? (
                <Pressable
                  onPress={() => onDetachNote(note.id)}
                  hitSlop={8}
                  accessibilityRole="button"
                  accessibilityLabel={t('detachNote')}
                >
                  <X size={12.5} color={colors.textFaint} strokeWidth={2} />
                </Pressable>
              ) : null}
            </View>
          ))}
        </ScrollView>
      ) : null}

      {/* Folder breadcrumb above composer (mirrors digby.ai home composer) */}
      {folderBreadcrumbs && folderBreadcrumbs.length > 0 ? (
        <View style={styles.breadcrumbRow}>
          <View style={styles.breadcrumbTrail}>
            {folderBreadcrumbs.map((p, idx) => (
              <View key={p.id} style={styles.breadcrumbItem}>
                {idx > 0 ? <ChevronRight size={12} color={colors.textFaint} strokeWidth={2} /> : null}
                <Text
                  style={[
                    styles.breadcrumbText,
                    {
                      color: idx === folderBreadcrumbs.length - 1 ? colors.textMuted : colors.textFaint,
                      fontWeight: idx === folderBreadcrumbs.length - 1 ? '600' : '400',
                    },
                  ]}
                  numberOfLines={1}
                >
                  {p.name}
                </Text>
              </View>
            ))}
          </View>
          {onClearFolder ? (
            <Pressable onPress={onClearFolder} hitSlop={8}>
              <X size={13} color={colors.textFaint} strokeWidth={2} />
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {/* Saved slash-prompts popover ("/") */}
      {slashMatches.length > 0 ? (
        <View style={[styles.slashMenu, { backgroundColor: colors.raised, borderColor: colors.border }]}>
          <ScrollView keyboardShouldPersistTaps="handled" style={{ maxHeight: 180 }}>
            {slashMatches.map((p) => (
              <Pressable
                key={p.id}
                onPress={() => onChangeDraft(p.body)}
                style={({ pressed }) => [styles.slashRow, pressed && { backgroundColor: colors.hover }]}
              >
                <Text style={[styles.slashCmd, { color: colors.text }]}>/{p.command}</Text>
                <Text style={[styles.slashName, { color: colors.textFaint }]} numberOfLines={1}>
                  {p.name}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
        </View>
      ) : null}
      <View
        style={[
          styles.box,
          {
            backgroundColor: colors.raised,
            borderColor: focused ? colors.borderStrong : colors.border,
            shadowColor: '#000000',
            shadowOpacity: dark ? 0.32 : 0.08,
          },
        ]}
      >
        {pending.length > 0 ? (
          <View style={styles.pendingRow}>
            {pending.map((p, i) => {
              const isImg = p.mimeType.startsWith('image/');
              const isAudio = p.mimeType.startsWith('audio/');
              const lowerName = p.filename.toLowerCase();
              const isSheet = lowerName.endsWith('.csv') || lowerName.endsWith('.xlsx') || lowerName.endsWith('.xls');
              const isCode = lowerName.endsWith('.json') || lowerName.endsWith('.xml') || lowerName.endsWith('.md');
              return (
                <View key={`${p.localUri}-${i}`} style={styles.pendingWrap}>
                  {isImg ? (
                    <Image source={{ uri: p.localUri }} style={[styles.thumb, { borderColor: colors.border }]} />
                  ) : (
                    <View
                      style={[
                        styles.pendingFileChip,
                        { backgroundColor: colors.bg2, borderColor: colors.border },
                      ]}
                    >
                      {isAudio ? (
                        <Volume2 size={15} color={colors.textMuted} strokeWidth={1.85} />
                      ) : isSheet ? (
                        <FileSpreadsheet size={15} color="#16A34A" strokeWidth={1.85} />
                      ) : isCode ? (
                        <FileCode2 size={15} color="#2563EB" strokeWidth={1.85} />
                      ) : (
                        <FileText size={15} color={colors.textMuted} strokeWidth={1.85} />
                      )}
                      <Text style={[styles.pendingFileName, { color: colors.text }]} numberOfLines={1}>
                        {p.filename}
                      </Text>
                    </View>
                  )}
                  <Pressable
                    style={[styles.pendingRemove, { backgroundColor: colors.send }]}
                    accessibilityRole="button"
                    accessibilityLabel={t('removeAttachment')}
                    hitSlop={10}
                    onPress={() => onRemovePending(i)}
                  >
                    <X size={12} color={colors.sendInk} strokeWidth={2.5} />
                  </Pressable>
                </View>
              );
            })}
          </View>
        ) : null}

        {/* Live dictation recording strip with reactive waveform + timer + cancel */}
        {isRecording ? (
          <View
            style={[
              styles.recordingBanner,
              {
                backgroundColor: dark ? 'rgba(229, 83, 75, 0.14)' : 'rgba(201, 61, 56, 0.08)',
                borderBottomColor: colors.border,
              },
            ]}
          >
            <View style={[styles.recordingDot, { backgroundColor: colors.danger }]} />
            <Text style={[styles.recordingTimer, { color: colors.danger }]}>
              {Math.floor(recordingSeconds / 60)}:{String(recordingSeconds % 60).padStart(2, '0')}
            </Text>
            <View style={styles.waveformRow}>
              {[0.5, 0.85, 1.0, 0.72, 0.95, 0.65, 0.45].map((w, idx) => {
                const barH = Math.max(4, Math.min(20, 4 + Math.round(audioLevel * 16 * w)));
                return (
                  <View
                    key={idx}
                    style={[
                      styles.waveBar,
                      {
                        height: barH,
                        backgroundColor: colors.danger,
                      },
                    ]}
                  />
                );
              })}
            </View>
            {onCancelMic ? (
              <Pressable
                onPress={onCancelMic}
                hitSlop={8}
                style={[styles.recordingCancelBtn, { borderColor: colors.border }]}
                accessibilityRole="button"
                accessibilityLabel={t('micCancel')}
              >
                <X size={13} color={colors.textMuted} strokeWidth={2.2} />
              </Pressable>
            ) : null}
          </View>
        ) : isTranscribing ? (
          <View style={[styles.transcribingBanner, { borderBottomColor: colors.border }]}>
            <ActivityIndicator size="small" color={colors.textMuted} />
            <Text style={[styles.transcribingLabel, { color: colors.textMuted }]} numberOfLines={1}>
              {t('micTranscribing')}
            </Text>
            {onCancelMic || onToggleMic ? (
              <Pressable
                onPress={onCancelMic ?? onToggleMic}
                hitSlop={8}
                style={[styles.recordingCancelBtn, { borderColor: colors.border }]}
                accessibilityRole="button"
                accessibilityLabel={t('micCancelTranscribing')}
              >
                <X size={13} color={colors.textMuted} strokeWidth={2.2} />
              </Pressable>
            ) : null}
          </View>
        ) : null}

        <TextInput
          style={[
            styles.input,
            variant === 'home' ? styles.inputHome : styles.inputChat,
            { color: colors.text },
          ]}
          placeholder={isRecording ? t('listeningPlaceholder') : placeholder}
          placeholderTextColor={isRecording ? colors.danger : colors.textFaint}
          accessibilityLabel={placeholder}
          value={draft}
          onChangeText={onChangeDraft}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          multiline
          maxLength={8000}
          editable
          textAlignVertical="top"
        />

        <View style={styles.toolbar}>
          <View style={styles.leftCluster}>
            <Pressable
              style={({ pressed }) => [
                styles.attachBtn,
                {
                  borderColor: pending.length > 0 ? colors.borderStrong : colors.border,
                  backgroundColor: pressed ? colors.hover : 'transparent',
                  opacity: busySubmit ? 0.45 : 1,
                },
              ]}
              onPress={onPickImage}
              disabled={busySubmit}
              accessibilityRole="button"
              accessibilityLabel={t('attach')}
              hitSlop={6}
            >
              <Plus size={18} color={colors.textMuted} strokeWidth={2} />
            </Pressable>

            {onToggleGhost ? (
              <Pressable
                style={({ pressed }) => [
                  styles.toolBtn,
                  {
                    borderColor: 'transparent',
                    backgroundColor: ghostOn ? colors.hover : pressed ? colors.hover : 'transparent',
                    opacity: busySubmit || isStreaming ? 0.45 : 1,
                  },
                ]}
                onPress={onToggleGhost}
                disabled={busySubmit || isStreaming}
                accessibilityRole="button"
                accessibilityState={{ selected: ghostOn }}
                accessibilityLabel={ghostOn ? t('ghostToggleOn') : t('ghostToggleOff')}
                hitSlop={6}
              >
                <Ghost size={17} color={ghostOn ? colors.text : colors.textFaint} strokeWidth={1.75} />
              </Pressable>
            ) : null}
          </View>

          <View style={styles.spacer} />

          {draft.length >= 6500 ? (
            <Text
              style={[
                styles.charCount,
                { color: draft.length >= 8000 ? colors.danger : colors.textFaint },
              ]}
            >
              {draft.length.toLocaleString()} / 8,000
            </Text>
          ) : null}

          <View style={styles.rightCluster}>
            {handsFreeActive ? (
              <View style={[styles.voicePill, { backgroundColor: colors.hover, borderColor: colors.border }]}>
                <View
                  style={[
                    styles.voiceDot,
                    {
                      backgroundColor:
                        handsFreePhase === 'hearing'
                          ? colors.danger
                          : handsFreePhase === 'speaking'
                            ? colors.text
                            : colors.textFaint,
                    },
                  ]}
                />
                <Text style={[styles.voicePillText, { color: colors.textMuted }]} numberOfLines={1}>
                  {handsFreePhase === 'starting'
                    ? t('handsFreeStarting')
                    : handsFreePhase === 'hearing'
                      ? t('handsFreeHearing')
                      : handsFreePhase === 'thinking'
                        ? t('handsFreeThinking')
                        : handsFreePhase === 'speaking'
                          ? t('handsFreeSpeaking')
                          : t('handsFreeListening')}
                </Text>
              </View>
            ) : null}

            {onToggleHandsFree ? (
              <Pressable
                style={({ pressed }) => [
                  styles.toolBtn,
                  {
                    borderColor: handsFreeActive
                      ? handsFreePhase === 'hearing'
                        ? colors.danger
                        : colors.accent
                      : 'transparent',
                    backgroundColor: handsFreeActive
                      ? handsFreePhase === 'hearing'
                        ? dark
                          ? 'rgba(229, 83, 75, 0.16)'
                          : 'rgba(201, 61, 56, 0.11)'
                        : colors.active
                      : pressed
                        ? colors.hover
                        : 'transparent',
                  },
                ]}
                onPress={onToggleHandsFree}
                accessibilityRole="button"
                accessibilityState={{ selected: handsFreeActive }}
                accessibilityLabel={t('handsFreeLabel')}
                hitSlop={6}
              >
                <AudioLines
                  size={17}
                  color={
                    handsFreeActive
                      ? handsFreePhase === 'hearing'
                        ? colors.danger
                        : colors.text
                      : colors.textMuted
                  }
                  strokeWidth={1.75}
                />
              </Pressable>
            ) : null}

            {onToggleMic ? (
              <Pressable
                style={({ pressed }) => [
                  styles.toolBtn,
                  {
                    borderColor: isRecording ? colors.danger : 'transparent',
                    backgroundColor: isRecording
                      ? dark
                        ? 'rgba(229, 83, 75, 0.16)'
                        : 'rgba(201, 61, 56, 0.11)'
                      : pressed
                        ? colors.hover
                        : 'transparent',
                    opacity: busySubmit && !isRecording && !isTranscribing ? 0.45 : 1,
                  },
                ]}
                onPress={onToggleMic}
                disabled={busySubmit && !isRecording && !isTranscribing}
                accessibilityRole="button"
                accessibilityState={{ busy: isTranscribing, selected: isRecording }}
                accessibilityLabel={
                  isTranscribing ? t('micCancelTranscribing') : isRecording ? t('micStop') : t('micStart')
                }
                hitSlop={6}
              >
                {isTranscribing ? (
                  <ActivityIndicator size="small" color={colors.textMuted} />
                ) : isRecording ? (
                  <MicOff size={17} color={colors.danger} strokeWidth={1.9} />
                ) : (
                  <Mic size={17} color={colors.textMuted} strokeWidth={1.75} />
                )}
              </Pressable>
            ) : null}

            {stopAsPrimary ? (
              <Pressable
                style={({ pressed }) => [
                  styles.sendBtn,
                  {
                    backgroundColor: colors.send,
                    opacity: stopping ? 0.6 : pressed ? 0.85 : 1,
                  },
                ]}
                onPress={onStop}
                disabled={stopping}
                accessibilityRole="button"
                accessibilityLabel={t('stopGenerating')}
                hitSlop={6}
              >
                {stopping ? (
                  <ActivityIndicator size="small" color={colors.sendInk} />
                ) : (
                  <Square size={14} color={colors.sendInk} fill={colors.sendInk} strokeWidth={0} />
                )}
              </Pressable>
            ) : (
              <>
                {isStreaming && onStop ? (
                  <Pressable
                    style={({ pressed }) => [
                      styles.ghostStopBtn,
                      { backgroundColor: pressed ? colors.hover : 'transparent' },
                    ]}
                    onPress={onStop}
                    disabled={stopping}
                    accessibilityRole="button"
                    accessibilityLabel={t('stopGenerating')}
                    hitSlop={6}
                  >
                    <Square size={14} color={colors.textMuted} fill={colors.textMuted} strokeWidth={0} />
                  </Pressable>
                ) : null}
                {showInterrupt ? (
                  <Pressable
                    style={({ pressed }) => [
                      styles.ghostStopBtn,
                      { backgroundColor: pressed ? colors.hover : 'transparent' },
                    ]}
                    onPress={onInterrupt}
                    disabled={stopping}
                    accessibilityRole="button"
                    accessibilityLabel={t('interruptSend')}
                    hitSlop={6}
                  >
                    <CornerUpRight size={15} color={colors.textMuted} strokeWidth={2} />
                  </Pressable>
                ) : null}
                <Pressable
                  style={({ pressed }) => [
                    styles.sendBtn,
                    {
                      backgroundColor: canSend ? colors.send : colors.hover,
                      transform: [{ scale: pressed && canSend ? 0.94 : 1 }],
                    },
                  ]}
                  onPress={onSend}
                  disabled={!canSend}
                  accessibilityRole="button"
                  accessibilityLabel={isStreaming ? t('queueMessage') : t('sendA11y')}
                  accessibilityState={{ disabled: !canSend, busy: busySubmit }}
                  hitSlop={6}
                >
                  {busySubmit ? (
                    <ActivityIndicator size="small" color={colors.sendInk} />
                  ) : isStreaming ? (
                    <ListEnd
                      size={17}
                      color={canSend ? colors.sendInk : colors.textFaint}
                      strokeWidth={2}
                    />
                  ) : (
                    <ArrowUp
                      size={18}
                      color={canSend ? colors.sendInk : colors.textFaint}
                      strokeWidth={2.25}
                    />
                  )}
                </Pressable>
              </>
            )}
          </View>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  outer: {
    paddingHorizontal: 14,
    paddingTop: 6,
  },
  box: {
    borderWidth: 1,
    borderRadius: 24,
    paddingTop: 13,
    paddingBottom: 9,
    paddingHorizontal: 14,
    shadowOffset: { width: 0, height: 6 },
    shadowRadius: 18,
    elevation: Platform.OS === 'android' ? 3 : 0,
  },
  pendingRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 8,
    paddingHorizontal: 2,
  },
  pendingWrap: {
    position: 'relative',
  },
  thumb: {
    width: 56,
    height: 56,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pendingFileChip: {
    height: 44,
    maxWidth: 184,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  pendingFileName: {
    fontSize: 12.5,
    fontWeight: '500',
    flexShrink: 1,
  },
  pendingRemove: {
    position: 'absolute',
    top: -6,
    right: -6,
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  input: {
    fontSize: 16,
    lineHeight: 23,
    maxHeight: 150,
    paddingHorizontal: 6,
    paddingTop: 2,
    paddingBottom: 6,
  },
  inputHome: {
    minHeight: 54,
  },
  inputChat: {
    minHeight: 30,
  },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingTop: 4,
  },
  attachBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  spacer: {
    flex: 1,
  },
  leftCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  charCount: {
    fontSize: 11,
    fontVariant: ['tabular-nums'],
    marginRight: 8,
  },
  rightCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  toolBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  voicePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 9,
    height: 26,
    maxWidth: 118,
  },
  voiceDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  voicePillText: {
    fontSize: 11.5,
    fontWeight: '500',
  },
  ghostStopBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sendBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  breadcrumbRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 14,
    paddingBottom: 6,
    gap: 8,
  },
  breadcrumbTrail: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    flexWrap: 'wrap',
    gap: 4,
  },
  breadcrumbItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  breadcrumbText: {
    fontSize: 12,
  },
  slashMenu: {
    borderWidth: 1,
    borderRadius: 14,
    marginBottom: 6,
    overflow: 'hidden',
  },
  slashRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  slashCmd: {
    fontSize: 13.5,
    fontWeight: '600',
  },
  slashName: {
    fontSize: 13,
    flex: 1,
  },
  attachedNotesRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 4,
    paddingBottom: 6,
  },
  attachedNoteChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingLeft: 10,
    paddingRight: 8,
    paddingVertical: 5,
    maxWidth: 200,
  },
  attachedNoteMain: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    flexShrink: 1,
  },
  attachedNoteTitle: {
    fontSize: 12.5,
    fontWeight: '500',
    maxWidth: 145,
  },
  recordingBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  recordingDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  recordingTimer: {
    fontSize: 13,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    minWidth: 36,
  },
  waveformRow: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    height: 20,
  },
  waveBar: {
    width: 3,
    borderRadius: 1.5,
  },
  recordingCancelBtn: {
    width: 24,
    height: 24,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  transcribingBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  transcribingLabel: {
    flex: 1,
    fontSize: 13,
    fontWeight: '500',
  },
});
