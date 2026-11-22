/**
 * digby://intent/<id> — completes an iOS Shortcuts action (SUP-8).
 *
 * The App Intent (plugins/ios-intents/DigbyAppIntents.swift) wrote a one-shot
 * request into the App Group store and opened this URL. The request must be
 * present, match the URL's id and be fresh (lib/pending-intent.ts) — so a
 * digby://intent link from anywhere else does nothing. It is removed before it
 * runs (one shot). Then, with the app's normal authenticated client:
 *
 *   ask         create a chat and send the text as the user's first message
 *   handoff     hand the agent the task (its consequential steps still wait
 *               for approval in the Inbox)
 *   open_agent  open the agent
 *   approvals   open the Inbox
 *
 * There is no "approve" kind: no Shortcut approves anything.
 */

import React, { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useTheme } from '../../lib/theme';
import { useAuth } from '../../lib/auth-context';
import { useT } from '../../lib/i18n';
import { checkPendingIntent, chatTitleFrom, PENDING_INTENT_SLOT } from '../../lib/pending-intent';
import { setPendingSend } from '../../lib/pending-send';
import { readSharedString, writeSharedString } from '../../lib/widget-storage';
import { CenteredState } from '../../components/ui';

export default function IntentHandoff() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { user, crossChats, agents } = useAuth();
  const router = useRouter();
  const t = useT('intent');
  const tc = useT('common');
  const { colors } = useTheme();
  const [message, setMessage] = useState<string | undefined>();
  const started = useRef(false);

  useEffect(() => {
    if (started.current || user === null) return; // wait for the session restore
    started.current = true;
    const check = checkPendingIntent(readSharedString(PENDING_INTENT_SLOT), String(id ?? ''), Date.now());
    if (!check.ok) {
      setMessage(check.reason === 'expired' ? t('expired') : t('failed'));
      return;
    }
    writeSharedString(PENDING_INTENT_SLOT, null); // one shot
    if (!user) {
      setMessage(t('signInFirst'));
      return;
    }
    const intent = check.intent;
    void (async () => {
      try {
        switch (intent.kind) {
          case 'approvals':
            router.replace('/inbox');
            return;
          case 'open_agent':
            router.replace(`/agent/${intent.agentId}`);
            return;
          case 'handoff': {
            await agents.handoff(intent.agentId, intent.text);
            router.replace(`/agent/${intent.agentId}?tab=activity`);
            return;
          }
          case 'ask': {
            const chat = await crossChats.create({ title: chatTitleFrom(intent.text) });
            // The chat screen sends it (and streams the reply) — an in-memory hand-over, never a URL parameter.
            setPendingSend(chat.id, intent.text);
            router.replace(`/chat/${chat.id}`);
            return;
          }
        }
      } catch {
        setMessage(t('failed'));
      }
    })();
  }, [id, user, router, agents, crossChats, t]);

  return (
    <View style={{ flex: 1, backgroundColor: colors.bg }}>
      {message ? (
        <CenteredState body={message} actionLabel={tc('close')} onAction={() => router.replace(user ? '/agents' : '/sign-in')} />
      ) : (
        <CenteredState loading body={t('working')} />
      )}
    </View>
  );
}
