'use client';

/**
 * Generated VIDEOS on the file surfaces (generate_video — public c8f80ec / #57).
 *
 * A clip lives in generated_files and the owner's INLINE byte route serves it
 * with Range support (generated-files.controller.ts), so a `<video>` element
 * plays straight from the route (cookie / query-token auth, exactly like the
 * transcript player) and `preload="metadata"` fetches only a slice until play.
 *
 * Deliberately NOT routed through FilePreviewModal / previewKindForMime: that
 * modal previews CHAT UPLOADS through the chat-files inline route, which does
 * not serve video/* — a "video" preview kind there would open an error panel
 * for every uploaded clip. These helpers serve GENERATED files only.
 */

import { useEffect, useState } from 'react';
import { Clapperboard, Download, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { filesApi } from '@/lib/api/crossmodel';
import { useT } from '@/lib/i18n/client';

/** The containers Digby produces (backend isInlineVideoMime). */
export function isGeneratedVideoMime(mimeType: string | null | undefined): boolean {
  const m = String(mimeType || '').split(';', 1)[0].trim().toLowerCase();
  return m === 'video/mp4' || m === 'video/webm' || m === 'video/quicktime';
}

/** The format column of a generated video row (mp4 / webm / mov). */
export function isGeneratedVideoFormat(format: string | null | undefined): boolean {
  return format === 'mp4' || format === 'webm' || format === 'mov';
}

/** Row icon for a generated clip. */
export function GeneratedVideoIcon() {
  return <Clapperboard className="size-4 text-brand-accent flex-shrink-0" aria-hidden="true" />;
}

/** A metadata-only thumbnail (the first frame) — only a Range slice is fetched. */
export function GeneratedVideoThumb({ id, filename }: { id: string; filename: string }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => { setFailed(false); }, [id]);
  if (failed) {
    return (
      <div
        className="flex size-10 flex-shrink-0 items-center justify-center rounded-md border bg-muted text-muted-foreground"
        aria-label={filename}
      >
        <Clapperboard className="size-4" aria-hidden="true" />
      </div>
    );
  }
  return (
    <video
      src={filesApi.inlineGeneratedUrl(id)}
      preload="metadata"
      muted
      playsInline
      onError={() => setFailed(true)}
      className="size-10 flex-shrink-0 rounded-md object-cover border bg-black"
      aria-label={filename}
    />
  );
}

/** Full-screen player overlay (Esc / backdrop / × close). */
export function GeneratedVideoOverlay({ id, filename, onClose }: { id: string; filename: string; onClose: () => void }) {
  const t = useT('chat');
  const [playbackFailed, setPlaybackFailed] = useState(false);
  useEffect(() => { setPlaybackFailed(false); }, [id]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  const inlineUrl = filesApi.inlineGeneratedUrl(id);
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={t('videoPreviewLabel', { filename })}
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      {playbackFailed ? (
        <div
          role="alert"
          data-video-error
          className="flex max-w-sm flex-col items-center gap-3 rounded-xl border border-white/15 bg-neutral-900/95 px-6 py-5 text-center text-white shadow-lg"
        >
          <Clapperboard className="size-7 text-white/70" aria-hidden="true" />
          <div className="space-y-1">
            <p className="text-sm font-medium">{t('videoPlaybackFailed')}</p>
            <p className="text-xs text-white/70 break-all">{filename}</p>
          </div>
          <a
            href={inlineUrl}
            download={filename}
            onClick={(e) => {
              e.preventDefault();
              void filesApi.downloadGenerated(id, filename).catch(() => {
                window.open(inlineUrl, '_blank', 'noopener');
              });
            }}
            className="inline-flex items-center gap-1.5 rounded-full bg-white px-4 py-1.5 text-xs font-medium text-neutral-950 transition-opacity hover:opacity-90"
          >
            <Download className="size-3.5" aria-hidden="true" />
            {t('downloadVideo')}
          </a>
        </div>
      ) : (
        <video
          src={inlineUrl}
          controls
          autoPlay
          playsInline
          onError={() => setPlaybackFailed(true)}
          className="max-h-full max-w-full rounded-lg bg-black"
        />
      )}
      <Button
        variant="ghost"
        size="icon"
        className="absolute right-4 top-4 text-white hover:bg-white/20"
        onClick={onClose}
        title={t('closeVideoPreview')}
        aria-label={t('closeVideoPreview')}
      >
        <X className="size-5" />
      </Button>
    </div>
  );
}
