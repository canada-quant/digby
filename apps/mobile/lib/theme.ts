/**
 * Light and dark palettes (SUP-8). The app follows the system appearance
 * (app.json userInterfaceStyle "automatic"); every screen reads colours from
 * useTheme() instead of hard-coding them. Contrast: text on surface ≥ 7:1,
 * muted text ≥ 4.5:1 in both schemes.
 */

import { useColorScheme } from 'react-native';

export interface Palette {
  bg: string;
  surface: string;
  surfaceAlt: string;
  text: string;
  textMuted: string;
  textFaint: string;
  border: string;
  accent: string;
  accentPressed: string;
  accentSoft: string;
  onAccent: string;
  danger: string;
  dangerSoft: string;
  success: string;
  warning: string;
  bannerBg: string;
  bannerText: string;
  header: string;
  onHeader: string;
}

export const lightPalette: Palette = {
  bg: '#FFFFFF',
  surface: '#FFFFFF',
  surfaceAlt: '#F1F5F9',
  text: '#0F172A',
  textMuted: '#475569',
  textFaint: '#64748B',
  border: '#E2E8F0',
  accent: '#7C3AED',
  accentPressed: '#6D28D9',
  accentSoft: '#EDE9FE',
  onAccent: '#FFFFFF',
  danger: '#B91C1C',
  dangerSoft: '#FEE2E2',
  success: '#15803D',
  warning: '#B45309',
  bannerBg: '#FEF3C7',
  bannerText: '#78350F',
  header: '#7C3AED',
  onHeader: '#FFFFFF',
};

export const darkPalette: Palette = {
  bg: '#0B1020',
  surface: '#111827',
  surfaceAlt: '#1F2937',
  text: '#F8FAFC',
  textMuted: '#CBD5E1',
  textFaint: '#94A3B8',
  border: '#334155',
  accent: '#A78BFA',
  accentPressed: '#8B5CF6',
  accentSoft: '#2E1065',
  onAccent: '#0B1020',
  danger: '#F87171',
  dangerSoft: '#450A0A',
  success: '#4ADE80',
  warning: '#FBBF24',
  bannerBg: '#422006',
  bannerText: '#FDE68A',
  header: '#1E1B4B',
  onHeader: '#F8FAFC',
};

export function useTheme(): { colors: Palette; dark: boolean } {
  const dark = useColorScheme() === 'dark';
  return { colors: dark ? darkPalette : lightPalette, dark };
}
