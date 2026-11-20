/**
 * Settings (M2-prep App Store 5.1.1(v) account deletion; SUP-8: notifications
 * per agent, server address for self-host users, version, sign out).
 *
 * Delete account is confirm-gated TWICE: an Alert explaining permanence, then
 * the account password (backend re-auth — a stolen bearer token alone cannot
 * delete the account). On success the local session tears down exactly like
 * sign-out.
 *
 * Support contact (guideline 1.2/1.4): a mailto link to the support address.
 */

import React, { useState } from 'react';
import { Alert, Linking, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import { useRouter } from 'expo-router';
import * as Application from 'expo-application';
import { fetchAuth, ApiError } from '@digby/api';
import { useAuth } from '../../lib/auth-context';
import { useTheme } from '../../lib/theme';
import { useT } from '../../lib/i18n';
import { displayHost } from '../../lib/server-url';
import { Button, Card, SectionHeader } from '../../components/ui';

/** Support contact (guideline 1.2/1.4 — reviewer-reachable contact surface). */
const SUPPORT_EMAIL = 'digby@digby.ai';
const PRIVACY_URL = 'https://digby.ai/privacy';

function LinkRow({ label, hint, onPress }: { label: string; hint?: string; onPress: () => void }) {
  const { colors } = useTheme();
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={label} accessibilityHint={hint} style={({ pressed }) => [styles.linkRow, { opacity: pressed ? 0.7 : 1 }]}>
      <View style={{ flex: 1 }}>
        <Text style={[styles.linkLabel, { color: colors.text }]}>{label}</Text>
        {hint ? <Text style={[styles.hint, { color: colors.textMuted }]}>{hint}</Text> : null}
      </View>
      <Text style={{ color: colors.textFaint, fontSize: 20 }} importantForAccessibility="no" accessibilityElementsHidden>
        ›
      </Text>
    </Pressable>
  );
}

export default function Settings() {
  const { user, signOut, api, serverUrl } = useAuth();
  const router = useRouter();
  const { colors } = useTheme();
  const t = useT('settings');
  const tc = useT('common');
  const [password, setPassword] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | undefined>();

  // The NATIVE values: EAS sets the build number remotely (appVersionSource: remote).
  const version = Application.nativeApplicationVersion ?? '—';
  const build = Application.nativeBuildVersion ?? '—';

  const doDelete = async (pw: string) => {
    if (deleting) return;
    setDeleting(true);
    try {
      // THROWS on failure (unlike logout) — the user must know if the deletion did NOT happen.
      await fetchAuth(api).deleteAccount({ password: pw });
      await signOut();
    } catch (err) {
      setDeleting(false);
      setDeleteError(err instanceof ApiError && err.status === 401 ? t('deleteWrongPassword') : t('deleteFailed'));
    }
  };

  const onDeleteAccount = () => {
    Alert.alert(t('deleteTitle'), t('deleteConfirmBody'), [
      { text: tc('cancel'), style: 'cancel' },
      {
        text: t('deleteTitle'),
        style: 'destructive',
        onPress: () => {
          setDeleteError(undefined);
          if (!password) return setDeleteError(t('deleteNeedsPassword'));
          void doDelete(password);
        },
      },
    ]);
  };

  const contactSupport = () => {
    void Linking.openURL(`mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(t('supportSubject'))}`).catch(() => {
      Alert.alert(t('contactSupport'), t('emailUs', { email: SUPPORT_EMAIL }));
    });
  };

  return (
    <ScrollView style={{ backgroundColor: colors.bg }} contentContainerStyle={styles.content}>
      <SectionHeader title={t('account')} />
      <Card>
        <Text style={[styles.body, { color: colors.textMuted }]}>{t('signedInAs', { email: user?.email ?? '' })}</Text>
        <Button label={t('signOut')} variant="secondary" onPress={() => void signOut()} disabled={deleting} style={{ alignSelf: 'flex-start' }} />
      </Card>

      <SectionHeader title={t('notifications')} />
      <Card>
        <LinkRow label={t('notifications')} hint={t('notificationsHint')} onPress={() => router.push('/notification-settings')} />
      </Card>

      <SectionHeader title={t('server')} />
      <Card>
        <LinkRow label={t('server')} hint={t('serverHint', { host: displayHost(serverUrl) })} onPress={() => router.push('/server')} />
      </Card>

      <SectionHeader title={t('support')} />
      <Card>
        <Text style={[styles.body, { color: colors.textMuted }]}>{t('supportBody')}</Text>
        <Button label={t('contactSupport')} variant="secondary" onPress={contactSupport} style={{ alignSelf: 'flex-start' }} />
        <LinkRow label={t('privacy')} onPress={() => void Linking.openURL(PRIVACY_URL).catch(() => {})} />
      </Card>

      <SectionHeader title={t('deleteTitle')} />
      <Card>
        <Text style={[styles.body, { color: colors.textMuted }]}>{t('deleteBody')}</Text>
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
        {deleteError ? (
          <Text style={{ color: colors.danger, fontSize: 14 }} accessibilityLiveRegion="polite">
            {deleteError}
          </Text>
        ) : null}
        <Button label={t('deleteTitle')} variant="danger" onPress={onDeleteAccount} busy={deleting} style={{ alignSelf: 'flex-start' }} />
      </Card>

      <SectionHeader title={t('about')} />
      <Text style={[styles.version, { color: colors.textFaint }]}>{t('version', { version, build })}</Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 12, paddingBottom: 40 },
  body: { fontSize: 15, lineHeight: 21 },
  hint: { fontSize: 13, lineHeight: 18, marginTop: 2 },
  linkRow: { flexDirection: 'row', alignItems: 'center', minHeight: 44, gap: 8 },
  linkLabel: { fontSize: 16 },
  input: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 16 },
  version: { fontSize: 13, paddingHorizontal: 16 },
});
