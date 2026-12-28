/**
 * Persisted Voice preferences (TTS voice, playback speed, adaptive mic sensitivity)
 * stored via expo-secure-store (matching appearance.tsx) and shared live between
 * Settings and the native Voice Mode modal.
 */

import { useCallback, useEffect, useState } from 'react';
import * as SecureStore from 'expo-secure-store';
import {
  DEFAULT_VOICE_PREFS,
  VOICE_SPEED_OPTIONS,
  type VadSensitivity,
  type VoicePrefs,
} from './voice-helpers';

const STORAGE_KEY = 'digby.pref.voice';

let cachedPrefs: VoicePrefs = { ...DEFAULT_VOICE_PREFS };
let hydrated = false;
const listeners = new Set<(prefs: VoicePrefs) => void>();

function notifyAll() {
  for (const fn of listeners) fn(cachedPrefs);
}

function sanitizePrefs(raw: unknown): VoicePrefs {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_VOICE_PREFS };
  const r = raw as Record<string, unknown>;
  const voiceId = typeof r.voiceId === 'string' && r.voiceId.trim() ? r.voiceId.trim() : DEFAULT_VOICE_PREFS.voiceId;
  const rateNum =
    typeof r.playbackRate === 'number' && Number.isFinite(r.playbackRate)
      ? r.playbackRate
      : DEFAULT_VOICE_PREFS.playbackRate;
  const playbackRate = (VOICE_SPEED_OPTIONS as readonly number[]).includes(rateNum)
    ? rateNum
    : DEFAULT_VOICE_PREFS.playbackRate;
  const sens = r.sensitivity;
  const sensitivity: VadSensitivity =
    sens === 'sensitive' || sens === 'normal' || sens === 'noisy' ? sens : DEFAULT_VOICE_PREFS.sensitivity;
  return { voiceId, playbackRate, sensitivity };
}

export async function loadVoicePrefs(): Promise<VoicePrefs> {
  if (hydrated) return cachedPrefs;
  try {
    const raw = await SecureStore.getItemAsync(STORAGE_KEY);
    if (raw) {
      cachedPrefs = sanitizePrefs(JSON.parse(raw));
    }
  } catch {
    // ignore secure store read errors
  }
  hydrated = true;
  notifyAll();
  return cachedPrefs;
}

export async function updateVoicePrefs(patch: Partial<VoicePrefs>): Promise<VoicePrefs> {
  cachedPrefs = sanitizePrefs({ ...cachedPrefs, ...patch });
  hydrated = true;
  notifyAll();
  try {
    await SecureStore.setItemAsync(STORAGE_KEY, JSON.stringify(cachedPrefs));
  } catch {
    // ignore secure store write errors
  }
  return cachedPrefs;
}

export function getVoicePrefsSnapshot(): VoicePrefs {
  return cachedPrefs;
}

export function useVoicePrefs(): {
  prefs: VoicePrefs;
  setPrefs: (patch: Partial<VoicePrefs>) => void;
} {
  const [prefs, setLocalPrefs] = useState<VoicePrefs>(cachedPrefs);

  useEffect(() => {
    listeners.add(setLocalPrefs);
    if (!hydrated) {
      void loadVoicePrefs();
    } else {
      setLocalPrefs(cachedPrefs);
    }
    return () => {
      listeners.delete(setLocalPrefs);
    };
  }, []);

  const setPrefs = useCallback((patch: Partial<VoicePrefs>) => {
    void updateVoicePrefs(patch);
  }, []);

  return { prefs, setPrefs };
}
