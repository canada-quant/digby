'use client';

/**
 * SUP-1 — the line a confirm card shows when one of the person's APPROVAL
 * RULES made it ask (or the admin's policy, or the public-post content
 * check), with a link to change the rule. Renders nothing for Digby's
 * built-in confirmations, so every pre-SUP-1 card looks exactly as before.
 * The text is the server's sentence, shown as React text.
 */

import Link from 'next/link';
import { ShieldCheck } from 'lucide-react';
import { cn } from '@/lib/utils';

export function ConfirmRuleNote({ triggeredBy, className }: { triggeredBy?: string | null; className?: string }) {
  if (!triggeredBy) return null;
  const isUserRule = /^Your rule/.test(triggeredBy);
  return (
    <span data-confirm-rule className={cn('mt-1 flex items-start gap-1 text-[11.5px] text-ink-3', className)}>
      <ShieldCheck className="mt-[1px] size-3 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">
        <span className="sr-only">Why Digby asked: </span>
        {triggeredBy}
        {isUserRule && (
          <>
            {' · '}
            <Link href="/account?tab=approvals" className="underline decoration-line-2 underline-offset-[3px] hover:text-ink-2">
              Change rule
            </Link>
          </>
        )}
      </span>
    </span>
  );
}
