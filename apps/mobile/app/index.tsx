import { Redirect } from 'expo-router';
import React from 'react';
import { View } from 'react-native';
import { useAuth } from '../lib/auth-context';
import { useTheme } from '../lib/theme';
import { useT } from '../lib/i18n';
import { DigbySpinner } from '../components/DigbySpinner';
import { FrontierWorkspace } from '../components/FrontierWorkspace';

/**
 * Entry route:
 *   restoring → Digby spinning hat; signed out → /sign-in; signed in → Digby Frontier home/chat workspace.
 */
export default function Index() {
  const { user } = useAuth();
  const { colors } = useTheme();
  const t = useT('common');
  if (user === undefined) return <Redirect href="/sign-in" />;
  if (user) return <FrontierWorkspace />;
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bg }}>
      <DigbySpinner size={56} label={t('loading')} />
    </View>
  );
}
