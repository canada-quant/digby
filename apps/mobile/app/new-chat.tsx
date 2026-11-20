/**
 * digby://new-chat (the Android "New chat" launcher shortcut, SUP-8): create a
 * chat and open it. A `text` query parameter is NOT sent — a link from
 * anywhere could carry one — so it is offered as a draft the user sends
 * themselves (the iOS "Ask Digby" Shortcut uses the verified hand-over in
 * app/intent/[id].tsx instead).
 */

import React, { useEffect, useRef, useState } from 'react';
import { Redirect, useLocalSearchParams, useRouter } from 'expo-router';
import { useAuth } from '../lib/auth-context';
import { useT } from '../lib/i18n';
import { CenteredState } from '../components/ui';

export default function NewChat() {
  const { crossChats, user } = useAuth();
  const router = useRouter();
  const { text } = useLocalSearchParams<{ text?: string }>();
  const t = useT('chats');
  const tc = useT('common');
  const [error, setError] = useState<string | undefined>();
  const started = useRef(false);

  useEffect(() => {
    if (!user || started.current) return;
    started.current = true;
    crossChats
      .create({ title: t('newChat') })
      .then((chat) => router.replace({ pathname: '/chat/[id]', params: { id: chat.id, ...(text ? { draft: String(text).slice(0, 8000) } : {}) } }))
      .catch(() => setError(t('createFailed')));
  }, [user, crossChats, router, t, text]);

  if (user === undefined) return <Redirect href="/sign-in" />;
  if (error) return <CenteredState title={tc('errorTitle')} body={error} actionLabel={tc('retry')} onAction={() => router.replace('/new-chat')} />;
  return <CenteredState loading body={t('creating')} />;
}
