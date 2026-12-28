/**
 * /finding/[id] — deep-link resolver (digby://finding/<id>).
 *
 * Opened when tapping an Ambient Watch push notification on iOS / Android:
 * calls POST /api/digby/task-board/findings/:id/open-chat to create or
 * reuse the card's dedicated focused chat and redirects straight into `/chat/<chatId>`.
 */

import React, { useEffect, useState } from 'react';
import { Redirect, useLocalSearchParams, useRouter } from 'expo-router';
import { useAuth } from '../../lib/auth-context';
import { useT } from '../../lib/i18n';
import { CenteredState } from '../../components/ui';

export default function FindingDeepLinkRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { user, taskBoard } = useAuth();
  const router = useRouter();
  const tc = useT('common');
  const th = useT('home');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!user) return;
    const findingId = typeof id === 'string' ? id.trim() : '';
    if (!findingId) {
      router.replace('/inbox');
      return;
    }
    let cancelled = false;
    taskBoard
      .openFindingChat(findingId)
      .then((res) => {
        if (cancelled) return;
        if (res?.chatId) {
          router.replace(`/chat/${encodeURIComponent(res.chatId)}`);
        } else {
          setFailed(true);
        }
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [id, router, taskBoard, user]);

  if (user === undefined) return <Redirect href="/sign-in" />;
  if (failed) {
    return (
      <CenteredState
        title={tc('errorTitle')}
        body={th('actionFeedActionFailed')}
        actionLabel={th('actionFeedReviewAll')}
        onAction={() => router.replace('/inbox')}
      />
    );
  }
  return <CenteredState loading />;
}
