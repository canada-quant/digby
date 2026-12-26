'use client';

/**
 * ClarifyingQaCard — localized structured clarifying Q&A card for `ask_user`.
 *
 * Supports both legacy single-question prompts and batched multi-question (1–5)
 * interviews with optional header pills, single-select & multi-select options,
 * one-line descriptions, localized "Recommended" badges, freeform "Other" inputs,
 * a 1-click "Use recommended defaults" shortcut when every question has a
 * recommended option, and a quiet tabular-nums countdown.
 *
 * Remains visible in Minimal View (clarifying Q&A is a core user interaction),
 * uses zero Gaussian-blur animations, and sources every visible string
 * and ARIA attribute from `useT('chat')`.
 */

import { useEffect, useMemo, useRef, useState, type ComponentProps } from 'react';
import { ArrowUp, Check, HelpCircle, Sparkles } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n/client';
import {
  composeMultiSelectAnswer,
  formatStructuredAnswers,
  recommendedDefaultsForQuestion,
  type PendingQuestion,
  type PendingQuestionItem,
  type PendingQuestionOption,
  type StructuredQuestionSubmit,
} from '@/lib/ask-user-question';
import { CodeTranscriptMarkdown } from './code-transcript';
import { SEND_BTN } from './ChatComposer';

/** Format a remaining-ms countdown: "1h 04m" above an hour, else "47:12". */
export function fmtQuestionCountdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export interface ClarifyingQaCardProps {
  question: PendingQuestion;
  remainMs?: number | null;
  sizes?: ComponentProps<typeof CodeTranscriptMarkdown>['sizes'];
  onSubmit: (payload: StructuredQuestionSubmit) => void;
}

interface BatchItemState {
  singlePick: string;
  multiPicks: Set<string>;
  otherText: string;
}

function emptyBatchState(items: readonly PendingQuestionItem[]): Record<string, BatchItemState> {
  const out: Record<string, BatchItemState> = {};
  for (const item of items) {
    out[item.id] = { singlePick: '', multiPicks: new Set<string>(), otherText: '' };
  }
  return out;
}

function resolveBatchItemValue(item: PendingQuestionItem, st: BatchItemState | undefined): string | string[] | null {
  if (!st) return null;
  const note = st.otherText.trim();
  if (item.multiSelect) {
    const picks = item.options.filter((o) => st.multiPicks.has(o));
    if (picks.length > 0 && note) return [...picks, note];
    if (picks.length > 0) return picks;
    return note || null;
  }
  if (note && st.singlePick) return `${st.singlePick} — ${note}`;
  return note || st.singlePick || null;
}

const RECOMMENDED_SUFFIX_RE = /\s*\(recommended\)\s*$/i;

/** Strip redundant English "(Recommended)" suffix for display when the localized pill renders beside it. */
function displayOptionLabel(opt: PendingQuestionOption): string {
  return opt.recommended ? opt.label.replace(RECOMMENDED_SUFFIX_RE, '').trim() || opt.label : opt.label;
}

function normalizedOptionDetails(
  options: readonly string[],
  optionDetails?: readonly PendingQuestionOption[],
): PendingQuestionOption[] {
  if (optionDetails && optionDetails.length > 0) return [...optionDetails];
  return options.map((label) => ({ label }));
}

export function ClarifyingQaCard({ question, remainMs = null, sizes, onSubmit }: ClarifyingQaCardProps) {
  const t = useT('chat');
  const batchItems = question.questions && question.questions.length > 1 ? question.questions : null;
  const singleItem = !batchItems && question.questions?.length === 1 ? question.questions[0] : null;

  const [singleDraft, setSingleDraft] = useState('');
  const [singlePicks, setSinglePicks] = useState<Set<string>>(() => new Set());
  const [batchState, setBatchState] = useState<Record<string, BatchItemState>>(() =>
    batchItems ? emptyBatchState(batchItems) : {},
  );

  const latestBatchItemsRef = useRef(batchItems);
  latestBatchItemsRef.current = batchItems;

  // Reset per-question inputs strictly when a new questionId lands (never on same-question re-renders).
  useEffect(() => {
    setSingleDraft('');
    setSinglePicks(new Set());
    const items = latestBatchItemsRef.current;
    setBatchState(items ? emptyBatchState(items) : {});
  }, [question.questionId]);

  const defaultsPayload = useMemo(() => recommendedDefaultsForQuestion(question), [question]);
  const isExpired = remainMs != null && remainMs <= 0;

  const countdownNode = remainMs != null && remainMs > 0 ? (
    <span
      data-question-countdown
      className={cn(
        'ml-auto min-w-[3.2ch] shrink-0 text-[12px] tabular-nums',
        remainMs <= 60_000 ? 'text-destructive' : 'text-ink-3',
      )}
    >
      {remainMs <= 60_000
        ? t('askUserClosingSoon', { time: fmtQuestionCountdown(remainMs) })
        : t('askUserClosingIn', { time: fmtQuestionCountdown(remainMs) })}
    </span>
  ) : null;

  // ── Multi-question batched interview (2–5 questions) ──────────────────────
  if (batchItems) {
    const answersMap: Record<string, string | string[]> = {};
    let answeredCount = 0;
    for (const item of batchItems) {
      const val = resolveBatchItemValue(item, batchState[item.id]);
      if (val !== null) {
        answersMap[item.id] = val;
        answeredCount += 1;
      }
    }

    const submitBatch = () => {
      if (answeredCount === 0 || isExpired) return;
      const formatted = formatStructuredAnswers(batchItems, answersMap);
      if (!formatted) return;
      onSubmit({ answer: formatted, answers: answersMap });
    };

    const setSingleChoice = (itemId: string, label: string) => {
      setBatchState((prev) => {
        const cur = prev[itemId] ?? { singlePick: '', multiPicks: new Set<string>(), otherText: '' };
        return {
          ...prev,
          [itemId]: { ...cur, singlePick: cur.singlePick === label ? '' : label },
        };
      });
    };

    const toggleMultiChoice = (itemId: string, label: string) => {
      setBatchState((prev) => {
        const cur = prev[itemId] ?? { singlePick: '', multiPicks: new Set<string>(), otherText: '' };
        const nextPicks = new Set(cur.multiPicks);
        if (nextPicks.has(label)) nextPicks.delete(label);
        else nextPicks.add(label);
        return {
          ...prev,
          [itemId]: { ...cur, multiPicks: nextPicks },
        };
      });
    };

    const setOtherText = (itemId: string, value: string) => {
      setBatchState((prev) => {
        const cur = prev[itemId] ?? { singlePick: '', multiPicks: new Set<string>(), otherText: '' };
        return {
          ...prev,
          [itemId]: { ...cur, otherText: value },
        };
      });
    };

    return (
      <div
        data-question-card
        data-question-batch
        className="dg-pop mt-3 overflow-hidden rounded-[20px] border border-line bg-raised font-sans shadow-(--shadow)"
      >
        <div className="flex items-center gap-2 px-4 pt-3.5 pb-1">
          <HelpCircle className="size-4 shrink-0 text-ink-3" />
          <span className="text-[13.5px] font-medium text-ink">{t('askUserHeading')}</span>
          {countdownNode}
        </div>

        {isExpired ? (
          <p className="px-4 py-3 text-[13px] text-ink-3">{t('askUserExpired')}</p>
        ) : (
          <>
            <div className="max-h-[45vh] divide-y divide-line/60 overflow-y-auto scrollbar-stable px-4 py-2">
              {batchItems.map((item, idx) => {
                const st = batchState[item.id];
                const details = normalizedOptionDetails(item.options, item.optionDetails);
                const multi = !!item.multiSelect;
                return (
                  <div key={item.id} data-question-item={item.id} className="py-3 first:pt-1 last:pb-1">
                    <div className="mb-1.5 flex flex-wrap items-center gap-2">
                      <span className="rounded-full bg-bg-2 px-2 py-0.5 text-[11px] font-medium text-ink-3 tabular-nums">
                        {t('askUserStepOf', { current: idx + 1, total: batchItems.length })}
                      </span>
                      {item.header && (
                        <span className="rounded-full border border-line px-2 py-0.5 text-[11px] font-medium text-ink-2">
                          {item.header}
                        </span>
                      )}
                    </div>
                    <div className="dg-answer [&_p:last-child]:mb-0">
                      <CodeTranscriptMarkdown text={item.question} sizes={sizes} />
                    </div>
                    {details.length > 0 && (
                      <div data-question-options className="mt-2 flex flex-col gap-1.5">
                        {details.map((opt, optIdx) => {
                          const selected = multi
                            ? !!st?.multiPicks.has(opt.label)
                            : st?.singlePick === opt.label;
                          return (
                            <button
                              key={`${item.id}-${optIdx}`}
                              type="button"
                              aria-pressed={selected}
                              onClick={() => (multi ? toggleMultiChoice(item.id, opt.label) : setSingleChoice(item.id, opt.label))}
                              className={cn(
                                'flex items-start gap-2.5 rounded-[14px] border px-3.5 py-2 text-left transition-colors',
                                selected
                                  ? 'border-ink-2 bg-hover'
                                  : 'border-line bg-raised hover:border-line-2 hover:bg-hover',
                              )}
                            >
                              <span
                                className={cn(
                                  'mt-[3px] flex size-4 shrink-0 items-center justify-center border',
                                  multi ? 'rounded-[5px]' : 'rounded-full',
                                  selected ? 'border-send bg-send text-send-ink' : 'border-line-2',
                                )}
                              >
                                {selected && <Check className="size-3" strokeWidth={3} />}
                              </span>
                              <span className="min-w-0 flex-1">
                                <span className="flex flex-wrap items-center gap-1.5 text-[13.5px] font-medium text-ink">
                                  <span>{displayOptionLabel(opt)}</span>
                                  {opt.recommended && (
                                    <span
                                      data-recommended-badge
                                      className="rounded-full bg-send/10 px-2 py-0.5 text-[11px] font-medium text-ink-2"
                                    >
                                      {t('askUserRecommended')}
                                    </span>
                                  )}
                                </span>
                                {opt.description && (
                                  <span className="block text-[12.5px] leading-snug text-ink-3">{opt.description}</span>
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                    <div className="mt-2">
                      <input
                        type="text"
                        value={st?.otherText ?? ''}
                        onChange={(e) => setOtherText(item.id, e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && answeredCount > 0) {
                            e.preventDefault();
                            submitBatch();
                          }
                        }}
                        placeholder={
                          multi
                            ? t('askUserPickOrNote')
                            : item.options.length > 0
                              ? t('askUserOtherPlaceholder')
                              : t('askUserAnswerPlaceholder')
                        }
                        aria-label={item.header || t('askUserAnswerAria')}
                        className="w-full rounded-[12px] border border-line bg-background px-3 py-1.5 text-[13.5px] text-ink outline-none transition-colors placeholder:text-ink-3 focus:border-line-2"
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line/60 px-4 py-2.5">
              {defaultsPayload && (
                <button
                  type="button"
                  data-use-defaults
                  onClick={() => onSubmit(defaultsPayload)}
                  className="mr-auto inline-flex min-h-8 items-center gap-1.5 rounded-full border border-line bg-background px-3 py-1 text-[12.5px] font-medium text-ink-2 transition-colors hover:border-line-2 hover:bg-hover hover:text-ink"
                >
                  <Sparkles className="size-3.5 shrink-0" />
                  <span>{t('askUserUseDefaults')}</span>
                </button>
              )}
              <button
                type="button"
                data-submit-batch
                disabled={answeredCount === 0}
                onClick={submitBatch}
                className="inline-flex min-h-8 items-center gap-1.5 rounded-full bg-send px-4 py-1.5 text-[13px] font-medium text-send-ink transition-opacity disabled:opacity-40"
              >
                <span>
                  {answeredCount === 0
                    ? t('askUserSubmitBatchEmpty')
                    : t('askUserSubmitBatch', { count: answeredCount })}
                </span>
                <ArrowUp className="size-3.5" strokeWidth={2.25} />
              </button>
            </div>
          </>
        )}
      </div>
    );
  }

  // ── Single-question mode (legacy or 1-item structured payload) ───────────
  const singleQuestionText = singleItem?.question ?? question.question;
  const singleOptions = singleItem?.options ?? question.options;
  const singleDetails = singleItem?.optionDetails ?? question.optionDetails;
  const singleMulti = !!(singleItem?.multiSelect ?? question.multiSelect) && singleOptions.length > 1;
  const hasRichOptions = !!(singleDetails && singleDetails.length > 0) || singleMulti;

  const submitSingle = (rawAnswer: string) => {
    const clean = rawAnswer.trim();
    if (!clean || isExpired) return;
    if (singleItem) {
      onSubmit({ answer: clean, answers: { [singleItem.id]: clean } });
    } else {
      onSubmit({ answer: clean });
    }
  };

  const singleAnswer = singleMulti
    ? composeMultiSelectAnswer(singleOptions, singlePicks, singleDraft)
    : singleDraft;

  return (
    <div
      data-question-card
      className="dg-pop mt-3 overflow-hidden rounded-[20px] border border-line bg-raised font-sans shadow-(--shadow)"
    >
      <div className="flex items-center gap-2 px-4 pt-3.5 pb-1">
        <HelpCircle className="size-4 shrink-0 text-ink-3" />
        <span className="text-[13.5px] font-medium text-ink">{t('askUserHeading')}</span>
        {singleItem?.header && (
          <span className="rounded-full border border-line px-2 py-0.5 text-[11px] font-medium text-ink-2">
            {singleItem.header}
          </span>
        )}
        {countdownNode}
      </div>

      {isExpired ? (
        <p className="px-4 py-3 text-[13px] text-ink-3">{t('askUserExpired')}</p>
      ) : (
        <>
          <div className="dg-answer max-h-[45vh] overflow-y-auto scrollbar-stable px-4 pb-1 [&_p:last-child]:mb-0">
            <CodeTranscriptMarkdown text={singleQuestionText} sizes={sizes} />
          </div>

          {singleOptions.length > 0 && !hasRichOptions && (
            <div className="flex flex-wrap gap-1.5 px-4 pt-2">
              {singleOptions.map((opt, i) => (
                <button
                  key={i}
                  type="button"
                  onClick={() => submitSingle(opt)}
                  className="min-h-8 rounded-full border border-line bg-raised px-3.5 py-1 text-[13px] text-ink-2 transition-colors hover:border-line-2 hover:bg-hover hover:text-ink"
                >
                  {opt}
                </button>
              ))}
            </div>
          )}

          {singleOptions.length > 0 && hasRichOptions && (
            <div data-question-options className="flex flex-col gap-1.5 px-4 pt-2">
              {normalizedOptionDetails(singleOptions, singleDetails).map((opt, i) => {
                const on = singleMulti && singlePicks.has(opt.label);
                return (
                  <button
                    key={i}
                    type="button"
                    aria-pressed={singleMulti ? on : undefined}
                    onClick={() => {
                      if (!singleMulti) {
                        submitSingle(opt.label);
                        return;
                      }
                      setSinglePicks((prev) => {
                        const next = new Set(prev);
                        if (next.has(opt.label)) next.delete(opt.label);
                        else next.add(opt.label);
                        return next;
                      });
                    }}
                    className={cn(
                      'flex items-start gap-2.5 rounded-[14px] border px-3.5 py-2 text-left transition-colors',
                      on ? 'border-ink-2 bg-hover' : 'border-line bg-raised hover:border-line-2 hover:bg-hover',
                    )}
                  >
                    {singleMulti && (
                      <span
                        className={cn(
                          'mt-[3px] flex size-4 shrink-0 items-center justify-center rounded-[5px] border',
                          on ? 'border-send bg-send text-send-ink' : 'border-line-2',
                        )}
                      >
                        {on && <Check className="size-3" strokeWidth={3} />}
                      </span>
                    )}
                    <span className="min-w-0">
                      <span className="flex flex-wrap items-center gap-1.5 text-[13.5px] font-medium text-ink">
                        <span>{displayOptionLabel(opt)}</span>
                        {opt.recommended && (
                          <span
                            data-recommended-badge
                            className="rounded-full bg-send/10 px-2 py-0.5 text-[11px] font-medium text-ink-2"
                          >
                            {t('askUserRecommended')}
                          </span>
                        )}
                      </span>
                      {opt.description && (
                        <span className="block text-[12.5px] leading-snug text-ink-3">{opt.description}</span>
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          <div className="p-2.5 pt-3">
            <div className="flex items-end gap-2 rounded-[18px] border border-line bg-background py-1.5 pl-4 pr-1.5 transition-colors focus-within:border-line-2">
              <textarea
                rows={1}
                value={singleDraft}
                onChange={(e) => setSingleDraft(e.target.value)}
                onInput={(e) => {
                  const el = e.currentTarget;
                  el.style.height = 'auto';
                  el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (singleAnswer.trim()) submitSingle(singleAnswer);
                  }
                }}
                placeholder={
                  singleMulti
                    ? t('askUserPickOrNote')
                    : singleOptions.length > 0
                      ? t('askUserOtherPlaceholder')
                      : t('askUserAnswerPlaceholder')
                }
                autoFocus
                aria-label={t('askUserAnswerAria')}
                className="max-h-40 min-h-8 flex-1 resize-none bg-transparent py-1.5 text-[15px] leading-[1.5] text-ink outline-none placeholder:text-ink-3"
              />
              <button
                type="button"
                onClick={() => submitSingle(singleAnswer)}
                disabled={!singleAnswer.trim()}
                aria-label={t('askUserSendAria')}
                title={t('askUserSendAria')}
                className={cn(SEND_BTN, 'size-8')}
              >
                <ArrowUp className="size-4" strokeWidth={2.25} />
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

export default ClarifyingQaCard;
