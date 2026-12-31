/**
 * StructuredPartsView — renders ALL rich markdown & structured message parts
 * natively in Digby mobile chat:
 *   - RichMarkdownView: EnrichedMarkdownText (flavor="github") with custom block
 *     renderers for ```chart, ```mermaid/```mmd, ```statcard, authed Digby file
 *     download cards, audio players, inline authed images, resolveImageSource,
 *     onImagePress Lightbox, onCopyPress haptic, and internal deep link routing.
 *   - NativeAssistantParts: ordered rendering of persisted/live MessagePart[]
 *     (prose, image, video, task, run_python, edit_note, update_plan, guard
 *     marker, struck draft, subagent, and quiet tool steps).
 *   - OwnerInboxCard, ProjectStatusCard, and collapsible VerificationFooter.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  Clock,
  Copy,
  FilePenLine,
  ListChecks,
  RotateCcw,
  ShieldCheck,
  Terminal,
  XCircle,
} from 'lucide-react-native';
import {
  EnrichedMarkdownText,
  type MarkdownCodeBlock,
  type MarkdownImageBlock,
  type MarkdownImageOccurrence,
  type MarkdownLinkBlock,
  type MarkdownVideoBlock,
} from 'react-native-enriched-markdown';
import type { TaskArtifact, TaskEventPayload } from '@digby/api';
import { useAuth } from '../../lib/auth-context';
import { useAppearance } from '../../lib/appearance';
import { useTheme } from '../../lib/theme';
import { useT } from '../../lib/i18n';
import { buildMarkdownStyle } from '../../lib/markdown-style';
import { openExternalLink } from '../../lib/external-links';
import { resolveLinkUrl } from '../../lib/message-format';
import {
  downloadAndPreviewFile,
  extForMime,
  probeAuthedMediaMeta,
  resolveAbsoluteApiUrl,
} from '../../lib/file-download';
import { isMermaidFenceLang } from '../../lib/mermaid-parser';
import {
  isExternalInlineAudioUrl,
  isExternalInlineImageUrl,
  isExternalInlineVideoUrl,
  normalizeTaskStatus,
  parseDigbyFileHref,
  parseInternalChatLink,
  parseNoteEditResult,
  parsePythonRunResult,
  parseTaskEvent,
  prepareAssistantMarkdown,
  pythonRunLabel,
  type ParsedNoteEdit,
  type ParsedOwnerInboxNote,
  type ParsedProjectStatus,
} from '../../lib/rich-message';
import { DigbySpinner } from '../DigbySpinner';
import { MarkdownChartView } from './MarkdownChartView';
import { MermaidDiagramCard } from './MermaidDiagramCard';
import { MarkdownStatCardView } from './MarkdownStatCardView';
import {
  AudioFilePlayer,
  AuthedChatImage,
  AuthedMediaBlock,
  FileLinkCard,
  GeneratedVideoCard,
  type LightboxImageItem,
} from './ChatMediaViews';

const STREAMING_CONFIG = { tableMode: 'progressive', codeBlockMode: 'progressive' } as const;

// ── Error Boundary ──────────────────────────────────────────────────────────

class RichMarkdownBoundary extends React.Component<
  {
    fallbackText: string;
    textColor: string;
    fontSize: number;
    lineHeight: number;
    resetKey: string;
    children: React.ReactNode;
  },
  { hasError: boolean; failedKey: string | null }
> {
  state = { hasError: false, failedKey: null as string | null };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    props: { resetKey: string },
    state: { hasError: boolean; failedKey: string | null }
  ) {
    if (state.hasError && state.failedKey !== null && state.failedKey !== props.resetKey) {
      return { hasError: false, failedKey: null };
    }
    return null;
  }

  componentDidCatch() {
    this.setState({ failedKey: this.props.resetKey });
  }

  render() {
    if (this.state.hasError) {
      return (
        <Text
          style={{
            color: this.props.textColor,
            fontSize: this.props.fontSize,
            lineHeight: this.props.lineHeight,
          }}
          selectable
        >
          {this.props.fallbackText}
        </Text>
      );
    }
    return this.props.children;
  }
}

// ── RichMarkdownView ────────────────────────────────────────────────────────

export interface RichMarkdownViewProps {
  markdown: string;
  resetKey: string;
  streaming?: boolean;
  disabledActions?: boolean;
  onOpenLightbox?: (item: LightboxImageItem) => void;
  onOpenChat?: (chatId: string) => void;
  onOpenNote?: (noteId: string) => void;
  onStatCardAction?: (label: string) => void;
}

export const RichMarkdownView = React.memo(function RichMarkdownView({
  markdown,
  resetKey,
  streaming = false,
  disabledActions = false,
  onOpenLightbox,
  onOpenChat,
  onOpenNote,
  onStatCardAction,
}: RichMarkdownViewProps) {
  const { api, entityRefs, serverUrl } = useAuth();
  const { colors, dark } = useTheme();
  const { textScale } = useAppearance();
  const t = useT('chat');
  const tc = useT('common');

  const prepared = useMemo(() => prepareAssistantMarkdown(markdown), [markdown]);
  const markdownStyle = useMemo(
    () => buildMarkdownStyle(colors, dark, textScale),
    [colors, dark, textScale]
  );

  const handleLinkPress = useCallback(
    ({ url }: { url: string }) => {
      const target = parseInternalChatLink(url);
      if (target) {
        if (target.kind === 'chat') {
          onOpenChat?.(target.chatId);
          return;
        }
        if (target.kind === 'note') {
          onOpenNote?.(target.noteId);
          return;
        }
        if (target.kind === 'digby_file') {
          if (target.file.kind === 'image' && !target.file.ambiguousInline && onOpenLightbox) {
            onOpenLightbox({
              uri: target.file.path,
              filename: target.file.filename,
              downloadPath: target.file.path.replace(/\/inline(?=\?|$)/i, '/download'),
              authed: true,
            });
            return;
          }
          if (target.file.ambiguousInline && onOpenLightbox) {
            void probeAuthedMediaMeta({ api, serverUrl, pathOrUrl: target.file.path })
              .then((meta) => {
                const resolvedName = meta.filename || target.file.filename;
                const dlPath = target.file.path.replace(/\/inline(?=\?|$)/i, '/download');
                if (meta.kind === 'image') {
                  onOpenLightbox({
                    uri: target.file.path,
                    filename: resolvedName,
                    mimeType: meta.contentType,
                    downloadPath: dlPath,
                    authed: true,
                  });
                  return;
                }
                void downloadAndPreviewFile({
                  api,
                  serverUrl,
                  pathOrUrl: meta.kind === 'file' ? dlPath : target.file.path,
                  filename: resolvedName,
                  mimeType: meta.contentType,
                  cacheKey: target.file.id,
                }).catch(() => Alert.alert(tc('errorTitle'), t('fileOpenFailed')));
              })
              .catch(() => {
                void downloadAndPreviewFile({
                  api,
                  serverUrl,
                  pathOrUrl: target.file.path.replace(/\/inline(?=\?|$)/i, '/download'),
                  filename: target.file.filename,
                  cacheKey: target.file.id,
                }).catch(() => Alert.alert(tc('errorTitle'), t('fileOpenFailed')));
              });
            return;
          }
          void downloadAndPreviewFile({
            api,
            serverUrl,
            pathOrUrl: target.file.path,
            filename: target.file.filename,
            cacheKey: target.file.id,
          }).catch(() => Alert.alert(tc('errorTitle'), t('fileOpenFailed')));
          return;
        }
        if (target.kind === 'entity_ref') {
          void entityRefs
            .resolve(target.refKind, target.refId)
            .then((resolved) => {
              if (resolved?.open?.type === 'chat' && resolved.open.chatId) {
                onOpenChat?.(resolved.open.chatId);
              } else if (resolved?.title) {
                Alert.alert(resolved.kind.toUpperCase(), resolved.title);
              }
            })
            .catch(() => {});
          return;
        }
      }
      const resolved = resolveLinkUrl(url, serverUrl);
      if (resolved) void openExternalLink(resolved);
    },
    [api, entityRefs, onOpenChat, onOpenLightbox, onOpenNote, serverUrl, t, tc]
  );

  const handleImagePress = useCallback(
    ({ url, altText }: { url: string; altText: string }) => {
      if (!onOpenLightbox) return;
      const digbyFile = parseDigbyFileHref(url, altText);
      onOpenLightbox({
        uri: digbyFile ? digbyFile.path : url,
        caption: altText || digbyFile?.filename,
        downloadPath: digbyFile ? digbyFile.path : url,
        filename: digbyFile?.filename || altText || 'image.png',
        authed: !!digbyFile || url.startsWith('/api/'),
      });
    },
    [onOpenLightbox]
  );

  const handleCopyPress = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
  }, []);

  const resolveImageSource = useCallback(
    async (occ: MarkdownImageOccurrence) => {
      const url = (occ.url || '').trim();
      if (!url) return undefined;
      const isDigby = url.startsWith('/api/') || !!parseDigbyFileHref(url);
      if (!isDigby) return undefined;
      const abs = resolveAbsoluteApiUrl(url, serverUrl);
      const token = await api.freshAccessToken().catch(() => undefined);
      return token ? { uri: abs, headers: { Authorization: `Bearer ${token}` } } : { uri: abs };
    },
    [api, serverUrl]
  );

  const renderCode = useCallback(
    (block: MarkdownCodeBlock) => {
      const lang = (block.language || '').trim().toLowerCase();
      if (lang === 'chart') {
        return <MarkdownChartView source={block.code} isComplete={block.isComplete} />;
      }
      if (isMermaidFenceLang(lang)) {
        return <MermaidDiagramCard source={block.code} isComplete={block.isComplete} />;
      }
      if (lang === 'statcard') {
        return (
          <MarkdownStatCardView
            source={block.code}
            disabled={disabledActions || streaming}
            onAction={onStatCardAction}
          />
        );
      }
      return undefined;
    },
    [disabledActions, onStatCardAction, streaming]
  );

  const renderLink = useCallback(
    (block: MarkdownLinkBlock) => {
      const digby = parseDigbyFileHref(block.url, block.label);
      if (digby) {
        if (digby.ambiguousInline) {
          return (
            <AuthedMediaBlock
              path={digby.path}
              filename={digby.filename}
              cacheKey={digby.id}
              onOpenLightbox={onOpenLightbox}
            />
          );
        }
        if (digby.kind === 'video') {
          return (
            <GeneratedVideoCard
              fileId={digby.bucket === 'generated-files' ? digby.id : undefined}
              url={digby.path}
              filename={digby.filename}
              cacheKey={digby.id}
            />
          );
        }
        if (digby.kind === 'audio') {
          return <AudioFilePlayer href={digby.path} filename={digby.filename} cacheKey={digby.id} />;
        }
        if (digby.kind === 'image') {
          return (
            <AuthedChatImage
              uri={digby.path}
              filename={digby.filename}
              caption={digby.filename}
              downloadPath={digby.path.replace(/\/inline(?=\?|$)/i, '/download')}
              authed
              showActions
              cacheKey={digby.id}
              onOpenLightbox={onOpenLightbox}
            />
          );
        }
        return <FileLinkCard href={digby.path} filename={digby.filename} cacheKey={digby.id} />;
      }
      if (isExternalInlineVideoUrl(block.url)) {
        return (
          <GeneratedVideoCard
            url={block.url}
            filename={block.label !== block.url ? block.label : undefined}
          />
        );
      }
      if (isExternalInlineAudioUrl(block.url)) {
        return (
          <AudioFilePlayer
            href={block.url}
            filename={block.label !== block.url ? block.label : block.url.split('/').pop() || 'audio.mp3'}
          />
        );
      }
      if (isExternalInlineImageUrl(block.url)) {
        return (
          <AuthedChatImage
            uri={block.url}
            caption={block.label !== block.url ? block.label : undefined}
            authed={false}
            showActions
            onOpenLightbox={onOpenLightbox}
          />
        );
      }
      return undefined;
    },
    [onOpenLightbox]
  );

  const renderImage = useCallback(
    (block: MarkdownImageBlock) => {
      const digby = parseDigbyFileHref(block.url, block.altText);
      const isAuthed = !!digby || block.url.startsWith('/api/');
      return (
        <AuthedChatImage
          uri={digby ? digby.path : block.url}
          caption={block.altText || digby?.filename || undefined}
          filename={digby?.filename || block.altText || undefined}
          downloadPath={digby ? digby.path.replace(/\/inline(?=\?|$)/i, '/download') : block.url}
          authed={isAuthed}
          showActions
          cacheKey={digby?.id}
          onOpenLightbox={onOpenLightbox}
        />
      );
    },
    [onOpenLightbox]
  );

  const renderVideo = useCallback((block: MarkdownVideoBlock) => {
    const digby = parseDigbyFileHref(block.url);
    if (digby) {
      return (
        <GeneratedVideoCard
          fileId={digby.bucket === 'generated-files' ? digby.id : undefined}
          url={digby.path}
          filename={digby.filename}
          cacheKey={digby.id}
        />
      );
    }
    return <GeneratedVideoCard url={block.url} />;
  }, []);

  const renderers = useMemo(
    () => ({ code: renderCode, link: renderLink, image: renderImage, video: renderVideo }),
    [renderCode, renderImage, renderLink, renderVideo]
  );

  if (!prepared.trim()) return null;

  return (
    <RichMarkdownBoundary
      fallbackText={prepared}
      textColor={colors.text}
      fontSize={textScale.body}
      lineHeight={textScale.bodyLine}
      resetKey={`${dark ? 'd' : 'l'}:${resetKey}`}
    >
      <EnrichedMarkdownText
        key={dark ? 'md-dark' : 'md-light'}
        markdown={prepared}
        flavor="github"
        markdownStyle={markdownStyle}
        streamingAnimation={streaming}
        streamingConfig={streaming ? STREAMING_CONFIG : undefined}
        enableCodeBlockWrapToggle
        containerStyle={styles.markdownContainer}
        renderers={renderers}
        resolveImageSource={resolveImageSource}
        onLinkPress={handleLinkPress}
        onImagePress={handleImagePress}
        onCopyPress={handleCopyPress}
      />
    </RichMarkdownBoundary>
  );
});

// ── NativePythonRunCard (CHAT-10) ───────────────────────────────────────────

const NativePythonRunCard = React.memo(function NativePythonRunCard({
  code,
  result,
  running,
}: {
  code: string;
  result?: string;
  running?: boolean;
}) {
  const { colors, dark } = useTheme();
  const t = useT('chat');
  const parsed = useMemo(() => (result !== undefined ? parsePythonRunResult(result) : null), [result]);
  const failed = parsed ? parsed.status !== 'ok' : false;
  const [codeOpen, setCodeOpen] = useState(false);
  const [stdoutOpen, setStdoutOpen] = useState(false);
  const [stderrOpen, setStderrOpen] = useState(failed);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (failed) setStderrOpen(true);
  }, [failed]);

  const label = pythonRunLabel(parsed, { running });
  const nonInlineFiles = parsed?.files.filter((f) => !f.inline) ?? [];

  const copyCode = async () => {
    await Clipboard.setStringAsync(code).catch(() => {});
    void Haptics.selectionAsync().catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };

  const hasBody =
    (parsed?.status === 'refused' && !!parsed.headline) ||
    codeOpen ||
    stdoutOpen ||
    stderrOpen ||
    nonInlineFiles.length > 0;

  return (
    <View
      style={[
        styles.inlineTrace,
        failed && { borderLeftWidth: 2, borderLeftColor: colors.warning, paddingLeft: 10 },
      ]}
    >
      <View style={styles.traceHeader}>
        {running ? (
          <DigbySpinner size={14} />
        ) : failed ? (
          <XCircle size={13.5} color={colors.warning} strokeWidth={1.85} />
        ) : (
          <Terminal size={13.5} color={colors.textFaint} strokeWidth={1.85} />
        )}
        <Text style={[styles.traceTitle, { color: failed ? colors.text : colors.textMuted }]} numberOfLines={1}>
          {label}
        </Text>
        {parsed?.elapsed ? (
          <Text style={[styles.structMeta, { color: colors.textFaint }]}>· {parsed.elapsed}</Text>
        ) : null}
        {code.trim() ? (
          <Pressable
            onPress={() => setCodeOpen((v) => !v)}
            style={styles.traceToggleBtn}
            accessibilityRole="button"
            hitSlop={6}
          >
            <Text style={[styles.traceToggleLabel, { color: colors.textFaint }]}>{t('pythonCode')}</Text>
            {codeOpen ? (
              <ChevronDown size={12} color={colors.textFaint} strokeWidth={2} />
            ) : (
              <ChevronRight size={12} color={colors.textFaint} strokeWidth={2} />
            )}
          </Pressable>
        ) : null}
        {parsed?.stdout && parsed.stdout.text.trim() ? (
          <Pressable
            onPress={() => setStdoutOpen((v) => !v)}
            style={styles.traceToggleBtn}
            accessibilityRole="button"
            hitSlop={6}
          >
            <Text style={[styles.traceToggleLabel, { color: colors.textFaint }]}>{t('pythonOutput')}</Text>
            {stdoutOpen ? (
              <ChevronDown size={12} color={colors.textFaint} strokeWidth={2} />
            ) : (
              <ChevronRight size={12} color={colors.textFaint} strokeWidth={2} />
            )}
          </Pressable>
        ) : null}
        {parsed?.stderr && parsed.stderr.text.trim() ? (
          <Pressable
            onPress={() => setStderrOpen((v) => !v)}
            style={styles.traceToggleBtn}
            accessibilityRole="button"
            hitSlop={6}
          >
            <Text style={[styles.traceToggleLabel, { color: colors.warning }]}>{t('pythonErrors')}</Text>
            {stderrOpen ? (
              <ChevronDown size={12} color={colors.warning} strokeWidth={2} />
            ) : (
              <ChevronRight size={12} color={colors.warning} strokeWidth={2} />
            )}
          </Pressable>
        ) : null}
      </View>

      {hasBody ? (
        <View style={[styles.traceRail, { borderLeftColor: colors.border }]}>
          {parsed && parsed.status === 'refused' && parsed.headline ? (
            <Text style={[styles.mutedBody, { color: colors.textMuted }]}>{parsed.headline}</Text>
          ) : null}

          {codeOpen && code.trim() ? (
            <View style={styles.traceCodeWrap}>
              <View style={styles.disclosureRow}>
                <Text style={[styles.disclosureLabel, { color: colors.textFaint }]}>{t('pythonCode')}</Text>
                <Pressable onPress={() => void copyCode()} hitSlop={8} style={styles.copyMiniBtn}>
                  {copied ? (
                    <Check size={12.5} color={colors.success} strokeWidth={2} />
                  ) : (
                    <Copy size={12.5} color={colors.textFaint} strokeWidth={1.75} />
                  )}
                </Pressable>
              </View>
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <Text style={[styles.monoBlock, { backgroundColor: colors.bg2, color: colors.text }]} selectable>
                  {code}
                </Text>
              </ScrollView>
            </View>
          ) : null}

          {stdoutOpen && parsed?.stdout && parsed.stdout.text.trim() ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
              <Text style={[styles.monoBlock, { backgroundColor: colors.bg2, color: colors.text }]} selectable>
                {parsed.stdout.text}
              </Text>
            </ScrollView>
          ) : null}

          {stderrOpen && parsed?.stderr && parsed.stderr.text.trim() ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
              <Text
                style={[
                  styles.monoBlock,
                  {
                    backgroundColor: dark ? 'rgba(245,158,11,0.12)' : '#FFFBEB',
                    color: colors.warning,
                  },
                ]}
                selectable
              >
                {parsed.stderr.text}
              </Text>
            </ScrollView>
          ) : null}

          {nonInlineFiles.length > 0 ? (
            <View style={styles.pythonFiles}>
              {nonInlineFiles.map((f) => (
                <FileLinkCard
                  key={f.fileId}
                  href={f.href}
                  filename={f.filename}
                  subtitle={`${f.format.toUpperCase()} · ${f.sizeLabel}`}
                  cacheKey={f.fileId}
                />
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

// ── NativeNoteEditCard (CHAT-15) ────────────────────────────────────────────

const NativeNoteEditCard = React.memo(function NativeNoteEditCard({
  edit,
  onOpenNote,
}: {
  edit: ParsedNoteEdit;
  onOpenNote?: (noteId: string) => void;
}) {
  const { notes } = useAuth();
  const { colors, dark } = useTheme();
  const t = useT('chat');
  const tc = useT('common');
  const [diffOpen, setDiffOpen] = useState(edit.diff.length > 0 && edit.diff.length <= 12);
  const [undoState, setUndoState] = useState<'idle' | 'busy' | 'done'>('idle');

  const handleUndo = async () => {
    if (undoState !== 'idle') return;
    setUndoState('busy');
    try {
      await notes.undo(edit.noteId, edit.version);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      setUndoState('done');
    } catch (err) {
      setUndoState('idle');
      Alert.alert(tc('errorTitle'), err instanceof Error ? err.message : t('noteUndoFailed'));
    }
  };

  return (
    <View style={[styles.structCard, { backgroundColor: colors.raised, borderColor: colors.border }]}>
      <View style={styles.structHeader}>
        <FilePenLine size={15} color={colors.textMuted} strokeWidth={1.85} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={[styles.structTitle, { color: colors.text }]} numberOfLines={1}>
            {edit.title}
          </Text>
          <Text style={[styles.structMeta, { color: colors.textFaint }]} numberOfLines={1}>
            {t('noteEditedSummary', { version: edit.version, summary: edit.summary })}
          </Text>
        </View>
      </View>

      {edit.diff.length > 0 ? (
        <View style={[styles.disclosureWrap, { borderTopColor: colors.border }]}>
          <Pressable
            onPress={() => setDiffOpen((v) => !v)}
            style={styles.disclosurePress}
            accessibilityRole="button"
          >
            {diffOpen ? (
              <ChevronDown size={13} color={colors.textFaint} strokeWidth={2} />
            ) : (
              <ChevronRight size={13} color={colors.textFaint} strokeWidth={2} />
            )}
            <Text style={[styles.disclosureLabel, { color: colors.textMuted }]}>
              {diffOpen ? t('hideChanges') : t('showChanges')}
            </Text>
          </Pressable>
          {diffOpen ? (
            <View style={[styles.diffBox, { borderColor: colors.border, backgroundColor: colors.bg }]}>
              {edit.diff.slice(0, 40).map((line, i) => (
                <Text
                  key={i}
                  style={[
                    styles.diffLine,
                    line.type === 'add' && {
                      backgroundColor: dark ? 'rgba(34,197,94,0.16)' : '#DCFCE7',
                      color: dark ? '#86EFAC' : '#166534',
                    },
                    line.type === 'del' && {
                      backgroundColor: dark ? 'rgba(239,68,68,0.16)' : '#FEE2E2',
                      color: dark ? '#FCA5A5' : '#991B1B',
                    },
                    line.type === 'hunk' && { color: colors.textFaint },
                  ]}
                >
                  {line.type === 'add' ? `+ ${line.text}` : line.type === 'del' ? `- ${line.text}` : `@@ ${line.text} @@`}
                </Text>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={styles.inlineBtnRow}>
        {onOpenNote ? (
          <Pressable
            onPress={() => onOpenNote(edit.noteId)}
            style={({ pressed }) => [
              styles.chipBtn,
              { borderColor: colors.borderStrong, backgroundColor: pressed ? colors.hover : 'transparent' },
            ]}
          >
            <Text style={[styles.chipBtnText, { color: colors.text }]}>{t('openNote')}</Text>
            <ArrowUpRight size={13} color={colors.textMuted} strokeWidth={1.85} />
          </Pressable>
        ) : null}

        {undoState === 'done' ? (
          <View style={styles.undonePill}>
            <Check size={13} color={colors.success} strokeWidth={2.2} />
            <Text style={[styles.chipBtnText, { color: colors.success }]}>{t('noteUndone')}</Text>
          </View>
        ) : (
          <Pressable
            onPress={() => void handleUndo()}
            disabled={undoState === 'busy'}
            style={({ pressed }) => [
              styles.chipBtn,
              { borderColor: colors.border, backgroundColor: pressed ? colors.hover : 'transparent' },
            ]}
          >
            {undoState === 'busy' ? (
              <ActivityIndicator size="small" color={colors.textMuted} />
            ) : (
              <RotateCcw size={12.5} color={colors.textMuted} strokeWidth={1.85} />
            )}
            <Text style={[styles.chipBtnText, { color: colors.textMuted }]}>{t('undo')}</Text>
          </Pressable>
        )}
      </View>
    </View>
  );
});

// ── NativePlanCard (update_plan) ────────────────────────────────────────────

const NativePlanCard = React.memo(function NativePlanCard({
  goal,
  steps,
}: {
  goal?: string;
  steps: Array<{ text: string; status: string; note?: string }>;
}) {
  const { colors } = useTheme();
  const t = useT('chat');
  const doneCount = steps.filter((s) => s.status === 'done' || s.status === 'completed').length;

  return (
    <View style={styles.inlineTrace}>
      <View style={styles.traceHeader}>
        <ListChecks size={13.5} color={colors.textFaint} strokeWidth={1.85} />
        <Text style={[styles.traceTitle, { color: colors.textMuted }]} numberOfLines={2}>
          {goal || t('planTitle')}
        </Text>
        <Text style={[styles.structMeta, { color: colors.textFaint }]}>
          · {doneCount}/{steps.length}
        </Text>
      </View>
      <View style={[styles.traceRail, styles.planList, { borderLeftColor: colors.border }]}>
        {steps.map((step, i) => {
          const st = (step.status || '').toLowerCase();
          const isDone = st === 'done' || st === 'completed';
          const isActive = st === 'in_progress' || st === 'working';
          const isBlocked = st === 'blocked' || st === 'skipped';
          return (
            <View key={i} style={styles.planRow}>
              {isDone ? (
                <CheckCircle2 size={13.5} color={colors.success} strokeWidth={2} />
              ) : isActive ? (
                <Clock size={13.5} color={colors.accent} strokeWidth={2} />
              ) : isBlocked ? (
                <AlertCircle size={13.5} color={colors.warning} strokeWidth={2} />
              ) : (
                <Circle size={13.5} color={colors.textFaint} strokeWidth={1.75} />
              )}
              <Text
                style={[
                  styles.planStepText,
                  { color: isDone ? colors.textFaint : colors.text },
                  isDone && { textDecorationLine: 'line-through' },
                ]}
              >
                {step.text}
              </Text>
            </View>
          );
        })}
      </View>
    </View>
  );
});

// ── NativeTaskCard (background tasks / sub-sessions) ────────────────────────

export const NativeTaskCard = React.memo(function NativeTaskCard({
  task,
  currentChatId,
  onOpenChat,
  onOpenCanvasById,
}: {
  task: TaskEventPayload;
  currentChatId?: string | null;
  onOpenChat?: (chatId: string) => void;
  onOpenCanvasById?: (canvasId: string) => void;
}) {
  const { api, serverUrl } = useAuth();
  const { colors } = useTheme();
  const t = useT('chat');
  const tc = useT('common');
  const [updatesOpen, setUpdatesOpen] = useState(false);

  const normStatus = normalizeTaskStatus(task.status);
  const statusColor =
    normStatus === 'done'
      ? colors.success
      : normStatus === 'failed'
        ? colors.danger
        : normStatus === 'waiting_user'
          ? colors.warning
          : colors.textFaint;

  const statusLabel =
    normStatus === 'done'
      ? t('taskStatusDone')
      : normStatus === 'failed'
        ? t('taskStatusFailed')
        : normStatus === 'waiting_user'
          ? t('taskStatusWaiting')
          : t('taskStatusWorking');

  const openArtifact = (art: TaskArtifact) => {
    if (art.canvasId && onOpenCanvasById) {
      onOpenCanvasById(art.canvasId);
      return;
    }
    if (art.fileId) {
      void downloadAndPreviewFile({
        api,
        serverUrl,
        pathOrUrl: `/api/digby/generated-files/${encodeURIComponent(art.fileId)}/download`,
        filename: art.label,
        cacheKey: art.fileId,
      }).catch(() => Alert.alert(tc('errorTitle'), t('fileOpenFailed')));
      return;
    }
    if (art.url) {
      const resolved = resolveLinkUrl(art.url, serverUrl);
      if (resolved) void openExternalLink(resolved);
    }
  };

  // Web parity (TaskCard.tsx): only expose "Open session" for a real spawned
  // child session (`childChatId`), NEVER self-linking to the current chat.
  const childChatId =
    typeof task.childChatId === 'string' && task.childChatId.trim() && task.childChatId !== currentChatId
      ? task.childChatId.trim()
      : null;

  const latestUpdate = task.updates?.length ? task.updates[task.updates.length - 1] : null;
  const noteOrSummary =
    task.note && task.note !== task.title
      ? task.note
      : task.summary && task.summary !== task.title
        ? task.summary
        : null;
  const hideSettledContinuationSummary =
    normStatus === 'done' && task.kind === 'continuation' && !!task.resultMessageId;
  const showSummary = !hideSettledContinuationSummary && !!noteOrSummary;
  const showLiveDigest = normStatus === 'running' && !!latestUpdate && latestUpdate.text !== noteOrSummary;
  const showUpdatesToggle = normStatus !== 'running' && !!task.updates && task.updates.length > 0;
  const showArtifacts = !!task.artifacts && task.artifacts.length > 0;
  const hasBody = showSummary || showLiveDigest || !!task.error || showUpdatesToggle || showArtifacts;

  return (
    <View
      style={[
        styles.inlineTrace,
        normStatus === 'waiting_user' && {
          borderLeftWidth: 2,
          borderLeftColor: colors.warning,
          paddingLeft: 10,
        },
        normStatus === 'failed' && {
          borderLeftWidth: 2,
          borderLeftColor: colors.danger,
          paddingLeft: 10,
        },
      ]}
    >
      <View style={styles.traceHeader}>
        {normStatus === 'running' ? (
          <DigbySpinner size={14} />
        ) : normStatus === 'done' ? (
          <Check size={13.5} color={colors.success} strokeWidth={2.2} />
        ) : normStatus === 'failed' ? (
          <XCircle size={13.5} color={colors.danger} strokeWidth={2} />
        ) : (
          <AlertCircle size={13.5} color={colors.warning} strokeWidth={2} />
        )}
        <Text style={[styles.traceTitle, { color: colors.textMuted }]} numberOfLines={2}>
          {task.title}
        </Text>
        <Text style={[styles.traceDot, { color: colors.textFaint }]}>·</Text>
        <Text style={[styles.traceStatusText, { color: statusColor }]}>{statusLabel}</Text>
        {childChatId && onOpenChat ? (
          <Pressable
            onPress={() => onOpenChat(childChatId)}
            style={({ pressed }) => [styles.traceGhostLink, pressed && { opacity: 0.65 }]}
            accessibilityRole="button"
            hitSlop={6}
          >
            <Text style={[styles.traceGhostLinkText, { color: colors.textFaint }]}>{t('openSession')}</Text>
            <ArrowUpRight size={12} color={colors.textFaint} strokeWidth={1.85} />
          </Pressable>
        ) : null}
      </View>

      {hasBody ? (
        <View style={[styles.traceRail, { borderLeftColor: colors.border }]}>
          {showLiveDigest && latestUpdate ? (
            <Text style={[styles.mutedBody, { color: colors.textMuted }]}>{latestUpdate.text}</Text>
          ) : null}

          {showSummary && noteOrSummary ? (
            <Text style={[styles.mutedBody, { color: colors.textMuted }]}>{noteOrSummary}</Text>
          ) : null}

          {task.error ? (
            <Text style={[styles.mutedBody, { color: colors.danger }]}>{task.error}</Text>
          ) : null}

          {showUpdatesToggle && task.updates ? (
            <View style={styles.traceUpdatesWrap}>
              <Pressable
                onPress={() => setUpdatesOpen((v) => !v)}
                style={styles.disclosurePress}
                accessibilityRole="button"
                hitSlop={6}
              >
                {updatesOpen ? (
                  <ChevronDown size={12.5} color={colors.textFaint} strokeWidth={2} />
                ) : (
                  <ChevronRight size={12.5} color={colors.textFaint} strokeWidth={2} />
                )}
                <Text style={[styles.disclosureLabel, { color: colors.textFaint }]}>
                  {t('taskUpdates', { count: task.updates.length })}
                </Text>
              </Pressable>
              {updatesOpen ? (
                <View style={styles.updatesList}>
                  {task.updates.slice(-8).map((u, i) => (
                    <Text key={i} style={[styles.updateLine, { color: colors.textMuted }]}>
                      • {u.text}
                    </Text>
                  ))}
                </View>
              ) : null}
            </View>
          ) : null}

          {showArtifacts && task.artifacts ? (
            <View style={styles.artifactsWrap}>
              {task.artifacts.map((art, i) => (
                <Pressable
                  key={`${i}-${art.label}`}
                  onPress={() => openArtifact(art)}
                  style={({ pressed }) => [styles.traceGhostLink, pressed && { opacity: 0.65 }]}
                  accessibilityRole="button"
                >
                  <Text style={[styles.traceArtifactText, { color: colors.text }]} numberOfLines={1}>
                    {art.label}
                  </Text>
                  <ArrowUpRight size={12} color={colors.textFaint} strokeWidth={1.85} />
                </Pressable>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

// ── OwnerInboxCard, ProjectStatusCard & VerificationFooter ──────────────────

export const OwnerInboxNoteCard = React.memo(function OwnerInboxNoteCard({
  note,
}: {
  note: ParsedOwnerInboxNote;
}) {
  const { colors } = useTheme();
  const t = useT('chat');
  const [open, setOpen] = useState(false);

  return (
    <View style={[styles.structCard, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
      <Pressable onPress={() => setOpen((v) => !v)} style={styles.structHeader} accessibilityRole="button">
        <ShieldCheck size={14.5} color={colors.textMuted} strokeWidth={1.85} />
        <Text style={[styles.structTitle, { color: colors.text }]} numberOfLines={1}>
          {t('ownerInboxCardTitle')}: {note.summary}
        </Text>
        {open ? (
          <ChevronDown size={13.5} color={colors.textFaint} strokeWidth={2} />
        ) : (
          <ChevronRight size={13.5} color={colors.textFaint} strokeWidth={2} />
        )}
      </Pressable>
      {open ? (
        <View style={[styles.dlWrap, { borderTopColor: colors.border }]}>
          {note.question ? (
            <Text style={[styles.mutedBody, { color: colors.text }]}>
              <Text style={{ fontWeight: '600' }}>{t('ownerInboxQuestion')}: </Text>
              {note.question}
            </Text>
          ) : null}
          {note.answer ? (
            <Text style={[styles.mutedBody, { color: colors.text }]}>
              <Text style={{ fontWeight: '600' }}>{t('ownerInboxAnswer')}: </Text>
              {note.answer}
            </Text>
          ) : null}
          {note.answeredBy ? (
            <Text style={[styles.mutedBody, { color: colors.textMuted }]}>
              <Text style={{ fontWeight: '600' }}>{t('ownerInboxBy')}: </Text>
              {note.answeredBy}
            </Text>
          ) : null}
          {note.rationale ? (
            <Text style={[styles.mutedBody, { color: colors.textMuted }]}>{note.rationale}</Text>
          ) : null}
          {note.note ? (
            <Text style={[styles.mutedBody, { color: colors.textMuted }]}>{note.note}</Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

export const ProjectStatusCardView = React.memo(function ProjectStatusCardView({
  status,
}: {
  status: ParsedProjectStatus;
}) {
  const { colors } = useTheme();
  const t = useT('chat');

  if (status.unchanged) {
    return (
      <View style={[styles.structCard, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
        <Text style={[styles.mutedBody, { color: colors.textFaint }]}>
          {status.summary || t('statusUnchanged')}
        </Text>
      </View>
    );
  }

  return (
    <View style={[styles.structCard, { backgroundColor: colors.raised, borderColor: colors.border }]}>
      <View style={styles.structHeader}>
        <ListChecks size={15} color={colors.textMuted} strokeWidth={1.85} />
        <Text style={[styles.structTitle, { color: colors.text }]}>{t('projectStatusTitle')}</Text>
        {status.state ? (
          <View style={[styles.statusPill, { backgroundColor: colors.bg2 }]}>
            <Text style={[styles.statusPillText, { color: colors.textMuted }]}>
              {status.state.replace(/_/g, ' ')}
            </Text>
          </View>
        ) : null}
      </View>
      {status.summary ? (
        <Text style={[styles.mutedBody, { color: colors.text }]}>{status.summary}</Text>
      ) : null}
      {typeof status.progressPct === 'number' ? (
        <View style={[styles.progressTrack, { backgroundColor: colors.surfaceAlt }]}>
          <View
            style={[
              styles.progressFill,
              { width: `${status.progressPct}%`, backgroundColor: colors.success },
            ]}
          />
        </View>
      ) : null}
      {status.sinceLast?.length ? (
        <View style={styles.updatesList}>
          <Text style={[styles.disclosureLabel, { color: colors.textFaint }]}>{t('statusSinceLast')}</Text>
          {status.sinceLast.map((line, i) => (
            <Text key={i} style={[styles.updateLine, { color: colors.textMuted }]}>
              • {line}
            </Text>
          ))}
        </View>
      ) : null}
      {status.needsYou?.length ? (
        <View style={styles.updatesList}>
          <Text style={[styles.disclosureLabel, { color: colors.warning }]}>{t('statusNeedsYou')}</Text>
          {status.needsYou.map((line, i) => (
            <Text key={i} style={[styles.updateLine, { color: colors.text }]}>
              • {line}
            </Text>
          ))}
        </View>
      ) : null}
    </View>
  );
});

export const VerificationFooter = React.memo(function VerificationFooter({
  content,
}: {
  content: string;
}) {
  const { colors } = useTheme();
  const t = useT('chat');
  const [open, setOpen] = useState(false);

  return (
    <View style={styles.verifWrap}>
      <Pressable
        onPress={() => setOpen((v) => !v)}
        style={({ pressed }) => [styles.verifToggle, pressed && { opacity: 0.7 }]}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        hitSlop={6}
      >
        <ShieldCheck size={12.5} color={colors.textFaint} strokeWidth={1.75} />
        <Text style={[styles.verifLabel, { color: colors.textFaint }]}>{t('harnessVerification')}</Text>
        {open ? (
          <ChevronDown size={12.5} color={colors.textFaint} strokeWidth={2} />
        ) : (
          <ChevronRight size={12.5} color={colors.textFaint} strokeWidth={2} />
        )}
      </Pressable>
      {open ? (
        <View style={[styles.verifBody, { borderLeftColor: colors.border }]}>
          <Text style={[styles.verifText, { color: colors.textMuted }]} selectable>
            {content}
          </Text>
        </View>
      ) : null}
    </View>
  );
});

// ── NativeAssistantParts Orchestrator ───────────────────────────────────────

export interface NativeAssistantPartsProps {
  parts: ReadonlyArray<Record<string, unknown>>;
  rowKey: string;
  currentChatId?: string | null;
  streaming?: boolean;
  disabledActions?: boolean;
  onOpenLightbox?: (item: LightboxImageItem) => void;
  onOpenChat?: (chatId: string) => void;
  onOpenNote?: (noteId: string) => void;
  onOpenCanvasById?: (canvasId: string) => void;
  onStatCardAction?: (label: string) => void;
}

export const NativeAssistantParts = React.memo(function NativeAssistantParts({
  parts,
  rowKey,
  currentChatId,
  streaming = false,
  disabledActions = false,
  onOpenLightbox,
  onOpenChat,
  onOpenNote,
  onOpenCanvasById,
  onStatCardAction,
}: NativeAssistantPartsProps) {
  const { colors, dark } = useTheme();
  const t = useT('chat');
  const [expandedStruck, setExpandedStruck] = useState<Record<number, boolean>>({});

  // Build ordered render items, pairing special tool_call + tool_result rows
  // (run_python, edit_note, update_plan) while keeping text, image, video, task,
  // guard, struck, and subagent parts in exact chronological order.
  const nodes: React.ReactNode[] = [];
  const consumedResultIdx = new Set<number>();

  for (let i = 0; i < parts.length; i++) {
    if (consumedResultIdx.has(i)) continue;
    const p = parts[i];
    if (!p || typeof p !== 'object') continue;
    const type = typeof p.type === 'string' ? p.type : '';

    if (type === 'text') {
      if (p.superseded === true) continue;
      const txt = typeof p.text === 'string' ? p.text : '';
      if (!txt.trim()) continue;
      if (p.marker === 'guard') {
        nodes.push(
          <View
            key={`guard-${i}`}
            style={[
              styles.guardBox,
              {
                backgroundColor: dark ? 'rgba(245,158,11,0.12)' : '#FFFBEB',
                borderColor: dark ? 'rgba(251,191,36,0.35)' : '#FDE68A',
              },
            ]}
          >
            <AlertTriangle size={14} color={colors.warning} strokeWidth={2} />
            <Text style={[styles.mutedBody, { color: colors.text, flex: 1 }]} selectable>
              {txt.trim()}
            </Text>
          </View>
        );
        continue;
      }
      if (p.struck === true) {
        const isOpen = !!expandedStruck[i];
        nodes.push(
          <View key={`struck-${i}`} style={styles.inlineTrace}>
            <Pressable
              onPress={() => setExpandedStruck((prev) => ({ ...prev, [i]: !prev[i] }))}
              style={styles.traceHeader}
              accessibilityRole="button"
            >
              {isOpen ? (
                <ChevronDown size={12.5} color={colors.textFaint} strokeWidth={2} />
              ) : (
                <ChevronRight size={12.5} color={colors.textFaint} strokeWidth={2} />
              )}
              <Text style={[styles.structMeta, { color: colors.textFaint }]}>{t('rejectedDraft')}</Text>
            </Pressable>
            {isOpen ? (
              <View style={[styles.traceRail, { borderLeftColor: colors.border }]}>
                <Text style={[styles.mutedBody, { color: colors.textMuted }]} selectable>
                  {txt.trim()}
                </Text>
              </View>
            ) : null}
          </View>
        );
        continue;
      }

      nodes.push(
        <RichMarkdownView
          key={`txt-${i}`}
          markdown={txt}
          resetKey={`${rowKey}-p${i}`}
          streaming={streaming && i === parts.length - 1}
          disabledActions={disabledActions}
          onOpenLightbox={onOpenLightbox}
          onOpenChat={onOpenChat}
          onOpenNote={onOpenNote}
          onStatCardAction={onStatCardAction}
        />
      );
      continue;
    }

    if (type === 'image') {
      const dataStr = typeof p.data === 'string' ? p.data : '';
      const fileId = typeof p.fileId === 'string' ? p.fileId : '';
      const directUrl = typeof p.url === 'string' ? p.url : '';
      const mediaType = typeof p.mediaType === 'string' ? p.mediaType : 'image/png';
      const name = typeof p.name === 'string' ? p.name : undefined;
      const isGenerated = p.source === 'generated';
      const directDigby = directUrl ? parseDigbyFileHref(directUrl, name) : null;
      const uri = dataStr
        ? dataStr.startsWith('data:')
          ? dataStr
          : `data:${mediaType};base64,${dataStr}`
        : directDigby
          ? directDigby.path
          : fileId
            ? `/api/digby/generated-files/${encodeURIComponent(fileId)}/inline`
            : directUrl;
      if (!uri) continue;
      const downloadPath = directDigby
        ? directDigby.path.replace(/\/inline(?=\?|$)/i, '/download')
        : fileId
          ? `/api/digby/generated-files/${encodeURIComponent(fileId)}/download`
          : uri;
      const imgExt = extForMime(mediaType) || 'png';
      nodes.push(
        <AuthedChatImage
          key={`img-${i}`}
          uri={uri}
          caption={name}
          filename={name || (fileId ? `image-${fileId.slice(0, 8)}.${imgExt}` : `image.${imgExt}`)}
          mimeType={mediaType}
          downloadPath={downloadPath}
          authed={!dataStr && (!!fileId || !!directDigby || uri.startsWith('/api/'))}
          showActions={isGenerated || !!fileId || !!dataStr}
          cacheKey={fileId || directDigby?.id}
          onOpenLightbox={onOpenLightbox}
        />
      );
      continue;
    }

    if (type === 'video') {
      const fileId = typeof p.fileId === 'string' ? p.fileId : '';
      const directUrl = typeof p.url === 'string' ? p.url : '';
      const dataStr = typeof p.data === 'string' ? p.data : '';
      const mediaType = typeof p.mediaType === 'string' ? p.mediaType : 'video/mp4';
      if (!fileId && !directUrl && !dataStr) continue;
      const directDigby = directUrl ? parseDigbyFileHref(directUrl) : null;
      nodes.push(
        <GeneratedVideoCard
          key={`vid-${i}`}
          fileId={directDigby && directDigby.bucket === 'files' ? undefined : fileId || undefined}
          url={directUrl || undefined}
          data={dataStr || undefined}
          mediaType={mediaType}
          filename={typeof p.name === 'string' ? p.name : undefined}
          durationSec={typeof p.durationSec === 'number' ? p.durationSec : undefined}
          cacheKey={fileId || directDigby?.id}
        />
      );
      continue;
    }

    if (type === 'audio') {
      const fileId = typeof p.fileId === 'string' ? p.fileId : '';
      const directUrl = typeof p.url === 'string' ? p.url : '';
      const dataStr = typeof p.data === 'string' ? p.data : '';
      const mediaType = typeof p.mediaType === 'string' ? p.mediaType : 'audio/mpeg';
      const name = typeof p.name === 'string' ? p.name : undefined;
      if (!fileId && !directUrl && !dataStr) continue;
      const directDigby = directUrl ? parseDigbyFileHref(directUrl, name) : null;
      const href = directDigby
        ? directDigby.path
        : directUrl || (fileId ? `/api/digby/generated-files/${encodeURIComponent(fileId)}/inline` : undefined);
      const audExt = extForMime(mediaType) || 'mp3';
      nodes.push(
        <AudioFilePlayer
          key={`aud-${i}`}
          href={dataStr ? undefined : href}
          data={dataStr || undefined}
          mimeType={mediaType}
          filename={name || (fileId ? `audio-${fileId.slice(0, 8)}.${audExt}` : `audio.${audExt}`)}
          cacheKey={fileId || directDigby?.id}
        />
      );
      continue;
    }

    if (type === 'task') {
      const parsedTask = parseTaskEvent(p);
      if (parsedTask) {
        nodes.push(
          <NativeTaskCard
            key={`task-${parsedTask.taskId}-${i}`}
            task={parsedTask}
            currentChatId={currentChatId}
            onOpenChat={onOpenChat}
            onOpenCanvasById={onOpenCanvasById}
          />
        );
      }
      continue;
    }

    if (type === 'tool_call' || type === 'tool_use') {
      const name = typeof p.name === 'string' ? p.name : '';
      const args = (p.args && typeof p.args === 'object' ? p.args : {}) as Record<string, unknown>;

      // Look ahead for matching tool_result
      let matchedResult: Record<string, unknown> | undefined;
      for (let j = i + 1; j < parts.length; j++) {
        if (consumedResultIdx.has(j)) continue;
        const cand = parts[j];
        if (cand && cand.type === 'tool_result' && String(cand.name ?? '') === name) {
          matchedResult = cand;
          consumedResultIdx.add(j);
          break;
        }
      }

      if (name === 'run_python') {
        const code = typeof args.code === 'string' ? args.code : '';
        const resText =
          matchedResult && typeof matchedResult.result === 'string' ? matchedResult.result : undefined;
        nodes.push(
          <NativePythonRunCard
            key={`py-${i}`}
            code={code}
            result={resText}
            running={streaming && resText === undefined}
          />
        );
        continue;
      }

      if (name === 'edit_note' && matchedResult) {
        const parsedEdit = parseNoteEditResult(matchedResult.result);
        if (parsedEdit) {
          nodes.push(
            <NativeNoteEditCard key={`note-${i}`} edit={parsedEdit} onOpenNote={onOpenNote} />
          );
          continue;
        }
      }

      if (name === 'update_plan' && Array.isArray(args.steps) && args.steps.length > 0) {
        const steps = args.steps
          .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object')
          .map((s) => ({
            text: typeof s.text === 'string' ? s.text : String(s.label ?? ''),
            status: typeof s.status === 'string' ? s.status : 'pending',
            note: typeof s.note === 'string' ? s.note : undefined,
          }))
          .filter((s) => !!s.text);
        if (steps.length > 0) {
          nodes.push(
            <NativePlanCard
              key={`plan-${i}`}
              goal={typeof args.goal === 'string' ? args.goal : undefined}
              steps={steps}
            />
          );
        }
      }
      continue;
    }

    if (type === 'tool_result') {
      const name = typeof p.name === 'string' ? p.name : '';
      if (name === 'edit_note') {
        const parsedEdit = parseNoteEditResult(p.result);
        if (parsedEdit) {
          nodes.push(
            <NativeNoteEditCard key={`note-r-${i}`} edit={parsedEdit} onOpenNote={onOpenNote} />
          );
        }
      }
      continue;
    }

    if (type === 'subagent') {
      const role = typeof p.role === 'string' ? p.role : 'Helper';
      const summary = typeof p.summary === 'string' ? p.summary : typeof p.text === 'string' ? p.text : '';
      if (summary.trim()) {
        nodes.push(
          <View key={`sub-${i}`} style={styles.inlineTrace}>
            <View style={styles.traceHeader}>
              <Bot size={13.5} color={colors.textFaint} strokeWidth={1.85} />
              <Text style={[styles.traceTitle, { color: colors.textMuted }]}>{role}</Text>
            </View>
            <View style={[styles.traceRail, { borderLeftColor: colors.border }]}>
              <Text style={[styles.mutedBody, { color: colors.textMuted }]} numberOfLines={4}>
                {summary.trim()}
              </Text>
            </View>
          </View>
        );
      }
    }
  }

  return <View style={styles.partsWrap}>{nodes}</View>;
});

const styles = StyleSheet.create({
  markdownContainer: {
    fontSize: 15.5,
    lineHeight: 24,
  },
  partsWrap: {
    gap: 6,
  },
  inlineTrace: {
    marginVertical: 3,
    paddingVertical: 2,
    gap: 5,
  },
  traceHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  traceTitle: {
    fontSize: 13,
    fontWeight: '500',
    flexShrink: 1,
  },
  traceDot: {
    fontSize: 11.5,
  },
  traceStatusText: {
    fontSize: 11.5,
    fontWeight: '500',
  },
  traceRail: {
    borderLeftWidth: StyleSheet.hairlineWidth,
    marginLeft: 6,
    paddingLeft: 11,
    paddingVertical: 2,
    gap: 6,
  },
  traceToggleBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    paddingHorizontal: 4,
    paddingVertical: 2,
  },
  traceToggleLabel: {
    fontSize: 11.5,
    fontWeight: '500',
  },
  traceCodeWrap: {
    gap: 4,
  },
  traceUpdatesWrap: {
    gap: 4,
  },
  traceGhostLink: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    paddingVertical: 2,
  },
  traceGhostLinkText: {
    fontSize: 11.5,
    fontWeight: '500',
  },
  traceArtifactText: {
    fontSize: 12.5,
    textDecorationLine: 'underline',
  },
  structCard: {
    marginVertical: 4,
    borderRadius: 13,
    borderWidth: 1,
    padding: 11,
    gap: 8,
  },
  structHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  structTitle: {
    flex: 1,
    fontSize: 13.5,
    fontWeight: '600',
  },
  structMeta: {
    fontSize: 11.5,
    fontVariant: ['tabular-nums'],
  },
  mutedBody: {
    fontSize: 13,
    lineHeight: 19,
  },
  disclosureWrap: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 7,
    gap: 6,
  },
  disclosureRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  disclosurePress: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    flex: 1,
  },
  disclosureLabel: {
    fontSize: 12,
    fontWeight: '500',
  },
  copyMiniBtn: {
    padding: 4,
  },
  monoBlock: {
    fontFamily: 'Menlo',
    fontSize: 11.5,
    lineHeight: 17,
    padding: 9,
    borderRadius: 8,
  },
  pythonFiles: {
    gap: 2,
  },
  diffBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 8,
    overflow: 'hidden',
  },
  diffLine: {
    fontFamily: 'Menlo',
    fontSize: 11.5,
    lineHeight: 17,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  inlineBtnRow: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  chipBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  chipBtnText: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  undonePill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 6,
    paddingVertical: 4,
  },
  planList: {
    gap: 6,
  },
  planRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 7,
  },
  planStepText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
  },
  statusPill: {
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  statusPillText: {
    fontSize: 11,
    fontWeight: '600',
  },
  updatesList: {
    gap: 4,
  },
  updateLine: {
    fontSize: 12.5,
    lineHeight: 18,
  },
  artifactsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  dlWrap: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
    gap: 5,
  },
  progressTrack: {
    height: 6,
    borderRadius: 3,
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 3,
  },
  guardBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    borderRadius: 11,
    borderWidth: 1,
    padding: 10,
    marginVertical: 4,
  },
  verifWrap: {
    marginTop: 8,
    gap: 5,
  },
  verifToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    alignSelf: 'flex-start',
    paddingVertical: 3,
  },
  verifLabel: {
    fontSize: 12,
    fontWeight: '500',
  },
  verifBody: {
    borderLeftWidth: StyleSheet.hairlineWidth,
    marginLeft: 5,
    paddingLeft: 12,
    paddingVertical: 2,
  },
  verifText: {
    fontFamily: 'Menlo',
    fontSize: 11.5,
    lineHeight: 17,
  },
});
