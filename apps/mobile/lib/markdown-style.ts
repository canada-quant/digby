/**
 * Builds a complete, theme-aware `MarkdownStyle` for `EnrichedMarkdownText`
 * from the active Digby Frontier palette (`lightPalette` / `darkPalette`) and
 * user chat text-size scale (`small` | `medium` | `large`).
 *
 * `react-native-enriched-markdown` ignores `containerStyle.color` and defaults
 * every text block to `#1F2937` (dark slate-blue) unless `markdownStyle` sets
 * explicit colors for paragraphs, headings, lists, blockquotes, inline code,
 * tables, task lists, math, and highlights. Setting every slot here keeps both
 * light and dark themes high-contrast and crisp.
 */

import type { MarkdownStyle } from 'react-native-enriched-markdown';
import type { TextSizeScale } from './appearance';
import type { Palette } from './theme';

export function buildMarkdownStyle(
  colors: Palette,
  dark: boolean,
  textScale: TextSizeScale
): MarkdownStyle {
  const body = textScale.body;
  const bodyLine = textScale.bodyLine;
  const linkColor = dark ? '#7CC4FF' : '#1D4ED8';
  const codeBlockBg = dark ? '#1E1E1E' : '#1F242D';
  const codeBlockBorder = dark ? colors.border : '#2E3542';
  const codeBlockFg = '#F3F4F6';

  return {
    paragraph: {
      color: colors.text,
      fontSize: body,
      lineHeight: bodyLine,
      marginTop: 0,
      marginBottom: 12,
    },
    h1: {
      color: colors.text,
      fontSize: Math.round(body * 1.45),
      lineHeight: Math.round(body * 1.85),
      fontWeight: '600',
      marginTop: 14,
      marginBottom: 8,
    },
    h2: {
      color: colors.text,
      fontSize: Math.round(body * 1.28),
      lineHeight: Math.round(body * 1.65),
      fontWeight: '600',
      marginTop: 14,
      marginBottom: 6,
    },
    h3: {
      color: colors.text,
      fontSize: Math.round(body * 1.14),
      lineHeight: Math.round(body * 1.5),
      fontWeight: '600',
      marginTop: 12,
      marginBottom: 6,
    },
    h4: {
      color: colors.text,
      fontSize: Math.round(body * 1.05),
      lineHeight: Math.round(body * 1.45),
      fontWeight: '600',
      marginTop: 10,
      marginBottom: 4,
    },
    h5: {
      color: colors.textMuted,
      fontSize: body,
      lineHeight: bodyLine,
      fontWeight: '600',
      marginTop: 8,
      marginBottom: 4,
    },
    h6: {
      color: colors.textMuted,
      fontSize: Math.max(12, Math.round(body * 0.92)),
      lineHeight: Math.round(bodyLine * 0.92),
      fontWeight: '600',
      marginTop: 8,
      marginBottom: 4,
    },
    blockquote: {
      color: colors.textMuted,
      fontSize: body,
      lineHeight: bodyLine,
      borderColor: colors.borderStrong,
      borderWidth: 3,
      gapWidth: 12,
      backgroundColor: colors.bg2,
      borderRadius: 8,
      padding: 10,
      marginTop: 4,
      marginBottom: 12,
      admonitions: dark
        ? {
            note: { color: '#7CC4FF', backgroundColor: '#172554' },
            tip: { color: '#5CD69A', backgroundColor: '#052E16' },
            important: { color: '#C4B5FD', backgroundColor: '#2E1065' },
            warning: { color: '#F0B45A', backgroundColor: '#422006' },
            caution: { color: '#F87171', backgroundColor: '#450A0A' },
          }
        : {
            note: { color: '#1D4ED8', backgroundColor: '#EFF6FF' },
            tip: { color: '#15803D', backgroundColor: '#F0FDF4' },
            important: { color: '#6D28D9', backgroundColor: '#F5F3FF' },
            warning: { color: '#B45309', backgroundColor: '#FFFBEB' },
            caution: { color: '#B91C1C', backgroundColor: '#FEF2F2' },
          },
    },
    list: {
      color: colors.text,
      fontSize: body,
      lineHeight: bodyLine,
      bulletColor: colors.textFaint,
      markerColor: colors.textMuted,
      gapWidth: 10,
      marginLeft: 18,
      marginTop: 0,
      marginBottom: 12,
      itemSpacing: 4,
    },
    codeBlock: {
      color: codeBlockFg,
      fontSize: Math.max(12.5, Math.round(body * 0.87)),
      lineHeight: Math.round(body * 1.32),
      backgroundColor: codeBlockBg,
      borderColor: codeBlockBorder,
      borderWidth: 1,
      borderRadius: 10,
      padding: 14,
      marginTop: 4,
      marginBottom: 12,
      syntaxColors: {
        keyword: '#C792EA',
        operator: '#89DDFF',
        punctuation: '#9CA3AF',
        string: '#A3E635',
        number: '#F78C6C',
        constant: '#FFCB6B',
        comment: '#6B7280',
        function: '#82AAFF',
        type: '#FFCB6B',
        variable: '#F3F4F6',
        property: '#7DD3FC',
        tag: '#F07178',
        attribute: '#C792EA',
      },
    },
    code: {
      color: colors.text,
      fontSize: Math.max(12.5, Math.round(body * 0.88)),
      backgroundColor: colors.surfaceAlt,
      borderColor: colors.border,
    },
    image: {
      maxHeight: 280,
      resizeMode: 'contain',
      borderRadius: 12,
      marginTop: 6,
      marginBottom: 12,
    },
    video: {
      borderRadius: 12,
      aspectRatio: 16 / 9,
      backgroundColor: '#000000',
      marginTop: 6,
      marginBottom: 12,
    },
    link: {
      color: linkColor,
      underline: true,
    },
    linkVariants: {
      '^#ref:': {
        color: colors.text,
        underline: false,
        backgroundColor: colors.surfaceAlt,
        pill: {
          borderRadius: 6,
          paddingHorizontal: 6,
          paddingVertical: 1,
          borderWidth: 1,
          borderColor: colors.border,
        },
      },
    },
    strong: {
      color: colors.text,
      fontWeight: 'bold',
    },
    em: {
      color: colors.text,
      fontStyle: 'italic',
    },
    strikethrough: {
      color: colors.textFaint,
    },
    underline: {
      color: colors.text,
    },
    thematicBreak: {
      color: colors.border,
      height: 1,
      marginTop: 16,
      marginBottom: 16,
    },
    table: {
      color: colors.text,
      fontSize: Math.max(12.5, Math.round(body * 0.9)),
      lineHeight: Math.round(body * 1.35),
      headerBackgroundColor: colors.surfaceAlt,
      headerTextColor: colors.text,
      rowEvenBackgroundColor: colors.bg,
      rowOddBackgroundColor: colors.bg2,
      borderColor: colors.border,
      borderWidth: 1,
      borderRadius: 8,
      cellPaddingHorizontal: 10,
      cellPaddingVertical: 7,
      marginTop: 4,
      marginBottom: 12,
    },
    taskList: {
      checkedColor: colors.accent,
      checkmarkColor: colors.onAccent,
      borderColor: colors.borderStrong,
      checkedTextColor: colors.textMuted,
      checkedStrikethrough: true,
    },
    math: {
      color: colors.text,
      backgroundColor: colors.bg2,
      fontSize: Math.round(body * 1.15),
      padding: 12,
      marginTop: 4,
      marginBottom: 12,
    },
    inlineMath: {
      color: colors.text,
    },
    spoiler: {
      color: colors.textMuted,
    },
    highlight: {
      color: dark ? '#FEF9C3' : '#1F1F1F',
      backgroundColor: dark ? '#713F12' : '#FEF08A',
    },
  };
}
