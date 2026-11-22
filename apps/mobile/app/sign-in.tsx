import React, { useEffect, useState } from 'react';
import { ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Text, TextInput } from 'react-native';
import { useRouter } from 'expo-router';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';
import { displayHost } from '../lib/server-url';

export default function SignIn() {
  const { signIn, user, serverUrl } = useAuth();
  const router = useRouter();
  const { colors } = useTheme();
  const t = useT('auth');
  const tc = useT('common');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  // The index route unmounts itself when it <Redirect>s here — navigate on success HERE.
  useEffect(() => {
    if (user) router.replace('/agents');
  }, [user, router]);

  const onSubmit = async () => {
    if (!email.trim() || !password) {
      setError(t('missingFields'));
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      await signIn(email.trim(), password);
    } catch {
      setError(t('signInFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: colors.bg }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView contentContainerStyle={styles.container} keyboardShouldPersistTaps="handled">
        <Text style={[styles.title, { color: colors.accent }]} accessibilityRole="header">
          {tc('appName')}
        </Text>
        <Text style={[styles.subtitle, { color: colors.textMuted }]}>{t('tagline')}</Text>

        <TextInput
          style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.surface }]}
          placeholder={t('email')}
          placeholderTextColor={colors.textFaint}
          autoCapitalize="none"
          autoComplete="email"
          textContentType="username"
          keyboardType="email-address"
          value={email}
          onChangeText={setEmail}
          editable={!busy}
          accessibilityLabel={t('email')}
        />
        <TextInput
          style={[styles.input, { color: colors.text, borderColor: colors.border, backgroundColor: colors.surface }]}
          placeholder={t('password')}
          placeholderTextColor={colors.textFaint}
          secureTextEntry
          autoComplete="password"
          textContentType="password"
          value={password}
          onChangeText={setPassword}
          editable={!busy}
          onSubmitEditing={onSubmit}
          accessibilityLabel={t('password')}
        />

        {error ? (
          <Text style={[styles.error, { color: colors.danger }]} accessibilityRole="alert">
            {error}
          </Text>
        ) : null}

        <Pressable
          style={({ pressed }) => [styles.button, { backgroundColor: pressed ? colors.accentPressed : colors.accent, opacity: busy ? 0.6 : 1 }]}
          onPress={onSubmit}
          disabled={busy || !!user}
          accessibilityRole="button"
          accessibilityLabel={t('signIn')}
          accessibilityState={{ busy, disabled: busy }}
        >
          {busy ? <ActivityIndicator color={colors.onAccent} accessibilityLabel={t('signingIn')} /> : <Text style={[styles.buttonText, { color: colors.onAccent }]}>{t('signIn')}</Text>}
        </Pressable>

        <Text style={[styles.server, { color: colors.textFaint }]}>{t('server', { host: displayHost(serverUrl) })}</Text>
        <Pressable onPress={() => router.push('/server')} accessibilityRole="button" style={styles.link}>
          <Text style={{ color: colors.accent, fontWeight: '600', fontSize: 15 }}>{t('changeServer')}</Text>
        </Pressable>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flexGrow: 1, alignItems: 'stretch', justifyContent: 'center', padding: 24, gap: 12 },
  title: { fontSize: 40, fontWeight: '700', textAlign: 'center' },
  subtitle: { fontSize: 15, textAlign: 'center', marginBottom: 20 },
  input: { borderWidth: 1, borderRadius: 10, padding: 14, fontSize: 16 },
  error: { fontSize: 14 },
  button: { borderRadius: 10, padding: 16, alignItems: 'center', minHeight: 48, justifyContent: 'center' },
  buttonText: { fontSize: 16, fontWeight: '600' },
  server: { fontSize: 13, textAlign: 'center', marginTop: 16 },
  link: { minHeight: 44, alignItems: 'center', justifyContent: 'center' },
});
