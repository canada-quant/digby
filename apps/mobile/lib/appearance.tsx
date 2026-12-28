/**
 * Local appearance preferences (theme override + chat text size), persisted via
 * expo-secure-store and mirroring frontend/lib/preferences.ts TEXT_SIZE_MAP.
 */

import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { Appearance } from 'react-native';
import * as SecureStore from 'expo-secure-store';

export type ThemePreference = 'system' | 'light' | 'dark';
export type ChatTextSize = 'small' | 'medium' | 'large';

export interface TextSizeScale {
  body: number;
  bodyLine: number;
  user: number;
  userLine: number;
}

export const TEXT_SIZE_SCALES: Record<ChatTextSize, TextSizeScale> = {
  small: { body: 14, bodyLine: 21, user: 14, userLine: 20 },
  medium: { body: 15.5, bodyLine: 24, user: 15.5, userLine: 22 },
  large: { body: 17, bodyLine: 27, user: 16.5, userLine: 24 },
};

const THEME_KEY = 'digby.pref.theme';
const SIZE_KEY = 'digby.pref.textSize';

interface AppearanceContextValue {
  themePref: ThemePreference;
  textSize: ChatTextSize;
  textScale: TextSizeScale;
  setThemePref: (next: ThemePreference) => void;
  setTextSize: (next: ChatTextSize) => void;
}

const AppearanceContext = createContext<AppearanceContextValue>({
  themePref: 'system',
  textSize: 'medium',
  textScale: TEXT_SIZE_SCALES.medium,
  setThemePref: () => {},
  setTextSize: () => {},
});

export function AppearanceProvider({ children }: { children: React.ReactNode }) {
  const [themePref, setThemePrefState] = useState<ThemePreference>('system');
  const [textSize, setTextSizeState] = useState<ChatTextSize>('medium');

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [savedTheme, savedSize] = await Promise.all([
          SecureStore.getItemAsync(THEME_KEY),
          SecureStore.getItemAsync(SIZE_KEY),
        ]);
        if (!alive) return;
        if (savedTheme === 'system' || savedTheme === 'light' || savedTheme === 'dark') {
          setThemePrefState(savedTheme);
        }
        if (savedSize === 'small' || savedSize === 'medium' || savedSize === 'large') {
          setTextSizeState(savedSize);
        }
      } catch {
        // ignore secure store read errors
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    try {
      if (typeof Appearance?.setColorScheme === 'function') {
        Appearance.setColorScheme(themePref === 'system' ? 'auto' : themePref);
      }
    } catch {
      // ignore unsupported platform
    }
  }, [themePref]);

  const setThemePref = useCallback((next: ThemePreference) => {
    setThemePrefState(next);
    void SecureStore.setItemAsync(THEME_KEY, next).catch(() => {});
  }, []);

  const setTextSize = useCallback((next: ChatTextSize) => {
    setTextSizeState(next);
    void SecureStore.setItemAsync(SIZE_KEY, next).catch(() => {});
  }, []);

  const value = useMemo<AppearanceContextValue>(
    () => ({
      themePref,
      textSize,
      textScale: TEXT_SIZE_SCALES[textSize],
      setThemePref,
      setTextSize,
    }),
    [themePref, textSize, setThemePref, setTextSize]
  );

  return <AppearanceContext.Provider value={value}>{children}</AppearanceContext.Provider>;
}

export function useAppearance(): AppearanceContextValue {
  return useContext(AppearanceContext);
}
