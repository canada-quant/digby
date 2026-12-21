'use client';

/**
 * RealtimeVoiceButton & Live Overlay (SOTA Phase 4C) — connects the composer
 * directly to `/api/digby/voice/realtime/ws` via `RealtimeVoiceClient` for
 * full-duplex, interruptible bidirectional speech-to-speech with live transcript.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { PhoneCall, PhoneOff, Mic, MicOff, Volume2, Hand } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import {
  RealtimeVoiceClient,
  type RealtimeVoiceState,
  type RealtimeVoiceTranscript,
} from '@/lib/realtime-voice-client';
import { COMPOSER_TOOL_BTN } from './ChatComposer';

let cachedRealtimeVoiceSupported: boolean | null = null;
let pendingRealtimeVoiceProbe: Promise<boolean> | null = null;

function probeRealtimeVoiceSupport(): Promise<boolean> {
  if (cachedRealtimeVoiceSupported !== null) return Promise.resolve(cachedRealtimeVoiceSupported);
  if (pendingRealtimeVoiceProbe) return pendingRealtimeVoiceProbe;
  const base = (process.env.NEXT_PUBLIC_API_URL || '/api').replace(/\/+$/, '');
  const token = typeof window !== 'undefined' ? window.localStorage.getItem('accessToken') : null;
  pendingRealtimeVoiceProbe = fetch(`${base}/digby/speech/capabilities`, {
    credentials: 'include',
    headers: token ? { Authorization: `Bearer ${token}` } : undefined,
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => {
      const ok = j?.data?.realtimeVoice === true;
      cachedRealtimeVoiceSupported = ok;
      return ok;
    })
    .catch(() => {
      cachedRealtimeVoiceSupported = false;
      return false;
    })
    .finally(() => {
      pendingRealtimeVoiceProbe = null;
    });
  return pendingRealtimeVoiceProbe;
}

const STATE_LABELS: Record<RealtimeVoiceState, string> = {
  disconnected: 'Off',
  connecting: 'Connecting…',
  listening: 'Listening',
  thinking: 'Thinking…',
  speaking: 'Speaking',
  error: 'Error',
};

export function RealtimeVoiceControl({
  available,
  chatId,
  ghost = false,
  disabled = false,
  onTranscriptSettled,
}: {
  available: boolean;
  chatId?: string | null;
  ghost?: boolean;
  disabled?: boolean;
  onTranscriptSettled?: () => void;
}) {
  const clientRef = useRef<RealtimeVoiceClient | null>(null);
  const [state, setState] = useState<RealtimeVoiceState>('disconnected');
  const [muted, setMuted] = useState(false);
  const [micLevel, setMicLevel] = useState(0);
  const [transcripts, setTranscripts] = useState<RealtimeVoiceTranscript[]>([]);
  const [serverSupported, setServerSupported] = useState<boolean>(cachedRealtimeVoiceSupported === true);

  useEffect(() => {
    if (!available) return;
    let alive = true;
    void probeRealtimeVoiceSupport().then((ok) => {
      if (alive) setServerSupported(ok);
    });
    return () => { alive = false; };
  }, [available]);

  const active = state !== 'disconnected';

  const disconnect = useCallback(() => {
    clientRef.current?.disconnect();
    clientRef.current = null;
    setState('disconnected');
    setMuted(false);
    setMicLevel(0);
    if (chatId && !ghost) onTranscriptSettled?.();
  }, [chatId, ghost, onTranscriptSettled]);

  const toggle = useCallback(async () => {
    if (active) {
      disconnect();
      return;
    }
    const token = typeof window !== 'undefined' ? window.localStorage.getItem('accessToken') ?? undefined : undefined;
    const client = new RealtimeVoiceClient({
      accessToken: token,
      chatId: chatId ?? undefined,
      ghost,
      onStateChange: (s) => setState(s),
      onTranscript: (entry) => setTranscripts((prev) => [...prev.slice(-11), entry]),
      onMicLevel: (rms) => setMicLevel(Math.min(1, rms * 12)),
      onError: (msg) => toast.error(msg),
    });
    clientRef.current = client;
    setTranscripts([]);
    try {
      await client.connect();
    } catch (err: any) {
      client.disconnect();
      clientRef.current = null;
      setState('disconnected');
      toast.error(err?.message || 'Could not start live voice session.');
    }
  }, [active, chatId, ghost, disconnect]);

  useEffect(() => {
    return () => {
      clientRef.current?.disconnect();
      clientRef.current = null;
    };
  }, []);

  if (!available || !serverSupported) return null;

  return (
    <>
      <button
        type="button"
        onClick={() => void toggle()}
        disabled={disabled && !active}
        aria-pressed={active}
        aria-label={active ? 'End live voice session' : 'Start live voice conversation'}
        title={active ? 'End full-duplex live voice session' : 'Live Voice — full-duplex bidirectional voice with barge-in'}
        data-testid="realtime-voice-toggle"
        className={cn(
          COMPOSER_TOOL_BTN,
          active && 'text-success-strong bg-success-muted ring-1 ring-ok/40',
        )}
      >
        {active ? <PhoneOff className="size-[16px]" strokeWidth={1.75} /> : <PhoneCall className="size-[16px]" strokeWidth={1.75} />}
      </button>

      {active && (
        <div
          role="dialog"
          aria-label="Live Voice session"
          data-testid="realtime-voice-overlay"
          className="fixed bottom-24 right-4 sm:right-6 z-40 w-[min(22rem,calc(100vw-2rem))] rounded-2xl border border-line bg-background/95 backdrop-blur shadow-xl p-3.5 space-y-2.5"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <span
                className={cn(
                  'size-2.5 rounded-full shrink-0',
                  state === 'speaking' ? 'bg-brand-accent animate-pulse' :
                  state === 'thinking' ? 'bg-warn animate-pulse' :
                  state === 'listening' ? 'bg-ok' : 'bg-muted-foreground',
                )}
              />
              <span className="text-xs font-semibold truncate">
                Live Voice · {STATE_LABELS[state]}
              </span>
              {ghost && <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground">Ghost</span>}
            </div>
            <div className="flex items-center gap-1">
              {state === 'speaking' && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-7 px-2 text-[11px] gap-1"
                  onClick={() => clientRef.current?.bargeIn()}
                  title="Interrupt Digby"
                >
                  <Hand className="size-3.5" />
                  Interrupt
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 w-7 p-0"
                aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
                onClick={() => {
                  const next = !muted;
                  setMuted(next);
                  clientRef.current?.setMuted(next);
                }}
              >
                {muted ? <MicOff className="size-3.5 text-destructive" /> : <Mic className="size-3.5" />}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                className="h-7 px-2 text-[11px]"
                onClick={disconnect}
              >
                End
              </Button>
            </div>
          </div>

          <div className="h-1.5 w-full rounded-full bg-muted overflow-hidden" aria-hidden>
            <div
              className="h-full bg-ok transition-all duration-75"
              style={{ width: `${Math.round((muted ? 0 : micLevel) * 100)}%` }}
            />
          </div>

          <div className="max-h-44 overflow-y-auto space-y-1.5 text-xs">
            {transcripts.length === 0 ? (
              <p className="text-[11px] text-muted-foreground flex items-center gap-1.5">
                <Volume2 className="size-3.5 shrink-0" />
                Speak naturally — interrupt anytime while Digby is talking.
              </p>
            ) : (
              transcripts.map((t) => (
                <div
                  key={t.id}
                  className={cn(
                    'rounded-lg px-2.5 py-1.5 text-[11px] leading-relaxed',
                    t.role === 'user' ? 'bg-muted/70 text-foreground ml-4' : 'bg-brand-accent/10 text-foreground mr-4',
                  )}
                >
                  <span className="font-medium mr-1">{t.role === 'user' ? 'You:' : 'Digby:'}</span>
                  {t.text}
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </>
  );
}
