/**
 * Your suggestions (/suggestions) — ticket 9fb40fc7.
 * Phone-only twin of the web Account → Feedback "your submissions" list: the
 * caller's own feature-request / bug / feedback tickets (GET /api/digby/feature-requests)
 * with a status chip, dates, and Digby's reply when present.
 */

import React, { useCallback, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { Redirect, useFocusEffect } from 'expo-router';
import type { FeatureRequest } from '@digby/api';
import { fetchFeatureRequests } from '@digby/api';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useLocale, useT } from '../lib/i18n';
import { shortDateTime } from '../lib/format';
import {
  filterSuggestions,
  suggestionAdminNote,
  suggestionCountsSummary,
  suggestionStatus,
  type SuggestionFilter,
  type SuggestionStatusTone,
} from '../lib/suggestions';
import { CenteredState } from '../components/ui';

type ListResult = Awaited<ReturnType<ReturnType<typeof fetchFeatureRequests>['list']>>;

export default function SuggestionsScreen() {
  const { user, api } = useAuth();
  const { colors } = useTheme();
  const locale = useLocale();
  const t = useT('suggestions');
  const tc = useT('common');

  const [result, setResult] = useState<ListResult | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState<SuggestionFilter>('all');

  const load = useCallback(async () => {
    try {
      const res = await fetchFeatureRequests(api).list();
      setResult(res);
      setError(undefined);
    } catch {
      setError(t('loadFailed'));
    }
  }, [api, t]);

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

  const rows = filterSuggestions(result?.requests, filter);

  const summary = suggestionCountsSummary(result?.counts, {
    open: (n) => t('openCount', { count: n }),
    inProgress: (n) => t('inProgressCount', { count: n }),
    done: (n) => t('doneCount', { count: n }),
  });

  const filters: Array<{ key: SuggestionFilter; label: string }> = [
    { key: 'all', label: t('filterAll') },
    { key: 'active', label: t('filterActive') },
    { key: 'done', label: t('filterDone') },
  ];

  const chipBg: Record<SuggestionStatusTone, string> = {
    neutral: colors.hover,
    active: colors.accentSoft,
    pending: colors.hover,
    success: colors.accentSoft,
    reopened: colors.dangerSoft,
  };
  const chipInk: Record<SuggestionStatusTone, string> = {
    neutral: colors.text,
    active: colors.accent,
    pending: colors.textMuted,
    success: colors.success,
    reopened: colors.danger,
  };

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <FlatList
        data={rows}
        keyExtractor={(r) => r.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.accent} />}
        contentContainerStyle={result?.requests.length ? styles.list : styles.grow}
        ListHeaderComponent={
          <View style={styles.headerBlock}>
            <Text style={[styles.intro, { color: colors.textMuted }]}>{t('intro')}</Text>
            {summary ? <Text style={[styles.summary, { color: colors.text }]}>{summary}</Text> : null}
            {result?.truncated ? (
              <Text style={[styles.muted, { color: colors.textFaint }]}>{t('truncatedNotice')}</Text>
            ) : null}
            <View style={styles.filterRow}>
              {filters.map((f) => {
                const on = f.key === filter;
                return (
                  <Pressable
                    key={f.key}
                    onPress={() => setFilter(f.key)}
                    accessibilityRole="button"
                    accessibilityState={{ selected: on }}
                    style={({ pressed }) => [
                      styles.chip,
                      { backgroundColor: on ? colors.send : colors.raised, borderColor: colors.border, opacity: pressed ? 0.8 : 1 },
                    ]}
                  >
                    <Text style={[styles.chipText, { color: on ? colors.sendInk : colors.text }]}>{f.label}</Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        }
        ListEmptyComponent={
          error && result === null ? (
            <CenteredState title={tc('errorTitle')} body={error} actionLabel={tc('retry')} onAction={() => void load()} />
          ) : result === null ? (
            <CenteredState loading />
          ) : (
            <CenteredState title={t('emptyTitle')} body={t('emptyBody')} />
          )
        }
        renderItem={({ item }) => {
          const status = suggestionStatus(item.status);
          const note = suggestionAdminNote(item.adminNote);
          const submitted = shortDateTime(item.createdAt, locale);
          const updated = item.updatedAt && item.updatedAt !== item.createdAt ? shortDateTime(item.updatedAt, locale) : null;
          return (
            <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.border }]}>
              <View style={styles.titleRow}>
                <Text style={[styles.title, { color: colors.text }]} numberOfLines={2}>
                  {item.title}
                </Text>
                <View style={[styles.statusChip, { backgroundColor: chipBg[status.tone] }]}>
                  <Text style={[styles.statusText, { color: chipInk[status.tone] }]}>{t(status.key)}</Text>
                </View>
              </View>
              <View style={styles.metaRow}>
                {submitted ? <Text style={[styles.muted, { color: colors.textMuted }]}>{t('submittedOn', { date: submitted })}</Text> : null}
                {updated ? (
                  <Text style={[styles.muted, { color: colors.textFaint }]}> · {t('updatedOn', { date: updated })}</Text>
                ) : null}
              </View>
              {note ? (
                <View style={[styles.noteBox, { backgroundColor: colors.hover }]}>
                  <Text style={[styles.noteLabel, { color: colors.textMuted }]}>{t('adminNoteLabel')}</Text>
                  <Text style={[styles.note, { color: colors.text }]}>{note}</Text>
                </View>
              ) : null}
            </View>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  list: { padding: 14, paddingBottom: 28 },
  grow: { flex: 1, padding: 14, justifyContent: 'center' },
  headerBlock: { paddingBottom: 12, gap: 8 },
  intro: { fontSize: 14, lineHeight: 20 },
  summary: { fontSize: 15, fontWeight: '600' },
  muted: { fontSize: 13 },
  filterRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 2 },
  chip: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999, borderWidth: StyleSheet.hairlineWidth },
  chipText: { fontSize: 13, fontWeight: '600' },
  card: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 12, padding: 14, marginBottom: 10, gap: 8 },
  titleRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  title: { flex: 1, fontSize: 15, fontWeight: '600', lineHeight: 20 },
  statusChip: { paddingHorizontal: 9, paddingVertical: 3, borderRadius: 999, alignSelf: 'flex-start' },
  statusText: { fontSize: 12, fontWeight: '600' },
  metaRow: { flexDirection: 'row', flexWrap: 'wrap' },
  noteBox: { borderRadius: 10, padding: 10, gap: 2 },
  noteLabel: { fontSize: 11, fontWeight: '600', textTransform: 'uppercase', letterSpacing: 0.4 },
  note: { fontSize: 14, lineHeight: 19 },
});
