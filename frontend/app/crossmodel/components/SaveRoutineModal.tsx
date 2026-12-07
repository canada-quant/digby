'use client';

/**
 * SaveRoutineModal — "Do this again" routine capture & "+ New Routine" modal
 * with live dry-run schedule preview (Phase 2C / G12).
 *
 * Exports both `SaveRoutineForm` (the pure body — SSR & i18n testable) and
 * `SaveRoutineModal` (Radix Dialog wrapper).
 *
 * Preview calls `POST /api/crossmodel/jobs/preview` (read-only, zero DB writes)
 * with a deterministic client-side fallback (`buildLocalFallbackPreview`) so
 * the next 3 local fire times + draft-only/Approval safety summary always stay
 * responsive. Saving posts to `POST /api/crossmodel/jobs`.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  CalendarClock,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  Loader2,
  Repeat,
  ShieldCheck,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useLocale, useT } from '@/lib/i18n/client';
import {
  CADENCE_PRESETS,
  buildCronFromCustomTime,
  buildLocalFallbackPreview,
  buildRoutinePrompt,
  buildShareableRoutineUrl,
  detectBrowserTimezone,
  detectPresetId,
  extractTimeFromCron,
  formatLocalRunTime,
  routineApiErrorMessage,
  routinesApi,
  suggestRoutineName,
  timezoneOptionsFor,
  type CadencePresetId,
  type CustomDaysMode,
  type RoutineJob,
  type RoutinePreviewResult,
} from '@/lib/api/routines';

export interface SaveRoutineModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Chat to bind the routine to; when omitted, POST /jobs auto-creates a dedicated chat. */
  chatId?: string | null;
  /** Optional curated starter slug (makes "Copy shareable link" emit `/try/<slug>`). */
  starterSlug?: string | null;
  /** Explicit prefilled title (takes precedence over `sourceUserPrompt` derivation). */
  initialName?: string;
  /** Explicit prefilled instructions (takes precedence over `sourceUserPrompt` derivation). */
  initialPrompt?: string;
  /** Explicit prefilled 5-field cron expression (defaults to weekday 8:00 AM). */
  initialCronExpr?: string;
  /** Explicit initial IANA timezone (defaults to browser timezone). */
  initialTimezone?: string;
  /** Triggering user prompt when invoked from "Do this again" on an assistant turn. */
  sourceUserPrompt?: string | null;
  /** Assistant reply text when invoked from "Do this again" (used to preserve output structure). */
  sourceAssistantReply?: string | null;
  /** Modal heading variant: 'capture' ("Do this again") or 'new' ("New routine"). */
  mode?: 'capture' | 'new';
  /** Fired after `POST /api/crossmodel/jobs` succeeds. */
  onSaved?: (job: RoutineJob) => void;
  /** Optional callback to jump straight to Account → Routines after saving. */
  onOpenRoutines?: () => void;
}

export interface SaveRoutineFormProps {
  chatId?: string | null;
  starterSlug?: string | null;
  initialName?: string;
  initialPrompt?: string;
  initialCronExpr?: string;
  initialTimezone?: string;
  sourceUserPrompt?: string | null;
  sourceAssistantReply?: string | null;
  onSaved?: (job: RoutineJob) => void;
  onClose?: () => void;
  onOpenRoutines?: () => void;
  /** Optional injected preview fetcher (for deterministic unit/DOM tests). */
  fetchPreview?: typeof routinesApi.preview;
  /** Optional injected create handler (for deterministic unit/DOM tests). */
  createJob?: typeof routinesApi.create;
  /** Skip debounced server preview on initial mount (used by static SSR tests). */
  disableAutoPreview?: boolean;
}

const DEFAULT_CRON = '0 8 * * 1-5';

const INPUT_CLS =
  'w-full rounded-md border border-border bg-transparent px-3 py-2 text-sm text-foreground outline-none ' +
  'focus:border-brand-ring aria-[invalid=true]:border-destructive';

const SELECT_CLS =
  'w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none ' +
  'focus:border-brand-ring';

function presetLabelKey(id: CadencePresetId) {
  switch (id) {
    case 'weekdays_8am': return 'presetWeekdays8am' as const;
    case 'daily_8am': return 'presetDaily8am' as const;
    case 'monday_9am': return 'presetMonday9am' as const;
    case 'friday_4pm': return 'presetFriday4pm' as const;
    case 'custom': return 'presetCustom' as const;
  }
}

export function SaveRoutineForm({
  chatId,
  starterSlug,
  initialName,
  initialPrompt,
  initialCronExpr,
  initialTimezone,
  sourceUserPrompt,
  sourceAssistantReply,
  onSaved,
  onClose,
  onOpenRoutines,
  fetchPreview = routinesApi.preview,
  createJob = routinesApi.create,
  disableAutoPreview = false,
}: SaveRoutineFormProps) {
  const t = useT('routines');
  const tCommon = useT('common');
  const { locale } = useLocale();
  const ids = useId();

  const seedName = useMemo(
    () => (initialName?.trim() ? initialName.trim() : suggestRoutineName(sourceUserPrompt, sourceAssistantReply)),
    [initialName, sourceUserPrompt, sourceAssistantReply],
  );
  const seedPrompt = useMemo(
    () => (initialPrompt?.trim() ? initialPrompt.trim() : buildRoutinePrompt(sourceUserPrompt, sourceAssistantReply)),
    [initialPrompt, sourceUserPrompt, sourceAssistantReply],
  );
  const seedCron = (initialCronExpr?.trim() || DEFAULT_CRON).replace(/\s+/g, ' ');
  const seedTz = initialTimezone?.trim() || detectBrowserTimezone();
  const seedCustom = extractTimeFromCron(seedCron);

  const [name, setName] = useState(seedName);
  const [prompt, setPrompt] = useState(seedPrompt);
  const [preset, setPreset] = useState<CadencePresetId>(() => detectPresetId(seedCron));
  const [cronExpr, setCronExpr] = useState(seedCron);
  const [customTime, setCustomTime] = useState(seedCustom.time);
  const [customDays, setCustomDays] = useState<CustomDaysMode>(seedCustom.daysMode);
  const [timezone, setTimezone] = useState(seedTz);

  const [preview, setPreview] = useState<RoutinePreviewResult>(() =>
    buildLocalFallbackPreview(seedCron, seedTz, seedPrompt),
  );
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewOffline, setPreviewOffline] = useState(false);

  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedJob, setSavedJob] = useState<RoutineJob | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);

  const previewSeqRef = useRef(0);
  const tzOptions = useMemo(() => timezoneOptionsFor(timezone), [timezone]);

  // Live dry-run preview: immediate local feedback + debounced server verification.
  useEffect(() => {
    const local = buildLocalFallbackPreview(cronExpr, timezone, prompt);
    setPreview(local);
    if (disableAutoPreview) return;

    const seq = ++previewSeqRef.current;
    const timer = setTimeout(() => {
      setPreviewLoading(true);
      void fetchPreview({ cronExpr, timezone, prompt })
        .then((remote) => {
          if (seq !== previewSeqRef.current) return;
          setPreview(remote);
          setPreviewOffline(false);
        })
        .catch(() => {
          if (seq !== previewSeqRef.current) return;
          setPreview(buildLocalFallbackPreview(cronExpr, timezone, prompt));
          setPreviewOffline(true);
        })
        .finally(() => {
          if (seq === previewSeqRef.current) setPreviewLoading(false);
        });
    }, 220);

    return () => clearTimeout(timer);
  }, [cronExpr, timezone, prompt, fetchPreview, disableAutoPreview]);

  const handleSelectPreset = (next: CadencePresetId) => {
    setPreset(next);
    setFormError(null);
    if (next === 'custom') {
      const extracted = extractTimeFromCron(cronExpr);
      setCustomTime(extracted.time);
      setCustomDays(extracted.daysMode);
      return;
    }
    const found = CADENCE_PRESETS.find((p) => p.id === next);
    if (found) setCronExpr(found.cronExpr);
  };

  const handleCustomTimeChange = (nextTime: string) => {
    setCustomTime(nextTime);
    setCronExpr(buildCronFromCustomTime(nextTime, customDays));
  };

  const handleCustomDaysChange = (nextDays: CustomDaysMode) => {
    setCustomDays(nextDays);
    setCronExpr(buildCronFromCustomTime(customTime, nextDays));
  };

  const handleCopyShareLink = async () => {
    const origin = typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'https://digby.ai';
    const url = buildShareableRoutineUrl(origin, {
      slug: starterSlug,
      name: name.trim(),
      cronExpr: cronExpr.trim(),
      prompt: prompt.trim(),
    });
    try {
      await navigator.clipboard.writeText(url);
      setCopiedLink(true);
      toast.success(t('shareLinkCopied'));
      setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      toast.error(t('shareLinkCopyFailed'));
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    const trimmedName = name.trim();
    const trimmedPrompt = prompt.trim();
    if (!trimmedName) {
      setFormError(t('errNameRequired'));
      return;
    }
    if (!trimmedPrompt) {
      setFormError(t('errPromptRequired'));
      return;
    }
    if (!preview.valid) {
      setFormError(preview.error || t('errInvalidCadence'));
      return;
    }

    setSaving(true);
    try {
      const job = await createJob({
        ...(chatId ? { chatId } : {}),
        name: trimmedName,
        prompt: trimmedPrompt,
        cronExpr: cronExpr.trim(),
        timezone: timezone.trim() || 'UTC',
        kind: 'recurring',
      });
      setSavedJob(job);
      onSaved?.(job);
    } catch (err) {
      setFormError(routineApiErrorMessage(err, t('createFailed')));
    } finally {
      setSaving(false);
    }
  };

  if (savedJob) {
    const cadenceSummary = savedJob.cronHuman || preview.cronHuman || savedJob.cronExpr || cronExpr;
    return (
      <div data-testid="save-routine-success" className="space-y-4">
        <div className="rounded-lg border border-success-border bg-success-soft p-4 space-y-2">
          <div className="flex items-center gap-2 text-sm font-semibold text-success">
            <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
            <span>{t('savedHeading')}</span>
          </div>
          <p className="text-xs text-foreground leading-relaxed">
            {t('savedSummary', { name: savedJob.name || name.trim(), cadence: cadenceSummary })}
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void handleCopyShareLink()}
            data-testid="copy-share-link-btn"
            className="gap-1.5"
          >
            {copiedLink ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
            {copiedLink ? t('shareLinkCopied') : t('copyShareLink')}
          </Button>
          <div className="flex items-center gap-2">
            {onOpenRoutines && (
              <Button type="button" variant="outline" size="sm" onClick={onOpenRoutines}>
                {t('openRoutines')}
              </Button>
            )}
            {onClose && (
              <Button
                type="button"
                size="sm"
                onClick={onClose}
                className="bg-brand text-brand-foreground hover:bg-brand-hover"
              >
                {t('done')}
              </Button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={(e) => void handleSubmit(e)} noValidate className="space-y-4" data-testid="save-routine-form">
      {/* Routine name */}
      <div>
        <label htmlFor={`${ids}-name`} className="mb-1 block text-xs font-medium text-foreground">
          {t('nameLabel')}
        </label>
        <input
          id={`${ids}-name`}
          type="text"
          value={name}
          maxLength={120}
          placeholder={t('namePlaceholder')}
          onChange={(e) => setName(e.target.value)}
          className={INPUT_CLS}
        />
      </div>

      {/* Instructions prompt */}
      <div>
        <label htmlFor={`${ids}-prompt`} className="mb-1 block text-xs font-medium text-foreground">
          {t('promptLabel')}
        </label>
        <textarea
          id={`${ids}-prompt`}
          rows={4}
          value={prompt}
          placeholder={t('promptPlaceholder')}
          onChange={(e) => setPrompt(e.target.value)}
          className={cn(INPUT_CLS, 'resize-y leading-relaxed')}
        />
      </div>

      {/* Friendly cadence presets */}
      <div className="space-y-2">
        <span className="block text-xs font-medium text-foreground">{t('cadenceLabel')}</span>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5" role="radiogroup" aria-label={t('cadenceLabel')}>
          {([...CADENCE_PRESETS.map((p) => p.id), 'custom'] as CadencePresetId[]).map((id) => {
            const active = preset === id;
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={active}
                data-cadence-preset={id}
                onClick={() => handleSelectPreset(id)}
                className={cn(
                  'flex items-center gap-2 rounded-md border px-3 py-2 text-left text-xs font-medium transition-colors',
                  active
                    ? 'border-brand-accent bg-brand-soft text-foreground'
                    : 'border-border bg-background text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                )}
              >
                <Clock className="size-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{t(presetLabelKey(id))}</span>
              </button>
            );
          })}
        </div>

        {/* Custom time + raw cron controls */}
        {preset === 'custom' && (
          <div className="rounded-lg border border-border bg-muted/25 p-3 space-y-2.5" data-testid="custom-cadence-panel">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div>
                <label htmlFor={`${ids}-time`} className="mb-1 block text-[11px] font-medium text-muted-foreground">
                  {t('customTimeLabel')}
                </label>
                <input
                  id={`${ids}-time`}
                  type="time"
                  value={customTime}
                  onChange={(e) => handleCustomTimeChange(e.target.value)}
                  className={INPUT_CLS}
                />
              </div>
              <div>
                <label htmlFor={`${ids}-days`} className="mb-1 block text-[11px] font-medium text-muted-foreground">
                  {t('customDaysLabel')}
                </label>
                <select
                  id={`${ids}-days`}
                  value={customDays}
                  onChange={(e) => handleCustomDaysChange(e.target.value as CustomDaysMode)}
                  className={SELECT_CLS}
                >
                  <option value="weekdays">{t('customDaysWeekdays')}</option>
                  <option value="daily">{t('customDaysDaily')}</option>
                  <option value="monday">{t('customDaysMonday')}</option>
                  <option value="friday">{t('customDaysFriday')}</option>
                </select>
              </div>
            </div>

            <div>
              <label htmlFor={`${ids}-cron`} className="mb-1 block text-[11px] font-medium text-muted-foreground">
                {t('cronExprLabel')}
              </label>
              <input
                id={`${ids}-cron`}
                type="text"
                value={cronExpr}
                maxLength={120}
                placeholder={t('cronExprPlaceholder')}
                onChange={(e) => setCronExpr(e.target.value)}
                aria-invalid={!preview.valid}
                className={cn(INPUT_CLS, 'font-mono text-xs')}
              />
              <p className="mt-1 text-[11px] text-muted-foreground">{t('cronExprHint')}</p>
            </div>
          </div>
        )}
      </div>

      {/* Timezone selector */}
      <div>
        <label htmlFor={`${ids}-tz`} className="mb-1 block text-xs font-medium text-foreground">
          {t('timezoneLabel')}
        </label>
        <select
          id={`${ids}-tz`}
          value={timezone}
          onChange={(e) => setTimezone(e.target.value)}
          className={SELECT_CLS}
        >
          {tzOptions.map((tz) => (
            <option key={tz} value={tz}>
              {tz}
            </option>
          ))}
        </select>
      </div>

      {/* Live Dry-Run Preview panel */}
      <div
        data-testid="routine-dry-run-preview"
        className={cn(
          'rounded-lg border p-3.5 space-y-2.5',
          preview.valid ? 'border-border bg-muted/30' : 'border-destructive/40 bg-destructive/5',
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <CalendarClock className="size-3.5 text-brand-accent" aria-hidden="true" />
            {t('previewHeading')}
          </span>
          {previewLoading && (
            <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
              <Loader2 className="size-3 animate-spin" aria-hidden="true" />
              {t('previewLoading')}
            </span>
          )}
          {!previewLoading && previewOffline && (
            <span className="text-[11px] text-muted-foreground">{t('previewOfflineNote')}</span>
          )}
        </div>

        {preview.valid ? (
          <>
            {preview.cronHuman && (
              <p className="text-xs font-medium text-foreground" data-testid="preview-cron-human">
                {preview.cronHuman}
              </p>
            )}
            <div className="space-y-1">
              <p className="text-[11px] font-medium text-muted-foreground">{t('previewNextRunsLabel')}</p>
              <ol className="space-y-1" data-testid="preview-next-runs">
                {preview.nextRuns.slice(0, 3).map((iso) => (
                  <li key={iso} className="flex items-center gap-2 text-xs text-foreground tabular-nums">
                    <span className="size-1.5 rounded-full bg-brand-accent shrink-0" aria-hidden="true" />
                    <span>{formatLocalRunTime(iso, preview.timezone, locale)}</span>
                  </li>
                ))}
              </ol>
            </div>
          </>
        ) : (
          <div className="flex items-start gap-2 text-xs text-destructive" role="alert" data-testid="preview-error">
            <AlertCircle className="size-4 shrink-0 mt-0.5" aria-hidden="true" />
            <span>{preview.error || t('previewInvalid')}</span>
          </div>
        )}

        {/* Draft-only / Approvals safety boundary reminder */}
        <div className="flex items-start gap-2 rounded-md border border-border/70 bg-background/80 px-2.5 py-2 text-[11px] text-muted-foreground leading-relaxed">
          <ShieldCheck className="size-3.5 text-success shrink-0 mt-0.5" aria-hidden="true" />
          <div>
            <span className="font-medium text-foreground">{t('previewSafetyHeading')}</span>
            {' — '}
            <span data-testid="preview-safety-summary">{preview.safetySummary}</span>
          </div>
        </div>
      </div>

      {formError && (
        <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-xs text-destructive">
          {formError}
        </div>
      )}

      {/* Footer actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => void handleCopyShareLink()}
          data-testid="copy-share-link-btn"
          className="gap-1.5"
        >
          {copiedLink ? <Check className="size-3.5 text-success" /> : <Copy className="size-3.5" />}
          {copiedLink ? t('shareLinkCopied') : t('copyShareLink')}
        </Button>

        <div className="flex items-center gap-2">
          {onClose && (
            <Button type="button" variant="outline" size="sm" onClick={onClose} disabled={saving}>
              {tCommon('cancel')}
            </Button>
          )}
          <Button
            type="submit"
            size="sm"
            disabled={saving || !preview.valid}
            data-testid="save-routine-submit"
            className="gap-1.5 bg-brand text-brand-foreground hover:bg-brand-hover"
          >
            {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Repeat className="size-3.5" />}
            {saving ? t('savingRoutine') : t('saveRoutine')}
          </Button>
        </div>
      </div>
    </form>
  );
}

export function SaveRoutineModal({
  open,
  onOpenChange,
  mode = 'capture',
  ...formProps
}: SaveRoutineModalProps) {
  const t = useT('routines');
  // Remount form cleanly when reopened with new source props so prefilled state resets cleanly.
  const formKey = `${open ? 'open' : 'closed'}:${formProps.starterSlug ?? ''}:${formProps.initialName ?? ''}:${formProps.initialCronExpr ?? ''}:${formProps.sourceUserPrompt?.slice(0, 40) ?? ''}`;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Repeat className="size-4 text-brand-accent" aria-hidden="true" />
            {mode === 'new' ? t('modalNewTitle') : t('modalTitle')}
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed">
            {t('modalSubtitle')}
          </DialogDescription>
        </DialogHeader>

        {open && (
          <SaveRoutineForm
            key={formKey}
            {...formProps}
            onClose={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

export default SaveRoutineModal;
