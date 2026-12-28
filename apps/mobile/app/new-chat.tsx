import React from 'react';
import { Redirect, useLocalSearchParams } from 'expo-router';
import { useAuth } from '../lib/auth-context';
import { FrontierWorkspace } from '../components/FrontierWorkspace';

/**
 * digby://new-chat — opens a fresh Digby Frontier composer.
 * A `text` query parameter is pre-filled as a draft (never auto-sent).
 */
export default function NewChat() {
  const { user } = useAuth();
  const { text } = useLocalSearchParams<{ text?: string }>();
  if (user === undefined) return <Redirect href="/sign-in" />;
  return <FrontierWorkspace initialDraft={typeof text === 'string' ? text : undefined} />;
}
