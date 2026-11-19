'use client';

/**
 * FilePreviewModal — in-panel preview overlay for the Files panel
 * (ChatFilesSection) — the in-app answer to "Preview opened a new tab and
 * docx/xlsx couldn't preview at all" (2026-08-31).
 *
 * Same overlay idiom as ImageLightbox (fixed inset-0 z-50, Esc/backdrop/X
 * close, scroll lock, focus in/out, NO portal — the repo's node-env
 * renderToStaticMarkup test idiom can't survive a portal target). The close
 * DECISIONS reuse the lightbox's pure helpers; the per-mime routing decision
 * is the exported pure `previewKindForMime`.
 *
 * Kinds:
 *   - image — AuthedFileImage (Bearer fetch → blob, B1 svg gate, its own
 *     click→lightbox zoom).
 *   - pdf   — the inline byte route fetched authed → blob objectURL in an
 *     <iframe> (a pdf renders natively in every modern browser).
 *   - text  — the /preview-text route (docx→mammoth, xlsx→sheetjs, pdf/text
 *     utf-8) rendered in a scrollable <pre>; a `truncated` flag from the
 *     backend shows an honest "first 50,000 chars" note.
 *
 * Nothing here widens the backend /inline byte allowlist — docx/xlsx never
 * leave the server as bytes, only as extracted text (the stored-XSS guard,
 * B1, stays exactly as it was).
 *
 * CHAT-12: the modal also previews GENERATED documents (`source="generated"`)
 * through the generated-files /preview-text route — text kinds only (decks,
 * docx/xlsx, text formats; images/videos keep their own lightbox/player, a
 * generated PDF stays download-only). A deck renders slide by slide with its
 * speaker notes (parseDeckPreview over the CHAT-8 extractor's text).
 */

import { useEffect, useRef, useState } from 'react';
import { Download, ExternalLink, Loader2, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { chatFilesApi, filesApi } from '@/lib/api/crossmodel';
import { AuthedFileImage, fetchChatFileBlob, isBlobRenderableImage } from '@/components/ui/custom/prompt/file-link-card';
import { isBackdropSelfClick, lightboxKeyCloses } from '@/components/ui/custom/prompt/image-lightbox';

// ─── Pure mime routing (unit-tested directly — SSR can't fire fetches) ───────

const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
const SHEET_MIMES = new Set([
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
]);

/** Mime essence — parameters/case stripped, mirroring the backend's rule. */
const essence = (m: string) => (m || '').split(';', 1)[0].trim().toLowerCase();

export type PreviewKind = 'image' | 'pdf' | 'text' | 'video';

/**
 * Which preview path a ChatFile takes in the modal — null when nothing can
 * preview it (the row hides the Preview action). Mirrors the backend
 * /preview-text dispatch (text-extract.ts) + the image/pdf byte routes.
 */
export function previewKindForMime(mimeType: string): PreviewKind | null {
  const m = essence(mimeType);
  // B1: scripting-capable essences never preview (a blob: re-serve carries no
  // sandbox header, and extracted html/svg source in-app is not a feature).
  if (m === 'text/html' || m === 'image/svg+xml') return null;
  // HEIC/HEIF: stored + downloadable, but no browser decodes them — a preview
  // would be a broken-image icon (server-side transcode is a deferred follow-up).
  if (m === 'image/heic' || m === 'image/heif') return null;
  if (isBlobRenderableImage(m)) return 'image';
  // 2026-11-16: generated clips + uploaded videos play in the same overlay.
  if (m.startsWith('video/')) return 'video';
  if (m === 'application/pdf') return 'pdf';
  if (m.startsWith('text/') || m === 'application/json' || m === 'application/xml') return 'text';
  if (m === DOCX_MIME || m === PPTX_MIME || SHEET_MIMES.has(m)) return 'text';
  return null;
}

/**
 * Preview kind for a GENERATED file (CHAT-12) — text only. Decks, docx/xlsx and
 * the text formats ride the generated /preview-text route; images and videos
 * keep their own lightbox / player in the callers, and a generated PDF has no
 * inline byte route (that route is media-only), so it stays download-only.
 */
export function generatedPreviewKindForMime(mimeType: string): PreviewKind | null {
  return previewKindForMime(mimeType) === 'text' ? 'text' : null;
}

/** Is this a slide deck (.pptx)? Its preview text is slide by slide. */
export function isDeckMime(mimeType: string): boolean {
  return essence(mimeType) === PPTX_MIME;
}

export interface DeckPreviewSlide {
  n: number;
  /** The slide's text lines in reading order (title first when it has one). */
  lines: string[];
  notes: string | null;
}

/**
 * Split the CHAT-8 extractor's deck text ("Slide N\n…lines…\nNotes: …",
 * blocks separated by a blank line) into slides. Null when the text is not in
 * that shape (an extraction-failure note, an empty deck) — the caller then
 * shows the plain text. Pure; unit-tested directly.
 */
export function parseDeckPreview(text: string): DeckPreviewSlide[] | null {
  const blocks = (text || '').split(/\n\n(?=Slide \d+(?:\n|$))/);
  const slides: DeckPreviewSlide[] = [];
  for (const block of blocks) {
    const m = /^Slide (\d+)(?:\n([\s\S]*))?$/.exec(block);
    if (!m) return null;
    const lines = (m[2] ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
    const last = lines[lines.length - 1];
    const notes = last?.startsWith('Notes: ') ? (lines.pop() as string).slice('Notes: '.length) : null;
    slides.push({ n: Number(m[1]), lines, notes });
  }
  return slides.length ? slides : null;
}

/**
 * May "Open in new tab" ride the inline BYTE route for this mime? (The old
 * preview path — kept as a secondary action.) Byte-inline-safe minus the
 * scripting-capable essences (html/svg — the B1 sandbox does NOT propagate to
 * a blob: URL, so those never get the new-tab action here).
 */
export function byteInlineOpenable(mimeType: string): boolean {
  const m = essence(mimeType);
  if (m === 'text/html' || m === 'image/svg+xml') return false;
  return m.startsWith('image/') || m.startsWith('video/') || m === 'application/pdf' || m.startsWith('text/');
}

// ─── Modal ────────────────────────────────────────────────────────────────────

type TextState =
  | { status: 'loading' }
  | { status: 'ready'; text: string; truncated: boolean }
  | { status: 'error' };

/** Which store the previewed file lives in: a chat upload (default) or a generated file (CHAT-12). */
export type PreviewSource = 'upload' | 'generated';

/** What the modal needs from either store's row (ChatFileMeta and GeneratedFileMeta both fit). */
export interface PreviewableFile {
  id: string;
  filename: string;
  mimeType: string;
}

export function FilePreviewModal({
  file,
  source = 'upload',
  onClose,
}: {
  file: PreviewableFile;
  source?: PreviewSource;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const generated = source === 'generated';
  const kind = generated ? generatedPreviewKindForMime(file.mimeType) : previewKindForMime(file.mimeType);
  const deck = isDeckMime(file.mimeType);

  const [pdfUrl, setPdfUrl] = useState<string | null>(null);
  const [pdfError, setPdfError] = useState(false);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoError, setVideoError] = useState(false);
  const [textState, setTextState] = useState<TextState>({ status: 'loading' });

  // Scroll lock + Esc + focus — identical discipline to ImageLightbox.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (lightboxKeyCloses(e.key)) onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = previousOverflow;
      previouslyFocused?.focus?.();
    };
  }, []);

  // pdf / video → authed byte fetch → objectURL for the iframe / player.
  useEffect(() => {
    if (kind !== 'pdf' && kind !== 'video') return;
    let cancelled = false;
    let objectUrl: string | null = null;
    fetchChatFileBlob(file.id, 'inline')
      .then((blob) => {
        if (cancelled) return;
        if (!blob) { if (kind === 'video') setVideoError(true); else setPdfError(true); return; }
        objectUrl = URL.createObjectURL(blob);
        if (kind === 'video') setVideoUrl(objectUrl); else setPdfUrl(objectUrl);
      })
      .catch(() => { if (!cancelled) { if (kind === 'video') setVideoError(true); else setPdfError(true); } });
    return () => { cancelled = true; if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [kind, file.id]);

  // text/docx/xlsx/pptx → extracted text from the preview-text route (the
  // upload's, or the generated file's — CHAT-12).
  useEffect(() => {
    if (kind !== 'text') return;
    let cancelled = false;
    (generated ? filesApi.previewGeneratedText(file.id) : chatFilesApi.previewText(file.id))
      .then((d) => { if (!cancelled) setTextState({ status: 'ready', text: d.text, truncated: d.truncated }); })
      .catch(() => { if (!cancelled) setTextState({ status: 'error' }); });
    return () => { cancelled = true; };
  }, [kind, file.id, generated]);

  async function handleDownload() {
    try {
      if (generated) await filesApi.downloadGenerated(file.id, file.filename);
      else await chatFilesApi.download(file.id, file.filename);
    } catch {
      toast.error('Failed to download file');
    }
  }

  async function handleOpenNewTab() {
    try {
      await chatFilesApi.openInline(file.id);
    } catch {
      toast.error('Failed to open in a new tab');
    }
  }

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Preview: ${file.filename}`}
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4 outline-none"
      onClick={(e) => {
        if (isBackdropSelfClick(e.target, e.currentTarget)) onCloseRef.current();
      }}
    >
      <div className="flex h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl bg-background shadow-2xl">
        {/* Header — filename + actions */}
        <div className="flex items-center gap-2 border-b px-4 py-2.5">
          <span className="flex-1 min-w-0 truncate text-sm font-medium" title={file.filename}>
            {file.filename}
          </span>
          {!generated && kind && byteInlineOpenable(file.mimeType) && (
            <Button variant="ghost" size="icon" className="size-8" title="Open in new tab" aria-label="Open in new tab"
              onClick={() => void handleOpenNewTab()}>
              <ExternalLink className="size-4" />
            </Button>
          )}
          <Button variant="ghost" size="icon" className="size-8" title="Download file" aria-label="Download file"
            onClick={() => void handleDownload()}>
            <Download className="size-4" />
          </Button>
          <Button variant="ghost" size="icon" className="size-8" title="Close (Esc)" aria-label="Close preview"
            onClick={() => onCloseRef.current()}>
            <X className="size-4" />
          </Button>
        </div>

        {/* Body */}
        <div className="flex-1 min-h-0 overflow-auto p-4">
          {kind === 'image' && (
            <AuthedFileImage
              target={{ kind: 'chat-file', id: file.id, route: 'inline' }}
              alt={file.filename}
              className="max-w-full max-h-full h-auto rounded-lg object-contain mx-auto"
            />
          )}
          {kind === 'video' && (
            videoError ? (
              <PreviewError filename={file.filename} />
            ) : videoUrl ? (
              <video src={videoUrl} controls playsInline autoPlay className="mx-auto max-h-full max-w-full rounded-lg bg-black" />
            ) : (
              <PreviewLoading />
            )
          )}
          {kind === 'pdf' && (
            pdfError ? (
              <PreviewError filename={file.filename} />
            ) : pdfUrl ? (
              <iframe src={pdfUrl} title={`Preview: ${file.filename}`} className="h-full w-full rounded-lg border" />
            ) : (
              <PreviewLoading />
            )
          )}
          {kind === 'text' && (
            textState.status === 'loading' ? (
              <PreviewLoading />
            ) : textState.status === 'error' ? (
              <PreviewError filename={file.filename} />
            ) : (
              <div>
                {textState.truncated && (
                  <p className="mb-2 text-xs text-muted-foreground">
                    Showing the first 50,000 characters — download the file for the full contents.
                  </p>
                )}
                <TextPreview text={textState.text} deck={deck} />
              </div>
            )
          )}
          {kind === null && <PreviewError filename={file.filename} />}
        </div>
      </div>
    </div>
  );
}

/**
 * The text body: a deck slide by slide (CHAT-12) when the text parses as one,
 * else the plain monospace block every other text preview uses.
 */
export function TextPreview({ text, deck }: { text: string; deck: boolean }) {
  const slides = deck ? parseDeckPreview(text) : null;
  if (!slides) {
    return (
      <pre className="whitespace-pre-wrap break-words rounded-lg bg-muted/40 p-3 text-xs font-mono text-foreground">
        {text}
      </pre>
    );
  }
  return (
    <ol className="space-y-3" aria-label={`${slides.length} ${slides.length === 1 ? 'slide' : 'slides'}`} data-deck-preview>
      {slides.map((s) => (
        <li key={s.n} className="rounded-lg border bg-muted/40 p-3">
          <p className="text-[11px] font-medium uppercase tracking-wide text-ink-3">Slide {s.n}</p>
          {s.lines.length > 0 ? (
            <>
              <p className="mt-1 text-sm font-semibold text-foreground break-words">{s.lines[0]}</p>
              {s.lines.length > 1 && (
                <ul className="mt-1.5 space-y-0.5 text-sm text-ink-2">
                  {s.lines.slice(1).map((line, i) => (
                    <li key={i} className="break-words">{line}</li>
                  ))}
                </ul>
              )}
            </>
          ) : (
            <p className="mt-1 text-sm text-ink-3">No text on this slide.</p>
          )}
          {s.notes && (
            <p className="mt-2 border-t pt-2 text-xs text-ink-3 break-words">
              <span className="font-medium text-ink-2">Speaker notes: </span>
              {s.notes}
            </p>
          )}
        </li>
      ))}
    </ol>
  );
}

function PreviewLoading() {
  return (
    <div className="flex h-full items-center justify-center">
      <Loader2 className="size-5 animate-spin text-muted-foreground" aria-label="Loading preview" />
    </div>
  );
}

function PreviewError({ filename }: { filename: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-1 text-center">
      <p className="text-sm text-muted-foreground">No preview available for {filename}.</p>
      <p className="text-xs text-muted-foreground/70">Download the file instead.</p>
    </div>
  );
}
