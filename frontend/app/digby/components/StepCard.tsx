'use client';

/**
 * Step card (ticket 9f94d009) — Digby's numbered instructions, pinned above the
 * composer as a checklist, so a user who left the chat to follow them (Account
 * → Integrations, a link, …) comes back and sees which step they were on.
 *
 * A compact bordered row in the AttachedNotesBar idiom. The card lives in
 * lib/step-card-store.ts (localStorage, per chat and per account); the ticks
 * are written there, so they survive leaving and coming back. × dismisses the
 * card for that message (`dismissStepCard`: a clear the view will not undo by
 * pinning the same message again). Renders nothing when the chat has no card.
 */

import { ListChecks, X } from 'lucide-react';
import { useT } from '@/lib/i18n/client';
import { useStepCard } from '@/lib/use-step-card';
import { dismissStepCard, setStepDone } from '@/lib/step-card-store';

export function StepCard({ chatId }: { chatId: string }) {
  const t = useT('stepCard');
  const card = useStepCard(chatId);
  if (!card || !card.steps.length) return null;
  const done = card.steps.filter((s) => s.done).length;
  const total = card.steps.length;

  return (
    <section
      className="mb-2 rounded-lg border border-line bg-raised px-3 py-2 text-[12px] text-ink-2"
      aria-label={t('aria')}
      data-step-card={card.messageId}
    >
      <div className="flex items-center gap-2">
        <ListChecks className="size-3.5 flex-shrink-0 text-ink-3" aria-hidden />
        <span className="min-w-0 flex-1 truncate font-medium text-ink" title={card.title}>{card.title}</span>
        <span className="whitespace-nowrap text-ink-3" data-step-card-count>{t('doneCount', { done, total })}</span>
        <button
          type="button"
          onClick={() => dismissStepCard(chatId)}
          className="flex size-5 items-center justify-center rounded-full text-ink-3 transition-colors hover:bg-hover hover:text-ink"
          title={t('dismissTitle')}
          aria-label={t('dismissTitle')}
        >
          <X className="size-3" aria-hidden />
        </button>
      </div>
      <ol className="mt-1.5 space-y-1">
        {card.steps.map((step, index) => (
          <li key={`${card.messageId}:${index}`}>
            <label className="flex cursor-pointer items-start gap-2">
              <input
                type="checkbox"
                checked={step.done}
                onChange={(e) => { setStepDone(chatId, index, e.target.checked); }}
                className="mt-0.5 size-3.5 accent-primary"
              />
              <span className={step.done ? 'text-ink-3 line-through' : 'text-ink-2'}>{step.text}</span>
            </label>
          </li>
        ))}
      </ol>
    </section>
  );
}
