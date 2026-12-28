/**
 * TemplatePickerSheet — native twin of frontend/app/digby/components/TemplatePickerDialog.tsx.
 * Lists Your templates, Shared with you, Gallery, and Shared with team; tapping one
 * creates a new chat seeded from that template via POST /api/digby/chats/from-template/:id.
 */

import React, { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MessageSquarePlus, Search, Users, X } from 'lucide-react-native';
import type { StartedFromTemplate, TemplateItem, TemplateLists } from '@digby/api';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';
import { DigbySpinner } from './DigbySpinner';

export interface TemplatePickerSheetProps {
  visible: boolean;
  onClose: () => void;
  onStarted: (started: StartedFromTemplate) => void;
}

type GroupKey = 'mine' | 'shared' | 'gallery' | 'team';

export function TemplatePickerSheet({ visible, onClose, onStarted }: TemplatePickerSheetProps) {
  const { templates } = useAuth();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const t = useT('templates');
  const tc = useT('common');

  const [lists, setLists] = useState<TemplateLists | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [query, setQuery] = useState('');
  const [startingId, setStartingId] = useState<string | null>(null);

  const load = () => {
    setLoading(true);
    setError(false);
    templates
      .list()
      .then((res) => setLists(res))
      .catch(() => setError(true))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    if (!visible) {
      setQuery('');
      return;
    }
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);

  const groups = useMemo(() => {
    const keys: GroupKey[] = ['mine', 'shared', 'gallery', 'team'];
    const q = query.trim().toLowerCase();
    return keys
      .map((key) => {
        const items = (lists?.[key] ?? []).filter(
          (item) =>
            !q ||
            item.name.toLowerCase().includes(q) ||
            item.description.toLowerCase().includes(q) ||
            item.ownerName.toLowerCase().includes(q)
        );
        return { key, items };
      })
      .filter((g) => g.items.length > 0);
  }, [lists, query]);

  const labelForGroup = (key: GroupKey) => {
    switch (key) {
      case 'mine':
        return t('groupMine');
      case 'shared':
        return t('groupShared');
      case 'gallery':
        return t('groupGallery');
      case 'team':
        return t('groupTeam');
    }
  };

  const handlePick = async (item: TemplateItem) => {
    if (startingId) return;
    setStartingId(item.id);
    try {
      const started = await templates.startFromTemplate(item.id);
      onClose();
      onStarted(started);
    } catch {
      Alert.alert(tc('errorTitle'), t('startFailed'));
    } finally {
      setStartingId(null);
    }
  };

  const totalCount =
    (lists?.mine.length ?? 0) +
    (lists?.shared.length ?? 0) +
    (lists?.gallery.length ?? 0) +
    (lists?.team.length ?? 0);

  return (
    <Modal visible={visible} animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View
        style={[
          styles.screen,
          { backgroundColor: colors.bg, paddingTop: Platform.OS === 'ios' ? 10 : Math.max(insets.top, 14) },
        ]}
      >
        {Platform.OS === 'ios' ? (
          <View style={styles.grabberWrap}>
            <View style={[styles.grabber, { backgroundColor: colors.borderStrong }]} />
          </View>
        ) : null}
        <View style={[styles.header, { borderBottomColor: colors.border }]}>
          <View style={styles.headerText}>
            <Text style={[styles.title, { color: colors.text }]}>{t('title')}</Text>
            <Text style={[styles.subtitle, { color: colors.textFaint }]}>{t('subtitle')}</Text>
          </View>
          <Pressable
            onPress={onClose}
            style={({ pressed }) => [styles.closeBtn, pressed && { backgroundColor: colors.hover }]}
            accessibilityRole="button"
            accessibilityLabel={tc('close')}
            hitSlop={8}
          >
            <X size={20} color={colors.textMuted} strokeWidth={2} />
          </Pressable>
        </View>

        {totalCount > 0 ? (
          <View style={styles.searchWrap}>
            <View style={[styles.searchBox, { backgroundColor: colors.raised, borderColor: colors.border }]}>
              <Search size={16} color={colors.textFaint} strokeWidth={1.75} />
              <TextInput
                value={query}
                onChangeText={setQuery}
                placeholder={t('searchPlaceholder')}
                placeholderTextColor={colors.textFaint}
                style={[styles.searchInput, { color: colors.text }]}
              />
              {query ? (
                <Pressable onPress={() => setQuery('')} hitSlop={8}>
                  <X size={15} color={colors.textFaint} />
                </Pressable>
              ) : null}
            </View>
          </View>
        ) : null}

        <ScrollView contentContainerStyle={[styles.list, { paddingBottom: Math.max(insets.bottom, 24) }]}>
          {loading ? (
            <View style={styles.center}>
              <DigbySpinner size={38} />
            </View>
          ) : error ? (
            <View style={styles.center}>
              <Text style={[styles.emptyText, { color: colors.danger }]}>{t('loadFailed')}</Text>
              <Pressable onPress={load} style={[styles.retryBtn, { backgroundColor: colors.hover }]}>
                <Text style={[styles.retryText, { color: colors.text }]}>{tc('retry')}</Text>
              </Pressable>
            </View>
          ) : totalCount === 0 ? (
            <View style={styles.center}>
              <Text style={[styles.emptyText, { color: colors.textFaint }]}>{t('empty')}</Text>
            </View>
          ) : groups.length === 0 ? (
            <View style={styles.center}>
              <Text style={[styles.emptyText, { color: colors.textFaint }]}>{t('noMatch')}</Text>
            </View>
          ) : (
            groups.map((g) => (
              <View key={g.key} style={styles.group}>
                <Text style={[styles.groupTitle, { color: colors.textFaint }]}>{labelForGroup(g.key)}</Text>
                {g.items.map((item) => (
                  <Pressable
                    key={`${g.key}:${item.id}`}
                    disabled={!!startingId}
                    onPress={() => void handlePick(item)}
                    style={({ pressed }) => [
                      styles.card,
                      {
                        backgroundColor: pressed ? colors.hover : colors.raised,
                        borderColor: colors.border,
                        opacity: startingId && startingId !== item.id ? 0.5 : 1,
                      },
                    ]}
                  >
                    <View style={[styles.iconBox, { backgroundColor: colors.hover }]}>
                      {item.emoji ? (
                        <Text style={styles.emoji}>{item.emoji}</Text>
                      ) : item.kind === 'team' ? (
                        <Users size={16} color={colors.textMuted} strokeWidth={1.75} />
                      ) : (
                        <MessageSquarePlus size={16} color={colors.textMuted} strokeWidth={1.75} />
                      )}
                    </View>
                    <View style={styles.cardBody}>
                      <Text style={[styles.itemName, { color: colors.text }]} numberOfLines={1}>
                        {item.name}
                      </Text>
                      {item.description ? (
                        <Text style={[styles.itemDesc, { color: colors.textFaint }]} numberOfLines={2}>
                          {item.description}
                        </Text>
                      ) : null}
                    </View>
                    {startingId === item.id ? (
                      <DigbySpinner size={20} />
                    ) : null}
                  </Pressable>
                ))}
              </View>
            ))
          )}
        </ScrollView>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  grabberWrap: { alignItems: 'center', paddingBottom: 6 },
  grabber: { width: 36, height: 4, borderRadius: 2, opacity: 0.75 },
  header: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingBottom: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    gap: 12,
  },
  headerText: { flex: 1, gap: 4 },
  title: { fontSize: 18, fontWeight: '700' },
  subtitle: { fontSize: 13, lineHeight: 18 },
  closeBtn: { width: 36, height: 36, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  searchWrap: { paddingHorizontal: 16, paddingTop: 12 },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 14,
    minHeight: 40,
  },
  searchInput: { flex: 1, fontSize: 14.5, paddingVertical: 6 },
  list: { padding: 16, gap: 16 },
  center: { alignItems: 'center', justifyContent: 'center', paddingVertical: 36, gap: 10 },
  emptyText: { fontSize: 14, textAlign: 'center' },
  retryBtn: { borderRadius: 10, paddingHorizontal: 16, paddingVertical: 8 },
  retryText: { fontSize: 14, fontWeight: '600' },
  group: { gap: 8 },
  groupTitle: { fontSize: 12, fontWeight: '600', paddingHorizontal: 4 },
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    borderWidth: 1,
    borderRadius: 14,
    padding: 12,
  },
  iconBox: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emoji: { fontSize: 17 },
  cardBody: { flex: 1, gap: 2 },
  itemName: { fontSize: 14.5, fontWeight: '600' },
  itemDesc: { fontSize: 12.5, lineHeight: 17 },
});
