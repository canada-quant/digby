import React from 'react';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useAuth } from '../../lib/auth-context';
import { FrontierWorkspace } from '../../components/FrontierWorkspace';

/**
 * /chat/[id] — deep-linked or directly navigated chat inside the Digby Frontier workspace.
 */
export default function ChatRoute() {
  const { user } = useAuth();
  const { id, draft, browser } = useLocalSearchParams<{ id: string; draft?: string; browser?: string }>();
  if (user === undefined) return <Redirect href="/sign-in" />;
  const initialBrowserMode = browser === 'takeover' || browser === 'open' ? browser : undefined;
  return (
    <FrontierWorkspace
      initialChatId={typeof id === 'string' ? id : null}
      initialDraft={typeof draft === 'string' ? draft : undefined}
      initialBrowserMode={initialBrowserMode}
    />
  );
}
