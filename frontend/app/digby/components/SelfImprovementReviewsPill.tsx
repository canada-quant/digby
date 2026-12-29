'use client';

/**
 * SelfImprovementReviewsPill — understated, progressive-disclosure inline note
 * rendered under assistant messages when post-turn self-improvement reviews
 * updated the user's profile, memory, procedural learnings, or skills.
 *
 * Visual rhythm (Digby Frontier semantic tokens only — no noisy cards, no raw
 * palette classes, no raw UUIDs or hashes):
 *   - 0 reviews or kid account → renders nothing.
 *   - 1 review  → inline `💡 Self-improvement review  <action 1> · <action 2> ▸`
 *                 expanding to show details/reasons, linked skill names, and
 *                 1-click Undo on any reversible skill revision (`revId`).
 *   - 2+ reviews → collapsed by default as `💡 N self-improvement reviews ⌄`
 *                 expanding to a quiet indented list of each review row + inline
 *                 Undo controls and a "Manage skills" link (`/account?tab=skills`).
 */

import { Fragment, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Check, ChevronDown, ChevronRight, Lightbulb, Loader2, RotateCcw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n/client';
import {
  parseSelfImprovementReviews,
  skillApiErrorMessage,
  skillsApi,
  type SelfImprovementActionReceipt,
  type SelfImprovementReviewEntry,
} from '@/lib/api/skills';
import { memoryStudioApi } from '@/lib/api/memory-studio';

export interface SelfImprovementReviewsPillProps {
  reviews?: ReadonlyArray<SelfImprovementReviewEntry> | null;
  isKid?: boolean;
  readOnly?: boolean;
  className?: string;
  /** Initial expanded state (defaults to collapsed). */
  defaultOpen?: boolean;
}

const SKILLS_HREF = '/account?tab=skills';
const LEARNINGS_HREF = '/account?tab=memory';

function undoKeyFor(action: SelfImprovementActionReceipt): string | null {
  if (action.revId) return `rev:${action.revId}`;
  if (action.kind === 'procedural_learning' && action.learningId) return `lrn:${action.learningId}`;
  return null;
}

export function SelfImprovementReviewsPill({
  reviews,
  isKid = false,
  readOnly = false,
  className,
  defaultOpen = false,
}: SelfImprovementReviewsPillProps) {
  const t = useT('chat');
  const [open, setOpen] = useState(defaultOpen);
  const [reverting, setReverting] = useState<Record<string, boolean>>({});
  const [reverted, setReverted] = useState<Record<string, boolean>>({});

  const validReviews = useMemo(
    () => (reviews && reviews.length > 0 ? parseSelfImprovementReviews(reviews) : []),
    [reviews],
  );

  if (isKid || validReviews.length === 0) return null;

  const isMulti = validReviews.length >= 2;

  const handleUndo = async (action: SelfImprovementActionReceipt) => {
    const key = undoKeyFor(action);
    if (!key || readOnly || reverting[key] || reverted[key]) return;
    setReverting((cur) => ({ ...cur, [key]: true }));
    try {
      if (action.revId) {
        await skillsApi.rollbackRevision(action.revId);
        setReverted((cur) => ({ ...cur, [key]: true }));
        toast.success(t('selfImprovementRevertedToast'));
      } else if (action.learningId) {
        await memoryStudioApi.patchLearning(action.learningId, {
          status: 'archived',
          ...(action.learningScopeType ? { scopeType: action.learningScopeType } : {}),
          ...(action.learningScopeId ? { scopeId: action.learningScopeId } : {}),
        });
        setReverted((cur) => ({ ...cur, [key]: true }));
        toast.success(t('selfImprovementLearningRevertedToast'));
      }
    } catch (err) {
      const fallback = action.revId
        ? t('selfImprovementRevertFailed')
        : t('selfImprovementLearningRevertFailed');
      toast.error(skillApiErrorMessage(err, fallback));
    } finally {
      setReverting((cur) => {
        const next = { ...cur };
        delete next[key];
        return next;
      });
    }
  };

  const renderActionLabel = (action: SelfImprovementActionReceipt) => {
    if (!readOnly && action.kind === 'procedural_learning' && action.learningId) {
      return (
        <a
          href={LEARNINGS_HREF}
          data-self-improvement-learning-link
          className="text-ink underline decoration-line-2 underline-offset-[2px] transition-colors hover:decoration-ink"
        >
          {action.label}
        </a>
      );
    }
    if (!readOnly && action.skillId && action.skillName) {
      const idx = action.label.indexOf(action.skillName);
      if (idx >= 0) {
        const before = action.label.slice(0, idx);
        const after = action.label.slice(idx + action.skillName.length);
        return (
          <>
            {before}
            <a
              href={SKILLS_HREF}
              data-self-improvement-skill-link={action.skillName}
              className="text-ink underline decoration-line-2 underline-offset-[2px] transition-colors hover:decoration-ink"
            >
              {action.skillName}
            </a>
            {after}
          </>
        );
      }
      return (
        <>
          {action.label}{' '}
          <a
            href={SKILLS_HREF}
            data-self-improvement-skill-link={action.skillName}
            className="text-ink underline decoration-line-2 underline-offset-[2px] transition-colors hover:decoration-ink"
          >
            {action.skillName}
          </a>
        </>
      );
    }
    return action.label;
  };

  const renderUndoControl = (action: SelfImprovementActionReceipt) => {
    const key = undoKeyFor(action);
    if (readOnly || !key) return null;
    const isBusy = !!reverting[key];
    const isDone = !!reverted[key];
    if (isDone) {
      return (
        <span
          data-self-improvement-reverted
          className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-ok"
        >
          <Check className="size-3 shrink-0" aria-hidden="true" />
          {t('selfImprovementReverted')}
        </span>
      );
    }
    return (
      <button
        type="button"
        data-self-improvement-undo
        disabled={isBusy}
        onClick={() => void handleUndo(action)}
        aria-label={t('selfImprovementUndoAria', { label: action.label })}
        className="inline-flex shrink-0 items-center gap-1 rounded-full border border-line bg-transparent px-2 py-0.5 text-[11px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
      >
        {isBusy ? (
          <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden="true" />
        ) : (
          <RotateCcw className="size-3 shrink-0" aria-hidden="true" />
        )}
        {isBusy ? t('selfImprovementUndoing') : t('selfImprovementUndo')}
      </button>
    );
  };

  const singleReview = !isMulti ? validReviews[0] : null;
  const singleSummary = singleReview
    ? singleReview.actions.map((a) => a.label).join(' · ')
    : '';

  return (
    <div
      data-self-improvement-pill
      data-review-count={validReviews.length}
      className={cn('mt-1.5 mb-0.5 text-[12px] leading-snug', className)}
    >
      {isMulti ? (
        <button
          type="button"
          data-self-improvement-toggle
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="group inline-flex max-w-full items-center gap-1.5 rounded-md py-0.5 pr-1.5 text-left text-[12px] text-ink-2 transition-colors hover:text-ink"
        >
          <Lightbulb size={13} className="size-[13px] shrink-0 text-warning" strokeWidth={1.75} aria-hidden="true" />
          <span className="font-medium">{t('selfImprovementCount', { count: validReviews.length })}</span>
          <ChevronDown
            className={cn('size-3 shrink-0 text-ink-3 transition-transform duration-150', open && 'rotate-180')}
            aria-hidden="true"
          />
        </button>
      ) : (
        <button
          type="button"
          data-self-improvement-toggle
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="group inline-flex max-w-full items-center gap-1.5 rounded-md py-0.5 pr-1.5 text-left text-[12px] text-ink-3 transition-colors hover:text-ink-2"
        >
          <Lightbulb size={13} className="size-[13px] shrink-0 text-warning" strokeWidth={1.75} aria-hidden="true" />
          <span className="shrink-0 font-medium text-ink-2">{t('selfImprovementSingleTitle')}</span>
          <span className="min-w-0 truncate text-ink-3">{singleSummary}</span>
          {open ? (
            <ChevronDown className="size-3 shrink-0 text-ink-3" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3 shrink-0 text-ink-3" aria-hidden="true" />
          )}
        </button>
      )}

      {open && (
        <div
          data-self-improvement-details
          className="ml-[6px] mt-1 space-y-2 border-l border-line pl-3"
        >
          {isMulti ? (
            validReviews.map((review) => {
              const actionsWithDetails = review.actions.filter((a) => (!readOnly && !!undoKeyFor(a)) || !!a.reason);
              return (
                <div key={review.id} data-self-improvement-review-row className="space-y-1">
                  <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[12px]">
                    <span className="inline-flex shrink-0 items-center gap-1.5 font-medium text-ink-2">
                      <Lightbulb size={13} className="size-[13px] shrink-0 text-warning" strokeWidth={1.75} aria-hidden="true" />
                      {t('selfImprovementSingleTitle')}
                    </span>
                    <span className="min-w-0 break-words text-ink-3">
                      {review.actions.map((action, idx) => (
                        <Fragment key={`${review.id}-act-${idx}`}>
                          {idx > 0 && <span className="mx-1 text-ink-3/70" aria-hidden="true">·</span>}
                          <span>{renderActionLabel(action)}</span>
                        </Fragment>
                      ))}
                    </span>
                  </div>
                  {actionsWithDetails.length > 0 && (
                    <div className="space-y-1 pl-5">
                      {actionsWithDetails.map((action, idx) => (
                        <div
                          key={`${review.id}-det-${idx}`}
                          className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-ink-3"
                        >
                          <span className="min-w-0 break-words">
                            {action.reason ? action.reason : renderActionLabel(action)}
                          </span>
                          {renderUndoControl(action)}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          ) : singleReview ? (
            <div className="space-y-1.5">
              {singleReview.actions.map((action, idx) => (
                <div key={`${singleReview.id}-act-${idx}`} data-self-improvement-action-row className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-ink-2">
                    <span className="min-w-0 break-words">{renderActionLabel(action)}</span>
                    {renderUndoControl(action)}
                  </div>
                  {action.reason && (
                    <p className="break-words text-[11.5px] text-ink-3">{action.reason}</p>
                  )}
                </div>
              ))}
            </div>
          ) : null}

          {!readOnly && (
            <div>
              <a
                href={SKILLS_HREF}
                data-self-improvement-manage-skills
                className="inline-flex items-center text-[11.5px] font-medium text-ink-3 underline decoration-line-2 underline-offset-[3px] transition-colors hover:text-ink hover:decoration-ink"
              >
                {t('selfImprovementManageSkills')}
              </a>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default SelfImprovementReviewsPill;
