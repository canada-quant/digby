/**
 * Settings → Server (SUP-8): point the app at a self-hosted Digby.
 *
 * The address is validated by lib/server-url.ts (HTTPS only; http://localhost
 * only in development builds), then probed: GET <origin>/api/health must
 * answer like a Digby backend before the app switches. Switching signs out —
 * a session belongs to one server.
 */

import React, { useEffect, useState } from 'react';
import { KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNavigation, useRouter } from 'expo-router';
import { fetch as expoFetch } from 'expo/fetch';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';
import { DEFAULT_SERVER_URL, displayHost, isDefaultServer, normalizeServerUrl, type ServerUrlError } from '../lib/server-url';
import { computeStackHeaderKeyboardOffset } from '../lib/keyboard-avoidance';
import { Button, Card } from '../components/ui';

const isDev = typeof __DEV__ !== 'undefined' && __DEV__;

/** Does a Digby backend answer at this origin? (/api/health — the unauthenticated probe every instance serves) */
async function looksLikeDigby(origin: string): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await expoFetch(`${origin}/api/health`, { method: 'GET', signal: ctrl.signal });
    if (!res.ok && res.status !== 503) return false;
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    // backend/src/app.ts healthPayload: { status, timestamp, db, redis, uptime, … }
    return !!body && typeof body === 'object' && typeof body.status === 'string' && 'db' in body;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export default function ServerSettings() {
  const { serverUrl, changeServer } = useAuth();
  const router = useRouter();
  const navigation = useNavigation();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { width: winWidth, height: winHeight } = useWindowDimensions();
  const t = useT('server');
  const tc = useT('common');
  const [value, setValue] = useState(isDefaultServer(serverUrl) ? '' : serverUrl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    if (Platform.OS !== 'ios' || !router.canGoBack()) return;
    navigation.setOptions({
      headerRight: () => (
        <Pressable
          onPress={() => router.back()}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={tc('close')}
          style={{ paddingHorizontal: 4, paddingVertical: 6 }}
        >
          <Text style={{ color: colors.text, fontSize: 16, fontWeight: '600' }}>{tc('done')}</Text>
        </Pressable>
      ),
    });
  }, [colors.text, navigation, router, tc]);

  const messageFor = (e: ServerUrlError) =>
    e === 'https_only' ? t('httpsOnly') : e === 'localhost_dev_only' ? t('localhostDevOnly') : e === 'credentials' ? t('noCredentials') : t('invalid');

  const apply = async (url: string | null) => {
    setBusy(true);
    setError(undefined);
    try {
      if (url && !(await looksLikeDigby(url))) {
        setError(t('unreachable'));
        return;
      }
      await changeServer(url);
      router.replace('/sign-in');
    } finally {
      setBusy(false);
    }
  };

  const onUse = () => {
    const r = normalizeServerUrl(value, { dev: isDev });
    if (!r.ok) return setError(messageFor(r.error));
    if (r.url === serverUrl) return router.back();
    void apply(isDefaultServer(r.url) ? null : r.url);
  };

  const keyboardOffset = computeStackHeaderKeyboardOffset({
    platform: Platform.OS,
    topInset: insets.top,
    width: winWidth,
    height: winHeight,
    isPad: Platform.OS === 'ios' && Platform.isPad,
    modal: true,
  });

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: colors.bg }}
      behavior="padding"
      keyboardVerticalOffset={keyboardOffset}
    >
      <ScrollView
        contentContainerStyle={[styles.content, { paddingBottom: Math.max(insets.bottom + 16, 24) }]}
        keyboardShouldPersistTaps="handled"
      >
        <Card>
          <Text style={[styles.body, { color: colors.textMuted }]}>{t('hint')}</Text>
          <Text style={[styles.body, { color: colors.text }]}>{t('current', { host: displayHost(serverUrl) })}</Text>
          <TextInput
            value={value}
            onChangeText={(v) => {
              setValue(v);
              setError(undefined);
            }}
            placeholder={t('placeholder')}
            placeholderTextColor={colors.textFaint}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            textContentType="URL"
            inputMode="url"
            editable={!busy}
            onSubmitEditing={onUse}
            accessibilityLabel={t('title')}
            accessibilityHint={t('hint')}
            style={[styles.input, { color: colors.text, borderColor: error ? colors.danger : colors.border, backgroundColor: colors.bg }]}
          />
          {error ? (
            <Text style={{ color: colors.danger, fontSize: 14 }} accessibilityRole="alert">
              {error}
            </Text>
          ) : null}
          <Button label={busy ? t('checking') : t('use')} onPress={onUse} busy={busy} />
          {!isDefaultServer(serverUrl) ? <Button label={t('reset')} variant="ghost" onPress={() => void apply(null)} disabled={busy} accessibilityHint={DEFAULT_SERVER_URL} /> : null}
        </Card>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 12 },
  body: { fontSize: 15, lineHeight: 21 },
  input: { borderWidth: 1, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 12, fontSize: 16 },
});
