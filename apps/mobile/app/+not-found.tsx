/**
 * A link the app does not know (an old notification, a mistyped digby:// URL)
 * lands here instead of a blank screen.
 */

import React from 'react';
import { useRouter } from 'expo-router';
import { useT } from '../lib/i18n';
import { CenteredState } from '../components/ui';

export default function NotFound() {
  const router = useRouter();
  const tc = useT('common');
  const tt = useT('tabs');
  return <CenteredState title={tc('errorTitle')} actionLabel={tt('agents')} onAction={() => router.replace('/agents')} />;
}
