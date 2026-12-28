'use client';

/**
 * B4 (G16) — Bot-Free Local Meeting Capture Control + Live Commitment Whispers.
 *
 * Shown only when the native macOS desktop shell advertises
 * `window.__digbyDesktop.canLocalMeetingCapture` (completely inert on web/mobile
 * and older shells). Calls `webkit.messageHandlers.digby.postMessage` with
 * `startLocalMeetingCapture` / `stopLocalMeetingCapture`, tracks native state
 * transitions (`idle | recording | finalizing`), and renders live private
 * Commitment Whispers concisely in-panel using Phase-3 semantic tokens only.
 */

import { useCallback, useEffect, useId, useState } from 'react';
import { CheckCircle2, Loader2, Mic, Sparkles, Square } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n/client';

export const LOCAL_MEETING_STATE_EVENT = 'digby:local-meeting-state';
export const LOCAL_MEETING_STATUS_EVENT = 'digby:local-meeting-status';
export const LOCAL_MEETING_WHISPERS_EVENT = 'digby:local-meeting-whispers';
export const LOCAL_MEETING_BRIDGE_TIMEOUT_MS = 30_000;

export type LocalMeetingUiState = 'idle' | 'recording' | 'finalizing';

export interface CommitmentWhisperItem {
  id: string;
  title: string;
  dueAt?: string | null;
}

export interface LocalMeetingStatusDetail {
  state?: string;
  status?: string;
  title?: string;
  transcriptLineCount?: number;
  finalized?: string;
  saved?: boolean;
  error?: string;
  warning?: string;
  whispers?: unknown[];
}

export interface LocalMeetingWhispersDetail {
  whispers?: unknown[];
}

interface DigbyDesktopWindow {
  __digbyDesktop?: {
    canLocalMeetingCapture?: boolean;
  };
  webkit?: {
    messageHandlers?: {
      digby?: {
        postMessage?: (msg: unknown) => void;
      };
    };
  };
}

export function desktopShellCanLocalMeetingCapture(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as DigbyDesktopWindow;
  return Boolean(w.__digbyDesktop?.canLocalMeetingCapture)
    && Boolean(w.webkit?.messageHandlers?.digby?.postMessage);
}

export function startDesktopLocalMeetingCapture(options?: {
  chatId?: string;
  title?: string;
  apiBase?: string;
}): boolean {
  if (!desktopShellCanLocalMeetingCapture()) return false;
  try {
    const payload: Record<string, unknown> = {
      type: 'startLocalMeetingCapture',
      openSettingsIfDenied: true,
    };
    if (options?.chatId) payload.chatId = options.chatId;
    if (options?.title?.trim()) payload.title = options.title.trim();
    if (options?.apiBase) payload.apiBase = options.apiBase;
    (window as unknown as DigbyDesktopWindow).webkit!.messageHandlers!.digby!.postMessage!(payload);
    return true;
  } catch {
    return false;
  }
}

export function stopDesktopLocalMeetingCapture(): boolean {
  if (!desktopShellCanLocalMeetingCapture()) return false;
  try {
    (window as unknown as DigbyDesktopWindow).webkit!.messageHandlers!.digby!.postMessage!({
      type: 'stopLocalMeetingCapture',
    });
    return true;
  } catch {
    return false;
  }
}

function sanitizeWhispers(raw: unknown): CommitmentWhisperItem[] {
  if (!Array.isArray(raw)) return [];
  const out: CommitmentWhisperItem[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    if (!title) continue;
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `w-${out.length}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const dueAt = typeof rec.dueAt === 'string' && rec.dueAt.trim() ? rec.dueAt.trim() : null;
    out.push({ id, title, dueAt });
  }
  return out;
}

function formatDueDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(d);
  } catch {
    return iso.slice(0, 10);
  }
}

export interface LocalMeetingCaptureControlProps {
  chatId?: string;
  defaultTitle?: string;
  className?: string;
}

export default function LocalMeetingCaptureControl({
  chatId,
  defaultTitle = '',
  className,
}: LocalMeetingCaptureControlProps) {
  const t = useT('chatCapabilities');
  const titleId = useId();
  const [supported, setSupported] = useState<boolean>(() => desktopShellCanLocalMeetingCapture());
  const [uiState, setUiState] = useState<LocalMeetingUiState>('idle');
  const [starting, setStarting] = useState(false);
  const [title, setTitle] = useState(defaultTitle);
  const [lineCount, setLineCount] = useState(0);
  const [whispers, setWhispers] = useState<CommitmentWhisperItem[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    setSupported(desktopShellCanLocalMeetingCapture());
  }, []);

  useEffect(() => {
    if (!supported) return;

    const handleStatusEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<LocalMeetingStatusDetail>).detail;
      if (!detail || typeof detail !== 'object') return;
      const rawState = String(detail.state ?? detail.status ?? '').toLowerCase();

      if (typeof detail.transcriptLineCount === 'number' && Number.isFinite(detail.transcriptLineCount)) {
        setLineCount(Math.max(0, Math.floor(detail.transcriptLineCount)));
      }
      if (Array.isArray(detail.whispers)) {
        setWhispers(sanitizeWhispers(detail.whispers));
      }

      switch (rawState) {
        case 'starting':
          setUiState('recording');
          setStarting(true);
          setError(null);
          setSavedNotice(false);
          break;
        case 'capturing':
        case 'recording':
          setUiState('recording');
          setStarting(false);
          setError(null);
          setSavedNotice(false);
          break;
        case 'stopping':
        case 'finalizing':
          setUiState('finalizing');
          setStarting(false);
          break;
        case 'ended': {
          setUiState('idle');
          setStarting(false);
          setLineCount(0);
          setWhispers([]);
          const errText = typeof detail.error === 'string' && detail.error.trim() ? detail.error.trim() : null;
          const serverFailed = detail.saved === false || detail.finalized === 'failed';
          if (errText || serverFailed) {
            setError(errText ?? t('failed'));
            setSavedNotice(false);
          } else {
            setError(null);
            setSavedNotice(true);
          }
          break;
        }
        case 'idle':
          setUiState('idle');
          setStarting(false);
          break;
        case 'error':
        case 'permission_denied':
          setUiState('idle');
          setStarting(false);
          setSavedNotice(false);
          setError(
            typeof detail.error === 'string' && detail.error.trim()
              ? detail.error.trim()
              : t('failed'),
          );
          break;
        default:
          break;
      }
    };

    const handleWhispersEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<LocalMeetingWhispersDetail>).detail;
      if (!detail || typeof detail !== 'object') return;
      if (Array.isArray(detail.whispers)) {
        setWhispers(sanitizeWhispers(detail.whispers));
      }
    };

    window.addEventListener(LOCAL_MEETING_STATE_EVENT, handleStatusEvent);
    window.addEventListener(LOCAL_MEETING_STATUS_EVENT, handleStatusEvent);
    window.addEventListener(LOCAL_MEETING_WHISPERS_EVENT, handleWhispersEvent);
    return () => {
      window.removeEventListener(LOCAL_MEETING_STATE_EVENT, handleStatusEvent);
      window.removeEventListener(LOCAL_MEETING_STATUS_EVENT, handleStatusEvent);
      window.removeEventListener(LOCAL_MEETING_WHISPERS_EVENT, handleWhispersEvent);
    };
  }, [supported, t]);

  useEffect(() => {
    const waitingForNative = (uiState === 'recording' && starting) || uiState === 'finalizing';
    if (!supported || !waitingForNative) return undefined;
    const timer = window.setTimeout(() => {
      setUiState('idle');
      setStarting(false);
      setSavedNotice(false);
      setError(t('failed'));
    }, LOCAL_MEETING_BRIDGE_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [supported, uiState, starting, t]);

  const handleStart = useCallback(() => {
    setError(null);
    setSavedNotice(false);
    const apiBase = typeof window !== 'undefined' ? `${window.location.origin}/api` : undefined;
    const ok = startDesktopLocalMeetingCapture({
      chatId,
      title: title.trim() || undefined,
      apiBase,
    });
    if (ok) {
      setUiState('recording');
      setStarting(true);
    } else {
      setError(t('localMeetingUnavailable'));
    }
  }, [chatId, title, t]);

  const handleStop = useCallback(() => {
    setError(null);
    const ok = stopDesktopLocalMeetingCapture();
    if (ok) {
      setUiState('finalizing');
      setStarting(false);
    }
  }, []);

  if (!supported) return null;

  return (
    <div
      data-testid="local-meeting-capture-control"
      data-local-meeting-state={uiState}
      className={cn('px-3 py-3 border-t border-border space-y-2', className)}
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[12px] font-medium text-ink-3 inline-flex items-center gap-1.5">
          <Mic className="size-3.5 text-ink-3 shrink-0" aria-hidden="true" />
          <span>{t('localMeetingTitle')}</span>
        </h3>
        {uiState === 'recording' && (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-destructive/10 px-2 py-0.5 text-[10.5px] font-medium text-destructive">
            <span className="size-1.5 rounded-full bg-destructive animate-pulse" aria-hidden="true" />
            <span>{starting ? t('localMeetingStartingStatus') : t('localMeetingRecordingStatus')}</span>
          </span>
        )}
      </div>

      {uiState === 'idle' && (
        <div className="space-y-1.5">
          <label htmlFor={titleId} className="sr-only">
            {t('localMeetingTitlePlaceholder')}
          </label>
          <input
            id={titleId}
            type="text"
            value={title}
            maxLength={120}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t('localMeetingTitlePlaceholder')}
            className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-1 focus:ring-ring"
            data-testid="local-meeting-title-input"
          />
          <button
            type="button"
            onClick={handleStart}
            data-testid="local-meeting-start-button"
            className="w-full inline-flex items-center justify-center gap-1.5 rounded-md border border-line bg-raised px-2.5 py-1.5 text-xs font-medium text-ink hover:border-line-2 hover:bg-hover transition-colors"
          >
            <Mic className="size-3.5 text-ink-2 shrink-0" aria-hidden="true" />
            <span>{t('localMeetingRecordButton')}</span>
          </button>
          <p className="text-[11px] leading-snug text-muted-foreground/80">
            {t('localMeetingHint')}
          </p>
        </div>
      )}

      {uiState === 'recording' && (
        <div className="space-y-2 rounded-lg border border-line bg-raised p-2.5">
          {lineCount > 0 && (
            <p className="text-[11px] text-ink-3" data-testid="local-meeting-line-count">
              {t('localMeetingLinesCaptured', { count: lineCount })}
            </p>
          )}
          <button
            type="button"
            onClick={handleStop}
            data-testid="local-meeting-stop-button"
            className="w-full inline-flex items-center justify-center gap-1.5 rounded-md bg-destructive px-2.5 py-1.5 text-xs font-medium text-destructive-foreground hover:opacity-90 transition-opacity"
          >
            <Square className="size-3 shrink-0 fill-current" aria-hidden="true" />
            <span>{t('localMeetingStopButton')}</span>
          </button>
        </div>
      )}

      {uiState === 'finalizing' && (
        <div
          data-testid="local-meeting-finalizing"
          className="flex items-center gap-2 rounded-lg border border-line bg-raised px-2.5 py-2 text-xs text-ink-2"
        >
          <Loader2 className="size-3.5 animate-spin text-ink-3 shrink-0" aria-hidden="true" />
          <span>{t('localMeetingFinalizingStatus')}</span>
        </div>
      )}

      {whispers.length > 0 && (
        <div
          data-testid="local-meeting-whispers"
          className="rounded-lg border border-warn/40 bg-warn/10 p-2.5 space-y-1.5"
        >
          <div className="flex items-center gap-1.5 text-[11.5px] font-medium text-warn-ink">
            <Sparkles className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{t('localMeetingWhispersTitle')}</span>
          </div>
          <p className="text-[10.5px] text-ink-3">{t('localMeetingWhispersHint')}</p>
          <ul className="space-y-1">
            {whispers.map((w) => {
              const due = formatDueDate(w.dueAt);
              return (
                <li
                  key={w.id}
                  data-testid="local-meeting-whisper-item"
                  className="rounded-md border border-line bg-background/80 px-2 py-1.5 text-xs text-ink"
                >
                  <p className="leading-snug">{w.title}</p>
                  {due && (
                    <p className="mt-0.5 text-[10.5px] text-ink-3">
                      {t('localMeetingWhisperDue', { date: due })}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {savedNotice && uiState === 'idle' && (
        <p
          data-testid="local-meeting-saved"
          className="flex items-center gap-1.5 rounded-md border border-success-border bg-success-soft px-2 py-1.5 text-[11px] text-success-strong"
        >
          <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
          <span>{t('localMeetingSaved')}</span>
        </p>
      )}

      {error && (
        <p
          role="alert"
          data-testid="local-meeting-error"
          className="rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive"
        >
          {error}
        </p>
      )}
    </div>
  );
}
