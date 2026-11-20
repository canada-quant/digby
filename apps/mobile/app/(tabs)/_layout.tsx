/**
 * The four tabs (SUP-8): Agents · Inbox · Chats · Settings. Signed-out users
 * are sent to sign-in from here, so every tab can assume a session.
 */

import React, { useCallback, useEffect, useState } from 'react';
import { DeviceEventEmitter, Text, type ColorValue } from 'react-native';
import { Redirect } from 'expo-router';
import { Tabs } from 'expo-router/js-tabs';
import { useFocusEffect } from 'expo-router';
import { useAuth } from '../../lib/auth-context';
import { useTheme } from '../../lib/theme';
import { useT } from '../../lib/i18n';
import { groupInbox } from '../../lib/inbox-model';
import { INBOX_COUNT_EVENT, useOnForeground } from '../../lib/app-sync';

const glyph = (g: string) =>
  function TabGlyph({ color }: { color: ColorValue }) {
    // Text glyphs (no icon font dependency); the tab's label carries the meaning for screen readers.
    return (
      <Text style={{ color, fontSize: 20 }} accessibilityElementsHidden importantForAccessibility="no">
        {g}
      </Text>
    );
  };

export default function TabsLayout() {
  const { user, inbox } = useAuth();
  const { colors } = useTheme();
  const t = useT('tabs');
  const [waiting, setWaiting] = useState(0);

  const loadBadge = useCallback(() => {
    if (!user) return;
    inbox
      .pending()
      .then((entries) => setWaiting(groupInbox(entries).needsYouCount))
      .catch(() => {});
  }, [user, inbox]);
  useFocusEffect(loadBadge);
  useOnForeground(loadBadge);
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(INBOX_COUNT_EVENT, (n: number) => setWaiting(typeof n === 'number' ? n : 0));
    return () => sub.remove();
  }, []);

  if (user === undefined) return <Redirect href="/sign-in" />;

  return (
    <Tabs
      screenOptions={{
        headerStyle: { backgroundColor: colors.header },
        headerTintColor: colors.onHeader,
        tabBarActiveTintColor: colors.accent,
        tabBarInactiveTintColor: colors.textFaint,
        tabBarStyle: { backgroundColor: colors.surface, borderTopColor: colors.border },
        sceneStyle: { backgroundColor: colors.bg },
      }}
    >
      <Tabs.Screen name="agents" options={{ title: t('agents'), tabBarIcon: glyph('✦') }} />
      <Tabs.Screen
        name="inbox"
        options={{
          title: t('inbox'),
          tabBarIcon: glyph('✉︎'),
          tabBarBadge: waiting > 0 ? (waiting > 99 ? '99+' : waiting) : undefined,
          tabBarAccessibilityLabel: waiting > 0 ? t('inboxA11y', { count: waiting }) : t('inbox'),
        }}
      />
      <Tabs.Screen name="chats" options={{ title: t('chats'), tabBarIcon: glyph('❝') }} />
      <Tabs.Screen name="settings" options={{ title: t('settings'), tabBarIcon: glyph('⚙︎') }} />
    </Tabs>
  );
}
