/**
 * useVoice — SOTA native iOS/Android microphone dictation, progressive streaming
 * Read aloud (TTS via /api/digby/tts/stream), and full Hands-Free Voice Mode
 * powered by expo-audio + @digby/api voice.
 *
 * Key upgrades over legacy v1:
 *  - Progressive streaming TTS (/api/digby/tts/stream): first audio starts in ~1-3s
 *    instead of blocking 30-60s on full-response /tts (which timed out on nginx).
 *  - Adaptive noise-floor VAD (480ms calibration + fast-fall/slow-rise floor + hysteresis)
 *    replacing broken hardcoded -34 dB / -40 dB thresholds.
 *  - Speech-optimized 16 kHz mono AAC recording (4x smaller uploads, crisp single-channel metering).
 *  - Explicit shouldRouteThroughEarpiece: false on BOTH record and playback sessions so
 *    iOS speaker & AirPods routing never drops to the quiet earpiece.
 *  - Live 12.5 Hz normalized audioLevel (0..1), Tap-to-Send early commit, Tap-to-Interrupt
 *    barge-in, Mute/Unmute, reply dedupe across optimistic live->DB re-keying, and
 *    thinking-stall recovery watchdog so Voice Mode never freezes mid-conversation.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AppState, Platform } from 'react-native';
import {
  AudioQuality,
  IOSOutputFormat,
  createAudioPlayer,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioRecorder,
  type AudioPlayer,
  type RecordingOptions,
} from 'expo-audio';
import { File, Paths } from 'expo-file-system';
import * as Haptics from 'expo-haptics';
import { ApiError, type SpeechScope, type fetchVoice } from '@digby/api';
import { useT } from './i18n';
import {
  audioExtForMime,
  createOrderedChunkQueue,
  createVadState,
  evaluateVadSample,
  meteringDbToLevel,
  recordingMetaForUri,
  replySpeechSignature,
  stripMarkdownForSpeech,
  type HandsFreePhase,
  type VadState,
  type VoicePrefs,
} from './voice-helpers';
import { useVoicePrefs } from './voice-prefs';

/**
 * Speech-optimized 16 kHz mono AAC recording preset.
 * ~4x smaller than 44.1 kHz stereo HIGH_QUALITY (faster cellular uploads),
 * single-channel metering for clean VAD, and accepted by every backend ASR leg.
 */
const SPEECH_RECORDER_OPTIONS: RecordingOptions = {
  extension: '.m4a',
  sampleRate: 16000,
  numberOfChannels: 1,
  bitRate: 32000,
  isMeteringEnabled: true,
  android: {
    outputFormat: 'mpeg4',
    audioEncoder: 'aac',
  },
  ios: {
    outputFormat: IOSOutputFormat.MPEG4AAC,
    audioQuality: AudioQuality.HIGH,
    linearPCMBitDepth: 16,
    linearPCMIsBigEndian: false,
    linearPCMIsFloat: false,
  },
  web: {
    mimeType: 'audio/webm',
    bitsPerSecond: 32000,
  },
};

const VAD_POLL_MS = 80;
const MIN_AUDIO_FILE_BYTES = 1024;
/** If onHandsFreeSend fails or never begins streaming within this window, recover cleanly. */
const THINKING_STALL_TIMEOUT_MS = 8500;
/** Hard upper bound for a single TTS chunk player in case iOS skips didJustFinish. */
const CHUNK_PLAYBACK_SAFETY_MS = 95_000;
/** Upper bound for native AVAudioRecorder.stop() so an interrupted audio session never hangs. */
const RECORDER_STOP_TIMEOUT_MS = 4_000;
/** Upper bound for reading the recorded audio file as base64. */
const FILE_READ_TIMEOUT_MS = 8_000;
/** Hard upper bound for POST /api/digby/transcribe so the spinner never spins forever. */
const TRANSCRIBE_TIMEOUT_MS = 30_000;
/** Wait briefly once if iOS CoreAudio is still flushing the .m4a moov atom right after stop(). */
const M4A_FLUSH_RETRY_MS = 90;
/** Upper bound waiting for the first TTS audio chunk before aborting the spinner. */
const TTS_FIRST_CHUNK_TIMEOUT_MS = 35_000;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ApiError(408, message, '/voice/local')), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function isAbortLikeError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof Error) {
    return err.name === 'AbortError' || /\babort(ed)?\b/i.test(err.message);
  }
  return false;
}

export interface UseVoiceArgs {
  voice: ReturnType<typeof fetchVoice>;
  /** Current chat scope (for Ghost mode speech enforcement). */
  scope: SpeechScope;
  /** True while an assistant response is currently streaming. */
  isStreaming: boolean;
  /** Latest finalized assistant reply (watched by Hands-free to auto-speak). */
  latestAssistantReply: { key: string; text: string } | null;
  /** Live streaming assistant text (for Voice Mode live caption preview). */
  streamingAssistantText?: string;
  /** Called with transcribed text from push-to-talk / tap-to-dictate mic. */
  onDictation: (text: string) => void;
  /** Called with transcribed text from Hands-free mode (sends immediately). */
  onHandsFreeSend: (text: string) => void;
}

export interface UseVoiceResult {
  isRecording: boolean;
  isTranscribing: boolean;
  recordingSeconds: number;
  toggleMic: () => void;
  cancelMic: () => void;
  speakingKey: string | null;
  loadingSpeechKey: string | null;
  toggleSpeak: (key: string, markdown: string) => void;
  stopSpeaking: () => void;
  handsFreeActive: boolean;
  handsFreePhase: HandsFreePhase;
  handsFreeMuted: boolean;
  audioLevel: number;
  hasMetering: boolean;
  lastUserTranscript: string;
  lastVoiceError: string | null;
  voicePrefs: VoicePrefs;
  setVoicePrefs: (patch: Partial<VoicePrefs>) => void;
  toggleHandsFree: () => void;
  commitHandsFreeNow: () => void;
  cancelHandsFreeTranscription: () => void;
  interruptSpeaking: () => void;
  toggleHandsFreeMute: () => void;
  stopAllVoice: () => void;
}

function safeDeleteFile(file: File | null | undefined) {
  if (!file) return;
  try {
    if (file.exists) file.delete();
  } catch {
    // ignore
  }
}

function safeDeleteUri(uri: string | null | undefined) {
  if (!uri) return;
  try {
    const f = new File(uri);
    if (f.exists) f.delete();
  } catch {
    // ignore
  }
}

export function useVoice({
  voice,
  scope,
  isStreaming,
  latestAssistantReply,
  onDictation,
  onHandsFreeSend,
}: UseVoiceArgs): UseVoiceResult {
  const t = useT('chat');
  const tc = useT('common');
  const { prefs: voicePrefs, setPrefs: setVoicePrefs } = useVoicePrefs();

  const recorder = useAudioRecorder(SPEECH_RECORDER_OPTIONS);
  const recorderRef = useRef(recorder);
  recorderRef.current = recorder;

  const [isRecording, setIsRecording] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [speakingKey, setSpeakingKey] = useState<string | null>(null);
  const [loadingSpeechKey, setLoadingSpeechKey] = useState<string | null>(null);
  const [handsFreeActive, setHandsFreeActive] = useState(false);
  const [handsFreePhase, setHandsFreePhase] = useState<HandsFreePhase>('off');
  const [handsFreeMuted, setHandsFreeMuted] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [hasMetering, setHasMetering] = useState(true);
  const [lastUserTranscript, setLastUserTranscript] = useState('');
  const [lastVoiceError, setLastVoiceError] = useState<string | null>(null);

  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const voicePrefsRef = useRef(voicePrefs);
  voicePrefsRef.current = voicePrefs;
  const onDictationRef = useRef(onDictation);
  onDictationRef.current = onDictation;
  const onHandsFreeSendRef = useRef(onHandsFreeSend);
  onHandsFreeSendRef.current = onHandsFreeSend;
  const isStreamingRef = useRef(isStreaming);
  isStreamingRef.current = isStreaming;

  const handsFreeActiveRef = useRef(false);
  const handsFreeMutedRef = useRef(false);
  const awaitingReplyRef = useRef(false);
  const sawStreamingForTurnRef = useRef(false);
  const awaitingReplyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastSpokenReplyKeyRef = useRef<string | null>(null);
  const lastSpokenReplySigRef = useRef<string>('');
  const recordingModeRef = useRef<'none' | 'mic' | 'handsfree'>('none');
  const recordingStartMsRef = useRef<number>(0);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const vadStateRef = useRef<VadState>(createVadState(Date.now()));
  const vadBusyRef = useRef(false);
  const sessionGenRef = useRef(0);
  const isTranscribingRef = useRef(false);
  const startingMicRef = useRef(false);
  const transcribeAbortRef = useRef<AbortController | null>(null);
  const transcribeGenRef = useRef(0);

  // Progressive streaming TTS playback state
  const ttsAbortRef = useRef<AbortController | null>(null);
  const ttsFirstChunkTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const playerRef = useRef<AudioPlayer | null>(null);
  const playerSubRef = useRef<{ remove: () => void } | null>(null);
  const chunkSafetyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeTempFilesRef = useRef<Set<File>>(new Set());

  const cancelTranscription = useCallback(() => {
    transcribeGenRef.current += 1;
    try {
      transcribeAbortRef.current?.abort();
    } catch {
      // ignore
    }
    transcribeAbortRef.current = null;
    if (isTranscribingRef.current) {
      isTranscribingRef.current = false;
      setIsTranscribing(false);
    }
  }, []);

  const clearTtsFirstChunkTimer = useCallback(() => {
    if (ttsFirstChunkTimerRef.current) {
      clearTimeout(ttsFirstChunkTimerRef.current);
      ttsFirstChunkTimerRef.current = null;
    }
  }, []);

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    setAudioLevel(0);
  }, []);

  const clearAwaitingTimer = useCallback(() => {
    if (awaitingReplyTimerRef.current) {
      clearTimeout(awaitingReplyTimerRef.current);
      awaitingReplyTimerRef.current = null;
    }
  }, []);

  const clearChunkSafetyTimer = useCallback(() => {
    if (chunkSafetyTimerRef.current) {
      clearTimeout(chunkSafetyTimerRef.current);
      chunkSafetyTimerRef.current = null;
    }
  }, []);

  const cleanupPlayerOnly = useCallback(() => {
    clearChunkSafetyTimer();
    try {
      playerSubRef.current?.remove();
    } catch {
      // ignore
    }
    playerSubRef.current = null;
    try {
      playerRef.current?.pause();
      playerRef.current?.remove();
    } catch {
      // ignore
    }
    playerRef.current = null;
  }, [clearChunkSafetyTimer]);

  const cleanupPlayback = useCallback(() => {
    clearTtsFirstChunkTimer();
    try {
      ttsAbortRef.current?.abort();
    } catch {
      // ignore
    }
    ttsAbortRef.current = null;
    cleanupPlayerOnly();
    for (const f of activeTempFilesRef.current) {
      safeDeleteFile(f);
    }
    activeTempFilesRef.current.clear();
    setSpeakingKey(null);
    setLoadingSpeechKey(null);
  }, [cleanupPlayerOnly, clearTtsFirstChunkTimer]);

  const safeStopRecorder = useCallback(async (): Promise<string | null> => {
    clearPollTimer();
    const rec = recorderRef.current;
    let uri: string | null = null;
    try {
      const beforeUrl = rec.uri || (rec.getStatus?.().url ?? null);
      if (rec.isRecording || recordingModeRef.current !== 'none') {
        await withTimeout(rec.stop(), RECORDER_STOP_TIMEOUT_MS, 'Recorder stop timed out');
      }
      const afterUrl = rec.uri || (rec.getStatus?.().url ?? null);
      uri = afterUrl || beforeUrl || null;
    } catch {
      try {
        uri = rec.uri || (rec.getStatus?.().url ?? null);
      } catch {
        uri = null;
      }
    } finally {
      recordingModeRef.current = 'none';
      setIsRecording(false);
      setRecordingSeconds(0);
    }
    return uri;
  }, [clearPollTimer]);

  const stopHandsFree = useCallback(async () => {
    sessionGenRef.current += 1;
    handsFreeActiveRef.current = false;
    handsFreeMutedRef.current = false;
    awaitingReplyRef.current = false;
    sawStreamingForTurnRef.current = false;
    vadBusyRef.current = false;
    cancelTranscription();
    clearAwaitingTimer();
    clearPollTimer();
    setHandsFreeActive(false);
    setHandsFreeMuted(false);
    setHandsFreePhase('off');
    setLastVoiceError(null);
    if (recordingModeRef.current === 'handsfree') {
      const uri = await safeStopRecorder();
      safeDeleteUri(uri);
    }
    cleanupPlayback();
  }, [cancelTranscription, cleanupPlayback, clearAwaitingTimer, clearPollTimer, safeStopRecorder]);

  const stopAllVoice = useCallback(() => {
    sessionGenRef.current += 1;
    handsFreeActiveRef.current = false;
    handsFreeMutedRef.current = false;
    awaitingReplyRef.current = false;
    sawStreamingForTurnRef.current = false;
    vadBusyRef.current = false;
    startingMicRef.current = false;
    cancelTranscription();
    clearAwaitingTimer();
    clearPollTimer();
    setHandsFreeActive(false);
    setHandsFreeMuted(false);
    setHandsFreePhase('off');
    setLastVoiceError(null);
    if (recordingModeRef.current !== 'none') {
      void safeStopRecorder().then((uri) => safeDeleteUri(uri));
    }
    cleanupPlayback();
  }, [cancelTranscription, cleanupPlayback, clearAwaitingTimer, clearPollTimer, safeStopRecorder]);

  const ensureMicPermission = useCallback(async (): Promise<boolean> => {
    const perm = await requestRecordingPermissionsAsync();
    if (!perm.granted) {
      Alert.alert(t('voiceTitle'), t('micPermission'));
      return false;
    }
    return true;
  }, [t]);

  const transcribeUri = useCallback(
    async (uri: string, signal?: AbortSignal): Promise<string> => {
      const file = new File(uri);
      try {
        // Give iOS CoreAudio one brief beat if the .m4a moov header is still flushing right after stop().
        if (!file.exists || (file.size ?? 0) < MIN_AUDIO_FILE_BYTES) {
          await new Promise<void>((r) => setTimeout(r, M4A_FLUSH_RETRY_MS));
          if (signal?.aborted) {
            const abortErr = new Error('The operation was aborted.');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
        }
        if (!file.exists) return '';
        const size = file.size ?? 0;
        if (size > 0 && size < MIN_AUDIO_FILE_BYTES) return '';
        const base64 = await withTimeout(file.base64(), FILE_READ_TIMEOUT_MS, 'Audio read timed out');
        if (signal?.aborted) {
          const abortErr = new Error('The operation was aborted.');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        if (!base64 || base64.length < 200) return '';
        const { mimeType, filename } = recordingMetaForUri(uri);
        return await voice.transcribe(base64, mimeType, filename, scopeRef.current, {
          signal,
          timeoutMs: TRANSCRIBE_TIMEOUT_MS,
        });
      } finally {
        safeDeleteFile(file);
      }
    },
    [voice]
  );

  // ── Progressive Streaming Read Aloud (POST /api/digby/tts/stream) ───────
  const speakInternal = useCallback(
    async (key: string, markdown: string, onFinished?: () => void) => {
      const spoken = stripMarkdownForSpeech(markdown);
      if (!spoken) {
        onFinished?.();
        return;
      }

      const gen = sessionGenRef.current;
      cleanupPlayback();
      setLoadingSpeechKey(key);
      setLastVoiceError(null);

      const abort = new AbortController();
      ttsAbortRef.current = abort;
      let timedOutBeforeFirstChunk = false;
      clearTtsFirstChunkTimer();
      ttsFirstChunkTimerRef.current = setTimeout(() => {
        if (!startedSpeaking && !finalized) {
          timedOutBeforeFirstChunk = true;
          try {
            abort.abort();
          } catch {
            // ignore
          }
        }
      }, TTS_FIRST_CHUNK_TIMEOUT_MS);

      // Ordered queue ensures chunks arriving out-of-order play in exact 0, 1, 2... sequence.
      const orderQueue = createOrderedChunkQueue<File>();
      const readyFiles: File[] = [];
      let isPlayingChunk = false;
      let streamCompleted = false;
      let startedSpeaking = false;
      let finalized = false;
      let audioModeReady = false;

      const finishOnce = (notifyCallback: boolean) => {
        if (finalized) return;
        finalized = true;
        cleanupPlayback();
        if (notifyCallback && sessionGenRef.current === gen) {
          onFinished?.();
        }
      };

      const ensurePlaybackAudioMode = async () => {
        if (audioModeReady) return;
        audioModeReady = true;
        await setAudioModeAsync({
          allowsRecording: false,
          playsInSilentMode: true,
          shouldRouteThroughEarpiece: false,
        });
      };

      const playNextFromQueue = () => {
        if (finalized || sessionGenRef.current !== gen) return;
        if (isPlayingChunk) return;

        const nextFile = readyFiles.shift();
        if (!nextFile) {
          if (streamCompleted && orderQueue.isComplete()) {
            finishOnce(true);
          }
          return;
        }

        isPlayingChunk = true;
        if (!startedSpeaking) {
          startedSpeaking = true;
          clearTtsFirstChunkTimer();
          setLoadingSpeechKey(null);
          setSpeakingKey(key);
        }

        void (async () => {
          try {
            await ensurePlaybackAudioMode();
            if (finalized || sessionGenRef.current !== gen) {
              safeDeleteFile(nextFile);
              activeTempFilesRef.current.delete(nextFile);
              return;
            }
            cleanupPlayerOnly();
            const player = createAudioPlayer(nextFile.uri);
            playerRef.current = player;

            const rate = voicePrefsRef.current.playbackRate;
            if (rate && Math.abs(rate - 1.0) > 0.01) {
              try {
                player.setPlaybackRate(rate, Platform.OS === 'ios' ? 'high' : undefined);
              } catch {
                // ignore unsupported pitch correction
              }
            }

            let chunkDone = false;
            const completeChunk = () => {
              if (chunkDone) return;
              chunkDone = true;
              clearChunkSafetyTimer();
              cleanupPlayerOnly();
              safeDeleteFile(nextFile);
              activeTempFilesRef.current.delete(nextFile);
              isPlayingChunk = false;
              playNextFromQueue();
            };

            chunkSafetyTimerRef.current = setTimeout(completeChunk, CHUNK_PLAYBACK_SAFETY_MS);
            playerSubRef.current = player.addListener('playbackStatusUpdate', (status) => {
              const runtimeErr = (status as { error?: string }).error;
              if (status.didJustFinish || status.playbackState === 'failed' || runtimeErr) {
                completeChunk();
              }
            });
            player.play();
          } catch {
            safeDeleteFile(nextFile);
            activeTempFilesRef.current.delete(nextFile);
            isPlayingChunk = false;
            playNextFromQueue();
          }
        })();
      };

      // Write arriving chunks asynchronously while preserving strict index order.
      const pendingWrites: Promise<void>[] = [];

      try {
        await voice.ttsStream(spoken, {
          voice: voicePrefsRef.current.voiceId,
          scope: scopeRef.current,
          signal: abort.signal,
          onChunk: (chunk) => {
            if (finalized || sessionGenRef.current !== gen) return;
            const writeJob = (async () => {
              const ext = audioExtForMime(chunk.mimeType);
              const file = new File(Paths.cache, `digby-tts-${gen}-${chunk.index}-${Date.now()}.${ext}`);
              await file.write(chunk.audio, { encoding: 'base64' });
              if (finalized || sessionGenRef.current !== gen) {
                safeDeleteFile(file);
                return;
              }
              activeTempFilesRef.current.add(file);
              const ready = orderQueue.push(chunk.index, file);
              if (ready.length > 0) {
                readyFiles.push(...ready);
                playNextFromQueue();
              }
            })();
            pendingWrites.push(writeJob.catch(() => {}));
          },
        });

        await Promise.all(pendingWrites);
        if (finalized || sessionGenRef.current !== gen) return;

        streamCompleted = true;
        const tail = orderQueue.markStreamEnded();
        if (tail.length > 0) {
          readyFiles.push(...tail);
        }
        if (!isPlayingChunk) {
          if (readyFiles.length > 0) {
            playNextFromQueue();
          } else {
            finishOnce(true);
          }
        }
      } catch (err) {
        if (finalized || sessionGenRef.current !== gen) return;
        const isAbort =
          !timedOutBeforeFirstChunk &&
          (abort.signal.aborted ||
            (err instanceof Error && (err.name === 'AbortError' || /abort/i.test(err.message))));
        if (isAbort) {
          finishOnce(false);
          return;
        }
        // If partial audio already started playing, let it finish cleanly rather than alerting.
        if (startedSpeaking) {
          streamCompleted = true;
          const tail = orderQueue.markStreamEnded();
          if (tail.length > 0) readyFiles.push(...tail);
          if (!isPlayingChunk && readyFiles.length === 0) finishOnce(true);
          return;
        }
        cleanupPlayback();
        const isGhostRefusal = err instanceof ApiError && err.status === 409;
        const msg = isGhostRefusal
          ? t('ghostVoiceBlocked')
          : err instanceof ApiError
            ? err.message
            : t('ttsFailed');
        if (handsFreeActiveRef.current) {
          setLastVoiceError(msg);
          if (isGhostRefusal) {
            Alert.alert(tc('errorTitle'), msg);
            void stopHandsFree();
            return;
          }
          onFinished?.();
        } else {
          Alert.alert(tc('errorTitle'), msg);
          onFinished?.();
        }
      }
    },
    [cleanupPlayback, cleanupPlayerOnly, clearChunkSafetyTimer, clearTtsFirstChunkTimer, stopHandsFree, t, tc, voice]
  );

  const toggleSpeak = useCallback(
    (key: string, markdown: string) => {
      if (speakingKey === key || loadingSpeechKey === key) {
        sessionGenRef.current += 1;
        cleanupPlayback();
        return;
      }
      if (handsFreeActiveRef.current) {
        void stopHandsFree();
      }
      sessionGenRef.current += 1;
      void speakInternal(key, markdown);
    },
    [cleanupPlayback, loadingSpeechKey, speakInternal, speakingKey, stopHandsFree]
  );

  // ── Hands-free turn commit & loop ───────────────────────────────────────────
  const startHandsFreeListenRef = useRef<() => Promise<void>>(async () => {});

  const commitHandsFreeRecording = useCallback(
    async (gen: number) => {
      if (!handsFreeActiveRef.current || sessionGenRef.current !== gen) return;
      vadBusyRef.current = true;
      clearPollTimer();
      setHandsFreePhase('transcribing');
      void Haptics.selectionAsync().catch(() => {});

      const resumeOrMute = async () => {
        if (!handsFreeActiveRef.current || sessionGenRef.current !== gen) return;
        if (handsFreeMutedRef.current) {
          setHandsFreePhase('muted');
        } else {
          await startHandsFreeListenRef.current();
        }
      };

      const uri = await safeStopRecorder();
      if (!handsFreeActiveRef.current || sessionGenRef.current !== gen) {
        safeDeleteUri(uri);
        return;
      }
      if (!uri) {
        await resumeOrMute();
        return;
      }

      const ac = new AbortController();
      transcribeAbortRef.current = ac;
      const tGen = ++transcribeGenRef.current;

      try {
        const text = await transcribeUri(uri, ac.signal);
        if (transcribeAbortRef.current === ac) transcribeAbortRef.current = null;
        if (!handsFreeActiveRef.current || sessionGenRef.current !== gen || transcribeGenRef.current !== tGen) {
          return;
        }
        if (!text) {
          await resumeOrMute();
          return;
        }
        setLastVoiceError(null);
        setLastUserTranscript(text);
        setHandsFreePhase('thinking');
        awaitingReplyRef.current = true;
        sawStreamingForTurnRef.current = false;

        // Safety watchdog: if send() fails silently or never begins streaming, recover to listening.
        clearAwaitingTimer();
        awaitingReplyTimerRef.current = setTimeout(() => {
          if (
            handsFreeActiveRef.current &&
            sessionGenRef.current === gen &&
            awaitingReplyRef.current &&
            !isStreamingRef.current &&
            !sawStreamingForTurnRef.current
          ) {
            awaitingReplyRef.current = false;
            if (!handsFreeMutedRef.current) {
              void startHandsFreeListenRef.current();
            } else {
              setHandsFreePhase('muted');
            }
          }
        }, THINKING_STALL_TIMEOUT_MS);

        onHandsFreeSendRef.current(text);
      } catch (err) {
        if (transcribeAbortRef.current === ac) transcribeAbortRef.current = null;
        if (!handsFreeActiveRef.current || sessionGenRef.current !== gen || transcribeGenRef.current !== tGen) {
          return;
        }
        if (isAbortLikeError(err, ac.signal)) {
          await resumeOrMute();
          return;
        }
        const isGhostRefusal = err instanceof ApiError && err.status === 409;
        const isTimeout = err instanceof ApiError && err.status === 408;
        const msg = isGhostRefusal
          ? t('ghostVoiceBlocked')
          : isTimeout
            ? t('transcribeTimedOut')
            : err instanceof ApiError
              ? err.message
              : t('transcribeFailed');
        setLastVoiceError(msg);
        if (isGhostRefusal) {
          Alert.alert(tc('errorTitle'), msg);
          await stopHandsFree();
          return;
        }
        // Transient transcription hiccup: recover cleanly back to listening (or muted) after a beat.
        setTimeout(() => {
          if (handsFreeActiveRef.current && sessionGenRef.current === gen) {
            if (handsFreeMutedRef.current) {
              setHandsFreePhase('muted');
            } else {
              void startHandsFreeListenRef.current();
            }
          }
        }, 1200);
      }
    },
    [clearAwaitingTimer, clearPollTimer, safeStopRecorder, stopHandsFree, t, tc, transcribeUri]
  );

  const startHandsFreeListen = useCallback(async () => {
    if (!handsFreeActiveRef.current) return;
    if (handsFreeMutedRef.current) {
      setHandsFreePhase('muted');
      return;
    }
    const gen = sessionGenRef.current;
    vadBusyRef.current = false;
    setHandsFreePhase('listening');
    try {
      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
        shouldRouteThroughEarpiece: false,
      });
      if (!handsFreeActiveRef.current || sessionGenRef.current !== gen || handsFreeMutedRef.current) return;

      const rec = recorderRef.current;
      await rec.prepareToRecordAsync(SPEECH_RECORDER_OPTIONS);
      if (!handsFreeActiveRef.current || sessionGenRef.current !== gen || handsFreeMutedRef.current) return;

      recordingModeRef.current = 'handsfree';
      recordingStartMsRef.current = Date.now();
      vadStateRef.current = createVadState(Date.now());
      rec.record();

      clearPollTimer();
      pollTimerRef.current = setInterval(() => {
        if (!handsFreeActiveRef.current || sessionGenRef.current !== gen || vadBusyRef.current) return;
        let meteringDb: number | undefined;
        try {
          const st = recorderRef.current.getStatus();
          meteringDb = st.metering;
        } catch {
          meteringDb = undefined;
        }
        const now = Date.now();
        const { next, decision } = evaluateVadSample(vadStateRef.current, meteringDb, now, {
          sensitivity: voicePrefsRef.current.sensitivity,
        });
        vadStateRef.current = next;

        // Smooth visual audio level for reactive Voice Orb
        const lvl = meteringDbToLevel(meteringDb, next.noiseFloorDb);
        setAudioLevel(lvl);
        if (now - next.startedAt > 1800 && next.validSamples === 0) {
          setHasMetering(false);
        } else if (next.validSamples > 0) {
          setHasMetering(true);
        }

        if (decision === 'hearing') {
          setHandsFreePhase('hearing');
        } else if (decision === 'listening') {
          setHandsFreePhase((prev) => (prev === 'hearing' ? 'listening' : prev));
        } else if (decision === 'rollover') {
          vadBusyRef.current = true;
          void (async () => {
            const uri = await safeStopRecorder();
            safeDeleteUri(uri);
            if (handsFreeActiveRef.current && sessionGenRef.current === gen && !handsFreeMutedRef.current) {
              await startHandsFreeListenRef.current();
            }
          })();
        } else if (decision === 'commit') {
          void commitHandsFreeRecording(gen);
        }
      }, VAD_POLL_MS);
    } catch {
      if (handsFreeActiveRef.current && sessionGenRef.current === gen) {
        setLastVoiceError(t('micStartFailed'));
        Alert.alert(tc('errorTitle'), t('micStartFailed'));
        await stopHandsFree();
      }
    }
  }, [clearPollTimer, commitHandsFreeRecording, safeStopRecorder, stopHandsFree, t, tc]);

  startHandsFreeListenRef.current = startHandsFreeListen;

  /** Immediately stop capturing and send what was spoken (no wait for VAD silence). */
  const commitHandsFreeNow = useCallback(() => {
    if (!handsFreeActiveRef.current || recordingModeRef.current !== 'handsfree' || vadBusyRef.current) return;
    void commitHandsFreeRecording(sessionGenRef.current);
  }, [commitHandsFreeRecording]);

  /** Cancel an in-flight Voice Mode transcription and jump straight back to listening. */
  const cancelHandsFreeTranscription = useCallback(() => {
    if (!handsFreeActiveRef.current) return;
    void Haptics.selectionAsync().catch(() => {});
    sessionGenRef.current += 1;
    vadBusyRef.current = false;
    cancelTranscription();
    setLastVoiceError(null);
    if (handsFreeMutedRef.current) {
      setHandsFreePhase('muted');
    } else {
      void startHandsFreeListenRef.current();
    }
  }, [cancelTranscription]);

  /** Barge-in: stop Digby speaking immediately and return straight to listening. */
  const interruptSpeaking = useCallback(() => {
    if (!handsFreeActiveRef.current) {
      cleanupPlayback();
      return;
    }
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    sessionGenRef.current += 1;
    cleanupPlayback();
    awaitingReplyRef.current = false;
    sawStreamingForTurnRef.current = false;
    clearAwaitingTimer();
    handsFreeMutedRef.current = false;
    setHandsFreeMuted(false);
    void startHandsFreeListenRef.current();
  }, [cleanupPlayback, clearAwaitingTimer]);

  /** Pause/resume microphone capture while keeping Voice Mode open. */
  const toggleHandsFreeMute = useCallback(() => {
    if (!handsFreeActiveRef.current) return;
    void Haptics.selectionAsync().catch(() => {});
    const nextMuted = !handsFreeMutedRef.current;
    handsFreeMutedRef.current = nextMuted;
    setHandsFreeMuted(nextMuted);
    if (nextMuted) {
      sessionGenRef.current += 1;
      clearPollTimer();
      if (recordingModeRef.current === 'handsfree') {
        void safeStopRecorder().then((uri) => safeDeleteUri(uri));
      }
      if (!awaitingReplyRef.current && !speakingKey && !loadingSpeechKey) {
        setHandsFreePhase('muted');
      }
    } else {
      if (!awaitingReplyRef.current && !speakingKey && !loadingSpeechKey) {
        sessionGenRef.current += 1;
        void startHandsFreeListenRef.current();
      }
    }
  }, [clearPollTimer, loadingSpeechKey, safeStopRecorder, speakingKey]);

  const toggleHandsFree = useCallback(() => {
    void Haptics.selectionAsync().catch(() => {});
    if (handsFreeActiveRef.current) {
      void stopHandsFree();
      return;
    }
    void (async () => {
      if (recordingModeRef.current === 'mic') {
        const uri = await safeStopRecorder();
        safeDeleteUri(uri);
      }
      cleanupPlayback();
      const ok = await ensureMicPermission();
      if (!ok) return;
      if (scopeRef.current.ghost) {
        const st = await voice.ghostSpeechStatus().catch(() => null);
        if (st && (!st.asrSelfHosted || !st.ttsSelfHosted)) {
          Alert.alert(t('voiceTitle'), t('ghostVoiceBlocked'));
          return;
        }
      }
      sessionGenRef.current += 1;
      handsFreeActiveRef.current = true;
      handsFreeMutedRef.current = false;
      awaitingReplyRef.current = false;
      sawStreamingForTurnRef.current = false;
      lastSpokenReplyKeyRef.current = latestAssistantReply?.key ?? null;
      lastSpokenReplySigRef.current = latestAssistantReply?.text
        ? replySpeechSignature(latestAssistantReply.text)
        : '';
      setLastUserTranscript('');
      setLastVoiceError(null);
      setHasMetering(true);
      setHandsFreeMuted(false);
      setHandsFreeActive(true);
      setHandsFreePhase('starting');
      await startHandsFreeListenRef.current();
    })();
  }, [
    cleanupPlayback,
    ensureMicPermission,
    latestAssistantReply?.key,
    latestAssistantReply?.text,
    safeStopRecorder,
    stopHandsFree,
    t,
    voice,
  ]);

  // Watch assistant reply completion while awaiting a hands-free turn:
  // stream-speak the settled reply and automatically resume listening when done.
  useEffect(() => {
    if (!handsFreeActiveRef.current || !awaitingReplyRef.current) return;
    if (isStreaming) {
      sawStreamingForTurnRef.current = true;
      clearAwaitingTimer();
      setHandsFreePhase('thinking');
      return;
    }

    const sig = latestAssistantReply?.text ? replySpeechSignature(latestAssistantReply.text) : '';
    const isFreshReply =
      !!latestAssistantReply &&
      !!latestAssistantReply.text.trim() &&
      latestAssistantReply.key !== lastSpokenReplyKeyRef.current &&
      sig !== '' &&
      sig !== lastSpokenReplySigRef.current;

    if (!isFreshReply) {
      // Stream ended without producing a fresh assistant reply (e.g. cancelled/error) → recover.
      if (sawStreamingForTurnRef.current) {
        awaitingReplyRef.current = false;
        sawStreamingForTurnRef.current = false;
        if (!handsFreeMutedRef.current) {
          void startHandsFreeListenRef.current();
        } else {
          setHandsFreePhase('muted');
        }
      }
      return;
    }

    clearAwaitingTimer();
    awaitingReplyRef.current = false;
    sawStreamingForTurnRef.current = false;
    lastSpokenReplyKeyRef.current = latestAssistantReply.key;
    lastSpokenReplySigRef.current = sig;
    const gen = sessionGenRef.current;
    setHandsFreePhase('speaking');
    void speakInternal(latestAssistantReply.key, latestAssistantReply.text, () => {
      if (handsFreeActiveRef.current && sessionGenRef.current === gen) {
        if (handsFreeMutedRef.current) {
          setHandsFreePhase('muted');
        } else {
          void startHandsFreeListenRef.current();
        }
      }
    });
  }, [clearAwaitingTimer, isStreaming, latestAssistantReply, speakInternal]);

  // ── Push-to-talk / tap-to-dictate Mic button ────────────────────────────────
  const cancelMic = useCallback(() => {
    if (isTranscribingRef.current) {
      void Haptics.selectionAsync().catch(() => {});
      sessionGenRef.current += 1;
      cancelTranscription();
      return;
    }
    if (recordingModeRef.current !== 'mic' && !startingMicRef.current) return;
    void Haptics.selectionAsync().catch(() => {});
    startingMicRef.current = false;
    sessionGenRef.current += 1;
    void safeStopRecorder().then((uri) => safeDeleteUri(uri));
  }, [cancelTranscription, safeStopRecorder]);

  const toggleMic = useCallback(() => {
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});

    // Escape hatch: tapping the spinning mic button while transcribing cancels cleanly
    // so the user is never trapped behind a stalled network/ASR request.
    if (isTranscribingRef.current) {
      sessionGenRef.current += 1;
      cancelTranscription();
      return;
    }

    if (recordingModeRef.current === 'mic') {
      const gen = sessionGenRef.current;
      const tGen = ++transcribeGenRef.current;
      const ac = new AbortController();
      transcribeAbortRef.current = ac;
      isTranscribingRef.current = true;
      setIsTranscribing(true);

      void (async () => {
        try {
          const uri = await safeStopRecorder();
          // Restore normal playback audio mode best-effort so iOS speaker routing stays crisp.
          void setAudioModeAsync({
            allowsRecording: false,
            playsInSilentMode: true,
            shouldRouteThroughEarpiece: false,
          }).catch(() => {});
          if (!uri || transcribeGenRef.current !== tGen || ac.signal.aborted) {
            safeDeleteUri(uri);
            return;
          }
          const text = await transcribeUri(uri, ac.signal);
          if (sessionGenRef.current === gen && transcribeGenRef.current === tGen && text) {
            onDictationRef.current(text);
          }
        } catch (err) {
          if (transcribeGenRef.current !== tGen || isAbortLikeError(err, ac.signal)) {
            return;
          }
          const isGhostRefusal = err instanceof ApiError && err.status === 409;
          const isTimeout = err instanceof ApiError && err.status === 408;
          Alert.alert(
            tc('errorTitle'),
            isGhostRefusal
              ? t('ghostVoiceBlocked')
              : isTimeout
                ? t('transcribeTimedOut')
                : err instanceof ApiError
                  ? err.message
                  : t('transcribeFailed')
          );
        } finally {
          if (transcribeAbortRef.current === ac) transcribeAbortRef.current = null;
          if (transcribeGenRef.current === tGen) {
            isTranscribingRef.current = false;
            setIsTranscribing(false);
          }
        }
      })();
      return;
    }

    if (startingMicRef.current) return;
    startingMicRef.current = true;

    void (async () => {
      try {
        if (handsFreeActiveRef.current) {
          await stopHandsFree();
        }
        cleanupPlayback();
        const ok = await ensureMicPermission();
        if (!ok) return;
        if (scopeRef.current.ghost) {
          const st = await voice.ghostSpeechStatus().catch(() => null);
          if (st && !st.asrSelfHosted) {
            Alert.alert(t('voiceTitle'), t('ghostVoiceBlocked'));
            return;
          }
        }
        sessionGenRef.current += 1;
        const gen = sessionGenRef.current;
        await setAudioModeAsync({
          allowsRecording: true,
          playsInSilentMode: true,
          shouldRouteThroughEarpiece: false,
        });
        const rec = recorderRef.current;
        await rec.prepareToRecordAsync(SPEECH_RECORDER_OPTIONS);
        if (sessionGenRef.current !== gen) return;
        recordingModeRef.current = 'mic';
        recordingStartMsRef.current = Date.now();
        rec.record();
        setIsRecording(true);
        setRecordingSeconds(0);

        clearPollTimer();
        pollTimerRef.current = setInterval(() => {
          if (recordingModeRef.current !== 'mic' || sessionGenRef.current !== gen) return;
          setRecordingSeconds(Math.floor((Date.now() - recordingStartMsRef.current) / 1000));
          try {
            const st = recorderRef.current.getStatus();
            setAudioLevel(meteringDbToLevel(st.metering, -54));
          } catch {
            // ignore
          }
        }, VAD_POLL_MS);
      } catch {
        recordingModeRef.current = 'none';
        setIsRecording(false);
        Alert.alert(tc('errorTitle'), t('micStartFailed'));
      } finally {
        startingMicRef.current = false;
      }
    })();
  }, [
    cancelTranscription,
    cleanupPlayback,
    clearPollTimer,
    ensureMicPermission,
    safeStopRecorder,
    stopHandsFree,
    t,
    tc,
    transcribeUri,
    voice,
  ]);

  // Release mic, abort stalled transcription, and clean up playback if the app actually
  // enters the background or unmounts (ignoring transient iOS 'inactive' states like
  // notification banners / Control Center so active recordings aren't killed mid-sentence).
  useEffect(() => {
    const sub = AppState.addEventListener('change', (nextState) => {
      if (
        nextState === 'background' &&
        (handsFreeActiveRef.current || recordingModeRef.current !== 'none' || isTranscribingRef.current)
      ) {
        stopAllVoice();
      }
    });
    return () => {
      sub.remove();
      stopAllVoice();
    };
  }, [stopAllVoice]);

  return {
    isRecording,
    isTranscribing,
    recordingSeconds,
    toggleMic,
    cancelMic,
    speakingKey,
    loadingSpeechKey,
    toggleSpeak,
    stopSpeaking: cleanupPlayback,
    handsFreeActive,
    handsFreePhase,
    handsFreeMuted,
    audioLevel,
    hasMetering,
    lastUserTranscript,
    lastVoiceError,
    voicePrefs,
    setVoicePrefs,
    toggleHandsFree,
    commitHandsFreeNow,
    cancelHandsFreeTranscription,
    interruptSpeaking,
    toggleHandsFreeMute,
    stopAllVoice,
  };
}
