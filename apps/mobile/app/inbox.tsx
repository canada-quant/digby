/**
 * Inbox (SUP-8): approvals and "needs you" items across every chat and agent.
 *
 * APPROVING IS IN-APP ONLY, AND GATED: "Approve" first asks the system for
 * device authentication (Face ID / fingerprint / passcode — lib/device-auth.ts),
 * then calls the normal authenticated API, which executes exactly the action
 * Digby staged (the server's stored arguments).
 */

import React, { useCallback, useMemo, useRef, useState } from 'react';
import { Alert, KeyboardAvoidingView, Platform, Pressable, RefreshControl, SectionList, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Redirect, useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import type { InboxEntry } from '@digby/api';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useLocale, useT } from '../lib/i18n';
import { groupInbox, outcomeOf, type InboxItem } from '../lib/inbox-model';
import { confirmWithDevice } from '../lib/device-auth';
import { relativeTime } from '../lib/format';
import { LinkifiedText } from '../lib/LinkifiedText';
import { useOnline } from '../lib/network';
import { computeStackHeaderKeyboardOffset } from '../lib/keyboard-avoidance';
import { emitInboxCount, useOnForeground } from '../lib/app-sync';
import { refreshWidgets } from '../lib/widget-sync';
import { Button, CenteredState, Chip, OfflineBanner, SectionHeader } from '../components/ui';

type InboxSection = { key: string; title: string; data: InboxItem[] };

export default function Inbox() {
  const { inbox, api, user } = useAuth();
  const router = useRouter();
  const { chat: focusChat } = useLocalSearchParams<{ chat?: string }>();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { width: winWidth, height: winHeight } = useWindowDimensions();
  const t = useT('inbox');
  const tc = useT('common');
  const locale = useLocale();
  const online = useOnline();
  const [entries, setEntries] = useState<InboxEntry[] | null>(null);
  const [error, setError] = useState<string | undefined>();
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [toast, setToast] = useState<string | undefined>();
  const listRef = useRef<SectionList<InboxItem, InboxSection>>(null);
  // Keep the focused reply box clear of the keyboard: KeyboardAvoidingView
  // already shrinks the list above the IME, so scroll only the focused item
  // cleanly into view without stacking a second iOS keyboard inset.
  const revealInput = (sectionIndex?: number, itemIndex?: number) => {
    requestAnimationFrame(() => {
      if (typeof sectionIndex === 'number' && typeof itemIndex === 'number') {
        try {
          listRef.current?.scrollToLocation({
            sectionIndex,
            itemIndex,
            viewPosition: 0.2,
            animated: true,
          });
          return;
        } catch {
          // Fall through to scroll responder fallback if section indices changed.
        }
      }
      // SectionList has no scrollToEnd; its scroll responder (the ScrollView) does.
      listRef.current?.getScrollResponder()?.scrollToEnd({ animated: true });
    });
  };

  const load = useCallback(async () => {
    try {
      const pending = await inbox.pending();
      setEntries(pending);
      emitInboxCount(groupInbox(pending).needsYouCount);
      setError(undefined);
    } catch {
      setError(online ? t('loadFailed') : tc('offlineError'));
    }
  }, [inbox, online, t, tc]);

  useFocusEffect(
    useCallback(() => {
      if (user) void load();
    }, [load, user])
  );
  useOnForeground(() => {
    if (user) void load();
  });

  const sections = useMemo(() => groupInbox(entries, { focusChatId: focusChat ?? null }), [entries, focusChat]);

  if (user === undefined) return <Redirect href="/sign-in" />;

  const data: InboxSection[] = [
    { key: 'approvals', title: t('approvalsHeading'), data: sections.approvals },
    { key: 'needs', title: t('needsYouHeading'), data: sections.needsYou },
    { key: 'triaged', title: t('triagedHeading'), data: sections.triaged },
    { key: 'expired', title: t('expiredHeading'), data: sections.expired },
  ].filter((s) => s.data.length);

  const onRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const finish = (result: { success: boolean; error?: string } | null, okMessage: string) => {
    const o = outcomeOf(result);
    setToast(
      o === 'ok'
        ? okMessage
        : o === 'already_resolved'
          ? t('alreadyResolved')
          : o === 'expired'
            ? t('expiredNote')
            : t('actionFailed')
    );
    void load();
    void refreshWidgets(api);
  };

  const run = async (item: InboxItem, fn: () => Promise<{ success: boolean; error?: string }>, okMessage: string) => {
    if (busy) return;
    setBusy(item.key);
    setToast(undefined);
    try {
      finish(await fn(), okMessage);
    } catch {
      finish(null, okMessage);
    } finally {
      setBusy(null);
    }
  };

  const approve = (item: InboxItem) => {
    const summary = item.entry.question;
    Alert.alert(t('approveTitle'), t('approveBody', { summary }), [
      { text: tc('cancel'), style: 'cancel' },
      {
        text: t('approve'),
        onPress: async () => {
          const auth = await confirmWithDevice(t('deviceAuthPrompt'), tc('cancel'));
          if (auth === 'unavailable') return setToast(t('deviceAuthUnavailable'));
          if (auth !== 'ok') return setToast(t('deviceAuthFailed'));
          await run(item, () => inbox.confirm(item.entry.id), t('approved'));
        },
      },
    ]);
  };

  const renderItem = ({
    item,
    index,
    section,
  }: {
    item: InboxItem;
    index: number;
    section: InboxSection;
  }) => {
    const sectionIndex = data.findIndex((s) => s.key === section.key);
    const e = item.entry;
    const isBusy = busy === item.key;
    const iso = typeof e.ts === 'number' && Number.isFinite(e.ts) ? new Date(e.ts).toISOString() : null;
    const when = relativeTime(iso, new Date(), locale, tc('justNow'));
    return (
      <View
        style={[
          styles.card,
          { backgroundColor: colors.raised, borderColor: e.chatId === focusChat ? colors.accent : colors.border },
        ]}
        accessible={false}
      >
        <View style={styles.metaRow}>
          <Text style={[styles.meta, { color: colors.textFaint }]} numberOfLines={1}>
            {t('inChat', { title: e.title })}
          </Text>
          {when ? <Text style={[styles.meta, { color: colors.textFaint }]}>{when}</Text> : null}
        </View>
        <LinkifiedText text={e.question} style={[styles.question, { color: colors.text }]} linkStyle={{ color: colors.accent }} />
        {e.context ? (
          <LinkifiedText text={e.context} style={[styles.note, { color: colors.textMuted }]} linkStyle={{ color: colors.accent }} />
        ) : null}
        {e.tool ? <Chip label={t('tool', { tool: e.tool })} /> : null}
        {e.stale ? <Text style={[styles.note, { color: colors.warning }]}>{t('staleNote')}</Text> : null}
        {item.actions === 'none' ? <Text style={[styles.note, { color: colors.textMuted }]}>{t('expiredNote')}</Text> : null}
        {item.actions === 'open_chat' ? <Text style={[styles.note, { color: colors.textMuted }]}>{t('liveNote')}</Text> : null}

        {item.actions === 'approve_deny' ? (
          <View style={styles.actions}>
            <Button
              label={t('approve')}
              accessibilityLabel={t('approveA11y', { summary: e.question })}
              onPress={() => approve(item)}
              busy={isBusy}
              disabled={!online}
            />
            <Button
              label={t('deny')}
              variant="secondary"
              accessibilityLabel={t('denyA11y', { summary: e.question })}
              onPress={() => void run(item, () => inbox.cancel(e.id), t('denied'))}
              disabled={isBusy || !online}
            />
          </View>
        ) : null}
        {item.actions === 'dismiss_only' ? (
          <View style={styles.actions}>
            <Button
              label={t('dismiss')}
              variant="secondary"
              onPress={() => void run(item, () => inbox.cancel(e.id), t('dismissed'))}
              busy={isBusy}
              disabled={!online}
            />
          </View>
        ) : null}
        {item.actions === 'answer' ? (
          <View style={{ gap: 8 }}>
            {e.options.length ? (
              <View style={styles.actions}>
                {e.options.map((opt) => (
                  <Button
                    key={opt}
                    label={opt}
                    variant="secondary"
                    onPress={() => void run(item, () => inbox.answerQuestion(e.id, opt), t('answered'))}
                    disabled={isBusy || !online}
                  />
                ))}
              </View>
            ) : null}
            <TextInput
              value={answers[item.key] ?? ''}
              onChangeText={(v) => setAnswers((a) => ({ ...a, [item.key]: v }))}
              placeholder={t('answerPlaceholder')}
              placeholderTextColor={colors.textFaint}
              accessibilityLabel={t('answerA11y', { question: e.question })}
              multiline
              onFocus={() => revealInput(sectionIndex >= 0 ? sectionIndex : undefined, index)}
              style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.bg }]}
            />
            <View style={styles.actions}>
              <Button
                label={t('send')}
                onPress={() => {
                  const answer = (answers[item.key] ?? '').trim();
                  if (answer) void run(item, () => inbox.answerQuestion(e.id, answer), t('answered'));
                }}
                busy={isBusy}
                disabled={!online || !(answers[item.key] ?? '').trim()}
              />
              <Button
                label={t('dismiss')}
                variant="ghost"
                onPress={() => void run(item, () => inbox.dismissQuestion(e.id), t('dismissed'))}
                disabled={isBusy || !online}
              />
            </View>
          </View>
        ) : null}
        {e.chatId && !/^(anon|chatless)-/.test(e.chatId) ? (
          <Pressable onPress={() => router.push(`/chat/${e.chatId}`)} accessibilityRole="link" style={styles.link}>
            <Text style={{ color: colors.accent, fontWeight: '600', fontSize: 15 }}>{t('openChat')}</Text>
          </Pressable>
        ) : null}
      </View>
    );
  };

  const keyboardOffset = computeStackHeaderKeyboardOffset({
    platform: Platform.OS,
    topInset: insets.top,
    width: winWidth,
    height: winHeight,
    isPad: Platform.OS === 'ios' && Platform.isPad,
  });

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: colors.bg }}
      behavior="padding"
      keyboardVerticalOffset={keyboardOffset}
    >
      <OfflineBanner visible={!online} />
      {toast ? (
        <Text
          style={[styles.toast, { color: colors.text, backgroundColor: colors.surfaceAlt }]}
          accessibilityLiveRegion="polite"
          accessibilityRole="alert"
        >
          {toast}
        </Text>
      ) : null}
      <SectionList
        ref={listRef}
        sections={data}
        keyExtractor={(i) => i.key}
        renderItem={renderItem}
        onScrollToIndexFailed={() => {
          listRef.current?.getScrollResponder()?.scrollToEnd({ animated: true });
        }}
        renderSectionHeader={({ section }) => <SectionHeader title={section.title} />}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={colors.accent} colors={[colors.accent]} />}
        contentContainerStyle={data.length ? { paddingHorizontal: 14, paddingBottom: 24, gap: 10 } : { flexGrow: 1 }}
        keyboardDismissMode="interactive"
        keyboardShouldPersistTaps="handled"
        stickySectionHeadersEnabled={false}
        ListEmptyComponent={
          error && entries === null ? (
            <CenteredState title={tc('errorTitle')} body={error} actionLabel={tc('retry')} onAction={() => void load()} />
          ) : entries === null ? (
            <CenteredState loading />
          ) : (
            <CenteredState title={t('emptyTitle')} body={t('emptyBody')} />
          )
        }
      />
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  card: { borderWidth: 1, borderRadius: 16, padding: 14, gap: 8, marginBottom: 10 },
  metaRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
  meta: { fontSize: 13, flexShrink: 1 },
  question: { fontSize: 15.5, lineHeight: 22 },
  note: { fontSize: 14, lineHeight: 20 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  input: { borderWidth: 1, borderRadius: 12, padding: 10, minHeight: 44, fontSize: 16 },
  link: { minHeight: 44, justifyContent: 'center' },
  toast: { marginHorizontal: 14, marginTop: 8, padding: 10, borderRadius: 10, fontSize: 14.5 },
});
