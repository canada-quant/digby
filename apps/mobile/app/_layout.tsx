import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import React from 'react';
import { AuthProvider, useAuth } from '../lib/auth-context';
import { PushSoftPrompt } from '../lib/push-soft-prompt';
import { useForegroundSync } from '../lib/app-sync';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';

function ForegroundSync() {
  const { api, user } = useAuth();
  useForegroundSync(user ? api : undefined);
  return null;
}

function RootStack() {
  const { colors, dark } = useTheme();
  const tChat = useT('chat');
  const tAgents = useT('agents');
  const tNotif = useT('notifications');
  const tServer = useT('server');
  const tChats = useT('chats');
  return (
    <>
      <StatusBar style={dark ? 'light' : 'light'} />
      <Stack
        screenOptions={{
          headerStyle: { backgroundColor: colors.header },
          headerTintColor: colors.onHeader,
          contentStyle: { backgroundColor: colors.bg },
        }}
      >
        <Stack.Screen name="index" options={{ headerShown: false }} />
        <Stack.Screen name="sign-in" options={{ headerShown: false }} />
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="chat/[id]" options={{ title: tChat('title') }} />
        <Stack.Screen name="agent/[id]" options={{ title: tAgents('title') }} />
        <Stack.Screen name="intent/[id]" options={{ title: '', headerShown: false }} />
        <Stack.Screen name="+not-found" options={{ title: '' }} />
        <Stack.Screen name="new-chat" options={{ title: tChats('newChat') }} />
        <Stack.Screen name="notification-settings" options={{ title: tNotif('title') }} />
        <Stack.Screen name="server" options={{ title: tServer('title'), presentation: 'modal' }} />
      </Stack>
    </>
  );
}

export default function RootLayout() {
  return (
    <AuthProvider>
      <ForegroundSync />
      {/* M1.5 item G: once-per-install pre-prompt fired at the value moment
          (first completed chat run) — inside AuthProvider so it can register
          the push token against the signed-in client. */}
      <PushSoftPrompt />
      <RootStack />
    </AuthProvider>
  );
}
