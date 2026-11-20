'use client';

/**
 * CHAT-14 — what a VIEWER of a shared conversation sees where the composer
 * would be: a disabled pill with the reason (they read along live; only
 * participants send). Also the notice after the viewer lost access.
 * The server refuses a viewer's send regardless (SHARED_CHAT_VIEWER).
 */
import { Eye, Lock } from 'lucide-react';
import { useT } from '@/lib/i18n/client';

export function SharedViewerComposer({ ownerName, removed }: { ownerName?: string | null; removed?: boolean }) {
  const t = useT('sharing');
  return (
    <div
      className="flex items-start gap-3 rounded-[22px] border border-line bg-bg-2 px-4 py-3 text-left"
      role="group"
      aria-disabled="true"
      data-shared-viewer-composer={removed ? 'removed' : 'viewer'}
    >
      {removed
        ? <Lock className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden="true" />
        : <Eye className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden="true" />}
      <div className="min-w-0">
        {removed ? (
          <p className="text-[13px] text-ink-2">{t('removedNotice')}</p>
        ) : (
          <>
            <p className="text-[13px] font-medium text-ink">{t('viewerComposerTitle')}</p>
            <p className="text-[12.5px] leading-snug text-ink-3">{t('viewerComposerBody', { owner: ownerName || t('roleOwner') })}</p>
          </>
        )}
      </div>
    </div>
  );
}
