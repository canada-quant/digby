/**
 * Digby Frontier palettes (matching frontend/app/globals.css).
 * The brand colors live inside the Digby propeller hat mark; the UI chrome is
 * a quiet neutral ink field in both light and dark modes.
 * Contrast: text on surface ≥ 7:1, muted text ≥ 4.5:1 in both schemes.
 */

import { useColorScheme } from 'react-native';
import { useAppearance } from './appearance';

export interface Palette {
  bg: string;
  bg2: string;
  rail: string;
  surface: string;
  raised: string;
  surfaceAlt: string;
  bubble: string;
  hover: string;
  active: string;
  text: string;
  textMuted: string;
  textFaint: string;
  border: string;
  borderStrong: string;
  accent: string;
  accentPressed: string;
  accentSoft: string;
  onAccent: string;
  send: string;
  sendInk: string;
  danger: string;
  dangerSoft: string;
  success: string;
  successSoft: string;
  warning: string;
  warningSoft: string;
  bannerBg: string;
  bannerText: string;
  header: string;
  onHeader: string;
  backdrop: string;
}

export const lightPalette: Palette = {
  bg: '#FFFFFF',
  bg2: '#FAFAFA',
  rail: '#F7F7F7',
  surface: '#FFFFFF',
  raised: '#FFFFFF',
  surfaceAlt: '#F4F4F5',
  bubble: '#EFEFEF',
  hover: '#EDEDED',
  active: '#E6E6E6',
  text: '#1F1F1F',
  textMuted: '#4D4D4D',
  textFaint: '#6E6E6E',
  border: '#E5E5E5',
  borderStrong: '#CCCCCC',
  accent: '#1F1F1F',
  accentPressed: '#3F3F46',
  accentSoft: '#F4F4F5',
  onAccent: '#FFFFFF',
  send: '#1F1F1F',
  sendInk: '#FFFFFF',
  danger: '#B91C1C',
  dangerSoft: '#FEE2E2',
  success: '#1F8A5B',
  successSoft: 'rgba(31, 138, 91, 0.11)',
  warning: '#B4690E',
  warningSoft: 'rgba(180, 105, 14, 0.13)',
  bannerBg: '#FEF3C7',
  bannerText: '#78350F',
  header: '#FFFFFF',
  onHeader: '#1F1F1F',
  backdrop: 'rgba(0, 0, 0, 0.36)',
};

export const darkPalette: Palette = {
  bg: '#171717',
  bg2: '#1C1C1C',
  rail: '#111111',
  surface: '#1E1E1E',
  raised: '#222222',
  surfaceAlt: '#262626',
  bubble: '#2A2A2A',
  hover: '#262626',
  active: '#2F2F2F',
  text: '#EFEFEF',
  textMuted: '#BDBDBD',
  textFaint: '#8E8E8E',
  border: '#303030',
  borderStrong: '#4A4A4A',
  accent: '#EFEFEF',
  accentPressed: '#D4D4D8',
  accentSoft: '#27272A',
  onAccent: '#171717',
  send: '#EFEFEF',
  sendInk: '#171717',
  danger: '#F87171',
  dangerSoft: '#450A0A',
  success: '#5CD69A',
  successSoft: 'rgba(92, 214, 154, 0.14)',
  warning: '#F0B45A',
  warningSoft: 'rgba(240, 180, 90, 0.16)',
  bannerBg: '#422006',
  bannerText: '#FDE68A',
  header: '#171717',
  onHeader: '#EFEFEF',
  backdrop: 'rgba(0, 0, 0, 0.62)',
};

export function useTheme(): { colors: Palette; dark: boolean } {
  const systemDark = useColorScheme() === 'dark';
  const { themePref } = useAppearance();
  const dark = themePref === 'dark' ? true : themePref === 'light' ? false : systemDark;
  return { colors: dark ? darkPalette : lightPalette, dark };
}
