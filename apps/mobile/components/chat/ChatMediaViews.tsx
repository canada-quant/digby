/**
 * ChatMediaViews — 100% pure-native media renderers for Digby mobile chat:
 *   - AuthedChatImage: Bearer-authed expo-image with natural aspect ratio,
 *     401 token-refresh retry, MIME-mismatch auto-handoff (video/audio/file),
 *     tap-to-open pinch-zoom Lightbox, Quick Look & Save/Share (incl. data: URIs)
 *   - ImageLightboxModal: full-screen native pinch-to-zoom viewer (waits for
 *     Bearer token before fetching, supports Save Image / Quick Look on data: & authed)
 *   - FileLinkCard: extension-colored native file card with Bearer download → Quick Look & Share
 *   - AudioFilePlayer: native expo-audio player with iOS loudspeaker routing,
 *     single-active coordination, playbackStatusUpdate error handling, tap-to-seek
 *     scrubber, data: URI support, and graceful iOS codec fallback
 *   - GeneratedVideoCard: native inline AVKit AVPlayerViewController (iOS) /
 *     ExoPlayer (Android) via EnrichedMarkdownText `<video>` with Range-streamed
 *     generated-files playback (enableBlockContextMenu={false} so tokens never leak),
 *     local URL-safe .mp4 caching for chat-files/data: videos, WebM iOS fallback,
 *     Quick Look Fullscreen, and Share / Save Video
 *   - AuthedMediaBlock: HEAD Content-Type router for extensionless `/inline` links
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
  type GestureResponderEvent,
  type LayoutChangeEvent,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Image as ExpoImage, type ImageLoadEventData } from 'expo-image';
import { createAudioPlayer, setAudioModeAsync, type AudioPlayer } from 'expo-audio';
import * as Haptics from 'expo-haptics';
import {
  Download,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Film,
  Image as ImageIcon,
  Maximize2,
  Pause,
  Play,
  Presentation,
  RefreshCw,
  Share as ShareIcon,
  Volume2,
  X,
} from 'lucide-react-native';
import { EnrichedMarkdownText, type MarkdownStyle } from 'react-native-enriched-markdown';
import { useAuth } from '../../lib/auth-context';
import {
  downloadAndPreviewFile,
  downloadAndShareFile,
  downloadAuthedFileToCache,
  probeAuthedMediaMeta,
  resolveAbsoluteApiUrl,
  writeBase64MediaToCache,
  type ProbedMediaMeta,
} from '../../lib/file-download';
import {
  appendQueryToken,
  ensureFileExtension,
  extForMime,
  isGeneratedFilesInlineUrl,
  isIosUnsupportedAudio,
  isIosUnsupportedVideo,
} from '../../lib/media-helpers';
import { useTheme } from '../../lib/theme';
import { useT } from '../../lib/i18n';

// ── Single-Active Audio Coordination ────────────────────────────────────────

let activeAudioStopper: (() => void) | null = null;

function claimActiveAudio(stopSelf: () => void) {
  if (activeAudioStopper && activeAudioStopper !== stopSelf) {
    try {
      activeAudioStopper();
    } catch {
      // ignore
    }
  }
  activeAudioStopper = stopSelf;
}

function releaseActiveAudio(stopSelf: () => void) {
  if (activeAudioStopper === stopSelf) {
    activeAudioStopper = null;
  }
}

async function ensureLoudspeakerSession(): Promise<void> {
  await setAudioModeAsync({
    allowsRecording: false,
    playsInSilentMode: true,
    shouldRouteThroughEarpiece: false,
  }).catch(() => {});
}

// ── Inline Native Video Style (AVPlayerViewController / ExoPlayer) ──────────

const VIDEO_ONLY_MARKDOWN_STYLE: MarkdownStyle = {
  video: {
    borderRadius: 0,
    aspectRatio: 16 / 9,
    backgroundColor: '#000000',
    marginTop: 0,
    marginBottom: 0,
  },
};

function sanitizeVideoTagUrl(url: string): string {
  return url.replace(/"/g, '%22').replace(/</g, '%3C').replace(/>/g, '%3E');
}

// ── Lightbox Modal (Pinch-to-Zoom + Token Guard + Save/Share on data: too) ──

export interface LightboxImageItem {
  uri: string;
  caption?: string;
  downloadPath?: string;
  filename?: string;
  mimeType?: string;
  authed?: boolean;
}

export function ImageLightboxModal({
  item,
  onClose,
}: {
  item: LightboxImageItem | null;
  onClose: () => void;
}) {
  const { api, serverUrl } = useAuth();
  const insets = useSafeAreaInsets();
  const { width: winW, height: winH } = useWindowDimensions();
  const t = useT('chat');
  const tc = useT('common');
  const [token, setToken] = useState<string | undefined>();
  const [failed, setFailed] = useState(false);
  const [retriedAuth, setRetriedAuth] = useState(false);
  const [busy, setBusy] = useState<'preview' | 'share' | null>(null);

  const isDataUri = !!item?.uri.startsWith('data:');
  const needsAuth = !!item?.authed && !isDataUri;

  useEffect(() => {
    let alive = true;
    setFailed(false);
    setRetriedAuth(false);
    if (!needsAuth) {
      setToken(undefined);
      return;
    }
    void api
      .freshAccessToken()
      .then((tok) => {
        if (alive) setToken(tok);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [api, item, needsAuth]);

  if (!item) return null;

  const resolvedUri = needsAuth ? resolveAbsoluteApiUrl(item.uri, serverUrl) : item.uri;
  const fallbackExt = extForMime(item.mimeType) || 'png';
  const safeName = ensureFileExtension(item.filename || item.caption || 'image', {
    mimeType: item.mimeType,
    fallbackExt,
  });

  const handleImageError = () => {
    if (needsAuth && !retriedAuth) {
      setRetriedAuth(true);
      void api
        .refresh()
        .then((tok) => setToken(tok))
        .catch(() => setFailed(true));
      return;
    }
    setFailed(true);
  };

  const handleRetry = () => {
    setFailed(false);
    setRetriedAuth(false);
    if (needsAuth) {
      void api
        .refresh()
        .then((tok) => setToken(tok))
        .catch(() => setFailed(true));
    }
  };

  const handlePreview = async () => {
    if (busy) return;
    setBusy('preview');
    try {
      await downloadAndPreviewFile({
        api,
        serverUrl,
        pathOrUrl: isDataUri ? item.uri : item.downloadPath || item.uri,
        filename: safeName,
        mimeType: item.mimeType,
        fallbackExt,
      });
    } catch {
      Alert.alert(tc('errorTitle'), t('fileOpenFailed'));
    } finally {
      setBusy(null);
    }
  };

  const handleShare = async () => {
    if (busy) return;
    setBusy('share');
    try {
      await downloadAndShareFile({
        api,
        serverUrl,
        pathOrUrl: isDataUri ? item.uri : item.downloadPath || item.uri,
        filename: safeName,
        mimeType: item.mimeType,
        fallbackExt,
      });
    } catch {
      Alert.alert(tc('errorTitle'), t('fileOpenFailed'));
    } finally {
      setBusy(null);
    }
  };

  const stageHeight = Math.max(240, winH - insets.top - insets.bottom - (item.caption ? 132 : 84));
  const waitingForToken = needsAuth && !token && !failed;
  const source =
    needsAuth && token
      ? { uri: resolvedUri, headers: { Authorization: `Bearer ${token}` } }
      : { uri: resolvedUri };

  return (
    <Modal visible animationType="fade" transparent statusBarTranslucent onRequestClose={onClose}>
      <View style={styles.lightboxBackdrop}>
        <View style={[styles.lightboxTopBar, { paddingTop: insets.top + 8 }]}>
          <Pressable
            onPress={onClose}
            style={styles.lightboxBtn}
            accessibilityRole="button"
            accessibilityLabel={tc('close')}
            hitSlop={10}
          >
            <X size={20} color="#FFFFFF" strokeWidth={2} />
          </Pressable>
          <View style={styles.lightboxSpacer} />
          <View style={styles.lightboxRightBtns}>
            <Pressable
              onPress={() => void handlePreview()}
              disabled={busy !== null}
              style={styles.lightboxBtn}
              accessibilityRole="button"
              accessibilityLabel={t('openFullscreen')}
              hitSlop={10}
            >
              {busy === 'preview' ? (
                <ActivityIndicator size="small" color="#FFFFFF" />
              ) : (
                <Download size={18} color="#FFFFFF" strokeWidth={2} />
              )}
            </Pressable>
            <Pressable
              onPress={() => void handleShare()}
              disabled={busy !== null}
              style={styles.lightboxBtn}
              accessibilityRole="button"
              accessibilityLabel={t('saveOrShare')}
              hitSlop={10}
            >
              {busy === 'share' ? (
                <ActivityIndicator size="small" color="#FFFFFF" />
              ) : (
                <ShareIcon size={18} color="#FFFFFF" strokeWidth={2} />
              )}
            </Pressable>
          </View>
        </View>

        <View style={styles.lightboxStage}>
          {waitingForToken ? (
            <ActivityIndicator size="large" color="#FFFFFF" />
          ) : failed ? (
            <View style={styles.lightboxErrorWrap}>
              <ImageIcon size={28} color="rgba(255,255,255,0.65)" strokeWidth={1.6} />
              <Text style={styles.lightboxErrorText}>{t('imageUnavailable')}</Text>
              <Pressable onPress={handleRetry} style={styles.lightboxRetryBtn} accessibilityRole="button">
                <RefreshCw size={14} color="#FFFFFF" strokeWidth={2} />
                <Text style={styles.lightboxRetryText}>{t('tryAgain')}</Text>
              </Pressable>
            </View>
          ) : (
            <ScrollView
              style={{ width: winW, height: stageHeight }}
              contentContainerStyle={styles.lightboxZoomContent}
              maximumZoomScale={4}
              minimumZoomScale={1}
              bouncesZoom
              centerContent
              showsHorizontalScrollIndicator={false}
              showsVerticalScrollIndicator={false}
            >
              <ExpoImage
                source={source}
                style={{ width: winW - 16, height: stageHeight }}
                contentFit="contain"
                onError={handleImageError}
              />
            </ScrollView>
          )}
        </View>

        {item.caption ? (
          <View style={[styles.lightboxCaptionWrap, { paddingBottom: insets.bottom + 14 }]}>
            <Text style={styles.lightboxCaption} numberOfLines={3}>
              {item.caption}
            </Text>
          </View>
        ) : null}
      </View>
    </Modal>
  );
}

// ── AuthedChatImage ─────────────────────────────────────────────────────────

export interface AuthedChatImageProps {
  uri: string;
  /** Instant local `file://` URI preserved across upload -> server `fileId` handoff (zero blank/spinner flash). */
  placeholderUri?: string;
  caption?: string;
  downloadPath?: string;
  filename?: string;
  mimeType?: string;
  authed?: boolean;
  compact?: boolean;
  compactSize?: number;
  showActions?: boolean;
  cacheKey?: string;
  onOpenLightbox?: (item: LightboxImageItem) => void;
}

export const AuthedChatImage = React.memo(function AuthedChatImage({
  uri,
  placeholderUri,
  caption,
  downloadPath,
  filename,
  mimeType,
  authed = false,
  compact = false,
  compactSize = 108,
  showActions = false,
  cacheKey,
  onOpenLightbox,
}: AuthedChatImageProps) {
  const { api, serverUrl } = useAuth();
  const { colors } = useTheme();
  const t = useT('chat');
  const tc = useT('common');
  const [token, setToken] = useState<string | undefined>();
  const [failed, setFailed] = useState(false);
  const [retriedAuth, setRetriedAuth] = useState(false);
  const [probedFallback, setProbedFallback] = useState<ProbedMediaMeta | null>(null);
  const [aspectRatio, setAspectRatio] = useState<number>(4 / 3);
  const [busy, setBusy] = useState<'preview' | 'share' | null>(null);

  const isDataUri = uri.startsWith('data:');
  const needsAuth = authed && !isDataUri;

  useEffect(() => {
    let alive = true;
    setFailed(false);
    setRetriedAuth(false);
    setProbedFallback(null);
    if (!needsAuth) {
      setToken(undefined);
      return;
    }
    void api
      .freshAccessToken()
      .then((tok) => {
        if (alive) setToken(tok);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
    };
  }, [api, needsAuth, uri]);

  const resolvedUri = needsAuth ? resolveAbsoluteApiUrl(uri, serverUrl) : uri;
  const fallbackExt = extForMime(mimeType) || 'png';
  const safeName = ensureFileExtension(filename || caption || 'image', {
    mimeType,
    fallbackExt,
  });

  const handleLoad = useCallback((ev: ImageLoadEventData) => {
    const w = ev.source?.width ?? 0;
    const h = ev.source?.height ?? 0;
    if (w > 0 && h > 0) {
      const clamped = Math.min(2.4, Math.max(0.55, w / h));
      setAspectRatio(clamped);
    }
  }, []);

  const handleError = useCallback(() => {
    if (needsAuth && !retriedAuth) {
      setRetriedAuth(true);
      void (async () => {
        try {
          const fresh = await api.refresh();
          if (fresh && fresh !== token) {
            setToken(fresh);
            return;
          }
        } catch {
          // continue to HEAD probe
        }
        // Check if this extensionless `/inline` URL is actually a video, audio, or document.
        const meta = await probeAuthedMediaMeta({ api, serverUrl, pathOrUrl: uri }).catch(() => null);
        if (meta && meta.kind !== 'image') {
          setProbedFallback(meta);
          return;
        }
        setFailed(true);
      })();
      return;
    }
    setFailed(true);
  }, [api, needsAuth, retriedAuth, serverUrl, token, uri]);

  const handleRetry = () => {
    setFailed(false);
    setRetriedAuth(false);
    setProbedFallback(null);
    if (needsAuth) {
      void api
        .refresh()
        .then((tok) => setToken(tok))
        .catch(() => setFailed(true));
    }
  };

  // Auto-handoff when an extensionless `/inline` link turns out to be video, audio, or a non-image file
  if (probedFallback) {
    const handoffName = probedFallback.filename || filename || caption || 'file';
    const dlHref = (downloadPath || uri).replace(/\/inline(?=\?|$)/i, '/download');
    if (probedFallback.kind === 'video') {
      return (
        <GeneratedVideoCard
          url={uri}
          filename={handoffName}
          mediaType={probedFallback.contentType}
          cacheKey={cacheKey}
        />
      );
    }
    if (probedFallback.kind === 'audio') {
      return (
        <AudioFilePlayer
          href={uri}
          filename={handoffName}
          mimeType={probedFallback.contentType}
          cacheKey={cacheKey}
        />
      );
    }
    return <FileLinkCard href={dlHref} filename={handoffName} cacheKey={cacheKey} />;
  }

  const hasPlaceholder = typeof placeholderUri === 'string' && placeholderUri.trim().length > 0;

  const openBox = () => {
    if (!onOpenLightbox) return;
    if (hasPlaceholder && ((needsAuth && !token) || failed)) {
      onOpenLightbox({
        uri: placeholderUri!,
        caption,
        filename: safeName,
        mimeType,
        authed: false,
      });
      return;
    }
    onOpenLightbox({
      uri,
      caption,
      downloadPath: isDataUri ? uri : downloadPath || uri,
      filename: safeName,
      mimeType,
      authed: needsAuth,
    });
  };

  const handleDownload = async () => {
    if (busy) return;
    setBusy('preview');
    try {
      await downloadAndPreviewFile({
        api,
        serverUrl,
        pathOrUrl: isDataUri ? uri : downloadPath || uri,
        filename: safeName,
        mimeType,
        fallbackExt,
        cacheKey,
      });
    } catch {
      Alert.alert(tc('errorTitle'), t('fileOpenFailed'));
    } finally {
      setBusy(null);
    }
  };

  const handleShare = async () => {
    if (busy) return;
    setBusy('share');
    try {
      await downloadAndShareFile({
        api,
        serverUrl,
        pathOrUrl: isDataUri ? uri : downloadPath || uri,
        filename: safeName,
        mimeType,
        fallbackExt,
        cacheKey,
      });
    } catch {
      Alert.alert(tc('errorTitle'), t('fileOpenFailed'));
    } finally {
      setBusy(null);
    }
  };

  if (failed && !hasPlaceholder) {
    return (
      <View style={[styles.imgFallback, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
        <ImageIcon size={16} color={colors.textFaint} strokeWidth={1.75} />
        <Text style={[styles.imgFallbackText, { color: colors.textMuted }]} numberOfLines={1}>
          {caption || filename || t('imageUnavailable')}
        </Text>
        <Pressable
          onPress={handleRetry}
          style={[styles.retryPill, { borderColor: colors.border }]}
          accessibilityRole="button"
          accessibilityLabel={t('tryAgain')}
          hitSlop={6}
        >
          <RefreshCw size={12} color={colors.textMuted} strokeWidth={2} />
          <Text style={[styles.retryPillText, { color: colors.textMuted }]}>{t('tryAgain')}</Text>
        </Pressable>
      </View>
    );
  }

  if (needsAuth && !token && !hasPlaceholder) {
    return (
      <View
        style={[
          compact
            ? [styles.compactImgBox, { width: compactSize, height: compactSize }]
            : styles.imgSkeleton,
          { backgroundColor: colors.bg2, borderColor: colors.border },
        ]}
      >
        <ActivityIndicator size="small" color={colors.textFaint} />
      </View>
    );
  }

  const placeholderSource = hasPlaceholder ? { uri: placeholderUri! } : undefined;
  const usingPlaceholderOnly = hasPlaceholder && ((needsAuth && !token) || failed);
  const source = usingPlaceholderOnly
    ? placeholderSource!
    : needsAuth && token
      ? { uri: resolvedUri, headers: { Authorization: `Bearer ${token}` } }
      : { uri: resolvedUri };

  if (compact) {
    return (
      <Pressable
        onPress={openBox}
        accessibilityRole="imagebutton"
        accessibilityLabel={caption || filename || t('viewImage')}
      >
        <ExpoImage
          source={source}
          placeholder={placeholderSource}
          placeholderContentFit="cover"
          transition={hasPlaceholder ? 0 : undefined}
          style={[styles.compactImgBox, { width: compactSize, height: compactSize, borderColor: colors.border }]}
          contentFit="cover"
          onError={usingPlaceholderOnly ? undefined : handleError}
        />
      </Pressable>
    );
  }

  return (
    <View style={[styles.imageCard, { borderColor: colors.border, backgroundColor: colors.raised }]}>
      <Pressable
        onPress={openBox}
        style={styles.imagePress}
        accessibilityRole="imagebutton"
        accessibilityLabel={caption || filename || t('viewImage')}
      >
        <ExpoImage
          source={source}
          placeholder={placeholderSource}
          placeholderContentFit="contain"
          transition={hasPlaceholder ? 0 : undefined}
          style={[styles.blockImage, { aspectRatio }]}
          contentFit="contain"
          onLoad={handleLoad}
          onError={usingPlaceholderOnly ? undefined : handleError}
        />
      </Pressable>
      {caption || showActions ? (
        <View style={[styles.imageFooter, { borderTopColor: colors.border }]}>
          <Text style={[styles.imageCaption, { color: colors.textMuted }]} numberOfLines={1}>
            {caption || filename || ''}
          </Text>
          <View style={styles.imageActions}>
            {onOpenLightbox ? (
              <Pressable onPress={openBox} style={styles.smallIconBtn} hitSlop={6} accessibilityLabel={t('viewImage')}>
                <Maximize2 size={13.5} color={colors.textFaint} strokeWidth={1.75} />
              </Pressable>
            ) : null}
            {showActions ? (
              <>
                <Pressable
                  onPress={() => void handleDownload()}
                  disabled={busy !== null}
                  style={styles.smallIconBtn}
                  hitSlop={6}
                  accessibilityLabel={t('fileOpenAction')}
                >
                  {busy === 'preview' ? (
                    <ActivityIndicator size="small" color={colors.textFaint} />
                  ) : (
                    <Download size={13.5} color={colors.textFaint} strokeWidth={1.75} />
                  )}
                </Pressable>
                <Pressable
                  onPress={() => void handleShare()}
                  disabled={busy !== null}
                  style={styles.smallIconBtn}
                  hitSlop={6}
                  accessibilityLabel={t('saveOrShare')}
                >
                  {busy === 'share' ? (
                    <ActivityIndicator size="small" color={colors.textFaint} />
                  ) : (
                    <ShareIcon size={13.5} color={colors.textFaint} strokeWidth={1.75} />
                  )}
                </Pressable>
              </>
            ) : null}
          </View>
        </View>
      ) : null}
    </View>
  );
});

// ── FileLinkCard ────────────────────────────────────────────────────────────

function fileIconMeta(filename: string, defaultColor: string) {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.pdf')) return { Icon: FileText, color: '#DC2626', badge: 'PDF' };
  if (lower.endsWith('.xlsx') || lower.endsWith('.xls') || lower.endsWith('.csv')) {
    return { Icon: FileSpreadsheet, color: '#16A34A', badge: lower.endsWith('.csv') ? 'CSV' : 'XLSX' };
  }
  if (lower.endsWith('.pptx') || lower.endsWith('.ppt')) {
    return { Icon: Presentation, color: '#D97706', badge: 'PPTX' };
  }
  if (lower.endsWith('.json') || lower.endsWith('.ts') || lower.endsWith('.py') || lower.endsWith('.js')) {
    return { Icon: FileCode2, color: '#2563EB', badge: lower.split('.').pop()?.toUpperCase() || 'CODE' };
  }
  if (lower.endsWith('.docx') || lower.endsWith('.doc')) {
    return { Icon: FileText, color: '#2563EB', badge: 'DOCX' };
  }
  if (/\.(mp4|mov|m4v|webm)$/.test(lower)) {
    return { Icon: Film, color: '#7C3AED', badge: lower.split('.').pop()?.toUpperCase() || 'VIDEO' };
  }
  if (/\.(mp3|wav|m4a|aac|ogg|opus|flac)$/.test(lower)) {
    return { Icon: Volume2, color: '#0D9488', badge: lower.split('.').pop()?.toUpperCase() || 'AUDIO' };
  }
  if (/\.(png|jpe?g|webp|gif|heic|svg)$/.test(lower)) {
    return { Icon: ImageIcon, color: '#0284C7', badge: lower.split('.').pop()?.toUpperCase() || 'IMG' };
  }
  return { Icon: FileText, color: defaultColor, badge: '' };
}

export interface FileLinkCardProps {
  href: string;
  filename: string;
  subtitle?: string;
  mimeType?: string;
  cacheKey?: string;
}

export const FileLinkCard = React.memo(function FileLinkCard({
  href,
  filename,
  subtitle,
  mimeType,
  cacheKey,
}: FileLinkCardProps) {
  const { api, serverUrl } = useAuth();
  const { colors } = useTheme();
  const t = useT('chat');
  const tc = useT('common');
  const [busy, setBusy] = useState<'open' | 'share' | null>(null);

  const { Icon, color, badge } = fileIconMeta(filename, colors.textMuted);

  const handleOpen = async () => {
    if (busy) return;
    void Haptics.selectionAsync().catch(() => {});
    setBusy('open');
    try {
      await downloadAndPreviewFile({ api, serverUrl, pathOrUrl: href, filename, mimeType, cacheKey });
    } catch {
      Alert.alert(tc('errorTitle'), t('fileOpenFailed'));
    } finally {
      setBusy(null);
    }
  };

  const handleShare = async () => {
    if (busy) return;
    void Haptics.selectionAsync().catch(() => {});
    setBusy('share');
    try {
      await downloadAndShareFile({ api, serverUrl, pathOrUrl: href, filename, mimeType, cacheKey });
    } catch {
      Alert.alert(tc('errorTitle'), t('fileOpenFailed'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <View style={[styles.fileCard, { backgroundColor: colors.raised, borderColor: colors.border }]}>
      <Pressable
        onPress={() => void handleOpen()}
        disabled={busy !== null}
        style={({ pressed }) => [styles.fileMainPress, pressed && { opacity: 0.72 }]}
        accessibilityRole="button"
        accessibilityLabel={`${filename} ${t('fileOpenAction')}`}
      >
        <View style={[styles.fileIconTile, { backgroundColor: colors.bg2 }]}>
          <Icon size={17} color={color} strokeWidth={1.85} />
        </View>
        <View style={styles.fileMeta}>
          <Text style={[styles.fileName, { color: colors.text }]} numberOfLines={1}>
            {filename}
          </Text>
          <Text style={[styles.fileSub, { color: colors.textFaint }]} numberOfLines={1}>
            {subtitle || (badge ? `${badge} · ${t('fileTapPreview')}` : t('fileTapPreview'))}
          </Text>
        </View>
        {busy === 'open' ? (
          <ActivityIndicator size="small" color={colors.textMuted} />
        ) : (
          <Download size={15} color={colors.textFaint} strokeWidth={1.75} />
        )}
      </Pressable>
      <Pressable
        onPress={() => void handleShare()}
        disabled={busy !== null}
        style={({ pressed }) => [
          styles.fileShareBtn,
          { borderLeftColor: colors.border },
          pressed && { backgroundColor: colors.hover },
        ]}
        accessibilityRole="button"
        accessibilityLabel={t('share')}
        hitSlop={6}
      >
        {busy === 'share' ? (
          <ActivityIndicator size="small" color={colors.textMuted} />
        ) : (
          <ShareIcon size={14.5} color={colors.textMuted} strokeWidth={1.75} />
        )}
      </Pressable>
    </View>
  );
});

// ── AudioFilePlayer (expo-audio + iOS loudspeaker routing + seek + errors) ──

function formatSec(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s < 10 ? '0' : ''}${s}`;
}

export interface AudioFilePlayerProps {
  href?: string;
  data?: string;
  filename: string;
  mimeType?: string;
  cacheKey?: string;
}

export const AudioFilePlayer = React.memo(function AudioFilePlayer({
  href,
  data,
  filename,
  mimeType,
  cacheKey,
}: AudioFilePlayerProps) {
  const { api, serverUrl } = useAuth();
  const { colors } = useTheme();
  const t = useT('chat');
  const tc = useT('common');
  const playerRef = useRef<AudioPlayer | null>(null);
  const subRef = useRef<{ remove: () => void } | null>(null);
  const trackWidthRef = useRef(0);
  const finishedRef = useRef(false);
  const [loading, setLoading] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [currentSec, setCurrentSec] = useState(0);
  const [durationSec, setDurationSec] = useState(0);
  const [playError, setPlayError] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);

  const unsupportedIos =
    Platform.OS === 'ios' && isIosUnsupportedAudio({ mimeType, filename, url: href });

  const fallbackExt = extForMime(mimeType) || 'mp3';
  const safeName = ensureFileExtension(filename || 'audio', { mimeType, fallbackExt });

  const pauseSelf = useCallback(() => {
    try {
      playerRef.current?.pause();
    } catch {
      // ignore
    }
    setPlaying(false);
  }, []);

  const disposePlayer = useCallback(() => {
    releaseActiveAudio(pauseSelf);
    try {
      subRef.current?.remove();
    } catch {
      // ignore
    }
    subRef.current = null;
    try {
      playerRef.current?.pause();
      playerRef.current?.remove();
    } catch {
      // ignore
    }
    playerRef.current = null;
    finishedRef.current = false;
  }, [pauseSelf]);

  useEffect(() => {
    return () => {
      disposePlayer();
    };
  }, [disposePlayer]);

  const resolveLocalAudioUri = async (): Promise<string> => {
    if (data) {
      const f = await writeBase64MediaToCache({
        dataOrUri: data,
        filename: safeName,
        mimeType,
        fallbackExt,
        cacheKey,
      });
      return f.uri;
    }
    if (!href) throw new Error('Missing audio source');
    const f = await downloadAuthedFileToCache({
      api,
      serverUrl,
      pathOrUrl: href,
      filename: safeName,
      mimeType,
      fallbackExt,
      cacheKey,
    });
    return f.uri;
  };

  const togglePlay = async () => {
    if (loading || unsupportedIos) return;
    setPlayError(null);

    if (playerRef.current) {
      if (playing) {
        playerRef.current.pause();
        setPlaying(false);
        releaseActiveAudio(pauseSelf);
      } else {
        claimActiveAudio(pauseSelf);
        await ensureLoudspeakerSession();
        if (finishedRef.current || (durationSec > 0 && currentSec >= durationSec - 0.15)) {
          finishedRef.current = false;
          setCurrentSec(0);
          await playerRef.current.seekTo(0).catch(() => {});
        }
        playerRef.current.play();
        setPlaying(true);
      }
      return;
    }

    setLoading(true);
    try {
      const localUri = await resolveLocalAudioUri();
      claimActiveAudio(pauseSelf);
      await ensureLoudspeakerSession();

      const player = createAudioPlayer(localUri, { updateInterval: 150 });
      playerRef.current = player;

      subRef.current = player.addListener('playbackStatusUpdate', (status) => {
        const runtimeErr = (status as { error?: string }).error;
        if (status.playbackState === 'failed' || runtimeErr) {
          disposePlayer();
          setPlaying(false);
          setPlayError(t('audioPlayFailed'));
          return;
        }
        if (typeof status.currentTime === 'number' && Number.isFinite(status.currentTime)) {
          setCurrentSec(status.currentTime);
        }
        if (typeof status.duration === 'number' && status.duration > 0) {
          setDurationSec(status.duration);
        }
        if (status.didJustFinish) {
          finishedRef.current = true;
          setPlaying(false);
          setCurrentSec(0);
          releaseActiveAudio(pauseSelf);
          void player.seekTo(0).catch(() => {});
        } else {
          setPlaying(Boolean(status.playing));
        }
      });

      player.play();
      setPlaying(true);
    } catch {
      disposePlayer();
      setPlaying(false);
      setPlayError(t('audioPlayFailed'));
    } finally {
      setLoading(false);
    }
  };

  const handleTrackLayout = (ev: LayoutChangeEvent) => {
    trackWidthRef.current = ev.nativeEvent.layout.width;
  };

  const handleSeekPress = (ev: GestureResponderEvent) => {
    const p = playerRef.current;
    const width = trackWidthRef.current;
    if (!p || width <= 0 || durationSec <= 0) return;
    const ratio = Math.max(0, Math.min(1, ev.nativeEvent.locationX / width));
    const targetSec = ratio * durationSec;
    finishedRef.current = false;
    setCurrentSec(targetSec);
    void Haptics.selectionAsync().catch(() => {});
    void p.seekTo(targetSec).catch(() => {});
  };

  const handleShare = async () => {
    if (sharing) return;
    setSharing(true);
    try {
      if (data) {
        await downloadAndShareFile({
          api,
          serverUrl,
          pathOrUrl: data.startsWith('data:') ? data : `data:${mimeType || 'audio/mpeg'};base64,${data}`,
          filename: safeName,
          mimeType,
          fallbackExt,
          cacheKey,
        });
      } else if (href) {
        await downloadAndShareFile({
          api,
          serverUrl,
          pathOrUrl: href,
          filename: safeName,
          mimeType,
          fallbackExt,
          cacheKey,
        });
      }
    } catch {
      Alert.alert(tc('errorTitle'), t('fileOpenFailed'));
    } finally {
      setSharing(false);
    }
  };

  const progress = durationSec > 0 ? Math.min(100, Math.max(0, (currentSec / durationSec) * 100)) : 0;

  return (
    <View style={[styles.audioCard, { backgroundColor: colors.raised, borderColor: colors.border }]}>
      <Pressable
        onPress={() => (unsupportedIos ? void handleShare() : void togglePlay())}
        disabled={loading}
        style={[
          styles.audioPlayBtn,
          { backgroundColor: unsupportedIos ? colors.surfaceAlt : colors.accent },
        ]}
        accessibilityRole="button"
        accessibilityLabel={unsupportedIos ? t('share') : playing ? t('pauseAudio') : t('playAudio')}
      >
        {loading ? (
          <ActivityIndicator size="small" color={colors.onAccent} />
        ) : unsupportedIos ? (
          <ShareIcon size={14.5} color={colors.textMuted} strokeWidth={2} />
        ) : playing ? (
          <Pause size={15} color={colors.onAccent} strokeWidth={2.2} />
        ) : (
          <Play size={15} color={colors.onAccent} strokeWidth={2.2} />
        )}
      </Pressable>

      <View style={styles.audioBody}>
        <View style={styles.audioTopRow}>
          <Volume2 size={12.5} color={colors.textFaint} strokeWidth={1.75} />
          <Text style={[styles.audioName, { color: colors.text }]} numberOfLines={1}>
            {filename}
          </Text>
          {!unsupportedIos && !playError ? (
            <Text style={[styles.audioTime, { color: colors.textFaint }]}>
              {formatSec(currentSec)}
              {durationSec > 0 ? ` / ${formatSec(durationSec)}` : ''}
            </Text>
          ) : null}
        </View>
        {unsupportedIos || playError ? (
          <Text style={[styles.audioErrorNote, { color: colors.textMuted }]} numberOfLines={2}>
            {unsupportedIos ? t('audioUnsupportedIos') : playError}
          </Text>
        ) : (
          <Pressable
            onLayout={handleTrackLayout}
            onPress={handleSeekPress}
            hitSlop={8}
            style={styles.audioTrackHit}
            accessibilityRole="adjustable"
            accessibilityLabel={filename}
          >
            <View style={[styles.audioTrack, { backgroundColor: colors.surfaceAlt }]}>
              <View style={[styles.audioFill, { width: `${progress}%`, backgroundColor: colors.accent }]} />
            </View>
          </Pressable>
        )}
      </View>

      <Pressable
        onPress={() => void handleShare()}
        disabled={sharing}
        style={styles.smallIconBtn}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel={t('share')}
      >
        {sharing ? (
          <ActivityIndicator size="small" color={colors.textMuted} />
        ) : (
          <ShareIcon size={14.5} color={colors.textMuted} strokeWidth={1.75} />
        )}
      </Pressable>
    </View>
  );
});

// ── GeneratedVideoCard (Native inline AVKit / ExoPlayer + Quick Look & Save) ─

export interface GeneratedVideoCardProps {
  fileId?: string;
  url?: string;
  data?: string;
  mediaType?: string;
  filename?: string;
  durationSec?: number;
  cacheKey?: string;
}

export const GeneratedVideoCard = React.memo(function GeneratedVideoCard({
  fileId,
  url,
  data,
  mediaType,
  filename,
  durationSec,
  cacheKey,
}: GeneratedVideoCardProps) {
  const { api, serverUrl } = useAuth();
  const { colors } = useTheme();
  const t = useT('chat');
  const tc = useT('common');

  const [playerSrc, setPlayerSrc] = useState<string | null>(null);
  const [prepPct, setPrepPct] = useState<number | null>(null);
  const [prepError, setPrepError] = useState(false);
  const [busy, setBusy] = useState<'preview' | 'share' | null>(null);

  const effectiveCacheKey = cacheKey || fileId;
  const fallbackExt = extForMime(mediaType) || 'mp4';
  const displayTitle =
    filename?.trim() || (fileId ? `video-${fileId.slice(0, 8)}.${fallbackExt}` : `video.${fallbackExt}`);
  const safeFileName = ensureFileExtension(displayTitle, { mimeType: mediaType || 'video/mp4', fallbackExt });

  const inlinePath = fileId
    ? `/api/digby/generated-files/${encodeURIComponent(fileId)}/inline`
    : url || '';
  const downloadPath = fileId
    ? `/api/digby/generated-files/${encodeURIComponent(fileId)}/download`
    : (url || '').replace(/\/inline(?=\?|$)/i, '/download');

  const unsupportedIos =
    Platform.OS === 'ios' &&
    isIosUnsupportedVideo({ mimeType: mediaType, filename: displayTitle, url: inlinePath });

  const resolvePlayableSource = useCallback(async () => {
    setPrepError(false);
    setPrepPct(null);

    if (unsupportedIos) {
      setPlayerSrc(null);
      return;
    }

    // Ensure video audio plays via loudspeaker even when iOS mute switch is on.
    void ensureLoudspeakerSession();

    try {
      // Case 1: Inline base64 / data:video URI → write to URL-safe .mp4 cache file
      if (data) {
        const f = await writeBase64MediaToCache({
          dataOrUri: data,
          filename: safeFileName,
          mimeType: mediaType || 'video/mp4',
          fallbackExt,
          cacheKey: effectiveCacheKey,
        });
        setPlayerSrc(f.uri);
        return;
      }

      if (!inlinePath) {
        setPrepError(true);
        return;
      }

      // Case 2: generated-files/:id/inline → stream directly via Range-aware
      // ?token=<jwt> URL (instant first-frame preview without full download).
      if (fileId || isGeneratedFilesInlineUrl(inlinePath)) {
        const abs = resolveAbsoluteApiUrl(inlinePath, serverUrl);
        const token = await api.freshAccessToken();
        if (!token) {
          setPrepError(true);
          return;
        }
        setPlayerSrc(appendQueryToken(abs, token));
        return;
      }

      // Case 3: External public HTTPS video → stream directly
      const isSameOrigin =
        inlinePath.startsWith('/') || inlinePath.startsWith(serverUrl.replace(/\/+$/, ''));
      if (!isSameOrigin && /^https?:\/\//i.test(inlinePath)) {
        setPlayerSrc(inlinePath);
        return;
      }

      // Case 4: Bearer-only chat-file video (`/api/digby/files/:id/inline`) →
      // download to a URL-safe `.mp4` cache file with progress % and play locally.
      setPrepPct(0);
      const localFile = await downloadAuthedFileToCache({
        api,
        serverUrl,
        pathOrUrl: inlinePath,
        filename: safeFileName,
        mimeType: mediaType || 'video/mp4',
        fallbackExt,
        cacheKey: effectiveCacheKey,
        onProgress: (pct) => setPrepPct(pct),
      });
      setPlayerSrc(localFile.uri);
      setPrepPct(null);
    } catch {
      setPrepPct(null);
      setPrepError(true);
    }
  }, [api, data, effectiveCacheKey, fallbackExt, fileId, inlinePath, mediaType, safeFileName, serverUrl, unsupportedIos]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      if (!alive) return;
      await resolvePlayableSource();
    })();
    return () => {
      alive = false;
    };
  }, [resolvePlayableSource]);

  const videoMarkdown = useMemo(() => {
    if (!playerSrc) return '';
    return `<video src="${sanitizeVideoTagUrl(playerSrc)}" />`;
  }, [playerSrc]);

  const handleFullscreen = async () => {
    if (busy) return;
    setBusy('preview');
    try {
      await ensureLoudspeakerSession();
      await downloadAndPreviewFile({
        api,
        serverUrl,
        pathOrUrl: data ? (data.startsWith('data:') ? data : `data:${mediaType || 'video/mp4'};base64,${data}`) : inlinePath || downloadPath,
        filename: safeFileName,
        mimeType: mediaType || 'video/mp4',
        fallbackExt,
        cacheKey: effectiveCacheKey,
      });
    } catch {
      Alert.alert(tc('errorTitle'), t('fileOpenFailed'));
    } finally {
      setBusy(null);
    }
  };

  const handleShare = async () => {
    if (busy) return;
    setBusy('share');
    try {
      await downloadAndShareFile({
        api,
        serverUrl,
        pathOrUrl: data ? (data.startsWith('data:') ? data : `data:${mediaType || 'video/mp4'};base64,${data}`) : downloadPath || inlinePath,
        filename: safeFileName,
        mimeType: mediaType || 'video/mp4',
        fallbackExt,
        cacheKey: effectiveCacheKey,
      });
    } catch {
      Alert.alert(tc('errorTitle'), t('fileOpenFailed'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <View style={[styles.videoCard, { backgroundColor: colors.raised, borderColor: colors.border }]}>
      {unsupportedIos ? (
        <Pressable
          onPress={() => void handleShare()}
          disabled={busy !== null}
          style={[styles.videoStage, { backgroundColor: '#111318' }]}
          accessibilityRole="button"
          accessibilityLabel={t('saveOrShare')}
        >
          <Film size={24} color="rgba(255,255,255,0.72)" strokeWidth={1.75} />
          <Text style={styles.videoFallbackText}>{t('videoUnsupportedIos')}</Text>
        </Pressable>
      ) : prepError ? (
        <Pressable
          onPress={() => void resolvePlayableSource()}
          style={[styles.videoStage, { backgroundColor: '#111318' }]}
          accessibilityRole="button"
          accessibilityLabel={t('tryAgain')}
        >
          <RefreshCw size={22} color="#FFFFFF" strokeWidth={1.85} />
          <Text style={styles.videoFallbackText}>{t('tryAgain')}</Text>
        </Pressable>
      ) : videoMarkdown ? (
        <View
          style={styles.videoInlineWrap}
          onTouchStart={() => {
            void ensureLoudspeakerSession();
          }}
        >
          <EnrichedMarkdownText
            markdown={videoMarkdown}
            flavor="github"
            markdownStyle={VIDEO_ONLY_MARKDOWN_STYLE}
            enableBlockContextMenu={false}
            selectable={false}
            allowTrailingMargin={false}
            containerStyle={styles.videoInlineContainer}
          />
          {typeof durationSec === 'number' && durationSec > 0 ? (
            <View pointerEvents="none" style={styles.videoDurationPill}>
              <Text style={styles.videoDurationText}>{formatSec(durationSec)}</Text>
            </View>
          ) : null}
        </View>
      ) : (
        <View style={[styles.videoStage, { backgroundColor: '#111318' }]}>
          <ActivityIndicator size="small" color="#FFFFFF" />
          <Text style={styles.videoFallbackText}>
            {prepPct !== null && prepPct > 0 ? `${t('videoLoading')} ${prepPct}%` : t('videoLoading')}
          </Text>
        </View>
      )}

      <View style={[styles.videoFooter, { borderTopColor: colors.border }]}>
        <Film size={14} color={colors.textMuted} strokeWidth={1.75} />
        <Text style={[styles.fileName, { color: colors.text, flex: 1 }]} numberOfLines={1}>
          {displayTitle}
        </Text>
        {!unsupportedIos ? (
          <Pressable
            onPress={() => void handleFullscreen()}
            disabled={busy !== null}
            style={styles.smallIconBtn}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={t('openFullscreen')}
          >
            {busy === 'preview' ? (
              <ActivityIndicator size="small" color={colors.textMuted} />
            ) : (
              <Maximize2 size={14} color={colors.textMuted} strokeWidth={1.75} />
            )}
          </Pressable>
        ) : null}
        <Pressable
          onPress={() => void handleShare()}
          disabled={busy !== null}
          style={styles.smallIconBtn}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={t('saveOrShare')}
        >
          {busy === 'share' ? (
            <ActivityIndicator size="small" color={colors.textMuted} />
          ) : (
            <ShareIcon size={14.5} color={colors.textMuted} strokeWidth={1.75} />
          )}
        </Pressable>
      </View>
    </View>
  );
});

// ── AuthedMediaBlock (HEAD Content-Type router for extensionless /inline) ───

export interface AuthedMediaBlockProps {
  path: string;
  filename: string;
  cacheKey?: string;
  onOpenLightbox?: (item: LightboxImageItem) => void;
}

export const AuthedMediaBlock = React.memo(function AuthedMediaBlock({
  path,
  filename,
  cacheKey,
  onOpenLightbox,
}: AuthedMediaBlockProps) {
  const { api, serverUrl } = useAuth();
  const { colors } = useTheme();
  const t = useT('chat');
  const [meta, setMeta] = useState<ProbedMediaMeta | null>(null);

  useEffect(() => {
    let alive = true;
    void probeAuthedMediaMeta({ api, serverUrl, pathOrUrl: path })
      .then((m) => {
        if (alive) setMeta(m);
      })
      .catch(() => {
        if (alive) {
          setMeta({ contentType: '', kind: 'file', filename: null, status: 0 });
        }
      });
    return () => {
      alive = false;
    };
  }, [api, path, serverUrl]);

  if (!meta) {
    return (
      <View style={[styles.probeSkeleton, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
        <ActivityIndicator size="small" color={colors.textFaint} />
        <Text style={[styles.imgFallbackText, { color: colors.textMuted }]} numberOfLines={1}>
          {filename || t('loadingMedia')}
        </Text>
      </View>
    );
  }

  const resolvedName = meta.filename || filename;
  const downloadPath = path.replace(/\/inline(?=\?|$)/i, '/download');

  if (meta.kind === 'video') {
    return (
      <GeneratedVideoCard
        url={path}
        filename={resolvedName}
        mediaType={meta.contentType}
        cacheKey={cacheKey}
      />
    );
  }
  if (meta.kind === 'audio') {
    return (
      <AudioFilePlayer
        href={path}
        filename={resolvedName}
        mimeType={meta.contentType}
        cacheKey={cacheKey}
      />
    );
  }
  if (meta.kind === 'image') {
    return (
      <AuthedChatImage
        uri={path}
        filename={resolvedName}
        caption={resolvedName}
        mimeType={meta.contentType}
        downloadPath={downloadPath}
        authed
        showActions
        cacheKey={cacheKey}
        onOpenLightbox={onOpenLightbox}
      />
    );
  }
  return (
    <FileLinkCard
      href={downloadPath}
      filename={resolvedName}
      mimeType={meta.contentType}
      cacheKey={cacheKey}
    />
  );
});

const styles = StyleSheet.create({
  lightboxBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.95)',
  },
  lightboxTopBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingBottom: 10,
  },
  lightboxSpacer: { flex: 1 },
  lightboxRightBtns: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  lightboxBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: 'rgba(255,255,255,0.16)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  lightboxStage: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  lightboxZoomContent: {
    flexGrow: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  lightboxErrorWrap: {
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 24,
  },
  lightboxErrorText: {
    color: 'rgba(255,255,255,0.82)',
    fontSize: 14,
  },
  lightboxRetryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: 'rgba(255,255,255,0.18)',
    borderRadius: 999,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  lightboxRetryText: {
    color: '#FFFFFF',
    fontSize: 13.5,
    fontWeight: '600',
  },
  lightboxCaptionWrap: {
    paddingHorizontal: 20,
    paddingTop: 10,
    alignItems: 'center',
  },
  lightboxCaption: {
    color: 'rgba(255,255,255,0.88)',
    fontSize: 13.5,
    textAlign: 'center',
  },
  compactImgBox: {
    width: 108,
    height: 108,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  },
  imgSkeleton: {
    width: '100%',
    height: 196,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    marginVertical: 6,
  },
  probeSkeleton: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 12,
    marginVertical: 6,
  },
  imgFallback: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 12,
    paddingVertical: 10,
    marginVertical: 6,
  },
  imgFallbackText: {
    fontSize: 12.5,
    flex: 1,
  },
  retryPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 4,
  },
  retryPillText: {
    fontSize: 11.5,
    fontWeight: '500',
  },
  imageCard: {
    width: '100%',
    marginVertical: 6,
    borderRadius: 13,
    borderWidth: 1,
    overflow: 'hidden',
  },
  imagePress: {
    width: '100%',
    backgroundColor: 'rgba(0,0,0,0.03)',
  },
  blockImage: {
    width: '100%',
    maxHeight: 420,
  },
  imageFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 11,
    paddingVertical: 7,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  imageCaption: {
    flex: 1,
    fontSize: 12,
  },
  imageActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  smallIconBtn: {
    width: 28,
    height: 28,
    borderRadius: 7,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fileCard: {
    width: '100%',
    marginVertical: 6,
    borderRadius: 12,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    overflow: 'hidden',
  },
  fileMainPress: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 11,
    paddingVertical: 10,
    minWidth: 0,
  },
  fileIconTile: {
    width: 34,
    height: 34,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fileMeta: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  fileName: {
    fontSize: 13.5,
    fontWeight: '500',
  },
  fileSub: {
    fontSize: 11.5,
  },
  fileShareBtn: {
    width: 42,
    alignSelf: 'stretch',
    borderLeftWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
  },
  audioCard: {
    width: '100%',
    marginVertical: 6,
    borderRadius: 13,
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  audioPlayBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  audioBody: {
    flex: 1,
    minWidth: 0,
    gap: 4,
  },
  audioTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  audioName: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: '500',
  },
  audioTime: {
    fontSize: 11,
    fontVariant: ['tabular-nums'],
  },
  audioErrorNote: {
    fontSize: 11.5,
    lineHeight: 15,
  },
  audioTrackHit: {
    paddingVertical: 6,
  },
  audioTrack: {
    height: 5,
    borderRadius: 3,
    overflow: 'hidden',
  },
  audioFill: {
    height: '100%',
    borderRadius: 3,
  },
  videoCard: {
    width: '100%',
    marginVertical: 6,
    borderRadius: 13,
    borderWidth: 1,
    overflow: 'hidden',
  },
  videoInlineWrap: {
    width: '100%',
    backgroundColor: '#000000',
    position: 'relative',
  },
  videoInlineContainer: {
    width: '100%',
  },
  videoStage: {
    width: '100%',
    aspectRatio: 16 / 9,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingHorizontal: 20,
    position: 'relative',
  },
  videoFallbackText: {
    color: 'rgba(255,255,255,0.85)',
    fontSize: 12.5,
    textAlign: 'center',
    lineHeight: 18,
  },
  videoDurationPill: {
    position: 'absolute',
    right: 10,
    top: 10,
    backgroundColor: 'rgba(0,0,0,0.68)',
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 3,
  },
  videoDurationText: {
    color: '#FFFFFF',
    fontSize: 11.5,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  videoFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 11,
    paddingVertical: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
});
