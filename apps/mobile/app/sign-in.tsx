import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as AppleAuthentication from 'expo-apple-authentication';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';
import { displayHost, isDigbyCloudServer } from '../lib/server-url';
import { openExternalLink } from '../lib/external-links';
import {
  buildAppleSignInPayload,
  isAppleAuthCancelled,
} from '../lib/apple-auth';
import {
  isAppleSignInAvailable,
  requestAppleCredential,
} from '../lib/apple-auth-native';
import { DigbySpinner } from '../components/DigbySpinner';

const TERMS_URL = 'https://digby.ai/terms';
const PRIVACY_URL = 'https://digby.ai/privacy';
const PASSWORD_MIN_LENGTH = 8;

export default function SignIn() {
  const { signIn, signUp, signInWithApple, user, serverUrl } = useAuth();
  const router = useRouter();
  const { colors, dark } = useTheme();
  const insets = useSafeAreaInsets();
  const t = useT('auth');
  const tc = useT('common');
  const [mode, setMode] = useState<'signIn' | 'signUp'>('signIn');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [appleAvailable, setAppleAvailable] = useState(false);
  const [error, setError] = useState<string | undefined>();

  useEffect(() => {
    let cancelled = false;
    void isAppleSignInAvailable().then((ok) => {
      if (!cancelled) setAppleAvailable(ok);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const isSignUp = mode === 'signUp';
  const useBrowserSignUp = isSignUp && isDigbyCloudServer(serverUrl);

  const openWebSignUp = () => {
    const base = serverUrl.replace(/\/+$/, '');
    void openExternalLink(`${base}/login?signup=true`);
  };

  const onAppleSignIn = async () => {
    if (busy || user) return;
    setBusy(true);
    setError(undefined);
    try {
      const { credential, rawNonce } = await requestAppleCredential();
      const payload = buildAppleSignInPayload(credential, rawNonce);
      await signInWithApple(payload);
    } catch (err) {
      if (!isAppleAuthCancelled(err)) {
        setError(t('appleSignInFailed'));
      }
    } finally {
      setBusy(false);
    }
  };

  // The index route unmounts itself when it <Redirect>s here — navigate on success HERE.
  useEffect(() => {
    if (user) router.replace('/');
  }, [user, router]);

  const onSubmit = async () => {
    const trimmedEmail = email.trim();
    if (!trimmedEmail || !password) {
      setError(t('missingFields'));
      return;
    }
    if (isSignUp && password.trim().length < PASSWORD_MIN_LENGTH) {
      setError(t('passwordTooShort'));
      return;
    }
    setBusy(true);
    setError(undefined);
    try {
      if (isSignUp) {
        await signUp(trimmedEmail, password);
      } else {
        await signIn(trimmedEmail, password);
      }
    } catch {
      setError(isSignUp ? t('signUpFailed') : t('signInFailed'));
    } finally {
      setBusy(false);
    }
  };

  const openForgotPassword = () => {
    const base = serverUrl.replace(/\/+$/, '');
    const trimmed = email.trim();
    const url = trimmed
      ? `${base}/forgot-password?email=${encodeURIComponent(trimmed)}`
      : `${base}/forgot-password`;
    void openExternalLink(url);
  };

  const switchMode = (next: 'signIn' | 'signUp') => {
    setError(undefined);
    setMode(next);
  };

  return (
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: colors.bg }}
      behavior="padding"
    >
      <StatusBar style={dark ? 'light' : 'dark'} />
      <ScrollView
        contentContainerStyle={[
          styles.container,
          {
            paddingTop: Math.max(insets.top + 24, 48),
            paddingBottom: Math.max(insets.bottom + 24, 32),
          },
        ]}
        keyboardShouldPersistTaps="handled"
      >
        {/* Brand header — Digby Frontier: iconic spinning propeller hat on quiet neutral ink */}
        <View style={styles.brandBlock}>
          <DigbySpinner size={64} float label={tc('appName')} />
          <Text style={[styles.brandName, { color: colors.text }]} accessibilityRole="header">
            {tc('appName')}
          </Text>
          <Text style={[styles.tagline, { color: colors.textMuted }]}>{t('tagline')}</Text>
        </View>

        {/* Auth card */}
        <View style={styles.formBlock}>
          <Text style={[styles.heading, { color: colors.text }]}>
            {isSignUp ? t('createAccount') : t('welcomeBack')}
          </Text>
          <Text style={[styles.subheading, { color: colors.textMuted }]}>
            {isSignUp ? t('createAccountSubtitle') : t('signInSubtitle')}
          </Text>

          {/* Segmented switcher (mirrors web /login) */}
          <View
            style={[
              styles.segment,
              { backgroundColor: colors.surfaceAlt, borderColor: colors.border },
            ]}
            accessibilityRole="tablist"
          >
            {(['signIn', 'signUp'] as const).map((tabKey) => {
              const active = mode === tabKey;
              return (
                <Pressable
                  key={tabKey}
                  onPress={() => switchMode(tabKey)}
                  disabled={busy}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  style={[
                    styles.segmentItem,
                    active && [
                      styles.segmentItemActive,
                      { backgroundColor: colors.surface, borderColor: colors.border },
                    ],
                  ]}
                >
                  <Text
                    style={[
                      styles.segmentText,
                      { color: active ? colors.text : colors.textMuted },
                    ]}
                  >
                    {tabKey === 'signIn' ? t('signIn') : t('createAccount')}
                  </Text>
                </Pressable>
              );
            })}
          </View>

          {appleAvailable ? (
            <>
              <AppleAuthentication.AppleAuthenticationButton
                buttonType={
                  isSignUp
                    ? AppleAuthentication.AppleAuthenticationButtonType.SIGN_UP
                    : AppleAuthentication.AppleAuthenticationButtonType.CONTINUE
                }
                buttonStyle={
                  dark
                    ? AppleAuthentication.AppleAuthenticationButtonStyle.WHITE
                    : AppleAuthentication.AppleAuthenticationButtonStyle.BLACK
                }
                cornerRadius={10}
                style={[styles.appleButton, busy && { opacity: 0.6 }]}
                onPress={() => void onAppleSignIn()}
              />
              <View style={styles.orRow}>
                <View style={[styles.orLine, { backgroundColor: colors.border }]} />
                <Text style={[styles.orLabel, { color: colors.textFaint }]}>{t('orContinueWith')}</Text>
                <View style={[styles.orLine, { backgroundColor: colors.border }]} />
              </View>
            </>
          ) : null}

          {useBrowserSignUp ? (
            <View style={{ gap: 12 }}>
              <Text style={[styles.subheading, { color: colors.textMuted, marginTop: 0 }]}>
                {t('webSignUpHint')}
              </Text>
              {error ? (
                <Text style={[styles.error, { color: colors.danger }]} accessibilityRole="alert">
                  {error}
                </Text>
              ) : null}
              <Pressable
                style={({ pressed }) => [
                  styles.button,
                  { backgroundColor: pressed ? colors.accentPressed : colors.accent },
                ]}
                onPress={openWebSignUp}
                accessibilityRole="button"
                accessibilityLabel={t('openWebSignUp')}
              >
                <Text style={[styles.buttonText, { color: colors.onAccent }]}>
                  {t('openWebSignUp')}
                </Text>
              </Pressable>
              <Pressable
                onPress={() => switchMode('signIn')}
                accessibilityRole="button"
                style={styles.link}
              >
                <Text style={[styles.serverLink, { color: colors.textMuted }]}>
                  {t('switchToSignIn')}
                </Text>
              </Pressable>
            </View>
          ) : (
            <>
          {/* Email */}
          <View style={styles.field}>
            <Text style={[styles.label, { color: colors.text }]}>{t('email')}</Text>
            <TextInput
              style={[
                styles.input,
                {
                  color: colors.text,
                  borderColor: colors.border,
                  backgroundColor: colors.surface,
                },
              ]}
              placeholder="you@example.com"
              placeholderTextColor={colors.textFaint}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="email"
              textContentType="username"
              keyboardType="email-address"
              value={email}
              onChangeText={setEmail}
              editable={!busy}
              accessibilityLabel={t('email')}
            />
          </View>

          {/* Password */}
          <View style={styles.field}>
            <View style={styles.labelRow}>
              <Text style={[styles.label, { color: colors.text }]}>{t('password')}</Text>
              {!isSignUp ? (
                <Pressable
                  onPress={openForgotPassword}
                  accessibilityRole="link"
                  hitSlop={8}
                >
                  <Text style={[styles.forgotLink, { color: colors.textMuted }]}>
                    {t('forgotPassword')}
                  </Text>
                </Pressable>
              ) : null}
            </View>
            <View
              style={[
                styles.passwordWrap,
                {
                  borderColor: colors.border,
                  backgroundColor: colors.surface,
                },
              ]}
            >
              <TextInput
                style={[styles.passwordInput, { color: colors.text }]}
                placeholder={isSignUp ? t('passwordHint') : '••••••••'}
                placeholderTextColor={colors.textFaint}
                secureTextEntry={!showPassword}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete={isSignUp ? 'new-password' : 'password'}
                textContentType={isSignUp ? 'newPassword' : 'password'}
                value={password}
                onChangeText={setPassword}
                editable={!busy}
                onSubmitEditing={onSubmit}
                accessibilityLabel={t('password')}
              />
              <Pressable
                onPress={() => setShowPassword((v) => !v)}
                accessibilityRole="button"
                accessibilityLabel={showPassword ? t('hidePassword') : t('showPassword')}
                style={styles.toggleBtn}
              >
                <Text style={[styles.toggleText, { color: colors.textMuted }]}>
                  {showPassword ? t('hidePassword') : t('showPassword')}
                </Text>
              </Pressable>
            </View>
          </View>

          {error ? (
            <Text style={[styles.error, { color: colors.danger }]} accessibilityRole="alert">
              {error}
            </Text>
          ) : null}

          <Pressable
            style={({ pressed }) => [
              styles.button,
              {
                backgroundColor: pressed ? colors.accentPressed : colors.accent,
                opacity: busy ? 0.6 : 1,
              },
            ]}
            onPress={onSubmit}
            disabled={busy || !!user}
            accessibilityRole="button"
            accessibilityLabel={isSignUp ? t('createAccount') : t('signIn')}
            accessibilityState={{ busy, disabled: busy }}
          >
            {busy ? (
              <ActivityIndicator
                color={colors.onAccent}
                accessibilityLabel={isSignUp ? t('creatingAccount') : t('signingIn')}
              />
            ) : (
              <Text style={[styles.buttonText, { color: colors.onAccent }]}>
                {isSignUp ? t('createAccount') : t('signIn')}
              </Text>
            )}
          </Pressable>
            </>
          )}

          {isSignUp ? (
            <View style={styles.legalRow}>
              <Text style={[styles.legalText, { color: colors.textFaint }]}>{t('termsPrefix')} </Text>
              <Pressable onPress={() => void openExternalLink(TERMS_URL)} accessibilityRole="link">
                <Text style={[styles.legalLink, { color: colors.text }]}>{t('terms')}</Text>
              </Pressable>
              <Text style={[styles.legalText, { color: colors.textFaint }]}> · </Text>
              <Pressable onPress={() => void openExternalLink(PRIVACY_URL)} accessibilityRole="link">
                <Text style={[styles.legalLink, { color: colors.text }]}>{t('privacy')}</Text>
              </Pressable>
            </View>
          ) : null}
        </View>

        {/* Self-hosted server footer */}
        <View style={[styles.footer, { borderTopColor: colors.border }]}>
          <Text style={[styles.server, { color: colors.textFaint }]}>
            {t('server', { host: displayHost(serverUrl) })}
          </Text>
          <Pressable onPress={() => router.push('/server')} accessibilityRole="button" style={styles.link}>
            <Text style={[styles.serverLink, { color: colors.textMuted }]}>{t('changeServer')}</Text>
          </Pressable>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flexGrow: 1,
    justifyContent: 'center',
    paddingHorizontal: 24,
    maxWidth: 440,
    width: '100%',
    alignSelf: 'center',
  },
  brandBlock: {
    alignItems: 'center',
    marginBottom: 28,
  },
  logoFrame: {
    width: 76,
    height: 76,
    borderRadius: 20,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 14,
    shadowColor: '#000',
    shadowOpacity: 0.08,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 3,
    overflow: 'hidden',
  },
  logoImage: {
    width: 64,
    height: 64,
  },
  brandName: {
    fontFamily: Platform.OS === 'ios' ? 'Georgia' : 'serif',
    fontSize: 30,
    fontWeight: '400',
    letterSpacing: -0.3,
  },
  tagline: {
    fontSize: 14,
    lineHeight: 20,
    marginTop: 4,
    maxWidth: 320,
    textAlign: 'center',
  },
  formBlock: {
    gap: 14,
  },
  heading: {
    fontSize: 21,
    fontWeight: '500',
    letterSpacing: -0.2,
  },
  subheading: {
    fontSize: 14,
    marginTop: -10,
  },
  segment: {
    flexDirection: 'row',
    borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth,
    padding: 3,
    marginTop: 4,
  },
  segmentItem: {
    flex: 1,
    minHeight: 38,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  segmentItemActive: {
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: '#000',
    shadowOpacity: 0.05,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
    elevation: 1,
  },
  segmentText: {
    fontSize: 14,
    fontWeight: '600',
  },
  field: {
    gap: 6,
  },
  labelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  label: {
    fontSize: 14,
    fontWeight: '500',
  },
  forgotLink: {
    fontSize: 13,
    fontWeight: '500',
  },
  input: {
    borderWidth: 1,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 16,
    minHeight: 46,
  },
  passwordWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderRadius: 10,
    minHeight: 46,
  },
  passwordInput: {
    flex: 1,
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 16,
  },
  toggleBtn: {
    paddingHorizontal: 14,
    minHeight: 44,
    justifyContent: 'center',
  },
  toggleText: {
    fontSize: 13,
    fontWeight: '600',
  },
  error: {
    fontSize: 14,
  },
  button: {
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: 'center',
    minHeight: 48,
    justifyContent: 'center',
    marginTop: 4,
  },
  buttonText: {
    fontSize: 16,
    fontWeight: '600',
  },
  appleButton: {
    width: '100%',
    height: 48,
    marginTop: 4,
  },
  orRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginVertical: 2,
  },
  orLine: {
    flex: 1,
    height: StyleSheet.hairlineWidth,
  },
  orLabel: {
    fontSize: 12,
    fontWeight: '500',
  },
  legalRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'center',
    alignItems: 'center',
  },
  legalText: { fontSize: 12, lineHeight: 18 },
  legalLink: { fontSize: 12, lineHeight: 18, fontWeight: '600', textDecorationLine: 'underline' },
  footer: {
    marginTop: 28,
    paddingTop: 16,
    borderTopWidth: StyleSheet.hairlineWidth,
    alignItems: 'center',
    gap: 2,
  },
  server: { fontSize: 12, textAlign: 'center' },
  serverLink: { fontSize: 13, fontWeight: '600', textDecorationLine: 'underline' },
  link: { minHeight: 36, alignItems: 'center', justifyContent: 'center' },
});
