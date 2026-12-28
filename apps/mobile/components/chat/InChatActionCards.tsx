/**
 * InChatActionCards — pure-native interactive cards rendered in-flow inside
 * the active chat transcript so users never have to leave the conversation to:
 *   1. Confirm or cancel staged tool actions (Gmail/Outlook send, Calendar,
 *      Slack, SMS, GitHub, Webhooks — gated behind confirmWithDevice Face ID /
 *      Touch ID / passcode).
 *   2. Answer or dismiss flagged Owner Questions (options, free text, masked
 *      credential vault paste, delivered secret reveal + copy, context details).
 *   3. Answer live SSE `ask_user` prompts (countdown timer, single-select pills,
 *      described option cards, multi-select checkboxes, custom answer).
 *   4. Approve or deny live coding `permission_request` prompts.
 *   5. Respond to live Browser Agent saved-login or private credential prompts.
 */

import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import {
  AlertCircle,
  Check,
  CheckSquare,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Eye,
  EyeOff,
  HelpCircle,
  KeyRound,
  Lock,
  Send,
  ShieldAlert,
  ShieldCheck,
  Square,
  X,
} from 'lucide-react-native';
import type { InboxEntry } from '@digby/api';
import { useAuth } from '../../lib/auth-context';
import { confirmWithDevice } from '../../lib/device-auth';
import {
  composeMultiSelectAnswer,
  extractConfirmationSecret,
  formatStructuredAnswers,
  recommendedDefaultsForQuestion,
  type BrowserCredentialPrompt,
  type BrowserSavedLoginPrompt,
  type PendingQuestion,
} from '../../lib/rich-message';
import { useTheme } from '../../lib/theme';
import { useT } from '../../lib/i18n';

// ── 1. Staged Tool Confirmation Card (Outlook, Slack, Calendar, SMS, etc.) ──

export function InChatConfirmationCard({
  entry,
  onResolved,
}: {
  entry: InboxEntry;
  onResolved: () => void;
}) {
  const { inbox } = useAuth();
  const { colors, dark } = useTheme();
  const t = useT('chat');
  const ti = useT('inbox');
  const tc = useT('common');
  const [busy, setBusy] = useState<'confirm' | 'cancel' | null>(null);
  const [secretReceipt, setSecretReceipt] = useState<{ label: string; value: string } | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);

  const handleConfirm = async () => {
    if (busy || entry.stale || entry.expired) return;
    const auth = await confirmWithDevice(ti('deviceAuthPrompt'), tc('cancel'));
    if (auth === 'unavailable') {
      Alert.alert(ti('approveTitle'), ti('deviceAuthUnavailable'));
      return;
    }
    if (auth !== 'ok') {
      Alert.alert(ti('approveTitle'), ti('deviceAuthFailed'));
      return;
    }
    setBusy('confirm');
    try {
      const res = await inbox.confirm(entry.id);
      if (!res?.success) {
        Alert.alert(tc('errorTitle'), res?.error || ti('actionFailed'));
        return;
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      const secret = extractConfirmationSecret(res.result);
      if (secret) {
        setSecretReceipt(secret);
      } else {
        onResolved();
      }
    } catch {
      Alert.alert(tc('errorTitle'), ti('actionFailed'));
    } finally {
      setBusy(null);
    }
  };

  const handleCancel = async () => {
    if (busy) return;
    setBusy('cancel');
    try {
      await inbox.cancel(entry.id);
      void Haptics.selectionAsync().catch(() => {});
      onResolved();
    } catch {
      Alert.alert(tc('errorTitle'), ti('actionFailed'));
    } finally {
      setBusy(null);
    }
  };

  if (secretReceipt) {
    return (
      <View
        style={[
          styles.card,
          {
            backgroundColor: dark ? 'rgba(34,197,94,0.12)' : '#F0FDF4',
            borderColor: dark ? 'rgba(74,222,128,0.35)' : '#BBF7D0',
          },
        ]}
      >
        <View style={styles.headerRow}>
          <KeyRound size={15} color={colors.success} strokeWidth={2} />
          <Text style={[styles.title, { color: colors.success }]}>{secretReceipt.label}</Text>
          <Pressable onPress={onResolved} hitSlop={8}>
            <X size={16} color={colors.textFaint} strokeWidth={2} />
          </Pressable>
        </View>
        <Text style={[styles.monoSecret, { color: colors.text, backgroundColor: colors.bg }]} selectable>
          {secretReceipt.value}
        </Text>
        <Pressable
          onPress={async () => {
            await Clipboard.setStringAsync(secretReceipt.value).catch(() => {});
            setCopiedSecret(true);
            setTimeout(() => setCopiedSecret(false), 1800);
          }}
          style={[styles.primaryBtn, { backgroundColor: colors.send, alignSelf: 'flex-start' }]}
        >
          {copiedSecret ? (
            <Check size={13.5} color={colors.sendInk} strokeWidth={2.2} />
          ) : (
            <Copy size={13.5} color={colors.sendInk} strokeWidth={2} />
          )}
          <Text style={[styles.primaryBtnText, { color: colors.sendInk }]}>
            {copiedSecret ? t('copied') : t('copy')}
          </Text>
        </Pressable>
      </View>
    );
  }

  return (
    <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.warning }]}>
      <View style={styles.headerRow}>
        <ShieldCheck size={16} color={colors.warning} strokeWidth={2} />
        <Text style={[styles.title, { color: colors.text }]}>{t('confirmActionTitle')}</Text>
        {entry.tool ? (
          <View style={[styles.badge, { backgroundColor: colors.bg2 }]}>
            <Text style={[styles.badgeText, { color: colors.textFaint }]}>{entry.tool}</Text>
          </View>
        ) : null}
      </View>

      <Text style={[styles.questionText, { color: colors.text }]} selectable>
        {entry.question}
      </Text>

      {entry.triggeredBy ? (
        <Text style={[styles.noteText, { color: colors.textFaint }]}>
          {t('confirmRuleNote', { rule: entry.triggeredBy })}
        </Text>
      ) : null}

      {entry.stale ? (
        <Text style={[styles.noteText, { color: colors.warning }]}>{ti('staleNote')}</Text>
      ) : null}

      <View style={styles.btnRow}>
        {!entry.stale && !entry.expired ? (
          <Pressable
            onPress={() => void handleConfirm()}
            disabled={busy !== null}
            style={({ pressed }) => [
              styles.primaryBtn,
              { backgroundColor: colors.send, opacity: pressed || busy ? 0.78 : 1 },
            ]}
          >
            {busy === 'confirm' ? (
              <ActivityIndicator size="small" color={colors.sendInk} />
            ) : (
              <Check size={14} color={colors.sendInk} strokeWidth={2.2} />
            )}
            <Text style={[styles.primaryBtnText, { color: colors.sendInk }]}>{t('confirmBtn')}</Text>
          </Pressable>
        ) : null}
        <Pressable
          onPress={() => void handleCancel()}
          disabled={busy !== null}
          style={({ pressed }) => [
            styles.outlineBtn,
            { borderColor: colors.borderStrong, backgroundColor: pressed ? colors.hover : 'transparent' },
          ]}
        >
          {busy === 'cancel' ? (
            <ActivityIndicator size="small" color={colors.textMuted} />
          ) : (
            <Text style={[styles.outlineBtnText, { color: colors.textMuted }]}>
              {entry.stale ? ti('dismiss') : tc('cancel')}
            </Text>
          )}
        </Pressable>
      </View>
    </View>
  );
}

// ── 2. In-Chat Owner Question Card ──────────────────────────────────────────

export function InChatOwnerQuestionCard({
  entry,
  onResolved,
}: {
  entry: InboxEntry;
  onResolved: () => void;
}) {
  const { inbox } = useAuth();
  const { colors, dark } = useTheme();
  const t = useT('chat');
  const ti = useT('inbox');
  const tc = useT('common');

  const [replyText, setReplyText] = useState('');
  const [credText, setCredText] = useState('');
  const [contextOpen, setContextOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [revealedSecrets, setRevealedSecrets] = useState<Record<number, string>>({});
  const [revealingOrd, setRevealingOrd] = useState<number | null>(null);

  const submitAnswer = async (
    answer: string,
    opts?: { credentialPaste?: boolean; note?: string }
  ) => {
    const clean = answer.trim();
    if (!clean || busy) return;
    setBusy(true);
    try {
      const res = await inbox.answerQuestion(entry.id, clean, opts);
      if (!res?.success) {
        Alert.alert(tc('errorTitle'), res?.message || res?.error || ti('actionFailed'));
        return;
      }
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      setReplyText('');
      setCredText('');
      onResolved();
    } catch {
      Alert.alert(tc('errorTitle'), ti('actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const handleDismiss = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await inbox.dismissQuestion(entry.id);
      void Haptics.selectionAsync().catch(() => {});
      onResolved();
    } catch {
      Alert.alert(tc('errorTitle'), ti('actionFailed'));
    } finally {
      setBusy(false);
    }
  };

  const revealSecret = async (ordinal: number) => {
    if (revealedSecrets[ordinal] !== undefined) {
      setRevealedSecrets((prev) => {
        const next = { ...prev };
        delete next[ordinal];
        return next;
      });
      return;
    }
    setRevealingOrd(ordinal);
    try {
      const res = await inbox.revealOwnerQuestionSecret(entry.id, ordinal);
      if (res?.value) {
        setRevealedSecrets((prev) => ({ ...prev, [ordinal]: res.value }));
      }
    } catch {
      Alert.alert(tc('errorTitle'), ti('actionFailed'));
    } finally {
      setRevealingOrd(null);
    }
  };

  return (
    <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.borderStrong }]}>
      <View style={styles.headerRow}>
        <HelpCircle size={16} color={colors.accent} strokeWidth={2} />
        <Text style={[styles.title, { color: colors.text }]}>{t('ownerQuestionTitle')}</Text>
        <Pressable onPress={() => void handleDismiss()} disabled={busy} hitSlop={8}>
          <Text style={[styles.dismissLink, { color: colors.textFaint }]}>{ti('dismiss')}</Text>
        </Pressable>
      </View>

      {entry.triaged ? (
        <View style={[styles.infoPill, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
          <Text style={[styles.noteText, { color: colors.textMuted }]}>{t('ownerQuestionTriaged')}</Text>
        </View>
      ) : null}

      <Text style={[styles.questionText, { color: colors.text }]} selectable>
        {entry.question}
      </Text>

      {entry.recordedReply?.text ? (
        <View style={[styles.infoPill, { backgroundColor: colors.bg2, borderColor: colors.border }]}>
          <Text style={[styles.noteText, { color: colors.textMuted }]}>
            {t('priorReplyLabel')}: {entry.recordedReply.text}
          </Text>
        </View>
      ) : null}

      {entry.context ? (
        <View>
          <Pressable onPress={() => setContextOpen((v) => !v)} style={styles.toggleRow}>
            {contextOpen ? (
              <ChevronDown size={13} color={colors.textFaint} strokeWidth={2} />
            ) : (
              <ChevronRight size={13} color={colors.textFaint} strokeWidth={2} />
            )}
            <Text style={[styles.noteText, { color: colors.textFaint }]}>{t('agentDetails')}</Text>
          </Pressable>
          {contextOpen ? (
            <Text style={[styles.contextText, { color: colors.textMuted, backgroundColor: colors.bg2 }]} selectable>
              {entry.context}
            </Text>
          ) : null}
        </View>
      ) : null}

      {entry.secrets && entry.secrets.length > 0 ? (
        <View style={styles.secretsList}>
          {entry.secrets.map((sec) => {
            const val = revealedSecrets[sec.ordinal];
            return (
              <View
                key={sec.ordinal}
                style={[styles.secretRow, { backgroundColor: colors.bg2, borderColor: colors.border }]}
              >
                <KeyRound size={13.5} color={colors.textMuted} strokeWidth={1.85} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={[styles.secretLabel, { color: colors.text }]}>{sec.label}</Text>
                  {val ? (
                    <Text style={[styles.monoSecretInline, { color: colors.textMuted }]} selectable>
                      {val}
                    </Text>
                  ) : null}
                </View>
                {val ? (
                  <Pressable
                    onPress={() => {
                      void Clipboard.setStringAsync(val).catch(() => {});
                      void Haptics.selectionAsync().catch(() => {});
                    }}
                    hitSlop={8}
                    style={styles.smallBtn}
                  >
                    <Copy size={13.5} color={colors.textMuted} strokeWidth={1.85} />
                  </Pressable>
                ) : null}
                <Pressable
                  onPress={() => void revealSecret(sec.ordinal)}
                  disabled={revealingOrd === sec.ordinal}
                  hitSlop={8}
                  style={styles.smallBtn}
                >
                  {revealingOrd === sec.ordinal ? (
                    <ActivityIndicator size="small" color={colors.textMuted} />
                  ) : val ? (
                    <EyeOff size={14} color={colors.textMuted} strokeWidth={1.85} />
                  ) : (
                    <Eye size={14} color={colors.textMuted} strokeWidth={1.85} />
                  )}
                </Pressable>
              </View>
            );
          })}
        </View>
      ) : null}

      {entry.needsCredential ? (
        <View style={styles.credRow}>
          <TextInput
            value={credText}
            onChangeText={setCredText}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={t('storeKeyPlaceholder')}
            placeholderTextColor={colors.textFaint}
            style={[
              styles.inputFlex,
              { color: colors.text, backgroundColor: colors.bg, borderColor: colors.border },
            ]}
          />
          <Pressable
            onPress={() => void submitAnswer(credText, { credentialPaste: true })}
            disabled={busy || !credText.trim()}
            style={({ pressed }) => [
              styles.primaryBtn,
              { backgroundColor: colors.send, opacity: pressed || busy || !credText.trim() ? 0.6 : 1 },
            ]}
          >
            <KeyRound size={13.5} color={colors.sendInk} strokeWidth={2} />
            <Text style={[styles.primaryBtnText, { color: colors.sendInk }]}>{t('storeKeyBtn')}</Text>
          </Pressable>
        </View>
      ) : null}

      {entry.options.length > 0 ? (
        <View style={styles.optionsWrap}>
          {entry.options.map((opt, idx) => (
            <Pressable
              key={`${idx}-${opt}`}
              disabled={busy}
              onPress={() =>
                void submitAnswer(opt, replyText.trim() ? { note: replyText.trim() } : undefined)
              }
              style={({ pressed }) => [
                styles.optionBtn,
                {
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed ? colors.hover : dark ? colors.bg2 : colors.bg,
                },
              ]}
            >
              <Text style={[styles.optionNum, { color: colors.textFaint }]}>{idx + 1}.</Text>
              <Text style={[styles.optionText, { color: colors.text }]}>{opt}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      <View style={styles.replyRow}>
        <TextInput
          value={replyText}
          onChangeText={setReplyText}
          placeholder={ti('answerPlaceholder')}
          placeholderTextColor={colors.textFaint}
          style={[
            styles.inputFlex,
            { color: colors.text, backgroundColor: colors.bg, borderColor: colors.border },
          ]}
          returnKeyType="send"
          onSubmitEditing={() => void submitAnswer(replyText)}
        />
        <Pressable
          onPress={() => void submitAnswer(replyText)}
          disabled={busy || !replyText.trim()}
          style={({ pressed }) => [
            styles.sendCircle,
            { backgroundColor: colors.send, opacity: pressed || busy || !replyText.trim() ? 0.45 : 1 },
          ]}
          accessibilityRole="button"
          accessibilityLabel={t('send')}
        >
          {busy ? (
            <ActivityIndicator size="small" color={colors.sendInk} />
          ) : (
            <Send size={14} color={colors.sendInk} strokeWidth={2} />
          )}
        </Pressable>
      </View>
    </View>
  );
}

// ── 3. Live SSE ask_user Interactive Question Card ──────────────────────────

export function AskUserCard({
  question,
  chatId,
  onResolved,
}: {
  question: PendingQuestion;
  chatId: string;
  onResolved: () => void;
}) {
  const { inbox } = useAuth();
  const { colors } = useTheme();
  const t = useT('chat');
  const tc = useT('common');
  const [picked, setPicked] = useState<Set<string>>(() => new Set());
  const [customText, setCustomText] = useState('');
  const [batchSingle, setBatchSingle] = useState<Record<string, string>>({});
  const [batchMulti, setBatchMulti] = useState<Record<string, Set<string>>>({});
  const [batchOther, setBatchOther] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [remainingSec, setRemainingSec] = useState<number | null>(null);

  useEffect(() => {
    setPicked(new Set());
    setCustomText('');
    setBatchSingle({});
    setBatchMulti({});
    setBatchOther({});
  }, [question.questionId]);

  useEffect(() => {
    if (!question.expiresAt) return;
    const tick = () => {
      const diff = Math.max(0, Math.floor((question.expiresAt! - Date.now()) / 1000));
      setRemainingSec(diff);
      if (diff <= 0) onResolved();
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [onResolved, question.expiresAt]);

  const sendAnswer = async (answer: string) => {
    const clean = answer.trim();
    if (!clean || busy) return;
    setBusy(true);
    try {
      const res =
        question.source === 'coding'
          ? await inbox.answerCodingQuestion(question.questionId, clean)
          : await inbox.answerChatQuestion(chatId, question.questionId, clean);
      if (res && res.success === false && res.error !== 'unknown_or_expired') {
        Alert.alert(tc('errorTitle'), res.error || t('sendFailed'));
        return;
      }
      void Haptics.selectionAsync().catch(() => {});
      onResolved();
    } catch {
      Alert.alert(tc('errorTitle'), t('sendFailed'));
    } finally {
      setBusy(false);
    }
  };

  const toggleMulti = (opt: string) => {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(opt)) next.delete(opt);
      else next.add(opt);
      return next;
    });
  };

  const urgent = remainingSec !== null && remainingSec <= 60;
  const countdownText =
    remainingSec !== null
      ? remainingSec >= 60
        ? `${Math.floor(remainingSec / 60)}m`
        : `${remainingSec}s`
      : null;

  const details = question.optionDetails;
  const hasMultiSubmit = question.multiSelect && (picked.size > 0 || customText.trim().length > 0);
  const batchItems = question.questions && question.questions.length > 1 ? question.questions : null;
  const defaultBatchAnswer = recommendedDefaultsForQuestion(question);

  if (batchItems) {
    const answersMap: Record<string, string | string[]> = {};
    let answeredCount = 0;
    for (const item of batchItems) {
      const note = (batchOther[item.id] ?? '').trim();
      if (item.multiSelect) {
        const set = batchMulti[item.id] ?? new Set<string>();
        const picks = item.options.filter((o) => set.has(o));
        if (picks.length > 0 && note) { answersMap[item.id] = [...picks, note]; answeredCount += 1; }
        else if (picks.length > 0) { answersMap[item.id] = picks; answeredCount += 1; }
        else if (note) { answersMap[item.id] = note; answeredCount += 1; }
      } else {
        const pick = batchSingle[item.id] ?? '';
        const combined = pick && note ? `${pick} — ${note}` : (note || pick);
        if (combined) { answersMap[item.id] = combined; answeredCount += 1; }
      }
    }

    return (
      <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.accent }]}>
        <View style={styles.headerRow}>
          <HelpCircle size={16} color={colors.accent} strokeWidth={2} />
          <Text style={[styles.title, { color: colors.text }]}>{t('askUserTitle')}</Text>
          {countdownText ? (
            <View style={styles.countdownRow}>
              <Clock size={12} color={urgent ? colors.danger : colors.textFaint} strokeWidth={2} />
              <Text style={[styles.countdownText, { color: urgent ? colors.danger : colors.textFaint }]}>
                {countdownText}
              </Text>
            </View>
          ) : null}
        </View>

        {batchItems.map((item, idx) => {
          const itemDetails = item.optionDetails;
          const multiSet = batchMulti[item.id] ?? new Set<string>();
          return (
            <View key={item.id} style={[styles.batchBlock, idx > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.border, paddingTop: 10 }]}>
              <View style={styles.batchHeaderRow}>
                <View style={[styles.badge, { backgroundColor: colors.bg2 }]}>
                  <Text style={[styles.noteText, { color: colors.textFaint }]}>
                    {t('askUserStepOf', { current: idx + 1, total: batchItems.length })}
                  </Text>
                </View>
                {item.header ? (
                  <View style={[styles.badge, { backgroundColor: colors.bg, borderWidth: StyleSheet.hairlineWidth, borderColor: colors.border }]}>
                    <Text style={[styles.noteText, { color: colors.textMuted }]}>{item.header}</Text>
                  </View>
                ) : null}
              </View>
              <Text style={[styles.questionText, { color: colors.text }]} selectable>
                {item.question}
              </Text>
              {item.options.length > 0 ? (
                <View style={styles.optionsWrap}>
                  {item.options.map((opt, optIdx) => {
                    const detail = itemDetails?.[optIdx];
                    const selected = item.multiSelect ? multiSet.has(opt) : batchSingle[item.id] === opt;
                    return (
                      <Pressable
                        key={`${item.id}-${optIdx}-${opt}`}
                        disabled={busy}
                        onPress={() => {
                          if (item.multiSelect) {
                            setBatchMulti((prev) => {
                              const next = new Set(prev[item.id] ?? []);
                              if (next.has(opt)) next.delete(opt);
                              else next.add(opt);
                              return { ...prev, [item.id]: next };
                            });
                          } else {
                            setBatchSingle((prev) => ({ ...prev, [item.id]: prev[item.id] === opt ? '' : opt }));
                          }
                        }}
                        style={({ pressed }) => [
                          styles.optionBtn,
                          {
                            borderColor: selected ? colors.accent : colors.borderStrong,
                            backgroundColor: selected ? colors.accentSoft : pressed ? colors.hover : colors.bg,
                          },
                        ]}
                      >
                        {item.multiSelect ? (
                          selected ? (
                            <CheckSquare size={15} color={colors.accent} strokeWidth={2} />
                          ) : (
                            <Square size={15} color={colors.textFaint} strokeWidth={1.75} />
                          )
                        ) : selected ? (
                          <Check size={15} color={colors.accent} strokeWidth={2.2} />
                        ) : null}
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <View style={styles.optionLabelRow}>
                            <Text style={[styles.optionText, { color: colors.text }]}>
                              {detail?.recommended
                                ? opt.replace(/\s*\(recommended\)\s*$/i, '').trim() || opt
                                : opt}
                            </Text>
                            {detail?.recommended ? (
                              <View style={[styles.recBadge, { backgroundColor: colors.bg2 }]}>
                                <Text style={[styles.recBadgeText, { color: colors.textMuted }]}>{t('askUserRecommended')}</Text>
                              </View>
                            ) : null}
                          </View>
                          {detail?.description ? (
                            <Text style={[styles.optionDesc, { color: colors.textFaint }]}>{detail.description}</Text>
                          ) : null}
                        </View>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}
              <TextInput
                value={batchOther[item.id] ?? ''}
                onChangeText={(val) => setBatchOther((prev) => ({ ...prev, [item.id]: val }))}
                placeholder={item.multiSelect ? t('askUserNotePlaceholder') : t('askUserPlaceholder')}
                placeholderTextColor={colors.textFaint}
                style={[styles.inputFlex, { color: colors.text, backgroundColor: colors.bg, borderColor: colors.border }]}
              />
            </View>
          );
        })}

        <View style={styles.btnRow}>
          {defaultBatchAnswer ? (
            <Pressable
              disabled={busy}
              onPress={() => void sendAnswer(defaultBatchAnswer)}
              style={({ pressed }) => [
                styles.outlineBtn,
                { borderColor: colors.borderStrong, backgroundColor: pressed ? colors.hover : 'transparent' },
              ]}
            >
              <Text style={[styles.outlineBtnText, { color: colors.text }]}>{t('askUserUseDefaults')}</Text>
            </Pressable>
          ) : null}
          <Pressable
            disabled={busy || answeredCount === 0}
            onPress={() => void sendAnswer(formatStructuredAnswers(batchItems, answersMap))}
            style={({ pressed }) => [
              styles.primaryBtn,
              { backgroundColor: colors.send, opacity: pressed || busy || answeredCount === 0 ? 0.5 : 1 },
            ]}
          >
            {busy ? (
              <ActivityIndicator size="small" color={colors.sendInk} />
            ) : (
              <Send size={13.5} color={colors.sendInk} strokeWidth={2} />
            )}
            <Text style={[styles.primaryBtnText, { color: colors.sendInk }]}>
              {t('askUserSubmitBatch', { count: Math.max(1, answeredCount) })}
            </Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.accent }]}>
      <View style={styles.headerRow}>
        <HelpCircle size={16} color={colors.accent} strokeWidth={2} />
        <Text style={[styles.title, { color: colors.text }]}>{t('askUserTitle')}</Text>
        {countdownText ? (
          <View style={styles.countdownRow}>
            <Clock size={12} color={urgent ? colors.danger : colors.textFaint} strokeWidth={2} />
            <Text style={[styles.countdownText, { color: urgent ? colors.danger : colors.textFaint }]}>
              {countdownText}
            </Text>
          </View>
        ) : null}
      </View>

      <Text style={[styles.questionText, { color: colors.text }]} selectable>
        {question.question}
      </Text>

      {question.options.length > 0 ? (
        <View style={styles.optionsWrap}>
          {question.options.map((opt, idx) => {
            const desc = details?.[idx]?.description;
            const rec = details?.[idx]?.recommended === true;
            const checked = picked.has(opt);
            return (
              <Pressable
                key={`${idx}-${opt}`}
                disabled={busy}
                onPress={() => {
                  if (question.multiSelect) toggleMulti(opt);
                  else void sendAnswer(opt);
                }}
                style={({ pressed }) => [
                  styles.optionBtn,
                  {
                    borderColor: checked ? colors.accent : colors.borderStrong,
                    backgroundColor: checked ? colors.accentSoft : pressed ? colors.hover : colors.bg,
                  },
                ]}
              >
                {question.multiSelect ? (
                  checked ? (
                    <CheckSquare size={15} color={colors.accent} strokeWidth={2} />
                  ) : (
                    <Square size={15} color={colors.textFaint} strokeWidth={1.75} />
                  )
                ) : null}
                <View style={{ flex: 1, minWidth: 0 }}>
                  <View style={styles.optionLabelRow}>
                    <Text style={[styles.optionText, { color: colors.text }]}>
                      {rec
                        ? opt.replace(/\s*\(recommended\)\s*$/i, '').trim() || opt
                        : opt}
                    </Text>
                    {rec ? (
                      <View style={[styles.recBadge, { backgroundColor: colors.bg2 }]}>
                        <Text style={[styles.recBadgeText, { color: colors.textMuted }]}>{t('askUserRecommended')}</Text>
                      </View>
                    ) : null}
                  </View>
                  {desc ? (
                    <Text style={[styles.optionDesc, { color: colors.textFaint }]}>{desc}</Text>
                  ) : null}
                </View>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      <View style={styles.replyRow}>
        <TextInput
          value={customText}
          onChangeText={setCustomText}
          placeholder={question.multiSelect ? t('askUserNotePlaceholder') : t('askUserPlaceholder')}
          placeholderTextColor={colors.textFaint}
          style={[
            styles.inputFlex,
            { color: colors.text, backgroundColor: colors.bg, borderColor: colors.border },
          ]}
          returnKeyType="send"
          onSubmitEditing={() => {
            if (question.multiSelect) {
              void sendAnswer(composeMultiSelectAnswer(question.options, picked, customText));
            } else {
              void sendAnswer(customText);
            }
          }}
        />
        <Pressable
          onPress={() => {
            if (question.multiSelect) {
              void sendAnswer(composeMultiSelectAnswer(question.options, picked, customText));
            } else {
              void sendAnswer(customText);
            }
          }}
          disabled={busy || (question.multiSelect ? !hasMultiSubmit : !customText.trim())}
          style={({ pressed }) => [
            styles.sendCircle,
            {
              backgroundColor: colors.send,
              opacity:
                pressed || busy || (question.multiSelect ? !hasMultiSubmit : !customText.trim())
                  ? 0.45
                  : 1,
            },
          ]}
        >
          {busy ? (
            <ActivityIndicator size="small" color={colors.sendInk} />
          ) : (
            <Send size={14} color={colors.sendInk} strokeWidth={2} />
          )}
        </Pressable>
      </View>
    </View>
  );
}

// ── 4. Live Coding Tool Approval Card ───────────────────────────────────────

export interface LiveApprovalPrompt {
  approvalId: string;
  tool: string;
  args?: unknown;
}

export function LiveApprovalCard({
  approval,
  onResolved,
}: {
  approval: LiveApprovalPrompt;
  onResolved: () => void;
}) {
  const { inbox } = useAuth();
  const { colors } = useTheme();
  const t = useT('chat');
  const tc = useT('common');
  const [busy, setBusy] = useState<'allow' | 'always' | 'deny' | null>(null);

  const respond = async (decision: 'allow' | 'always' | 'deny') => {
    if (busy) return;
    setBusy(decision);
    try {
      await inbox.respondApproval(approval.approvalId, decision);
      void Haptics.selectionAsync().catch(() => {});
      onResolved();
    } catch {
      Alert.alert(tc('errorTitle'), t('sendFailed'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.warning }]}>
      <View style={styles.headerRow}>
        <ShieldAlert size={16} color={colors.warning} strokeWidth={2} />
        <Text style={[styles.title, { color: colors.text }]}>
          {t('approveToolTitle', { tool: approval.tool })}
        </Text>
      </View>
      <Text style={[styles.noteText, { color: colors.textMuted }]}>{t('approveToolBody')}</Text>
      <View style={styles.btnRow}>
        <Pressable
          onPress={() => void respond('allow')}
          disabled={busy !== null}
          style={({ pressed }) => [
            styles.primaryBtn,
            { backgroundColor: colors.send, opacity: pressed || busy ? 0.78 : 1 },
          ]}
        >
          <Text style={[styles.primaryBtnText, { color: colors.sendInk }]}>{t('allowOnce')}</Text>
        </Pressable>
        <Pressable
          onPress={() => void respond('always')}
          disabled={busy !== null}
          style={({ pressed }) => [
            styles.outlineBtn,
            { borderColor: colors.borderStrong, backgroundColor: pressed ? colors.hover : 'transparent' },
          ]}
        >
          <Text style={[styles.outlineBtnText, { color: colors.text }]}>{t('allowAlways')}</Text>
        </Pressable>
        <Pressable
          onPress={() => void respond('deny')}
          disabled={busy !== null}
          style={({ pressed }) => [
            styles.outlineBtn,
            { borderColor: colors.border, backgroundColor: pressed ? colors.hover : 'transparent' },
          ]}
        >
          <Text style={[styles.outlineBtnText, { color: colors.textMuted }]}>{t('deny')}</Text>
        </Pressable>
      </View>
    </View>
  );
}

// ── 5. Live Browser Agent Saved-Login & Private Credential Cards ────────────

export function BrowserSavedLoginCard({
  prompt,
  onResolved,
}: {
  prompt: BrowserSavedLoginPrompt;
  onResolved: () => void;
}) {
  const { browserRun } = useAuth();
  const { colors } = useTheme();
  const t = useT('chat');
  const tc = useT('common');
  const [busy, setBusy] = useState(false);

  const decide = async (decision: 'once' | 'always' | 'deny') => {
    if (busy) return;
    setBusy(true);
    try {
      await browserRun.answerSavedLogin(prompt.confirmationId, decision);
      void Haptics.selectionAsync().catch(() => {});
      onResolved();
    } catch {
      Alert.alert(tc('errorTitle'), t('sendFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.accent }]}>
      <View style={styles.headerRow}>
        <Lock size={15} color={colors.accent} strokeWidth={2} />
        <Text style={[styles.title, { color: colors.text }]}>
          {t('browserSavedLoginTitle', { host: prompt.host })}
        </Text>
      </View>
      {prompt.username ? (
        <Text style={[styles.noteText, { color: colors.textMuted }]}>{prompt.username}</Text>
      ) : null}
      <View style={styles.btnRow}>
        <Pressable
          onPress={() => void decide('once')}
          disabled={busy}
          style={[styles.primaryBtn, { backgroundColor: colors.send }]}
        >
          <Text style={[styles.primaryBtnText, { color: colors.sendInk }]}>{t('allowOnce')}</Text>
        </Pressable>
        <Pressable
          onPress={() => void decide('always')}
          disabled={busy}
          style={[styles.outlineBtn, { borderColor: colors.borderStrong }]}
        >
          <Text style={[styles.outlineBtnText, { color: colors.text }]}>{t('allowAlways')}</Text>
        </Pressable>
        <Pressable
          onPress={() => void decide('deny')}
          disabled={busy}
          style={[styles.outlineBtn, { borderColor: colors.border }]}
        >
          <Text style={[styles.outlineBtnText, { color: colors.textMuted }]}>{t('dontUse')}</Text>
        </Pressable>
      </View>
    </View>
  );
}

export function BrowserCredentialCard({
  prompt,
  ghostMode,
  onResolved,
}: {
  prompt: BrowserCredentialPrompt;
  ghostMode?: boolean;
  onResolved: () => void;
}) {
  const { browserRun } = useAuth();
  const { colors } = useTheme();
  const t = useT('chat');
  const tc = useT('common');
  const [values, setValues] = useState<Record<string, string>>({});
  const [saveLogin, setSaveLogin] = useState(false);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await browserRun.submitCredentials(prompt.runId, {
        requestId: prompt.requestId,
        token: prompt.token,
        values,
        save: !ghostMode && saveLogin,
      });
      setValues({});
      void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      onResolved();
    } catch {
      Alert.alert(tc('errorTitle'), t('sendFailed'));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await browserRun.cancelCredentials(prompt.runId, {
        requestId: prompt.requestId,
        token: prompt.token,
      });
    } catch {
      // ignore
    } finally {
      setValues({});
      setBusy(false);
      onResolved();
    }
  };

  return (
    <View style={[styles.card, { backgroundColor: colors.raised, borderColor: colors.accent }]}>
      <View style={styles.headerRow}>
        <KeyRound size={15} color={colors.accent} strokeWidth={2} />
        <Text style={[styles.title, { color: colors.text }]}>
          {t('browserCredentialTitle', { host: prompt.host })}
        </Text>
      </View>
      {prompt.reason ? (
        <Text style={[styles.noteText, { color: colors.textMuted }]}>{prompt.reason}</Text>
      ) : null}

      <View style={styles.optionsWrap}>
        {prompt.fields.map((field) => (
          <TextInput
            key={field}
            value={values[field] ?? ''}
            onChangeText={(v) => setValues((prev) => ({ ...prev, [field]: v }))}
            secureTextEntry={field === 'password'}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType={field === 'email' ? 'email-address' : field === 'otp' ? 'number-pad' : 'default'}
            placeholder={field.toUpperCase()}
            placeholderTextColor={colors.textFaint}
            style={[
              styles.inputFlex,
              { color: colors.text, backgroundColor: colors.bg, borderColor: colors.border },
            ]}
          />
        ))}
      </View>

      {!ghostMode ? (
        <View style={styles.switchRow}>
          <Text style={[styles.noteText, { color: colors.textMuted }]}>{t('browserSaveLogin')}</Text>
          <Switch value={saveLogin} onValueChange={setSaveLogin} />
        </View>
      ) : null}

      <View style={styles.btnRow}>
        <Pressable
          onPress={() => void submit()}
          disabled={busy}
          style={[styles.primaryBtn, { backgroundColor: colors.send }]}
        >
          {busy ? (
            <ActivityIndicator size="small" color={colors.sendInk} />
          ) : (
            <Text style={[styles.primaryBtnText, { color: colors.sendInk }]}>{t('browserSignInSubmit')}</Text>
          )}
        </Pressable>
        <Pressable
          onPress={() => void cancel()}
          disabled={busy}
          style={[styles.outlineBtn, { borderColor: colors.border }]}
        >
          <Text style={[styles.outlineBtnText, { color: colors.textMuted }]}>{tc('cancel')}</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    marginTop: 10,
    borderRadius: 15,
    borderWidth: 1,
    padding: 13,
    gap: 10,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
  },
  title: {
    flex: 1,
    fontSize: 14,
    fontWeight: '600',
  },
  badge: {
    borderRadius: 6,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  badgeText: {
    fontFamily: 'Menlo',
    fontSize: 11,
  },
  questionText: {
    fontSize: 14,
    lineHeight: 20,
  },
  noteText: {
    fontSize: 12,
    lineHeight: 17,
  },
  dismissLink: {
    fontSize: 12.5,
    fontWeight: '500',
  },
  infoPill: {
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  contextText: {
    marginTop: 6,
    padding: 9,
    borderRadius: 8,
    fontSize: 12,
    lineHeight: 17,
  },
  secretsList: { gap: 6 },
  secretRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderRadius: 9,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  secretLabel: { fontSize: 12.5, fontWeight: '600' },
  monoSecretInline: { fontFamily: 'Menlo', fontSize: 11.5, marginTop: 2 },
  monoSecret: { fontFamily: 'Menlo', fontSize: 12, padding: 9, borderRadius: 8 },
  smallBtn: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center' },
  credRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  optionsWrap: { gap: 7 },
  optionBtn: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    borderWidth: 1,
    borderRadius: 11,
    paddingHorizontal: 11,
    paddingVertical: 9,
  },
  optionNum: { fontSize: 12.5, fontWeight: '600', paddingTop: 1 },
  optionText: { fontSize: 13.5, fontWeight: '500', lineHeight: 19 },
  optionDesc: { fontSize: 12, lineHeight: 17, marginTop: 2 },
  replyRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  inputFlex: {
    flex: 1,
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 11,
    paddingVertical: 8,
    fontSize: 14,
  },
  sendCircle: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
  },
  btnRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderRadius: 9,
    paddingHorizontal: 13,
    paddingVertical: 8,
    minHeight: 34,
  },
  primaryBtnText: { fontSize: 13, fontWeight: '600' },
  outlineBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    borderWidth: 1,
    borderRadius: 9,
    paddingHorizontal: 11,
    paddingVertical: 7,
    minHeight: 34,
  },
  outlineBtnText: { fontSize: 12.5, fontWeight: '500' },
  countdownRow: { flexDirection: 'row', alignItems: 'center', gap: 3 },
  countdownText: { fontSize: 11.5, fontWeight: '600', fontVariant: ['tabular-nums'] },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  batchBlock: { gap: 8 },
  batchHeaderRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  optionLabelRow: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
  recBadge: { borderRadius: 6, paddingHorizontal: 6, paddingVertical: 1 },
  recBadgeText: { fontSize: 11, fontWeight: '500' },
});
