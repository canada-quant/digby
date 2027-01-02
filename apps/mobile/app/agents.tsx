/**
 * Agents (SUP-8): every named agent with its status, open findings, what is
 * waiting on you and its last activity. Pull to refresh; offline keeps the
 * last list. Tap → the agent's detail.
 */

import React, { useCallback, useState } from 'react';
import { FlatList, Pressable, RefreshControl, StyleSheet, Text, View } from 'react-native';
import { Redirect, useFocusEffect, useRouter } from 'expo-router';
import { ChevronRight, Sparkles } from 'lucide-react-native';
import type { WidgetSummaryAgent } from '@digby/api';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useLocale, useT } from '../lib/i18n';
import { relativeTime } from '../lib/format';
import { useOnline } from '../lib/network';
import { useOnForeground } from '../lib/app-sync';
import { readPinnedAgents, refreshWidgets } from '../lib/widget-sync';
import { CenteredState, Chip, OfflineBanner } from '../components/ui';
import AgentTemplatesSection from '../components/AgentTemplatesSection';

export default function Agents() {
  const { api, user } = useAuth();
  const router = useRouter();
  const { colors } = useTheme();
  const t = useT('agents');
  const tc = useT('common');
  const locale = useLocale();
  const online = useOnline();
  const [agents, setAgents] = useState<WidgetSummaryAgent[] | null>(null);
  const [pinned, setPinned] = useState<string[]>([]);
  const [error, setError] = useState<string | undefined>();
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    const summary = await refreshWidgets(api);
    setPinned(await readPinnedAgents());
    if (summary) {
      setAgents(summary.agents);
      setError(undefined);
    } else {
      setError(online ? t('loadFailed') : tc('offlineError'));
    }
  }, [api, online, t, tc]);

  useFocusEffect(
    useCallback(() => {
      if (user) void load();
    }, [load, user])
  );
  useOnForeground(() => {
    if (user) void load();
  });

  if (user === undefined) return <Redirect href="/sign-in" />;

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const statusLabel = (s: WidgetSummaryAgent['status']) =>
    s === 'active' ? t('statusActive') : s === 'stopped' ? t('statusStopped') : t('statusPaused');
  const sorted = (agents ?? []).slice().sort((a, b) => Number(pinned.includes(b.id)) - Number(pinned.includes(a.id)));

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <OfflineBanner visible={!online} />
      <FlatList
        data={sorted}
        keyExtractor={(a) => a.id}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.accent} colors={[colors.accent]} />}
        contentContainerStyle={[styles.list, !sorted.length && styles.grow]}
        ListHeaderComponent={<AgentTemplatesSection onOpenAgent={(agentId) => router.push(`/agent/${agentId}`)} />}
        ListEmptyComponent={
          error && agents === null ? (
            <CenteredState title={tc('errorTitle')} body={error} actionLabel={tc('retry')} onAction={() => void load()} />
          ) : agents === null ? (
            <CenteredState loading />
          ) : (
            <CenteredState title={t('emptyTitle')} body={t('emptyBody')} />
          )
        }
        renderItem={({ item }) => {
          const waiting = item.pendingApprovals + item.openQuestions;
          const when = relativeTime(item.lastActivityAt, new Date(), locale, tc('justNow'));
          const status = statusLabel(item.status);
          return (
            <Pressable
              onPress={() => router.push(`/agent/${item.id}`)}
              accessibilityRole="button"
              accessibilityLabel={t('openA11y', { name: item.name, status })}
              accessibilityHint={
                [
                  item.openFindings ? t('openFindings', { count: item.openFindings }) : null,
                  waiting ? t('waiting', { count: waiting }) : null,
                ]
                  .filter(Boolean)
                  .join(', ') || undefined
              }
              style={({ pressed }) => [
                styles.card,
                { backgroundColor: colors.raised, borderColor: colors.border, opacity: pressed ? 0.85 : 1 },
              ]}
            >
              <View style={styles.titleRow}>
                <View
                  style={[styles.iconBadge, { backgroundColor: colors.hover, borderColor: colors.border }]}
                  accessibilityElementsHidden
                  importantForAccessibility="no"
                >
                  <Sparkles size={15} color={colors.textMuted} strokeWidth={1.75} />
                </View>
                <Text style={[styles.name, { color: colors.text }]} numberOfLines={2}>
                  {item.name}
                </Text>
                {pinned.includes(item.id) ? <Chip label={t('pinned')} /> : null}
                <ChevronRight size={17} color={colors.textFaint} strokeWidth={1.75} />
              </View>
              <View style={styles.chips}>
                <Chip label={item.running ? t('running') : status} tone={item.status === 'active' ? 'accent' : 'warning'} />
                {item.role === 'manager' || item.role === 'collaborator' ? (
                  <Chip label={item.role === 'manager' ? t('roleManager') : t('roleCollaborator')} />
                ) : null}
                {item.openFindings ? <Chip label={t('openFindings', { count: item.openFindings })} /> : null}
                {waiting ? <Chip label={t('waiting', { count: waiting })} tone="danger" /> : null}
              </View>
              <Text style={[styles.meta, { color: colors.textFaint }]}>
                {when ? t('lastActivity', { when }) : t('noActivity')}
              </Text>
            </Pressable>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  grow: { flexGrow: 1 },
  list: { padding: 14, gap: 10 },
  card: { borderWidth: 1, borderRadius: 16, padding: 14, gap: 8 },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  iconBadge: { width: 32, height: 32, borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, alignItems: 'center', justifyContent: 'center' },
  name: { flex: 1, fontSize: 16.5, fontWeight: '600' },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  meta: { fontSize: 12.5 },
});
