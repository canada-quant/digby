/**
 * Notes (/notes) — native twin of frontend/app/digby/notes/NotesView.tsx.
 * Browse, search, create, edit, pin/unpin, and delete markdown notes Digby can read & edit.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Redirect, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { Pin, Plus, Search, Trash2, X } from 'lucide-react-native';
import type { NoteDetail, NoteSummary } from '@digby/api';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useLocale, useT } from '../lib/i18n';
import { relativeTime } from '../lib/format';
import { computePageSheetKeyboardOffset } from '../lib/keyboard-avoidance';
import { Button, CenteredState } from '../components/ui';
import { DigbySpinner } from '../components/DigbySpinner';

export default function NotesScreen() {
  const { note: initialNoteParam } = useLocalSearchParams<{ note?: string }>();
  const { user, notes } = useAuth();
  const openedParamRef = useRef<string | null>(null);
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const locale = useLocale();
  const t = useT('notes');
  const tc = useT('common');

  const [list, setList] = useState<NoteSummary[] | null>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | undefined>();
  const [refreshing, setRefreshing] = useState(false);

  // Full-screen editor modal
  const [editorMode, setEditorMode] = useState<'new' | NoteDetail | null>(null);
  const [loadingNote, setLoadingNote] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [folderDraft, setFolderDraft] = useState('');
  const [bodyDraft, setBodyDraft] = useState('');
  const [pinnedDraft, setPinnedDraft] = useState(false);
  const [saving, setSaving] = useState(false);

  const load = useCallback(
    async (q = query) => {
      try {
        const res = await notes.list({ q: q.trim() || undefined, limit: 100 });
        setList(res.notes);
        setError(undefined);
      } catch {
        setError(t('loadFailed'));
      }
    },
    [notes, query, t]
  );

  useFocusEffect(
    useCallback(() => {
      if (user) void load();
    }, [load, user])
  );

  // Auto-open a note when navigated here via /notes?note=<id> from a chat card or link
  useEffect(() => {
    const targetId = typeof initialNoteParam === 'string' ? initialNoteParam.trim() : '';
    if (!user || !targetId || openedParamRef.current === targetId) return;
    openedParamRef.current = targetId;
    setLoadingNote(true);
    void notes
      .get(targetId)
      .then((detail) => {
        setTitleDraft(detail.title);
        setFolderDraft(detail.folder ?? '');
        setBodyDraft(detail.body ?? '');
        setPinnedDraft(!!detail.pinned);
        setEditorMode(detail);
      })
      .catch(() => {})
      .finally(() => setLoadingNote(false));
  }, [initialNoteParam, notes, user]);

  if (user === undefined) return <Redirect href="/sign-in" />;

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const openNew = () => {
    setTitleDraft('');
    setFolderDraft('');
    setBodyDraft('');
    setPinnedDraft(false);
    setEditorMode('new');
  };

  const openNote = async (summary: NoteSummary) => {
    setLoadingNote(true);
    try {
      const detail = await notes.get(summary.id);
      setTitleDraft(detail.title);
      setFolderDraft(detail.folder ?? '');
      setBodyDraft(detail.body ?? '');
      setPinnedDraft(!!detail.pinned);
      setEditorMode(detail);
    } catch {
      Alert.alert(tc('errorTitle'), t('loadFailed'));
    } finally {
      setLoadingNote(false);
    }
  };

  const saveNote = async () => {
    if (saving) return;
    setSaving(true);
    const payload = {
      title: titleDraft.trim() || t('newNote'),
      folder: folderDraft.trim() || null,
      body: bodyDraft,
      pinned: pinnedDraft,
    };
    try {
      if (editorMode === 'new') {
        await notes.create(payload);
      } else if (editorMode) {
        await notes.update(editorMode.id, payload);
      }
      setEditorMode(null);
      await load();
    } catch {
      Alert.alert(tc('errorTitle'), t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const deleteNote = (noteId: string) => {
    Alert.alert(t('deleteTitle'), t('deleteBody'), [
      { text: tc('cancel'), style: 'cancel' },
      {
        text: tc('done'),
        style: 'destructive',
        onPress: async () => {
          try {
            await notes.remove(noteId);
            setEditorMode(null);
            setList((prev) => (prev ?? []).filter((n) => n.id !== noteId));
          } catch {
            Alert.alert(tc('errorTitle'), t('deleteFailed'));
          }
        },
      },
    ]);
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <View style={styles.topBar}>
        <View style={[styles.searchBox, { backgroundColor: colors.raised, borderColor: colors.border }]}>
          <Search size={15} color={colors.textFaint} strokeWidth={1.75} />
          <TextInput
            value={query}
            onChangeText={(v) => {
              setQuery(v);
              void load(v);
            }}
            placeholder={t('searchPlaceholder')}
            placeholderTextColor={colors.textFaint}
            style={[styles.searchInput, { color: colors.text }]}
          />
          {query ? (
            <Pressable
              onPress={() => {
                setQuery('');
                void load('');
              }}
              hitSlop={8}
            >
              <X size={15} color={colors.textFaint} />
            </Pressable>
          ) : null}
        </View>
        <Pressable onPress={openNew} style={[styles.addBtn, { backgroundColor: colors.send }]} accessibilityRole="button" accessibilityLabel={t('newNote')}>
          <Plus size={18} color={colors.sendInk} strokeWidth={2.25} />
        </Pressable>
      </View>

      {loadingNote ? (
        <View style={styles.loadingRow}>
          <DigbySpinner size={24} />
        </View>
      ) : null}

      <FlatList
        data={list ?? []}
        keyExtractor={(n) => n.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.accent} />}
        contentContainerStyle={list?.length ? styles.list : styles.grow}
        ListEmptyComponent={
          error && list === null ? (
            <CenteredState title={tc('errorTitle')} body={error} actionLabel={tc('retry')} onAction={() => void load()} />
          ) : list === null ? (
            <CenteredState loading />
          ) : (
            <CenteredState title={t('emptyTitle')} body={t('emptyBody')} actionLabel={t('newNote')} onAction={openNew} />
          )
        }
        renderItem={({ item }) => (
          <Pressable
            onPress={() => void openNote(item)}
            style={({ pressed }) => [
              styles.card,
              { backgroundColor: colors.raised, borderColor: colors.border, opacity: pressed ? 0.85 : 1 },
            ]}
          >
            <View style={styles.noteHeader}>
              <Text style={[styles.noteTitle, { color: colors.text }]} numberOfLines={1}>
                {item.title || t('newNote')}
              </Text>
              {item.pinned ? <Pin size={13} color={colors.textFaint} strokeWidth={2} /> : null}
            </View>
            {item.excerpt ? (
              <Text style={[styles.excerpt, { color: colors.textMuted }]} numberOfLines={2}>
                {item.excerpt}
              </Text>
            ) : null}
            <Text style={[styles.meta, { color: colors.textFaint }]}>
              {[item.folder, relativeTime(item.updatedAt, new Date(), locale, tc('justNow'))].filter(Boolean).join(' · ')}
            </Text>
          </Pressable>
        )}
      />

      <Modal visible={!!editorMode} animationType="slide" presentationStyle="pageSheet" onRequestClose={() => setEditorMode(null)}>
        <KeyboardAvoidingView
          style={[
            styles.editorScreen,
            { backgroundColor: colors.bg, paddingTop: Platform.OS === 'ios' ? 14 : Math.max(insets.top, 14) },
          ]}
          behavior="padding"
          keyboardVerticalOffset={computePageSheetKeyboardOffset(Platform.OS, insets.top)}
        >
          <View style={[styles.editorBar, { borderBottomColor: colors.border }]}>
            <Pressable onPress={() => setEditorMode(null)} style={styles.iconBtn} hitSlop={8}>
              <X size={20} color={colors.textMuted} strokeWidth={2} />
            </Pressable>
            <View style={styles.editorActions}>
              <Pressable
                onPress={() => setPinnedDraft((v) => !v)}
                style={[styles.iconBtn, pinnedDraft && { backgroundColor: colors.hover }]}
                hitSlop={6}
              >
                <Pin size={17} color={pinnedDraft ? colors.text : colors.textFaint} strokeWidth={2} />
              </Pressable>
              {editorMode && editorMode !== 'new' ? (
                <Pressable onPress={() => deleteNote(editorMode.id)} style={styles.iconBtn} hitSlop={6}>
                  <Trash2 size={17} color={colors.danger} strokeWidth={1.75} />
                </Pressable>
              ) : null}
              <Button label={tc('save')} onPress={() => void saveNote()} busy={saving} style={{ minHeight: 36, paddingVertical: 6 }} />
            </View>
          </View>

          <View style={[styles.editorBody, { paddingBottom: Math.max(insets.bottom, 20) }]}>
            <TextInput
              value={titleDraft}
              onChangeText={setTitleDraft}
              placeholder={t('titlePlaceholder')}
              placeholderTextColor={colors.textFaint}
              style={[styles.titleInput, { color: colors.text }]}
            />
            <TextInput
              value={folderDraft}
              onChangeText={setFolderDraft}
              placeholder={t('folderPlaceholder')}
              placeholderTextColor={colors.textFaint}
              style={[styles.folderInput, { color: colors.textMuted, borderBottomColor: colors.border }]}
            />
            <TextInput
              value={bodyDraft}
              onChangeText={setBodyDraft}
              placeholder={t('bodyPlaceholder')}
              placeholderTextColor={colors.textFaint}
              multiline
              textAlignVertical="top"
              style={[styles.markdownInput, { color: colors.text }]}
            />
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  grow: { flexGrow: 1 },
  topBar: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingTop: 10, paddingBottom: 6 },
  searchBox: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderRadius: 999, paddingHorizontal: 14, minHeight: 40 },
  searchInput: { flex: 1, fontSize: 14.5, paddingVertical: 6 },
  addBtn: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  loadingRow: { alignItems: 'center', paddingVertical: 6 },
  list: { padding: 14, gap: 10, paddingBottom: 32 },
  card: { borderWidth: 1, borderRadius: 14, padding: 14, gap: 5 },
  noteHeader: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  noteTitle: { fontSize: 15.5, fontWeight: '600', flex: 1 },
  excerpt: { fontSize: 13.5, lineHeight: 19 },
  meta: { fontSize: 12, marginTop: 2 },
  editorScreen: { flex: 1 },
  editorBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 14, paddingBottom: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  editorActions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  iconBtn: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  editorBody: { flex: 1, paddingHorizontal: 18, paddingTop: 14, gap: 10 },
  titleInput: { fontSize: 22, fontWeight: '700' },
  folderInput: { fontSize: 13.5, paddingBottom: 10, borderBottomWidth: StyleSheet.hairlineWidth },
  markdownInput: { flex: 1, fontSize: 15.5, lineHeight: 23, paddingTop: 6 },
});
