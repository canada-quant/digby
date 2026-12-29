import React from 'react';
import { Redirect } from 'expo-router';
import { useAuth } from '../lib/auth-context';
import { FrontierWorkspace } from '../components/FrontierWorkspace';

/**
 * digby://chats — opens the Digby Frontier workspace with the chat sidebar drawer open.
 */
export default function ChatsRoute() {
  const { user } = useAuth();
  if (user === undefined) return <Redirect href="/sign-in" />;
  return <FrontierWorkspace initialSidebarOpen />;
}
