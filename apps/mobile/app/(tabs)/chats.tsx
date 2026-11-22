/**
 * Chats (M0, SUP-8 polish): the crossmodel chat list, pull-to-refresh, new
 * chat, offline and error states.
 */

import React, { useCallback, useState } from 'react';
import { ActivityIndicator, FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { useFocusEffect, useNavigation, useRouter } from 'expo-router';
import type { CrossModelChat } from '@digby/api';
import { useAuth } from '../../lib/auth-context';
import { useTheme } from '../../lib/theme';
import { useLocale, useT } from '../../lib/i18n';
import { relativeTime } from '../../lib/format';
import { useOnline } from '../../lib/network';
import { useOnForeground } from '../../lib/app-sync';
import { CenteredState, OfflineBanner } from '../../components/ui';

export default function Chats() {
  const { crossChats } = useAuth();
  const router = useRouter();
  const navigation = useNavigation();
  const { colors } = useTheme();
  const t = useT('chats');
  const tc = useT('common');
  const locale = useLocale();
  const online = useOnline();
  const [list, setList] = useState<CrossModelChat[] | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [refreshing, setRefreshing] = useState(false);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    try {
      // The SSE stream targets crossModelChat rows — list THAT surface.
      setList(await crossChats.list({ page: 1, limit: 50 }));
      setError(undefined);
    } catch {
      setError(online ? t('loadFailed') : tc('offlineError'));
    }
  }, [crossChats, online, t, tc]);

  useFocusEffect(
    useCallback(() => {
      void load();
    }, [load])
  );
  useOnForeground(() => void load());

  const newChat = useCallback(async () => {
    if (creating) return;
    setCreating(true);
    try {
      const chat = await crossChats.create({ title: t('newChat') });
      router.push(`/chat/${chat.id}`);
    } catch {
      setError(t('createFailed'));
    } finally {
      setCreating(false);
    }
  }, [creating, crossChats, router, t]);

  React.useLayoutEffect(() => {
    navigation.setOptions({
      headerRight: () => (
        <Pressable onPress={newChat} accessibilityRole="button" accessibilityLabel={t('newChat')} disabled={creating} style={styles.headerButton}>
          {creating ? <ActivityIndicator size="small" color={colors.onHeader} /> : <Text style={[styles.plus, { color: colors.onHeader }]}>＋</Text>}
        </Pressable>
      ),
    });
  }, [navigation, newChat, creating, colors.onHeader, t]);

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <OfflineBanner visible={!online} />
      <FlatList
        data={list ?? []}
        keyExtractor={(item) => item.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.accent} colors={[colors.accent]} />}
        contentContainerStyle={list?.length ? undefined : styles.grow}
        ListEmptyComponent={
          error && list === null ? (
            <CenteredState title={tc('errorTitle')} body={error} actionLabel={tc('retry')} onAction={() => void load()} />
          ) : list === null ? (
            <CenteredState loading />
          ) : (
            <CenteredState title={t('emptyTitle')} body={t('emptyBody')} actionLabel={t('newChat')} onAction={() => void newChat()} />
          )
        }
        renderItem={({ item }) => (
          <Pressable
            style={({ pressed }) => [styles.row, { borderBottomColor: colors.border, backgroundColor: pressed ? colors.surfaceAlt : colors.bg }]}
            onPress={() => router.push(`/chat/${item.id}`)}
            accessibilityRole="button"
            accessibilityLabel={t('openA11y', { title: item.title })}
          >
            <Text style={[styles.rowTitle, { color: colors.text }]} numberOfLines={1}>
              {item.title}
            </Text>
            {item.lastMessage ? (
              <Text style={[styles.rowPreview, { color: colors.textMuted }]} numberOfLines={2}>
                {item.lastMessage}
              </Text>
            ) : null}
            <Text style={[styles.rowMeta, { color: colors.textFaint }]}>
              {[t('messages', { count: item.messageCount ?? 0 }), relativeTime(item.updatedAt ?? null, new Date(), locale, tc('justNow'))].filter(Boolean).join(' · ')}
            </Text>
          </Pressable>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  grow: { flexGrow: 1 },
  headerButton: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  plus: { fontSize: 24, fontWeight: '600' },
  row: { paddingHorizontal: 16, paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth, gap: 2 },
  rowTitle: { fontSize: 16, fontWeight: '600' },
  rowPreview: { fontSize: 14 },
  rowMeta: { fontSize: 12, marginTop: 4 },
});
