import { Redirect } from 'expo-router';
import React from 'react';
import { ActivityIndicator, View } from 'react-native';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';

/**
 * Entry route — redirects by auth state:
 *   restoring → spinner; signed out → /sign-in; signed in → the Agents tab.
 */
export default function Index() {
  const { user } = useAuth();
  const { colors } = useTheme();
  const t = useT('common');
  if (user === undefined) return <Redirect href="/sign-in" />;
  if (user) return <Redirect href="/agents" />;
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bg }}>
      <ActivityIndicator size="large" color={colors.accent} accessibilityLabel={t('loading')} />
    </View>
  );
}
