/**
 * Sticky Finding Context Bar (iOS & Android native twin of frontend FindingContextBar.tsx).
 *
 * Rendered right above the message list inside a focused chat opened from a
 * `Waiting on you` finding card (`metadata.kind === 'finding_context'`). Gives
 * 1-tap Mark done · Snooze 24h · Dismiss · Open draft/link without leaving the chat.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import * as Haptics from 'expo-haptics';
import {
  AlarmClock,
  CalendarClock,
  Check,
  CheckCircle2,
  Clock,
  ExternalLink,
  Mail,
  X,
} from 'lucide-react-native';
import type { FindingContextMeta, TaskBoardFindingActionName, TaskBoardFindingKind } from '@digby/api';
import { useAuth } from '../lib/auth-context';
import { emitTaskBoardChanged, useOnForeground } from '../lib/app-sync';
import { isSafeActionHttpsUrl } from '../lib/action-feed-helpers';
import { openExternalLink } from '../lib/external-links';
import { relativeTime } from '../lib/format';
import { useLocale, useT } from '../lib/i18n';
import { useTheme } from '../lib/theme';
import { refreshWidgets } from '../lib/widget-sync';

export interface FindingContextBarProps {
  meta: FindingContextMeta;
  /**
   * Optional monotonic key (e.g. completed-turn + assistant-row count) so the
   * sticky bar immediately re-syncs with server status whenever the agent
   * resolves, dismisses, or snoozes the finding during a chat turn.
   */
  refreshKey?: string | number;
}

export function FindingContextBar({ meta, refreshKey }: FindingContextBarProps) {
  const { taskBoard, api } = useAuth();
  const { colors } = useTheme();
  const locale = useLocale();
  const th = useT('home');
  const tc = useT('common');

  const [status, setStatus] = useState<string>(meta.status || 'open');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const lastFindingIdRef = useRef<string>(meta.findingId);
  const statusRef = useRef<string>(meta.status || 'open');
  const mountedRef = useRef<boolean>(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const syncStatus = useCallback(async () => {
    const targetId = meta.findingId;
    try {
      const res = await taskBoard.getFindingStatus(targetId);
      if (!mountedRef.current || lastFindingIdRef.current !== targetId || !res?.status) return;
      const prevStatus = statusRef.current;
      statusRef.current = res.status;
      setStatus(res.status);
      if (res.status !== prevStatus) {
        emitTaskBoardChanged(targetId, res.status);
        void refreshWidgets(api);
      }
    } catch {
      /* fail-open: keep last known status */
    }
  }, [api, meta.findingId, taskBoard]);

  useEffect(() => {
    if (lastFindingIdRef.current !== meta.findingId) {
      lastFindingIdRef.current = meta.findingId;
      const seeded = meta.status || 'open';
      statusRef.current = seeded;
      setStatus(seeded);
      setNotice(null);
    }
    void syncStatus();
  }, [meta.findingId, meta.status, refreshKey, syncStatus]);

  useOnForeground(() => {
    void syncStatus();
  });

  const kindLabel = (kind: TaskBoardFindingKind): string => {
    switch (kind) {
      case 'deadline':
        return th('findingKindDeadline');
      case 'meeting':
        return th('findingKindMeeting');
      case 'decision':
        return th('findingKindDecision');
      case 'open_loop':
      default:
        return th('findingKindOpenLoop');
    }
  };

  const sourceLabel = (source: string): string | null => {
    switch (source) {
      case 'gmail':
        return th('sourceGmail');
      case 'outlook':
        return th('sourceOutlook');
      case 'google_calendar':
        return th('sourceGoogleCalendar');
      case 'outlook_calendar':
        return th('sourceOutlookCalendar');
      case 'google_drive':
        return th('sourceGoogleDrive');
      case 'onedrive':
        return th('sourceOneDrive');
      default:
        return null;
    }
  };

  const act = async (action: TaskBoardFindingActionName, snoozeHours?: number) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const res = await taskBoard.actOnFinding(meta.findingId, { action, snoozeHours });
      statusRef.current = res.status;
      setStatus(res.status);
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      emitTaskBoardChanged(meta.findingId, res.status);
      void refreshWidgets(api);
    } catch {
      setNotice(th('actionFeedActionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const src = sourceLabel(meta.source);
  const safeLink = isSafeActionHttpsUrl(meta.link) ? meta.link : null;
  const dueText = meta.dueAt ? relativeTime(meta.dueAt, new Date(), locale, tc('justNow')) : null;
  const isMail = meta.source === 'gmail' || meta.source === 'outlook';
  const kindToneColor =
    meta.kind === 'deadline'
      ? colors.warning
      : meta.kind === 'meeting'
        ? colors.success
        : colors.textMuted;

  return (
    <View
      style={[
        styles.bar,
        { backgroundColor: colors.raised, borderBottomColor: colors.border },
      ]}
      accessibilityRole="summary"
    >
      <View style={styles.metaRow}>
        <View style={[styles.kindPill, { backgroundColor: colors.surfaceAlt, borderColor: colors.border }]}>
          <Text style={[styles.kindPillText, { color: kindToneColor }]}>{kindLabel(meta.kind)}</Text>
        </View>
        {src ? (
          <View style={styles.metaItem}>
            {isMail ? (
              <Mail size={11.5} color={colors.textFaint} strokeWidth={1.85} />
            ) : (
              <CalendarClock size={11.5} color={colors.textFaint} strokeWidth={1.85} />
            )}
            <Text style={[styles.metaText, { color: colors.textFaint }]}>{src}</Text>
          </View>
        ) : null}
        {dueText ? (
          <View style={styles.metaItem}>
            <Clock size={11.5} color={colors.warning} strokeWidth={1.85} />
            <Text style={[styles.metaText, { color: colors.warning }]}>
              {th('actionFeedDue', { when: dueText })}
            </Text>
          </View>
        ) : null}
      </View>

      <View style={styles.actionsRow}>
        {safeLink ? (
          <Pressable
            onPress={() => void openExternalLink(safeLink)}
            style={({ pressed }) => [
              styles.btnOutline,
              {
                borderColor: colors.border,
                backgroundColor: pressed ? colors.hover : colors.bg2,
              },
            ]}
            accessibilityRole="link"
          >
            <ExternalLink size={12} color={colors.text} strokeWidth={1.9} />
            <Text style={[styles.btnText, { color: colors.text }]}>
              {meta.isDraft ? th('actionFeedOpenDraft') : th('actionFeedOpenLink')}
            </Text>
          </Pressable>
        ) : null}

        {status === 'open' ? (
          <>
            <Pressable
              disabled={busy}
              onPress={() => void act('done')}
              style={({ pressed }) => [
                styles.btnOutline,
                {
                  borderColor: colors.success,
                  backgroundColor: pressed ? colors.hover : colors.bg2,
                  opacity: busy ? 0.55 : 1,
                },
              ]}
              accessibilityRole="button"
            >
              {busy ? (
                <ActivityIndicator size="small" color={colors.success} />
              ) : (
                <>
                  <Check size={12.5} color={colors.success} strokeWidth={2.2} />
                  <Text style={[styles.btnText, { color: colors.success }]}>{th('actionFeedMarkDone')}</Text>
                </>
              )}
            </Pressable>

            <Pressable
              disabled={busy}
              onPress={() => void act('snooze', 24)}
              style={({ pressed }) => [
                styles.btnOutline,
                {
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.hover : colors.bg2,
                  opacity: busy ? 0.55 : 1,
                },
              ]}
              accessibilityRole="button"
            >
              <AlarmClock size={12} color={colors.textMuted} strokeWidth={1.9} />
              <Text style={[styles.btnText, { color: colors.textMuted }]}>{th('actionFeedSnooze')}</Text>
            </Pressable>

            <Pressable
              disabled={busy}
              onPress={() => void act('dismiss')}
              style={({ pressed }) => [
                styles.btnGhost,
                pressed && { backgroundColor: colors.hover },
                { opacity: busy ? 0.55 : 1 },
              ]}
              accessibilityRole="button"
            >
              <X size={12.5} color={colors.textFaint} strokeWidth={2} />
              <Text style={[styles.btnText, { color: colors.textMuted }]}>{th('actionFeedDismiss')}</Text>
            </Pressable>
          </>
        ) : (
          <View
            style={[
              styles.statusPill,
              {
                backgroundColor: colors.surfaceAlt,
                borderColor: status === 'done' ? colors.success : colors.border,
              },
            ]}
          >
            {status === 'done' ? (
              <CheckCircle2 size={12.5} color={colors.success} strokeWidth={2} />
            ) : (
              <AlarmClock size={12} color={colors.textMuted} strokeWidth={1.9} />
            )}
            <Text style={[styles.btnText, { color: status === 'done' ? colors.success : colors.textMuted }]}>
              {status === 'done'
                ? th('findingStatusDone')
                : status === 'snoozed'
                  ? th('findingStatusSnoozed')
                  : th('findingStatusDismissed')}
            </Text>
          </View>
        )}
      </View>

      {notice ? <Text style={[styles.notice, { color: colors.danger }]}>{notice}</Text> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 14,
    paddingVertical: 9,
    gap: 7,
  },
  metaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 8,
  },
  kindPill: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  kindPillText: {
    fontSize: 11,
    fontWeight: '600',
  },
  metaItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  metaText: {
    fontSize: 11.5,
    fontWeight: '500',
  },
  actionsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 7,
  },
  btnOutline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 5,
    minHeight: 30,
  },
  btnGhost: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderRadius: 999,
    paddingHorizontal: 8,
    paddingVertical: 5,
    minHeight: 30,
  },
  btnText: {
    fontSize: 12,
    fontWeight: '600',
  },
  statusPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 999,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  notice: {
    fontSize: 12,
  },
});
