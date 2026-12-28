/**
 * CanvasCards — native Frontier inline Canvas artifact cards and full-screen
 * native Canvas viewer modal (Document markdown + charts/mermaid/math, Code,
 * HTML source, Mermaid diagram) with Copy and Share. Zero WebView.
 */

import React, { useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import {
  ArrowUpRight,
  Check,
  Code2,
  Copy,
  FileCode2,
  FileText,
  GitBranch,
  Globe,
  Share as ShareIcon,
  X,
} from 'lucide-react-native';
import type { CanvasDocumentSummary } from '@digby/api';
import { useTheme } from '../../lib/theme';
import { useT } from '../../lib/i18n';
import { MermaidDiagramCard } from './MermaidDiagramCard';

function canvasKindMeta(type: string) {
  const k = (type || 'document').toLowerCase();
  if (k === 'code') return { Icon: FileCode2, labelKey: 'canvasTypeCode' as const };
  if (k === 'html') return { Icon: Globe, labelKey: 'canvasTypeHtml' as const };
  if (k === 'mermaid') return { Icon: GitBranch, labelKey: 'canvasTypeDiagram' as const };
  return { Icon: FileText, labelKey: 'canvasTypeDocument' as const };
}

export interface CanvasInlineCardProps {
  canvas: CanvasDocumentSummary;
  onOpen: (canvas: CanvasDocumentSummary) => void;
}

export const CanvasInlineCard = React.memo(function CanvasInlineCard({
  canvas,
  onOpen,
}: CanvasInlineCardProps) {
  const { colors } = useTheme();
  const t = useT('chat');
  const tc = useT('common');
  const { Icon, labelKey } = canvasKindMeta(canvas.type);

  return (
    <Pressable
      onPress={() => {
        void Haptics.selectionAsync().catch(() => {});
        onOpen(canvas);
      }}
      style={({ pressed }) => [
        styles.inlineCard,
        {
          backgroundColor: pressed ? colors.hover : colors.raised,
          borderColor: colors.border,
        },
      ]}
      accessibilityRole="button"
      accessibilityLabel={`${canvas.title}, ${t(labelKey)}, ${tc('open')}`}
    >
      <View style={[styles.iconTile, { backgroundColor: colors.bg2 }]}>
        <Icon size={17} color={colors.textMuted} strokeWidth={1.85} />
      </View>
      <View style={styles.inlineBody}>
        <Text style={[styles.inlineTitle, { color: colors.text }]} numberOfLines={1}>
          {canvas.title || t('canvasUntitled')}
        </Text>
        <Text style={[styles.inlineMeta, { color: colors.textFaint }]} numberOfLines={1}>
          {t(labelKey)}
          {canvas.version > 1 ? ` · v${canvas.version}` : ''} · {tc('open')}
        </Text>
      </View>
      <ArrowUpRight size={16} color={colors.textFaint} strokeWidth={1.85} />
    </Pressable>
  );
});

export interface CanvasViewerModalProps {
  canvas: CanvasDocumentSummary | null;
  onClose: () => void;
  renderMarkdown: (content: string) => React.ReactNode;
}

export function CanvasViewerModal({
  canvas,
  onClose,
  renderMarkdown,
}: CanvasViewerModalProps) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const t = useT('chat');
  const tc = useT('common');
  const [copied, setCopied] = useState(false);

  if (!canvas) return null;

  const kind = (canvas.type || 'document').toLowerCase();
  const { Icon, labelKey } = canvasKindMeta(kind);

  const handleCopy = async () => {
    try {
      await Clipboard.setStringAsync(canvas.content || '');
      void Haptics.selectionAsync().catch(() => {});
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  const handleShare = () => {
    void Share.share({
      title: canvas.title,
      message: canvas.content || '',
    }).catch(() => {});
  };

  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={[styles.modalScreen, { backgroundColor: colors.bg }]}>
        <View
          style={[
            styles.modalHeader,
            {
              paddingTop: PlatformSafeTop(insets.top),
              borderBottomColor: colors.border,
              backgroundColor: colors.raised,
            },
          ]}
        >
          <View style={[styles.iconTile, { backgroundColor: colors.bg2 }]}>
            <Icon size={16} color={colors.textMuted} strokeWidth={1.85} />
          </View>
          <View style={styles.modalTitleWrap}>
            <Text style={[styles.modalTitle, { color: colors.text }]} numberOfLines={1}>
              {canvas.title || t('canvasUntitled')}
            </Text>
            <Text style={[styles.modalSubtitle, { color: colors.textFaint }]} numberOfLines={1}>
              {t(labelKey)}
              {canvas.language ? ` · ${canvas.language}` : ''}
              {canvas.version > 1 ? ` · v${canvas.version}` : ''}
            </Text>
          </View>

          <Pressable onPress={() => void handleCopy()} style={styles.headerBtn} hitSlop={8}>
            {copied ? (
              <Check size={17} color={colors.success} strokeWidth={2} />
            ) : (
              <Copy size={16.5} color={colors.textMuted} strokeWidth={1.85} />
            )}
          </Pressable>
          <Pressable onPress={handleShare} style={styles.headerBtn} hitSlop={8}>
            <ShareIcon size={16.5} color={colors.textMuted} strokeWidth={1.85} />
          </Pressable>
          <Pressable onPress={onClose} style={styles.headerBtn} hitSlop={8} accessibilityLabel={tc('close')}>
            <X size={19} color={colors.text} strokeWidth={2} />
          </Pressable>
        </View>

        <ScrollView
          contentContainerStyle={[
            styles.modalScroll,
            { paddingBottom: Math.max(24, insets.bottom + 16) },
          ]}
        >
          {kind === 'mermaid' ? (
            <MermaidDiagramCard source={canvas.content || ''} isComplete />
          ) : kind === 'code' || kind === 'html' ? (
            <View style={[styles.codeWrap, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
              <View style={[styles.codeHeader, { borderBottomColor: colors.border }]}>
                <Code2 size={13.5} color={colors.textFaint} strokeWidth={1.75} />
                <Text style={[styles.codeLang, { color: colors.textMuted }]}>
                  {canvas.language || (kind === 'html' ? 'HTML' : 'Code')}
                </Text>
              </View>
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <Text style={[styles.codeText, { color: colors.text }]} selectable>
                  {canvas.content || ''}
                </Text>
              </ScrollView>
            </View>
          ) : (
            renderMarkdown(canvas.content || '')
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}

function PlatformSafeTop(topInset: number): number {
  return Math.max(14, Math.min(topInset, 22));
}

const styles = StyleSheet.create({
  inlineCard: {
    marginTop: 8,
    borderRadius: 13,
    borderWidth: 1,
    paddingHorizontal: 11,
    paddingVertical: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  iconTile: {
    width: 34,
    height: 34,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
  },
  inlineBody: { flex: 1, minWidth: 0, gap: 1 },
  inlineTitle: { fontSize: 13.5, fontWeight: '600' },
  inlineMeta: { fontSize: 11.5 },
  modalScreen: { flex: 1 },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 14,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  modalTitleWrap: { flex: 1, minWidth: 0 },
  modalTitle: { fontSize: 15.5, fontWeight: '600' },
  modalSubtitle: { fontSize: 12 },
  headerBtn: {
    width: 34,
    height: 34,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalScroll: {
    padding: 16,
  },
  codeWrap: {
    borderRadius: 12,
    borderWidth: 1,
    overflow: 'hidden',
  },
  codeHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  codeLang: { fontSize: 12, fontWeight: '600' },
  codeText: {
    fontFamily: 'Menlo',
    fontSize: 12.5,
    lineHeight: 19,
    padding: 12,
  },
});
