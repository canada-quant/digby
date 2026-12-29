import { Stack, useRouter, type ErrorBoundaryProps } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import * as SystemUI from 'expo-system-ui';
import React, { useEffect } from 'react';
import { AppState, Image, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AuthProvider, useAuth } from '../lib/auth-context';
import { AppearanceProvider } from '../lib/appearance';
import { PushSoftPrompt } from '../lib/push-soft-prompt';
import { useForegroundSync } from '../lib/app-sync';
import { normalizeAndroidShareIntent } from '../lib/share-intake';
import { setPendingSharePayload } from '../lib/share-handoff';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';
import { consumePendingShareIntent } from '../modules/digby-native';
import { DIGBY_HAT_STATIC } from '../components/DigbySpinner';
import { reportCaughtJsError } from '../lib/fatal-error-reporter';

export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  const { colors } = useTheme();
  const tc = useT('common');
  // A render error expo-router caught is a real JS failure — report it to the
  // client-error ingest (source 'error-boundary'), same path as the web app.
  useEffect(() => {
    reportCaughtJsError(error);
  }, [error]);
  return (
    <View style={[styles.errorWrap, { backgroundColor: colors.bg }]}>
      <Image source={DIGBY_HAT_STATIC} style={styles.errorLogo} resizeMode="contain" accessibilityLabel={tc('appName')} />
      <Text style={[styles.errorTitle, { color: colors.text }]}>{tc('errorTitle')}</Text>
      <Text style={[styles.errorBody, { color: colors.textMuted }]} numberOfLines={6}>
        {error?.message || tc('errorGeneric')}
      </Text>
      <Pressable
        onPress={retry}
        accessibilityRole="button"
        style={[styles.errorBtn, { backgroundColor: colors.accent }]}
      >
        <Text style={[styles.errorBtnText, { color: colors.onAccent }]}>{tc('retry')}</Text>
      </Pressable>
    </View>
  );
}

function ForegroundSync() {
  const { api, user } = useAuth();
  useForegroundSync(user ? api : undefined);
  return null;
}

/** Captures Android ACTION_SEND share intents on launch and foreground and routes to /share. */
function AndroidShareIntentListener() {
  const router = useRouter();
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const checkIntent = () => {
      const raw = consumePendingShareIntent();
      const normalized = normalizeAndroidShareIntent(raw);
      if (normalized) {
        setPendingSharePayload(normalized);
        router.push('/share');
      }
    };
    checkIntent();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') checkIntent();
    });
    return () => sub.remove();
  }, [router]);
  return null;
}

function RootStack() {
  const { colors, dark } = useTheme();
  useEffect(() => {
    void SystemUI.setBackgroundColorAsync(colors.bg).catch(() => {});
  }, [colors.bg]);
  const tc = useT('common');
  const tAgents = useT('agents');
  const tInbox = useT('inbox');
  const tSettings = useT('settings');
  const tHome = useT('home');
  const tNotif = useT('notifications');
  const tServer = useT('server');
  const tNotes = useT('notes');
  const tFiles = useT('files');
  const tSchedules = useT('schedules');
  const tMemory = useT('memory');
  const tPrompts = useT('prompts');
  const tSuggestions = useT('suggestions');
  const tShare = useT('share');
  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <StatusBar style={dark ? 'light' : 'dark'} />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: colors.bg },
          headerTintColor: colors.text,
          headerShadowVisible: false,
          headerBackButtonDisplayMode: 'minimal',
          headerBackTitle: '',
          contentStyle: { backgroundColor: colors.bg },
        }}
      >
        <Stack.Screen name="index" options={{ headerShown: false, title: tc('appName') }} />
        <Stack.Screen name="sign-in" options={{ headerShown: false, title: tc('appName') }} />
        <Stack.Screen name="chat/[id]" options={{ headerShown: false, title: tc('appName') }} />
        <Stack.Screen name="finding/[id]" options={{ headerShown: false, title: tc('appName') }} />
        <Stack.Screen name="new-chat" options={{ headerShown: false, title: tc('appName') }} />
        <Stack.Screen name="chats" options={{ headerShown: false, title: tc('appName') }} />
        <Stack.Screen name="notes" options={{ title: tNotes('title') }} />
        <Stack.Screen name="tasks" options={{ title: tHome('taskBoardTitle') }} />
        <Stack.Screen name="files" options={{ title: tFiles('title') }} />
        <Stack.Screen name="schedules" options={{ title: tSchedules('title') }} />
        <Stack.Screen name="memory" options={{ title: tMemory('title') }} />
        <Stack.Screen name="prompts" options={{ title: tPrompts('title') }} />
        <Stack.Screen name="suggestions" options={{ title: tSuggestions('title') }} />
        <Stack.Screen name="agents" options={{ title: tAgents('title') }} />
        <Stack.Screen name="agent/[id]" options={{ title: tAgents('title') }} />
        <Stack.Screen name="inbox" options={{ title: tInbox('title') }} />
        <Stack.Screen name="settings" options={{ title: tSettings('title') }} />
        <Stack.Screen name="intent/[id]" options={{ title: tc('appName'), headerShown: false }} />
        <Stack.Screen name="share" options={{ title: tShare('title') }} />
        <Stack.Screen name="+not-found" options={{ title: tc('appName') }} />
        <Stack.Screen name="notification-settings" options={{ title: tNotif('title') }} />
        <Stack.Screen name="server" options={{ title: tServer('title'), presentation: 'modal' }} />
      </Stack>
    </View>
  );
}

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <AppearanceProvider>
          <AuthProvider>
            <ForegroundSync />
            <AndroidShareIntentListener />
            <PushSoftPrompt />
            <RootStack />
          </AuthProvider>
        </AppearanceProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  errorWrap: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 28, gap: 12 },
  errorLogo: { width: 56, height: 56, borderRadius: 14, marginBottom: 4 },
  errorTitle: { fontSize: 20, fontWeight: '700', textAlign: 'center' },
  errorBody: { fontSize: 14, lineHeight: 20, textAlign: 'center', maxWidth: 320 },
  errorBtn: { marginTop: 8, borderRadius: 10, paddingHorizontal: 24, paddingVertical: 12, minHeight: 44, justifyContent: 'center' },
  errorBtnText: { fontSize: 15, fontWeight: '600' },
});
