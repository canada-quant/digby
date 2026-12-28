/**
 * Global Files Library (/files) — pure native twin of https://digby.ai/files.
 * Unified browser for Generated files (images, videos, PDFs, spreadsheets, slides),
 * Chat uploads, Canvases, and Folder Knowledge docs with Quick Look preview,
 * Canvas reader, search, jump-to-chat, and deletion.
 */

import React, { useCallback, useMemo, useState } from 'react';
import {
  Alert,
  FlatList,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Redirect, useFocusEffect, useRouter } from 'expo-router';
import * as Haptics from 'expo-haptics';
import {
  FileCode2,
  FileSpreadsheet,
  FileText,
  Film,
  Image as ImageIcon,
  LayoutTemplate,
  MessageSquare,
  Search,
  Trash2,
  Volume2,
  X,
} from 'lucide-react-native';
import type {
  CanvasDocumentSummary,
  GeneratedFileMeta,
  GlobalCanvasItem,
  GlobalChatUploadItem,
  GlobalDocumentItem,
} from '@digby/api';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useLocale, useT } from '../lib/i18n';
import { relativeTime } from '../lib/format';
import { formatBytes } from '../lib/workspace-helpers';
import { classifyMediaMime, downloadAndPreviewFile, ensureFileExtension } from '../lib/file-download';
import { DigbySpinner } from '../components/DigbySpinner';
import { CanvasViewerModal } from '../components/chat/CanvasCards';
import { RichMarkdownView } from '../components/chat/StructuredPartsView';

type FilterTab = 'all' | 'generated' | 'uploads' | 'canvases' | 'docs';

interface LibraryEntry {
  key: string;
  kind: Exclude<FilterTab, 'all'>;
  id: string;
  name: string;
  subtitle: string;
  mimeType: string;
  sizeBytes?: number;
  chatId?: string | null;
  createdAt?: string;
  downloadPath?: string;
  canvas?: GlobalCanvasItem;
}

export default function FilesScreen() {
  const { api, serverUrl, user, workspace } = useAuth();
  const { colors } = useTheme();
  const locale = useLocale();
  const t = useT('files');
  const ts = useT('sidebar');
  const tc = useT('common');
  const router = useRouter();

  const [tab, setTab] = useState<FilterTab>('all');
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [generated, setGenerated] = useState<GeneratedFileMeta[]>([]);
  const [uploads, setUploads] = useState<GlobalChatUploadItem[]>([]);
  const [canvases, setCanvases] = useState<GlobalCanvasItem[]>([]);
  const [docs, setDocs] = useState<GlobalDocumentItem[]>([]);
  const [activeCanvas, setActiveCanvas] = useState<CanvasDocumentSummary | null>(null);

  const load = useCallback(
    async (isRefresh = false) => {
      if (isRefresh) setRefreshing(true);
      else setLoading(true);
      try {
        const [genRes, upRes, cvsRes, docRes] = await Promise.allSettled([
          workspace.listAllGeneratedFiles(),
          workspace.listAllChatUploads(),
          workspace.listAllCanvases(),
          workspace.listAllDocuments(),
        ]);
        if (genRes.status === 'fulfilled') setGenerated(genRes.value);
        if (upRes.status === 'fulfilled') setUploads(upRes.value);
        if (cvsRes.status === 'fulfilled') setCanvases(cvsRes.value);
        if (docRes.status === 'fulfilled') setDocs(docRes.value);
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [workspace]
  );

  useFocusEffect(
    useCallback(() => {
      if (user) void load(false);
    }, [load, user])
  );

  const items = useMemo<LibraryEntry[]>(() => {
    const out: LibraryEntry[] = [];
    for (const f of generated) {
      out.push({
        key: `gen-${f.id}`,
        kind: 'generated',
        id: f.id,
        name: f.filename || f.id,
        subtitle: f.format ? f.format.toUpperCase() : t('tabGenerated'),
        mimeType: f.mimeType || '',
        sizeBytes: f.sizeBytes,
        chatId: f.chatId,
        createdAt: f.createdAt,
        downloadPath: `/api/digby/generated-files/${encodeURIComponent(f.id)}/download`,
      });
    }
    for (const u of uploads) {
      out.push({
        key: `up-${u.id}`,
        kind: 'uploads',
        id: u.id,
        name: u.filename || u.id,
        subtitle: t('tabUploads'),
        mimeType: u.mimeType || '',
        sizeBytes: u.sizeBytes,
        chatId: u.chatId,
        createdAt: u.createdAt,
        downloadPath: `/api/digby/files/${encodeURIComponent(u.id)}/download`,
      });
    }
    for (const c of canvases) {
      out.push({
        key: `cvs-${c.id}`,
        kind: 'canvases',
        id: c.id,
        name: c.title || t('untitledCanvas'),
        subtitle: c.chat?.title || c.type || t('tabCanvases'),
        mimeType: 'text/markdown',
        chatId: c.chatId ?? c.chat?.id ?? null,
        createdAt: c.updatedAt || c.createdAt,
        canvas: c,
      });
    }
    for (const d of docs) {
      out.push({
        key: `doc-${d.id}`,
        kind: 'docs',
        id: d.id,
        name: d.name,
        subtitle: d.project?.name || t('tabDocs'),
        mimeType: d.mimeType || 'application/octet-stream',
        createdAt: d.createdAt,
      });
    }

    const q = query.trim().toLowerCase();
    return out
      .filter((it) => (tab === 'all' ? true : it.kind === tab))
      .filter((it) => !q || it.name.toLowerCase().includes(q) || it.subtitle.toLowerCase().includes(q))
      .sort((a, b) => {
        const ta = a.createdAt ? Date.parse(a.createdAt) : 0;
        const tb = b.createdAt ? Date.parse(b.createdAt) : 0;
        return tb - ta;
      });
  }, [canvases, docs, generated, query, t, tab, uploads]);

  if (user === undefined) return <Redirect href="/sign-in" />;

  const handleOpen = async (item: LibraryEntry) => {
    void Haptics.selectionAsync().catch(() => {});
    if (item.kind === 'canvases') {
      setBusyId(item.key);
      try {
        const full = await workspace.getCanvas(item.id);
        setActiveCanvas(full);
      } catch {
        if (item.canvas) setActiveCanvas(item.canvas);
      } finally {
        setBusyId(null);
      }
      return;
    }
    if (item.downloadPath) {
      setBusyId(item.key);
      try {
        await downloadAndPreviewFile({
          api,
          serverUrl,
          pathOrUrl: item.downloadPath,
          filename: ensureFileExtension(item.name, { mimeType: item.mimeType }),
          mimeType: item.mimeType,
          cacheKey: item.key,
        });
      } catch {
        Alert.alert(tc('errorTitle'), t('previewFailed'));
      } finally {
        setBusyId(null);
      }
      return;
    }
    if (item.chatId) {
      router.push(`/chat/${item.chatId}`);
    }
  };

  const handleDelete = (item: LibraryEntry) => {
    if (item.kind === 'docs') return;
    Alert.alert(t('deleteTitle'), t('deleteBody', { name: item.name }), [
      { text: tc('cancel'), style: 'cancel' },
      {
        text: ts('deleteChat'),
        style: 'destructive',
        onPress: () => {
          void (async () => {
            try {
              if (item.kind === 'generated') {
                await workspace.deleteGeneratedFile(item.id);
                setGenerated((prev) => prev.filter((x) => x.id !== item.id));
              } else if (item.kind === 'uploads') {
                await workspace.deleteChatUpload(item.id);
                setUploads((prev) => prev.filter((x) => x.id !== item.id));
              } else if (item.kind === 'canvases') {
                await workspace.deleteCanvas(item.id);
                setCanvases((prev) => prev.filter((x) => x.id !== item.id));
              }
            } catch {
              Alert.alert(tc('errorTitle'), t('deleteFailed'));
            }
          })();
        },
      },
    ]);
  };

  const renderIcon = (item: LibraryEntry) => {
    if (item.kind === 'canvases') return <LayoutTemplate size={18} color={colors.accent} strokeWidth={1.85} />;
    const mediaKind = classifyMediaMime(item.mimeType);
    if (mediaKind === 'image') return <ImageIcon size={18} color={colors.accent} strokeWidth={1.85} />;
    if (mediaKind === 'video') return <Film size={18} color="#8B5CF6" strokeWidth={1.85} />;
    if (mediaKind === 'audio') return <Volume2 size={18} color={colors.textMuted} strokeWidth={1.85} />;
    const lower = item.name.toLowerCase();
    if (lower.endsWith('.csv') || lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
      return <FileSpreadsheet size={18} color="#16A34A" strokeWidth={1.85} />;
    }
    if (lower.endsWith('.json') || lower.endsWith('.ts') || lower.endsWith('.py') || lower.endsWith('.js')) {
      return <FileCode2 size={18} color="#2563EB" strokeWidth={1.85} />;
    }
    return <FileText size={18} color={colors.textMuted} strokeWidth={1.85} />;
  };

  const tabs: readonly { id: FilterTab; label: string; count: number }[] = [
    { id: 'all', label: t('tabAll'), count: generated.length + uploads.length + canvases.length + docs.length },
    { id: 'generated', label: t('tabGenerated'), count: generated.length },
    { id: 'uploads', label: t('tabUploads'), count: uploads.length },
    { id: 'canvases', label: t('tabCanvases'), count: canvases.length },
    { id: 'docs', label: t('tabDocs'), count: docs.length },
  ];

  return (
    <View style={[styles.root, { backgroundColor: colors.bg }]}>
      <View style={styles.searchWrap}>
        <View style={[styles.searchBox, { backgroundColor: colors.raised, borderColor: colors.border }]}>
          <Search size={16} color={colors.textFaint} strokeWidth={1.8} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder={t('searchPlaceholder')}
            placeholderTextColor={colors.textFaint}
            style={[styles.searchInput, { color: colors.text }]}
            returnKeyType="search"
          />
          {query ? (
            <Pressable onPress={() => setQuery('')} hitSlop={8}>
              <X size={15} color={colors.textFaint} strokeWidth={2} />
            </Pressable>
          ) : null}
        </View>

        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.tabsRow}>
          {tabs.map((tb) => {
            const active = tab === tb.id;
            return (
              <Pressable
                key={tb.id}
                onPress={() => setTab(tb.id)}
                style={[
                  styles.tabPill,
                  {
                    backgroundColor: active ? colors.send : colors.raised,
                    borderColor: active ? colors.send : colors.border,
                  },
                ]}
              >
                <Text style={[styles.tabPillText, { color: active ? colors.sendInk : colors.textMuted }]}>
                  {tb.label} ({tb.count})
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      </View>

      {loading ? (
        <View style={styles.center}>
          <DigbySpinner size={34} />
        </View>
      ) : (
        <FlatList
          data={items}
          keyExtractor={(it) => it.key}
          contentContainerStyle={styles.listContent}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void load(true)} />}
          ListEmptyComponent={
            <View style={styles.emptyBox}>
              <Text style={[styles.emptyTitle, { color: colors.text }]}>{t('emptyTitle')}</Text>
              <Text style={[styles.emptyBody, { color: colors.textMuted }]}>{t('emptyBody')}</Text>
            </View>
          }
          renderItem={({ item }) => (
            <Pressable
              onPress={() => void handleOpen(item)}
              style={({ pressed }) => [
                styles.rowCard,
                {
                  backgroundColor: pressed ? colors.hover : colors.raised,
                  borderColor: colors.border,
                },
              ]}
            >
              <View style={[styles.iconBadge, { backgroundColor: colors.bg2 }]}>{renderIcon(item)}</View>
              <View style={styles.rowBody}>
                <Text style={[styles.rowTitle, { color: colors.text }]} numberOfLines={1}>
                  {item.name}
                </Text>
                <Text style={[styles.rowMeta, { color: colors.textFaint }]} numberOfLines={1}>
                  {[
                    item.subtitle,
                    item.sizeBytes ? formatBytes(item.sizeBytes) : null,
                    item.createdAt ? relativeTime(item.createdAt, new Date(), locale, tc('justNow')) : null,
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </Text>
              </View>
              {busyId === item.key ? (
                <DigbySpinner size={18} />
              ) : (
                <View style={styles.rowActions}>
                  {item.chatId ? (
                    <Pressable
                      onPress={() => router.push(`/chat/${item.chatId}`)}
                      hitSlop={8}
                      style={styles.iconAction}
                      accessibilityLabel={t('openChat')}
                    >
                      <MessageSquare size={16} color={colors.textMuted} strokeWidth={1.8} />
                    </Pressable>
                  ) : null}
                  {item.kind !== 'docs' ? (
                    <Pressable
                      onPress={() => handleDelete(item)}
                      hitSlop={8}
                      style={styles.iconAction}
                      accessibilityLabel={ts('deleteChat')}
                    >
                      <Trash2 size={16} color={colors.textFaint} strokeWidth={1.8} />
                    </Pressable>
                  ) : null}
                </View>
              )}
            </Pressable>
          )}
        />
      )}

      <CanvasViewerModal
        canvas={activeCanvas}
        onClose={() => setActiveCanvas(null)}
        renderMarkdown={(content) => (
          <RichMarkdownView
            markdown={content}
            resetKey={`files-canvas-${activeCanvas?.id ?? 'v'}-${activeCanvas?.version ?? 1}`}
          />
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  searchWrap: { paddingHorizontal: 16, paddingTop: 10, paddingBottom: 8, gap: 10 },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 12,
    paddingHorizontal: 12,
    height: 40,
  },
  searchInput: { flex: 1, fontSize: 15, paddingVertical: 0 },
  tabsRow: { flexDirection: 'row', gap: 8, paddingRight: 8 },
  tabPill: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  tabPillText: { fontSize: 13, fontWeight: '500' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  listContent: { padding: 16, paddingTop: 4, gap: 10, paddingBottom: 40 },
  rowCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    padding: 12,
  },
  iconBadge: {
    width: 38,
    height: 38,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  rowBody: { flex: 1, gap: 2 },
  rowTitle: { fontSize: 15, fontWeight: '500' },
  rowMeta: { fontSize: 12.5 },
  rowActions: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  iconAction: { padding: 6 },
  emptyBox: { paddingVertical: 64, paddingHorizontal: 24, alignItems: 'center', gap: 8 },
  emptyTitle: { fontSize: 17, fontWeight: '600', textAlign: 'center' },
  emptyBody: { fontSize: 14, lineHeight: 20, textAlign: 'center' },
});
