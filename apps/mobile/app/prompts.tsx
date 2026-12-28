/**
 * Saved prompts (/prompts) — native twin of frontend/app/digby/account/PromptsTab.tsx.
 * Create, edit, and delete "/" slash commands usable in the chat composer.
 */

import React, { useCallback, useState } from 'react';
import {
  Alert,
  FlatList,
  KeyboardAvoidingView,
  Modal,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { Redirect, useFocusEffect } from 'expo-router';
import { Plus, Trash2 } from 'lucide-react-native';
import type { SavedPrompt } from '@digby/api';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';
import { Button, CenteredState } from '../components/ui';

export default function PromptsScreen() {
  const { user, prompts } = useAuth();
  const { colors } = useTheme();
  const t = useT('prompts');
  const tc = useT('common');

  const [list, setList] = useState<SavedPrompt[] | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [refreshing, setRefreshing] = useState(false);

  const [editing, setEditing] = useState<SavedPrompt | 'new' | null>(null);
  const [name, setName] = useState('');
  const [command, setCommand] = useState('');
  const [body, setBody] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await prompts.list();
      setList(res.prompts);
      setError(undefined);
    } catch {
      setError(t('loadFailed'));
    }
  }, [prompts, t]);

  useFocusEffect(
    useCallback(() => {
      if (user) void load();
    }, [load, user])
  );

  if (user === undefined) return <Redirect href="/sign-in" />;

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const openNew = () => {
    setName('');
    setCommand('');
    setBody('');
    setEditing('new');
  };

  const openEdit = (p: SavedPrompt) => {
    setName(p.name);
    setCommand(p.command);
    setBody(p.body);
    setEditing(p);
  };

  const save = async () => {
    const cleanCmd = command.trim().replace(/^\/+/, '').replace(/\s+/g, '-');
    if (!name.trim() || !cleanCmd || !body.trim() || saving) return;
    setSaving(true);
    try {
      if (editing === 'new') {
        await prompts.create({ name: name.trim(), command: cleanCmd, body: body.trim() });
      } else if (editing) {
        await prompts.update(editing.id, { name: name.trim(), command: cleanCmd, body: body.trim() });
      }
      setEditing(null);
      await load();
    } catch {
      Alert.alert(tc('errorTitle'), t('saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const remove = (p: SavedPrompt) => {
    Alert.alert(t('deleteTitle'), t('deleteBody'), [
      { text: tc('cancel'), style: 'cancel' },
      {
        text: tc('done'),
        style: 'destructive',
        onPress: async () => {
          try {
            await prompts.remove(p.id);
            setList((prev) => (prev ?? []).filter((x) => x.id !== p.id));
          } catch {
            Alert.alert(tc('errorTitle'), t('deleteFailed'));
          }
        },
      },
    ]);
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <FlatList
        data={list ?? []}
        keyExtractor={(p) => p.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.accent} />}
        contentContainerStyle={list?.length ? styles.list : styles.grow}
        ListHeaderComponent={
          <View style={styles.headerBlock}>
            <Text style={[styles.intro, { color: colors.textMuted }]}>{t('intro')}</Text>
            <Pressable onPress={openNew} style={[styles.pillBtn, { backgroundColor: colors.send, alignSelf: 'flex-start' }]}>
              <Plus size={15} color={colors.sendInk} strokeWidth={2.25} />
              <Text style={[styles.pillBtnText, { color: colors.sendInk }]}>{t('newPrompt')}</Text>
            </Pressable>
          </View>
        }
        ListEmptyComponent={
          error && list === null ? (
            <CenteredState title={tc('errorTitle')} body={error} actionLabel={tc('retry')} onAction={() => void load()} />
          ) : list === null ? (
            <CenteredState loading />
          ) : (
            <CenteredState title={t('emptyTitle')} body={t('emptyBody')} />
          )
        }
        renderItem={({ item }) => (
          <Pressable
            onPress={() => openEdit(item)}
            style={({ pressed }) => [
              styles.card,
              { backgroundColor: colors.raised, borderColor: colors.border, opacity: pressed ? 0.85 : 1 },
            ]}
          >
            <View style={{ flex: 1, gap: 4 }}>
              <View style={styles.titleRow}>
                <Text style={[styles.cmd, { color: colors.text, backgroundColor: colors.hover }]}>/{item.command}</Text>
                <Text style={[styles.name, { color: colors.text }]} numberOfLines={1}>
                  {item.name}
                </Text>
              </View>
              <Text style={[styles.bodyPreview, { color: colors.textMuted }]} numberOfLines={3}>
                {item.body}
              </Text>
            </View>
            <Pressable onPress={() => remove(item)} hitSlop={8} style={styles.delBtn}>
              <Trash2 size={16} color={colors.textFaint} strokeWidth={1.75} />
            </Pressable>
          </Pressable>
        )}
      />

      <Modal visible={!!editing} transparent animationType="fade" statusBarTranslucent onRequestClose={() => setEditing(null)}>
        <KeyboardAvoidingView style={[styles.dialogBackdrop, { backgroundColor: colors.backdrop }]} behavior="padding">
          <View style={[styles.dialogCard, { backgroundColor: colors.raised, borderColor: colors.border }]}>
            <Text style={[styles.dialogTitle, { color: colors.text }]}>{t('newPrompt')}</Text>
            <TextInput
              value={name}
              onChangeText={setName}
              placeholder={t('namePlaceholder')}
              placeholderTextColor={colors.textFaint}
              style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.bg }]}
            />
            <TextInput
              value={command}
              onChangeText={setCommand}
              placeholder={t('commandPlaceholder')}
              placeholderTextColor={colors.textFaint}
              autoCapitalize="none"
              autoCorrect={false}
              style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.bg }]}
            />
            <TextInput
              value={body}
              onChangeText={setBody}
              placeholder={t('bodyPlaceholder')}
              placeholderTextColor={colors.textFaint}
              multiline
              style={[styles.input, styles.textarea, { color: colors.text, borderColor: colors.border, backgroundColor: colors.bg }]}
            />
            <View style={styles.dialogActions}>
              <Button label={tc('cancel')} variant="secondary" onPress={() => setEditing(null)} />
              <Button
                label={tc('save')}
                onPress={() => void save()}
                busy={saving}
                disabled={!name.trim() || !command.trim() || !body.trim()}
              />
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  grow: { flexGrow: 1 },
  list: { padding: 14, gap: 10, paddingBottom: 32 },
  headerBlock: { padding: 14, paddingBottom: 6, gap: 10 },
  intro: { fontSize: 14, lineHeight: 20 },
  pillBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 9 },
  pillBtnText: { fontSize: 13.5, fontWeight: '600' },
  card: { flexDirection: 'row', alignItems: 'flex-start', gap: 10, borderWidth: 1, borderRadius: 14, padding: 14 },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  cmd: { fontSize: 12.5, fontWeight: '700', paddingHorizontal: 7, paddingVertical: 2, borderRadius: 6, overflow: 'hidden' },
  name: { fontSize: 15, fontWeight: '600', flex: 1 },
  bodyPreview: { fontSize: 13.5, lineHeight: 19 },
  delBtn: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  dialogBackdrop: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 20 },
  dialogCard: { width: '100%', maxWidth: 360, borderRadius: 16, borderWidth: 1, padding: 18, gap: 10 },
  dialogTitle: { fontSize: 17, fontWeight: '600' },
  input: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
  textarea: { minHeight: 110, textAlignVertical: 'top' },
  dialogActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8, marginTop: 4 },
});
