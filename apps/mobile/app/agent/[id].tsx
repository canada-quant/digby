/**
 * Agent detail (SUP-8): status with pause / resume, hand off work, the
 * activity feed and the open findings (done / dismiss / snooze), pin to the
 * launcher shortcuts. Opened from the Agents tab, a widget
 * (digby://agent/<id>), a notification (…?tab=findings|activity) or a
 * Shortcut.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, FlatList, KeyboardAvoidingView, Platform, Pressable, RefreshControl, Share, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useFocusEffect, useLocalSearchParams, useNavigation, useRouter } from 'expo-router';
import { ApiError, type AgentActivityItem, type AgentFinding, type NamedAgentDetail } from '@digby/api';
import { useAuth } from '../../lib/auth-context';
import { useTheme } from '../../lib/theme';
import { useLocale, useT } from '../../lib/i18n';
import { relativeTime, shortDateTime } from '../../lib/format';
import { useOnline } from '../../lib/network';
import { computeStackHeaderKeyboardOffset } from '../../lib/keyboard-avoidance';
import { useOnForeground, useOnTaskBoardChanged, emitTaskBoardChanged } from '../../lib/app-sync';
import { isAccountWatchSentinel } from '../../lib/action-feed-helpers';
import { togglePinned } from '../../lib/pinned-agents';
import { readPinnedAgents, refreshWidgets, savePinnedAgents } from '../../lib/widget-sync';
import { agentPackErrorMessage, agentPacksApi } from '../../lib/agent-packs';
import { Button, CenteredState, Chip, OfflineBanner } from '../../components/ui';
import AgentPinnedSkillsSection from '../../components/AgentPinnedSkillsSection';
import { packSummaryText } from '../../components/agent-pack-summary';

type Tab = 'activity' | 'findings';

export default function AgentDetail() {
  const { id, tab: tabParam } = useLocalSearchParams<{ id: string; tab?: string }>();
  const { agents, taskBoard, api } = useAuth();
  const router = useRouter();
  const navigation = useNavigation();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { width: winWidth, height: winHeight } = useWindowDimensions();
  const t = useT('agents');
  const th = useT('home');
  const tc = useT('common');
  const locale = useLocale();
  const online = useOnline();
  const [openingFindingId, setOpeningFindingId] = useState<string | null>(null);

  const [agent, setAgent] = useState<NamedAgentDetail | null>(null);
  const [loadError, setLoadError] = useState<string | undefined>();
  const [notFound, setNotFound] = useState(false);
  const [tab, setTab] = useState<Tab>(tabParam === 'findings' ? 'findings' : 'activity');
  const [activity, setActivity] = useState<AgentActivityItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [findings, setFindings] = useState<AgentFinding[] | null>(null);
  const [listError, setListError] = useState<string | undefined>();
  const [refreshing, setRefreshing] = useState(false);
  const [task, setTask] = useState('');
  const [handingOff, setHandingOff] = useState(false);
  const [notice, setNotice] = useState<string | undefined>();
  const [statusBusy, setStatusBusy] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [packBusy, setPackBusy] = useState<string | null>(null);
  const packs = useMemo(() => agentPacksApi(api), [api]);

  useEffect(() => {
    if (tabParam === 'findings' || tabParam === 'activity') setTab(tabParam);
  }, [tabParam]);

  const loadAgent = useCallback(async () => {
    try {
      const a = await agents.get(id);
      setAgent(a);
      setLoadError(undefined);
      navigation.setOptions({ title: `${a.emoji ? `${a.emoji} ` : ''}${a.name}` });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) setNotFound(true);
      else setLoadError(online ? t('loadFailed') : tc('offlineError'));
    }
  }, [agents, id, navigation, online, t, tc]);

  const loadList = useCallback(
    async (which: Tab, more = false) => {
      try {
        if (which === 'activity') {
          const page = await agents.activity({ agentId: id, limit: 20, before: more ? cursor : null });
          setActivity((prev) => (more && prev ? [...prev, ...page.items] : page.items));
          setCursor(page.nextCursor);
        } else {
          const page = await agents.findings(id, { status: 'open', limit: 30 });
          setFindings(page.findings);
        }
        setListError(undefined);
      } catch {
        setListError(which === 'activity' ? t('activityLoadFailed') : t('findingsLoadFailed'));
      }
    },
    [agents, id, cursor, t]
  );

  const loadAll = useCallback(async () => {
    setPinned((await readPinnedAgents()).includes(id));
    await Promise.all([loadAgent(), loadList(tab)]);
  }, [id, loadAgent, loadList, tab]);

  useFocusEffect(
    useCallback(() => {
      void loadAll();
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [id, tab])
  );
  useOnForeground(() => void loadAll());
  useOnTaskBoardChanged((findingId, status) => {
    if (findingId && (!status || status !== 'open')) {
      setFindings((prev) => (prev ? prev.filter((x) => x.id !== findingId) : prev));
    }
    if (tab === 'findings') void loadList('findings');
  });

  const onRefresh = async () => {
    setRefreshing(true);
    await loadAll();
    setRefreshing(false);
  };

  const handOff = async () => {
    if (!agent || handingOff) return;
    const text = task.trim();
    if (!text) {
      setNotice(t('handoffEmpty'));
      return;
    }
    setHandingOff(true);
    setNotice(undefined);
    try {
      const r = await agents.handoff(agent.id, text);
      setTask('');
      setNotice(r.delivery === 'queued' ? t('handoffQueued', { name: agent.name }) : t('handoffStarted', { name: agent.name }));
      void loadList('activity');
    } catch (err) {
      setNotice(err instanceof ApiError && err.status === 409 ? t('handoffPaused', { name: agent.name }) : online ? t('handoffFailed') : tc('offlineError'));
    } finally {
      setHandingOff(false);
    }
  };

  const toggleStatus = async () => {
    if (!agent || statusBusy) return;
    setStatusBusy(true);
    try {
      const next = agent.status === 'active' ? await agents.pause(agent.id) : await agents.resume(agent.id);
      setAgent(next);
      void refreshWidgets(api);
    } catch {
      Alert.alert(tc('errorTitle'), t('statusChangeFailed'));
    } finally {
      setStatusBusy(false);
    }
  };

  const togglePin = async () => {
    if (!agent) return;
    const ids = togglePinned(await readPinnedAgents(), agent.id);
    setPinned(ids.includes(agent.id));
    const summary = await refreshWidgets(api);
    await savePinnedAgents(ids, summary?.agents ?? [{ id: agent.id, name: agent.name, emoji: agent.emoji }]);
  };

  const sharePack = async () => {
    if (!agent || packBusy) return;
    setPackBusy('share');
    try {
      const exported = await packs.exportPack(agent.id, agent.name);
      await Share.share({ message: exported.text, title: exported.filename });
    } catch (err) {
      Alert.alert(tc('errorTitle'), agentPackErrorMessage(err, t('sharePackFailed')));
    } finally {
      setPackBusy(null);
    }
  };

  const cloneAgent = async () => {
    if (!agent || packBusy) return;
    setPackBusy('clone');
    try {
      const res = await packs.clone(agent.id);
      void refreshWidgets(api);
      Alert.alert(t('cloneCreated', { name: res.agent.name }), packSummaryText(t, res.imported, res.warnings) || undefined, [
        { text: t('close'), style: 'cancel' },
        { text: t('openAgent'), onPress: () => router.push(`/agent/${res.agent.id}`) },
      ]);
    } catch (err) {
      Alert.alert(tc('errorTitle'), agentPackErrorMessage(err, t('cloneFailed')));
    } finally {
      setPackBusy(null);
    }
  };

  const actOnFinding = async (f: AgentFinding, status: 'done' | 'dismissed' | 'snoozed') => {
    try {
      await agents.updateFinding(id, f.id, status === 'snoozed' ? { status, snoozeHours: 24 } : { status });
      setFindings((prev) => (prev ?? []).filter((x) => x.id !== f.id));
      emitTaskBoardChanged(f.id, status);
      void refreshWidgets(api);
    } catch {
      Alert.alert(tc('errorTitle'), t('findingActionFailed'));
    }
  };

  const openFindingChat = async (f: AgentFinding) => {
    if (openingFindingId) return;
    setOpeningFindingId(f.id);
    try {
      const res = await taskBoard.openFindingChat(f.id);
      if (res?.chatId) {
        router.push(`/chat/${encodeURIComponent(res.chatId)}`);
      }
    } catch {
      Alert.alert(tc('errorTitle'), t('findingActionFailed'));
    } finally {
      setOpeningFindingId(null);
    }
  };

  if (notFound) return <CenteredState title={t('notFound')} />;
  if (!agent) {
    return loadError ? <CenteredState title={tc('errorTitle')} body={loadError} actionLabel={tc('retry')} onAction={() => void loadAll()} /> : <CenteredState loading />;
  }

  const active = agent.status === 'active';
  const statusText = active ? t('statusActive') : agent.status === 'stopped' ? t('statusStopped') : t('statusPaused');
  const kindLabel = (k: string) =>
    k === 'deadline' ? t('kindDeadline') : k === 'meeting' ? t('kindMeeting') : k === 'open_loop' ? t('kindOpenLoop') : k === 'decision' ? t('kindDecision') : k;

  const header = (
    <View style={{ gap: 12, paddingBottom: 8 }}>
      <View style={[styles.panel, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <View style={styles.row}>
          <Chip label={agent.running ? t('running') : statusText} tone={active ? 'accent' : 'warning'} />
          {agent.waitingCount ? <Chip label={t('waiting', { count: agent.waitingCount })} tone="danger" /> : null}
        </View>
        {agent.description && !isAccountWatchSentinel(agent.description) ? (
          <Text style={[styles.body, { color: colors.textMuted }]}>{agent.description}</Text>
        ) : null}
        <View style={styles.actions}>
          <Button
            label={active ? t('pause') : t('resume')}
            accessibilityLabel={active ? t('pauseA11y', { name: agent.name }) : t('resumeA11y', { name: agent.name })}
            variant="secondary"
            onPress={toggleStatus}
            busy={statusBusy}
          />
          {agent.homeChatId ? <Button label={t('openConversation')} variant="secondary" onPress={() => router.push(`/chat/${agent.homeChatId}`)} /> : null}
          <Button label={pinned ? t('unpin') : t('pin')} variant="ghost" onPress={togglePin} accessibilityHint={t('pinHint')} />
        </View>
      </View>

      <View style={[styles.panel, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <Text style={[styles.h2, { color: colors.text }]} accessibilityRole="header">
          {t('handoffTitle')}
        </Text>
        <TextInput
          value={task}
          onChangeText={setTask}
          placeholder={t('handoffPlaceholder', { name: agent.name })}
          placeholderTextColor={colors.textFaint}
          multiline
          editable={active && !handingOff}
          accessibilityLabel={t('handoffTitle')}
          style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.bg }]}
        />
        {!active ? <Text style={[styles.note, { color: colors.warning }]}>{t('handoffPaused', { name: agent.name })}</Text> : null}
        {notice ? (
          <Text style={[styles.note, { color: colors.textMuted }]} accessibilityLiveRegion="polite">
            {notice}
          </Text>
        ) : null}
        <Button label={handingOff ? t('handoffSending') : t('handoffSend')} onPress={handOff} busy={handingOff} disabled={!active || !online} />
      </View>

      <View style={[styles.panel, { backgroundColor: colors.surface, borderColor: colors.border }]}>
        <Text style={[styles.h2, { color: colors.text }]} accessibilityRole="header">
          {t('packTitle')}
        </Text>
        <View style={styles.actions}>
          <Button
            label={packBusy === 'share' ? t('sharingPack') : t('sharePack')}
            variant="secondary"
            onPress={() => void sharePack()}
            busy={packBusy === 'share'}
            disabled={Boolean(packBusy) || !online}
          />
          <Button
            label={packBusy === 'clone' ? t('cloning') : t('cloneAgent')}
            variant="secondary"
            onPress={() => void cloneAgent()}
            busy={packBusy === 'clone'}
            disabled={Boolean(packBusy) || !online}
          />
        </View>
      </View>

      <AgentPinnedSkillsSection agentId={id} />

      <View style={[styles.segment, { backgroundColor: colors.surfaceAlt }]} accessibilityRole="tablist">
        {(['activity', 'findings'] as const).map((k) => (
          <Pressable
            key={k}
            onPress={() => setTab(k)}
            accessibilityRole="tab"
            accessibilityState={{ selected: tab === k }}
            style={[styles.segmentItem, tab === k && { backgroundColor: colors.surface }]}
          >
            <Text style={{ color: tab === k ? colors.text : colors.textMuted, fontWeight: '600', fontSize: 15 }}>
              {k === 'activity' ? t('tabActivity') : t('tabFindings')}
            </Text>
          </Pressable>
        ))}
      </View>
      {listError ? <Text style={[styles.note, { color: colors.danger }]}>{listError}</Text> : null}
    </View>
  );

  const renderActivity = ({ item }: { item: AgentActivityItem }) => (
    <Pressable
      disabled={!item.chatId && item.kind !== 'proactive'}
      onPress={() => (item.kind === 'proactive' ? setTab('findings') : item.chatId ? router.push(`/chat/${item.chatId}`) : undefined)}
      accessibilityRole={item.chatId || item.kind === 'proactive' ? 'button' : 'text'}
      style={[styles.item, { borderBottomColor: colors.border }]}
    >
      <Text style={[styles.itemTitle, { color: colors.text }]}>{item.title}</Text>
      {item.detail ? (
        <Text style={[styles.body, { color: colors.textMuted }]} numberOfLines={3}>
          {item.detail}
        </Text>
      ) : null}
      <Text style={[styles.meta, { color: colors.textFaint }]}>{relativeTime(item.at, new Date(), locale, tc('justNow'))}</Text>
    </Pressable>
  );

  const renderFinding = ({ item }: { item: AgentFinding }) => {
    const hasThread =
      Boolean(item.action && typeof item.action === 'object' && typeof (item.action as Record<string, unknown>).threadChatId === 'string');
    return (
      <View style={[styles.item, { borderBottomColor: colors.border }]}>
        <Chip label={kindLabel(item.kind)} />
        <Pressable onPress={() => void openFindingChat(item)} accessibilityRole="button" accessibilityLabel={item.title}>
          <Text style={[styles.itemTitle, { color: colors.text }]}>{item.title}</Text>
        </Pressable>
        {item.summary ? <Text style={[styles.body, { color: colors.textMuted }]}>{item.summary}</Text> : null}
        {item.dueAt ? <Text style={[styles.meta, { color: colors.warning }]}>{t('findingDue', { when: shortDateTime(item.dueAt, locale) ?? '' })}</Text> : null}
        <View style={styles.actions}>
          <Button
            label={hasThread ? th('actionFeedResumeChat') : th('actionFeedStartChat')}
            onPress={() => void openFindingChat(item)}
            busy={openingFindingId === item.id}
            disabled={!online}
            accessibilityLabel={`${hasThread ? th('actionFeedResumeChat') : th('actionFeedStartChat')}: ${item.title}`}
          />
          <Button label={t('findingDone')} variant="secondary" onPress={() => void actOnFinding(item, 'done')} accessibilityLabel={`${t('findingDone')}: ${item.title}`} />
          <Button label={t('findingSnooze')} variant="ghost" onPress={() => void actOnFinding(item, 'snoozed')} accessibilityLabel={`${t('findingSnooze')}: ${item.title}`} />
          <Button label={t('findingDismiss')} variant="ghost" onPress={() => void actOnFinding(item, 'dismissed')} accessibilityLabel={`${t('findingDismiss')}: ${item.title}`} />
        </View>
      </View>
    );
  };

  const refresh = <RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.accent} colors={[colors.accent]} />;

  const keyboardOffset = computeStackHeaderKeyboardOffset({
    platform: Platform.OS,
    topInset: insets.top,
    width: winWidth,
    height: winHeight,
    isPad: Platform.OS === 'ios' && Platform.isPad,
  });

  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: colors.bg }} behavior="padding" keyboardVerticalOffset={keyboardOffset}>
      <OfflineBanner visible={!online} />
      {tab === 'activity' ? (
        <FlatList
          data={activity ?? []}
          keyExtractor={(i) => i.id}
          ListHeaderComponent={header}
          renderItem={renderActivity}
          refreshControl={refresh}
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={activity === null ? <CenteredState loading /> : <CenteredState body={t('activityEmpty')} />}
          ListFooterComponent={cursor ? <Button label={tc('loadMore')} variant="ghost" onPress={() => void loadList('activity', true)} /> : undefined}
        />
      ) : (
        <FlatList
          data={findings ?? []}
          keyExtractor={(f) => f.id}
          ListHeaderComponent={header}
          renderItem={renderFinding}
          refreshControl={refresh}
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          ListEmptyComponent={findings === null ? <CenteredState loading /> : <CenteredState body={t('findingsEmpty')} />}
        />
      )}
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 12 },
  panel: { borderWidth: StyleSheet.hairlineWidth, borderRadius: 14, padding: 14, gap: 10 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  h2: { fontSize: 17, fontWeight: '600' },
  body: { fontSize: 15, lineHeight: 21 },
  note: { fontSize: 14, lineHeight: 20 },
  meta: { fontSize: 13 },
  input: { borderWidth: 1, borderRadius: 10, padding: 12, minHeight: 80, fontSize: 16, textAlignVertical: 'top' },
  segment: { flexDirection: 'row', borderRadius: 10, padding: 3 },
  segmentItem: { flex: 1, minHeight: 40, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  item: { paddingVertical: 12, paddingHorizontal: 4, borderBottomWidth: StyleSheet.hairlineWidth, gap: 6 },
  itemTitle: { fontSize: 16, fontWeight: '600' },
});
