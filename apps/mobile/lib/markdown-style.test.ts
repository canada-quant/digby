import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMarkdownStyle } from './markdown-style';
import type { Palette } from './theme';

const LIGHT: Palette = {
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
  textMuted: '#555555',
  textFaint: '#767676',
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

const DARK: Palette = {
  bg: '#161616',
  bg2: '#1B1B1B',
  rail: '#111111',
  surface: '#1D1D1D',
  raised: '#222222',
  surfaceAlt: '#262626',
  bubble: '#2B2B2B',
  hover: '#262626',
  active: '#2F2F2F',
  text: '#F0F0F0',
  textMuted: '#C2C2C2',
  textFaint: '#949494',
  border: '#303030',
  borderStrong: '#4A4A4A',
  accent: '#F0F0F0',
  accentPressed: '#D4D4D8',
  accentSoft: '#27272A',
  onAccent: '#161616',
  send: '#F0F0F0',
  sendInk: '#161616',
  danger: '#F87171',
  dangerSoft: '#450A0A',
  success: '#5CD69A',
  successSoft: 'rgba(92, 214, 154, 0.14)',
  warning: '#F0B45A',
  warningSoft: 'rgba(240, 180, 90, 0.16)',
  bannerBg: '#422006',
  bannerText: '#FDE68A',
  header: '#161616',
  onHeader: '#F0F0F0',
  backdrop: 'rgba(0, 0, 0, 0.62)',
};

const MEDIUM = { body: 15.5, bodyLine: 24, user: 15.5, userLine: 22 };
const LARGE = { body: 17, bodyLine: 27, user: 16.5, userLine: 24 };

test('dark mode sets light foreground ink on every text block (never #1F2937 default)', () => {
  const style = buildMarkdownStyle(DARK, true, MEDIUM);
  assert.equal(style.paragraph?.color, '#F0F0F0');
  assert.equal(style.h1?.color, '#F0F0F0');
  assert.equal(style.h2?.color, '#F0F0F0');
  assert.equal(style.h3?.color, '#F0F0F0');
  assert.equal(style.h4?.color, '#F0F0F0');
  assert.equal(style.h5?.color, '#C2C2C2');
  assert.equal(style.h6?.color, '#C2C2C2');
  assert.equal(style.list?.color, '#F0F0F0');
  assert.equal(style.strong?.color, '#F0F0F0');
  assert.equal(style.em?.color, '#F0F0F0');
  assert.equal(style.code?.color, '#F0F0F0');
  assert.equal(style.code?.backgroundColor, '#262626');
  assert.equal(style.blockquote?.color, '#C2C2C2');
  assert.equal(style.blockquote?.backgroundColor, '#1B1B1B');
  assert.equal(style.table?.color, '#F0F0F0');
  assert.equal(style.table?.headerTextColor, '#F0F0F0');
  assert.equal(style.table?.rowEvenBackgroundColor, '#161616');
  assert.equal(style.table?.rowOddBackgroundColor, '#1B1B1B');
  assert.equal(style.taskList?.checkedTextColor, '#C2C2C2');
  assert.equal(style.math?.color, '#F0F0F0');
  assert.equal(style.inlineMath?.color, '#F0F0F0');
  assert.equal(style.link?.color, '#7CC4FF');
});

test('light mode uses Frontier dark ink and high-contrast links', () => {
  const style = buildMarkdownStyle(LIGHT, false, MEDIUM);
  assert.equal(style.paragraph?.color, '#1F1F1F');
  assert.equal(style.list?.color, '#1F1F1F');
  assert.equal(style.code?.backgroundColor, '#F4F4F5');
  assert.equal(style.table?.rowEvenBackgroundColor, '#FFFFFF');
  assert.equal(style.link?.color, '#1D4ED8');
});

test('scales paragraph, list, and heading typography from textScale', () => {
  const med = buildMarkdownStyle(DARK, true, MEDIUM);
  const lrg = buildMarkdownStyle(DARK, true, LARGE);
  assert.equal(med.paragraph?.fontSize, 15.5);
  assert.equal(lrg.paragraph?.fontSize, 17);
  assert.equal(lrg.list?.lineHeight, 27);
  assert.ok((lrg.h1?.fontSize ?? 0) > (med.h1?.fontSize ?? 0));
});
