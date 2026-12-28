/**
 * Settings — mirrors https://digby.ai/account:
 *   - General: Profile (display name, change password, sign out) + Appearance
 *     (Theme System/Light/Dark, Text size Small/Medium/Large, Follow-up suggestions)
 *   - Assistant: Memory, Saved prompts
 *   - Workspace & alerts: Notifications, Inbox & approvals, Background agents
 *   - Connection & support: Server, More settings on digby.ai, Support/Privacy/Terms
 *   - Danger zone: Password-gated Delete account (App Store 5.1.1(v))
 */

import React, { useEffect, useState } from 'react';
import { Alert, KeyboardAvoidingView, Linking, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, TextInput, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Redirect, useRouter } from 'expo-router';
import * as Application from 'expo-application';
import {
  AudioLines,
  Bell,
  Bot,
  Brain,
  CalendarClock,
  ChevronRight,
  ExternalLink,
  FileText,
  Inbox as InboxIcon,
  Lightbulb,
  ListTodo,
  Server,
  SquareSlash,
} from 'lucide-react-native';
import { fetchAuth, fetchChildren, ApiError, TTS_VOICES } from '@digby/api';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useAppearance, type ChatTextSize, type ThemePreference } from '../lib/appearance';
import { useVoicePrefs } from '../lib/voice-prefs';
import { VOICE_SPEED_OPTIONS, type VadSensitivity } from '../lib/voice-helpers';
import { useT } from '../lib/i18n';
import { displayHost, isDigbyCloudServer } from '../lib/server-url';
import { openExternalLink } from '../lib/external-links';
import { computeStackHeaderKeyboardOffset } from '../lib/keyboard-avoidance';
import { checkAndFetchOtaUpdate, getActiveOtaLabel, reloadToApplyOtaUpdate } from '../lib/ota-updates';
import {
  buildAppleDeletePayload,
  isAppleAuthCancelled,
  userHasAppleProvider,
} from '../lib/apple-auth';
import { requestAppleCredential } from '../lib/apple-auth-native';
import { AmbientWatchCard } from '../components/AmbientWatchCard';
import { Button, Card, SectionHeader } from '../components/ui';

const SUPPORT_EMAIL = 'digby@digby.ai';
const PRIVACY_URL = 'https://digby.ai/privacy';
const TERMS_URL = 'https://digby.ai/terms';

function LinkRow({
  icon,
  label,
  hint,
  external,
  onPress,
}: {
  icon?: React.ReactNode;
  label: string;
  hint?: string;
  external?: boolean;
  onPress: () => void;
}) {
  const { colors } = useTheme();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={hint}
      style={({ pressed }) => [styles.linkRow, { opacity: pressed ? 0.7 : 1 }]}
    >
      {icon ? <View style={styles.linkIcon}>{icon}</View> : null}
      <View style={{ flex: 1 }}>
        <Text style={[styles.linkLabel, { color: colors.text }]}>{label}</Text>
        {hint ? <Text style={[styles.hint, { color: colors.textMuted }]}>{hint}</Text> : null}
      </View>
      {external ? (
        <ExternalLink size={16} color={colors.textFaint} strokeWidth={1.75} />
      ) : (
        <ChevronRight size={18} color={colors.textFaint} strokeWidth={1.75} />
      )}
    </Pressable>
  );
}

function Segmented<T extends string>({
  options,
  value,
  onChange,
}: {
  options: Array<{ value: T; label: string }>;
  value: T;
  onChange: (v: T) => void;
}) {
  const { colors } = useTheme();
  return (
    <View style={[styles.segment, { backgroundColor: colors.surfaceAlt, borderColor: colors.border }]}>
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <Pressable
            key={opt.value}
            onPress={() => onChange(opt.value)}
            style={[styles.segmentBtn, active && { backgroundColor: colors.raised }]}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
          >
            <Text style={[styles.segmentText, { color: active ? colors.text : colors.textMuted, fontWeight: active ? '600' : '500' }]}>
              {opt.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export default function Settings() {
  const { user, signOut, api, serverUrl, preferences, userPrefs, refreshUserPrefs } = useAuth();
  const router = useRouter();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { width: winWidth, height: winHeight } = useWindowDimensions();
  const { themePref, setThemePref, textSize, setTextSize } = useAppearance();
  const { prefs: voicePrefs, setPrefs: setVoicePrefs } = useVoicePrefs();
  const t = useT('settings');
  const tc = useT('common');
  const isChild = user?.isChild === true;

  // Parent PIN gate for leaving Digby Kids on mobile
  const [pinPromptOpen, setPinPromptOpen] = useState(false);
  const [parentPin, setParentPin] = useState('');
  const [verifyingPin, setVerifyingPin] = useState(false);
  const [pinError, setPinError] = useState<string | null>(null);

  const handleKidSignOutConfirm = async () => {
    if (verifyingPin) return;
    const digits = parentPin.replace(/\D/g, '');
    if (digits.length < 4) {
      setPinError(t('parentPinWrong'));
      return;
    }
    setVerifyingPin(true);
    setPinError(null);
    try {
      const ok = await fetchChildren(api).verifyParentPin(digits);
      if (!ok) {
        setPinError(t('parentPinWrong'));
        return;
      }
      setPinPromptOpen(false);
      setParentPin('');
      await signOut();
    } catch {
      setPinError(t('parentPinFailed'));
    } finally {
      setVerifyingPin(false);
    }
  };

  // Display name
  const [displayName, setDisplayName] = useState(userPrefs.displayName ?? '');
  const [savingName, setSavingName] = useState(false);

  // Follow-up suggestions account default
  const [followUpsDefault, setFollowUpsDefault] = useState(userPrefs.followUpSuggestionsEnabled !== false);
  const [savingFollowUps, setSavingFollowUps] = useState(false);

  // Home screen panel visibility toggles
  const [homeTaskBoardVisible, setHomeTaskBoardVisible] = useState(userPrefs.homeTaskBoardVisible !== false);
  const [homeLivePanelsVisible, setHomeLivePanelsVisible] = useState(userPrefs.homeLivePanelsVisible !== false);
  const [savingHomeVisibility, setSavingHomeVisibility] = useState<'taskBoard' | 'livePanels' | null>(null);

  // Change password
  const [pwOpen, setPwOpen] = useState(false);
  const [currentPw, setCurrentPw] = useState('');
  const [newPw, setNewPw] = useState('');
  const [changingPw, setChangingPw] = useState(false);
  const [pwNotice, setPwNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  // Delete account
  const [password, setPassword] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>();
  const [preferPasswordDelete, setPreferPasswordDelete] = useState(false);
  const canDeleteWithApple = Platform.OS === 'ios' && userHasAppleProvider(user);
  const useAppleDelete = canDeleteWithApple && !preferPasswordDelete;

  // OTA update check
  const [checkingUpdate, setCheckingUpdate] = useState(false);

  useEffect(() => {
    setDisplayName(userPrefs.displayName ?? '');
    setFollowUpsDefault(userPrefs.followUpSuggestionsEnabled !== false);
    setHomeTaskBoardVisible(userPrefs.homeTaskBoardVisible !== false);
    setHomeLivePanelsVisible(userPrefs.homeLivePanelsVisible !== false);
  }, [
    userPrefs.displayName,
    userPrefs.followUpSuggestionsEnabled,
    userPrefs.homeTaskBoardVisible,
    userPrefs.homeLivePanelsVisible,
  ]);

  if (user === undefined) return <Redirect href="/sign-in" />;

  const version = Application.nativeApplicationVersion ?? '—';
  const build = Application.nativeBuildVersion ?? '—';
  const otaLabel = getActiveOtaLabel();

  const handleCheckForUpdate = async () => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    try {
      const outcome = await checkAndFetchOtaUpdate();
      if (outcome === 'ready') {
        Alert.alert(t('updateReadyTitle'), t('updateReadyBody'), [
          { text: tc('cancel'), style: 'cancel' },
          { text: t('restartNow'), onPress: () => void reloadToApplyOtaUpdate() },
        ]);
      } else if (outcome === 'up-to-date') {
        Alert.alert(t('about'), t('updateUpToDate'));
      } else if (outcome === 'unavailable') {
        Alert.alert(t('about'), t('updateUnavailable'));
      } else {
        Alert.alert(tc('errorTitle'), t('updateFailed'));
      }
    } finally {
      setCheckingUpdate(false);
    }
  };

  const saveDisplayName = async () => {
    if (savingName) return;
    setSavingName(true);
    try {
      await preferences.update({ displayName: displayName.trim() });
      await refreshUserPrefs();
      Alert.alert(tc('saved'), t('displayNameSaved'));
    } catch {
      Alert.alert(tc('errorTitle'), t('displayNameFailed'));
    } finally {
      setSavingName(false);
    }
  };

  const toggleFollowUpsDefault = async (next: boolean) => {
    setFollowUpsDefault(next);
    setSavingFollowUps(true);
    try {
      await preferences.update({ followUpSuggestionsEnabled: next });
      await refreshUserPrefs();
    } catch {
      setFollowUpsDefault(!next);
    } finally {
      setSavingFollowUps(false);
    }
  };

  const toggleHomeTaskBoardVisible = async (next: boolean) => {
    setHomeTaskBoardVisible(next);
    setSavingHomeVisibility('taskBoard');
    try {
      await preferences.update({ homeTaskBoardVisible: next });
      await refreshUserPrefs();
    } catch {
      setHomeTaskBoardVisible(!next);
    } finally {
      setSavingHomeVisibility(null);
    }
  };

  const toggleHomeLivePanelsVisible = async (next: boolean) => {
    setHomeLivePanelsVisible(next);
    setSavingHomeVisibility('livePanels');
    try {
      await preferences.update({ homeLivePanelsVisible: next });
      await refreshUserPrefs();
    } catch {
      setHomeLivePanelsVisible(!next);
    } finally {
      setSavingHomeVisibility(null);
    }
  };

  const handleChangePassword = async () => {
    if (changingPw) return;
    setPwNotice(null);
    if (!currentPw || newPw.length < 8) {
      setPwNotice({ kind: 'err', text: t('passwordMismatch') });
      return;
    }
    setChangingPw(true);
    try {
      await fetchAuth(api).changePassword({ currentPassword: currentPw, newPassword: newPw });
      setCurrentPw('');
      setNewPw('');
      setPwNotice({ kind: 'ok', text: t('passwordUpdated') });
    } catch {
      setPwNotice({ kind: 'err', text: t('passwordFailed') });
    } finally {
      setChangingPw(false);
    }
  };

  const doDelete = async (pw: string) => {
    if (deleting) return;
    setDeleting(true);
    try {
      await fetchAuth(api).deleteAccount({ password: pw });
      await signOut();
    } catch (err) {
      setDeleting(false);
      setDeleteError(err instanceof ApiError && err.status === 401 ? t('deleteWrongPassword') : t('deleteFailed'));
    }
  };

  const doDeleteWithApple = async () => {
    if (deleting) return;
    setDeleting(true);
    setDeleteError(undefined);
    try {
      const { credential, rawNonce } = await requestAppleCredential();
      await fetchAuth(api).deleteAccount(buildAppleDeletePayload(credential, rawNonce));
      await signOut();
    } catch (err) {
      setDeleting(false);
      if (!isAppleAuthCancelled(err)) {
        setDeleteError(t('deleteAppleFailed'));
      }
    }
  };

  const onDeleteAccount = () => {
    setDeleteError(undefined);
    if (useAppleDelete) {
      Alert.alert(t('deleteTitle'), t('deleteConfirmBody'), [
        { text: tc('cancel'), style: 'cancel' },
        {
          text: t('deleteTitle'),
          style: 'destructive',
          onPress: () => void doDeleteWithApple(),
        },
      ]);
      return;
    }
    if (!password) {
      setDeleteError(t('deleteNeedsPassword'));
      return;
    }
    Alert.alert(t('deleteTitle'), t('deleteConfirmBody'), [
      { text: tc('cancel'), style: 'cancel' },
      {
        text: t('deleteTitle'),
        style: 'destructive',
        onPress: () => void doDelete(password),
      },
    ]);
  };

  const contactSupport = () => {
    void Linking.openURL(`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(t('supportSubject'))}`).catch(() => {
      Alert.alert(t('contactSupport'), t('emailUs', { email: SUPPORT_EMAIL }));
    });
  };

  const webAccountUrl = `${serverUrl.replace(/\/+$/, '')}/account`;
  // App Store Guideline 3.1.1 (Canada): hide the generic Digby Cloud web
  // account link on iOS because https://digby.ai/account includes web billing;
  // keep it on Android and for self-hosted servers.
  const showWebAccountLink = !(Platform.OS === 'ios' && isDigbyCloudServer(serverUrl));

  const keyboardOffset = computeStackHeaderKeyboardOffset({
    platform: Platform.OS,
    topInset: insets.top,
    width: winWidth,
    height: winHeight,
    isPad: Platform.OS === 'ios' && Platform.isPad,
  });

  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: colors.bg }} behavior="padding" keyboardVerticalOffset={keyboardOffset}>
      <ScrollView
        style={{ flex: 1, backgroundColor: colors.bg }}
        contentContainerStyle={[styles.content, { paddingBottom: Math.max(insets.bottom + 28, 48) }]}
        keyboardShouldPersistTaps="handled"
      >
      {/* ── GENERAL: PROFILE & APPEARANCE ── */}
      <SectionHeader title={t('groupGeneral')} />
      <Card>
        <Text style={[styles.body, { color: colors.textMuted }]}>{t('signedInAs', { email: user?.email ?? '' })}</Text>

        <View style={styles.fieldGroup}>
          <Text style={[styles.fieldLabel, { color: colors.text }]}>{t('displayName')}</Text>
          <View style={styles.inlineRow}>
            <TextInput
              style={[styles.input, { flex: 1, color: colors.text, borderColor: colors.border, backgroundColor: colors.bg }]}
              placeholder={t('displayNamePlaceholder')}
              placeholderTextColor={colors.textFaint}
              value={displayName}
              onChangeText={setDisplayName}
              maxLength={60}
            />
            <Button label={tc('save')} variant="secondary" onPress={() => void saveDisplayName()} busy={savingName} />
          </View>
        </View>

        {isChild ? (
          <Text style={[styles.hint, { color: colors.textMuted }]}>{t('kidsModeNote')}</Text>
        ) : (
          <>
            <View style={[styles.divider, { backgroundColor: colors.border }]} />

            <Pressable onPress={() => setPwOpen((v) => !v)} style={styles.linkRow}>
              <Text style={[styles.linkLabel, { color: colors.text, flex: 1 }]}>{t('changePassword')}</Text>
              <ChevronRight size={17} color={colors.textFaint} strokeWidth={1.75} />
            </Pressable>

            {pwOpen ? (
              <View style={styles.pwBox}>
                <TextInput
                  style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.bg }]}
                  placeholder={t('currentPassword')}
                  placeholderTextColor={colors.textFaint}
                  secureTextEntry
                  autoCapitalize="none"
                  value={currentPw}
                  onChangeText={setCurrentPw}
                />
                <TextInput
                  style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.bg }]}
                  placeholder={t('newPassword')}
                  placeholderTextColor={colors.textFaint}
                  secureTextEntry
                  autoCapitalize="none"
                  value={newPw}
                  onChangeText={setNewPw}
                />
                {pwNotice ? (
                  <Text style={{ color: pwNotice.kind === 'ok' ? colors.success : colors.danger, fontSize: 13.5 }}>
                    {pwNotice.text}
                  </Text>
                ) : null}
                <Button label={t('changePassword')} onPress={() => void handleChangePassword()} busy={changingPw} style={{ alignSelf: 'flex-start' }} />
              </View>
            ) : null}
          </>
        )}

        <View style={[styles.divider, { backgroundColor: colors.border }]} />
        {isChild && pinPromptOpen ? (
          <View style={styles.pwBox}>
            <Text style={[styles.fieldLabel, { color: colors.text }]}>{t('parentPinTitle')}</Text>
            <Text style={[styles.hint, { color: colors.textMuted }]}>{t('parentPinHint')}</Text>
            <TextInput
              style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.bg }]}
              placeholder={t('parentPinPlaceholder')}
              placeholderTextColor={colors.textFaint}
              secureTextEntry
              keyboardType="number-pad"
              maxLength={6}
              value={parentPin}
              onChangeText={(v) => setParentPin(v.replace(/\D/g, ''))}
            />
            {pinError ? (
              <Text style={{ color: colors.danger, fontSize: 13.5 }} accessibilityLiveRegion="polite">
                {pinError}
              </Text>
            ) : null}
            <View style={styles.inlineRow}>
              <Button label={t('signOut')} onPress={() => void handleKidSignOutConfirm()} busy={verifyingPin} />
              <Button
                label={tc('cancel')}
                variant="secondary"
                onPress={() => {
                  setPinPromptOpen(false);
                  setParentPin('');
                  setPinError(null);
                }}
              />
            </View>
          </View>
        ) : (
          <Button
            label={t('signOut')}
            variant="secondary"
            onPress={() => {
              if (isChild) {
                setPinPromptOpen(true);
                setPinError(null);
              } else {
                void signOut();
              }
            }}
            disabled={deleting}
            style={{ alignSelf: 'flex-start' }}
          />
        )}
      </Card>

      <Card style={{ marginTop: 10 }}>
        <Text style={[styles.cardHeading, { color: colors.text }]}>{t('appearance')}</Text>

        <View style={styles.fieldGroup}>
          <Text style={[styles.fieldLabel, { color: colors.textMuted }]}>{t('theme')}</Text>
          <Segmented<ThemePreference>
            value={themePref}
            onChange={setThemePref}
            options={[
              { value: 'system', label: t('themeSystem') },
              { value: 'light', label: t('themeLight') },
              { value: 'dark', label: t('themeDark') },
            ]}
          />
        </View>

        <View style={styles.fieldGroup}>
          <Text style={[styles.fieldLabel, { color: colors.textMuted }]}>{t('textSize')}</Text>
          <Segmented<ChatTextSize>
            value={textSize}
            onChange={setTextSize}
            options={[
              { value: 'small', label: t('textSmall') },
              { value: 'medium', label: t('textMedium') },
              { value: 'large', label: t('textLarge') },
            ]}
          />
        </View>

        {!isChild ? (
          <>
            <View style={[styles.divider, { backgroundColor: colors.border }]} />
            <View style={styles.switchRow}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.linkLabel, { color: colors.text }]}>{t('followUpsDefault')}</Text>
                <Text style={[styles.hint, { color: colors.textMuted }]}>{t('followUpsDefaultHint')}</Text>
              </View>
              <Switch
                value={followUpsDefault}
                disabled={savingFollowUps}
                onValueChange={(v) => void toggleFollowUpsDefault(v)}
                trackColor={{ true: colors.send, false: colors.border }}
              />
            </View>

            <View style={[styles.divider, { backgroundColor: colors.border }]} />
            <View style={styles.switchRow}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.linkLabel, { color: colors.text }]}>{t('homeTaskBoardVisible')}</Text>
                <Text style={[styles.hint, { color: colors.textMuted }]}>{t('homeTaskBoardVisibleHint')}</Text>
              </View>
              <Switch
                value={homeTaskBoardVisible}
                disabled={savingHomeVisibility !== null}
                onValueChange={(v) => void toggleHomeTaskBoardVisible(v)}
                trackColor={{ true: colors.send, false: colors.border }}
              />
            </View>

            <View style={[styles.divider, { backgroundColor: colors.border }]} />
            <View style={styles.switchRow}>
              <View style={{ flex: 1 }}>
                <Text style={[styles.linkLabel, { color: colors.text }]}>{t('homeLivePanelsVisible')}</Text>
                <Text style={[styles.hint, { color: colors.textMuted }]}>{t('homeLivePanelsVisibleHint')}</Text>
              </View>
              <Switch
                value={homeLivePanelsVisible}
                disabled={savingHomeVisibility !== null}
                onValueChange={(v) => void toggleHomeLivePanelsVisible(v)}
                trackColor={{ true: colors.send, false: colors.border }}
              />
            </View>
          </>
        ) : null}
      </Card>

      {/* ── ASSISTANT: AMBIENT WATCH, MEMORY, VOICE & SAVED PROMPTS ── */}
      {!isChild ? (
        <>
          <SectionHeader title={t('groupAssistant')} />
          <AmbientWatchCard />
          <Card style={{ marginTop: 10 }}>
            <LinkRow
              icon={<Brain size={18} color={colors.textMuted} strokeWidth={1.75} />}
              label={t('memory')}
              hint={t('memoryHint')}
              onPress={() => router.push('/memory')}
            />
            <View style={[styles.divider, { backgroundColor: colors.border }]} />
            <LinkRow
              icon={<SquareSlash size={18} color={colors.textMuted} strokeWidth={1.75} />}
              label={t('prompts')}
              hint={t('promptsHint')}
              onPress={() => router.push('/prompts')}
            />
            <View style={[styles.divider, { backgroundColor: colors.border }]} />
            <LinkRow
              icon={<Lightbulb size={18} color={colors.textMuted} strokeWidth={1.75} />}
              label={t('suggestions')}
              hint={t('suggestionsHint')}
              onPress={() => router.push('/suggestions')}
            />
          </Card>
        </>
      ) : null}

      {/* Voice Mode & Read Aloud preferences */}
      <Card style={{ marginTop: 10 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <AudioLines size={17} color={colors.textMuted} strokeWidth={1.8} />
          <Text style={[styles.cardHeading, { color: colors.text }]}>{t('voiceSectionTitle')}</Text>
        </View>
        <View style={{ gap: 6 }}>
          <Text style={[styles.fieldLabel, { color: colors.textMuted }]}>{t('voiceSpeakingVoice')}</Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8 }}>
            {TTS_VOICES.map((v) => {
              const active = voicePrefs.voiceId === v.id;
              return (
                <Pressable
                  key={v.id}
                  onPress={() => setVoicePrefs({ voiceId: v.id })}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 6,
                    borderRadius: 999,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: active ? colors.send : colors.border,
                    backgroundColor: active ? colors.send : colors.bg,
                  }}
                >
                  <Text style={{ fontSize: 13, fontWeight: '500', color: active ? colors.sendInk : colors.text }}>
                    {v.label}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
        <View style={{ gap: 6 }}>
          <Text style={[styles.fieldLabel, { color: colors.textMuted }]}>{t('voiceSpeed')}</Text>
          <Segmented<string>
            value={String(voicePrefs.playbackRate)}
            options={VOICE_SPEED_OPTIONS.map((r) => ({ value: String(r), label: r === 1 ? '1×' : `${r}×` }))}
            onChange={(raw) => setVoicePrefs({ playbackRate: Number(raw) })}
          />
        </View>
        <View style={{ gap: 6 }}>
          <Text style={[styles.fieldLabel, { color: colors.textMuted }]}>{t('voiceSensitivity')}</Text>
          <Segmented<VadSensitivity>
            value={voicePrefs.sensitivity}
            options={[
              { value: 'sensitive', label: t('voiceSensitivitySensitive') },
              { value: 'normal', label: t('voiceSensitivityNormal') },
              { value: 'noisy', label: t('voiceSensitivityNoisy') },
            ]}
            onChange={(sensitivity) => setVoicePrefs({ sensitivity })}
          />
        </View>
      </Card>

      {/* ── WORKSPACE & ALERTS ── */}
      {!isChild ? (
        <>
          <SectionHeader title={t('groupWorkspace')} />
          <Card>
            <LinkRow
              icon={<ListTodo size={18} color={colors.textMuted} strokeWidth={1.75} />}
              label={t('tasks')}
              hint={t('tasksHint')}
              onPress={() => router.push('/tasks')}
            />
            <View style={[styles.divider, { backgroundColor: colors.border }]} />
            <LinkRow
              icon={<FileText size={18} color={colors.textMuted} strokeWidth={1.75} />}
              label={t('files')}
              hint={t('filesHint')}
              onPress={() => router.push('/files')}
            />
            <View style={[styles.divider, { backgroundColor: colors.border }]} />
            <LinkRow
              icon={<CalendarClock size={18} color={colors.textMuted} strokeWidth={1.75} />}
              label={t('schedules')}
              hint={t('schedulesHint')}
              onPress={() => router.push('/schedules')}
            />
            <View style={[styles.divider, { backgroundColor: colors.border }]} />
            <LinkRow
              icon={<Bell size={18} color={colors.textMuted} strokeWidth={1.75} />}
              label={t('notifications')}
              hint={t('notificationsHint')}
              onPress={() => router.push('/notification-settings')}
            />
            <View style={[styles.divider, { backgroundColor: colors.border }]} />
            <LinkRow
              icon={<InboxIcon size={18} color={colors.textMuted} strokeWidth={1.75} />}
              label={t('inbox')}
              hint={t('inboxHint')}
              onPress={() => router.push('/inbox')}
            />
            <View style={[styles.divider, { backgroundColor: colors.border }]} />
            <LinkRow
              icon={<Bot size={18} color={colors.textMuted} strokeWidth={1.75} />}
              label={t('agents')}
              hint={t('agentsHint')}
              onPress={() => router.push('/agents')}
            />
          </Card>

          {/* ── CONNECTION & SUPPORT ── */}
          <SectionHeader title={t('groupConnection')} />
          <Card>
            <LinkRow
              icon={<Server size={18} color={colors.textMuted} strokeWidth={1.75} />}
              label={t('server')}
              hint={t('serverHint', { host: displayHost(serverUrl) })}
              onPress={() => router.push('/server')}
            />
            {showWebAccountLink ? (
              <>
                <View style={[styles.divider, { backgroundColor: colors.border }]} />
                <LinkRow
                  label={t('openWebSettings')}
                  hint={t('openWebSettingsHint')}
                  external
                  onPress={() => void openExternalLink(webAccountUrl)}
                />
              </>
            ) : null}
            <View style={[styles.divider, { backgroundColor: colors.border }]} />
            <LinkRow label={t('contactSupport')} hint={t('supportBody')} onPress={contactSupport} />
            <View style={[styles.divider, { backgroundColor: colors.border }]} />
            <LinkRow
              label={checkingUpdate ? t('checkingUpdate') : t('checkForUpdate')}
              hint={otaLabel ? `${t('version', { version, build })} · ${otaLabel}` : t('version', { version, build })}
              onPress={() => void handleCheckForUpdate()}
            />
            <View style={[styles.divider, { backgroundColor: colors.border }]} />
            <LinkRow label={t('privacy')} external onPress={() => void openExternalLink(PRIVACY_URL)} />
            <View style={[styles.divider, { backgroundColor: colors.border }]} />
            <LinkRow label={t('terms')} external onPress={() => void openExternalLink(TERMS_URL)} />
          </Card>

          {/* ── DANGER ZONE: DELETE ACCOUNT ── */}
          <SectionHeader title={t('deleteTitle')} />
          <Card>
            <Text style={[styles.body, { color: colors.textMuted }]}>
              {useAppleDelete ? t('deleteWithAppleHint') : t('deleteBody')}
            </Text>
            {!useAppleDelete ? (
              <TextInput
                style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.bg }]}
                placeholder={t('deletePassword')}
                placeholderTextColor={colors.textFaint}
                secureTextEntry
                autoCapitalize="none"
                autoCorrect={false}
                value={password}
                onChangeText={setPassword}
                editable={!deleting}
                accessibilityLabel={t('deletePasswordA11y')}
              />
            ) : null}
            {deleteError ? (
              <Text style={{ color: colors.danger, fontSize: 14 }} accessibilityLiveRegion="polite">
                {deleteError}
              </Text>
            ) : null}
            <Button
              label={useAppleDelete ? t('deleteWithAppleBtn') : t('deleteTitle')}
              variant="danger"
              onPress={onDeleteAccount}
              busy={deleting}
              style={{ alignSelf: 'flex-start' }}
            />
            {canDeleteWithApple ? (
              <Pressable
                onPress={() => {
                  setDeleteError(undefined);
                  setPreferPasswordDelete((v) => !v);
                }}
                accessibilityRole="button"
                hitSlop={8}
              >
                <Text style={{ color: colors.textMuted, fontSize: 13, textDecorationLine: 'underline' }}>
                  {useAppleDelete ? t('deleteWithPasswordToggle') : t('deleteWithAppleToggle')}
                </Text>
              </Pressable>
            ) : null}
          </Card>
        </>
      ) : null}

      <SectionHeader title={t('about')} />
      <Text style={[styles.version, { color: colors.textFaint }]}>
        {otaLabel ? `${t('version', { version, build })} · ${otaLabel}` : t('version', { version, build })}
      </Text>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 14, paddingBottom: 48 },
  cardHeading: { fontSize: 15.5, fontWeight: '600', marginBottom: 4 },
  body: { fontSize: 14.5, lineHeight: 20 },
  hint: { fontSize: 12.5, lineHeight: 17, marginTop: 2 },
  fieldGroup: { gap: 6 },
  fieldLabel: { fontSize: 13.5, fontWeight: '600' },
  inlineRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  linkRow: { flexDirection: 'row', alignItems: 'center', minHeight: 44, gap: 10 },
  linkIcon: { width: 22, alignItems: 'center' },
  linkLabel: { fontSize: 15.5, fontWeight: '500' },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 4 },
  divider: { height: StyleSheet.hairlineWidth, marginVertical: 2 },
  pwBox: { gap: 8, paddingTop: 4 },
  input: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15.5 },
  segment: { flexDirection: 'row', borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, padding: 3 },
  segmentBtn: { flex: 1, minHeight: 36, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  segmentText: { fontSize: 13.5 },
  version: { fontSize: 13, paddingHorizontal: 16 },
});
