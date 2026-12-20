'use client';

import { useState, useEffect, useCallback } from 'react';
import {
  memoryStudioApi,
  type WritingStyleConciseness,
  type WritingStyleProfile,
  type WritingStyleSignal,
  type WritingStyleTone,
} from '@/lib/api/memory-studio';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Spinner } from '@/components/ui/spinner';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { useT } from '@/lib/i18n/client';
import type { MessageKey } from '@/lib/i18n/translate';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import { Check, Sparkles, X } from 'lucide-react';

const TONE_OPTIONS: ReadonlyArray<{
  value: WritingStyleTone;
  labelKey: MessageKey<'memoryStudio'>;
  descKey: MessageKey<'memoryStudio'>;
}> = [
  { value: 'direct', labelKey: 'styleToneDirect', descKey: 'styleToneDirectDesc' },
  { value: 'warm', labelKey: 'styleToneWarm', descKey: 'styleToneWarmDesc' },
  { value: 'formal', labelKey: 'styleToneFormal', descKey: 'styleToneFormalDesc' },
];

const LENGTH_OPTIONS: ReadonlyArray<{
  value: WritingStyleConciseness;
  labelKey: MessageKey<'memoryStudio'>;
  descKey: MessageKey<'memoryStudio'>;
}> = [
  { value: 'concise', labelKey: 'styleLengthConcise', descKey: 'styleLengthConciseDesc' },
  { value: 'balanced', labelKey: 'styleLengthBalanced', descKey: 'styleLengthBalancedDesc' },
  { value: 'detailed', labelKey: 'styleLengthDetailed', descKey: 'styleLengthDetailedDesc' },
];

export interface MemoryStyleViewProps {
  tone: WritingStyleTone | null;
  conciseness: WritingStyleConciseness | null;
  signOff: string;
  customNotes: string;
  learnedSignals: WritingStyleSignal[];
  loading: boolean;
  loadError: boolean;
  saving: boolean;
  savedRecently: boolean;
  busySignalId: string | null;
  onToneChange: (next: WritingStyleTone) => void;
  onConcisenessChange: (next: WritingStyleConciseness) => void;
  onSignOffChange: (next: string) => void;
  onCustomNotesChange: (next: string) => void;
  onSave: () => void;
  onRetry: () => void;
  onPromoteSignal: (signalId: string) => void;
  onDismissSignal: (signalId: string) => void;
}

export function MemoryStyleView({
  tone,
  conciseness,
  signOff,
  customNotes,
  learnedSignals,
  loading,
  loadError,
  saving,
  savedRecently,
  busySignalId,
  onToneChange,
  onConcisenessChange,
  onSignOffChange,
  onCustomNotesChange,
  onSave,
  onRetry,
  onPromoteSignal,
  onDismissSignal,
}: MemoryStyleViewProps) {
  const t = useT('memoryStudio');

  if (loading) {
    return (
      <div className="flex justify-center py-8" data-testid="memory-style-panel">
        <Spinner className="size-5 text-brand-accent" />
      </div>
    );
  }

  if (loadError) {
    return <LoadErrorState message={t('styleLoadError')} onRetry={onRetry} />;
  }

  return (
    <div className="space-y-5" data-testid="memory-style-panel">
      {/* Header */}
      <div>
        <h3 className="text-sm font-semibold text-ink mb-0.5">{t('styleTitle')}</h3>
        <p className="text-xs text-muted-foreground">{t('styleSubtitle')}</p>
      </div>

      {/* Editable style card */}
      <div className="rounded-lg border border-line bg-raised p-4 space-y-5">
        {/* Preferred tone */}
        <div className="space-y-2">
          <p className="text-xs font-medium text-ink">{t('styleToneLabel')}</p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {TONE_OPTIONS.map((opt) => {
              const selected = tone === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onToneChange(opt.value)}
                  aria-pressed={selected}
                  data-testid={`style-tone-${opt.value}`}
                  className={cn(
                    'rounded-lg border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-ring',
                    selected
                      ? 'border-brand-accent bg-brand-soft text-brand-text'
                      : 'border-line bg-background hover:bg-hover text-ink',
                  )}
                >
                  <p className="text-xs font-semibold">{t(opt.labelKey)}</p>
                  <p className="text-[11px] text-ink-3 mt-0.5 leading-snug">{t(opt.descKey)}</p>
                </button>
              );
            })}
          </div>
        </div>

        {/* Preferred length */}
        <div className="space-y-2">
          <p className="text-xs font-medium text-ink">{t('styleLengthLabel')}</p>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {LENGTH_OPTIONS.map((opt) => {
              const selected = conciseness === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => onConcisenessChange(opt.value)}
                  aria-pressed={selected}
                  data-testid={`style-length-${opt.value}`}
                  className={cn(
                    'rounded-lg border px-3 py-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-ring',
                    selected
                      ? 'border-brand-accent bg-brand-soft text-brand-text'
                      : 'border-line bg-background hover:bg-hover text-ink',
                  )}
                >
                  <p className="text-xs font-semibold">{t(opt.labelKey)}</p>
                  <p className="text-[11px] text-ink-3 mt-0.5 leading-snug">{t(opt.descKey)}</p>
                </button>
              );
            })}
          </div>
        </div>

        {/* Default email sign-off */}
        <div className="space-y-1.5">
          <label htmlFor="memory-style-signoff" className="text-xs font-medium text-ink block">
            {t('styleSignOffLabel')}
          </label>
          <Input
            id="memory-style-signoff"
            value={signOff}
            maxLength={120}
            onChange={(e) => onSignOffChange(e.target.value)}
            placeholder={t('styleSignOffPlaceholder')}
            className="h-8 text-sm"
            data-testid="style-signoff-input"
          />
        </div>

        {/* Custom style notes */}
        <div className="space-y-1.5">
          <label htmlFor="memory-style-notes" className="text-xs font-medium text-ink block">
            {t('styleNotesLabel')}
          </label>
          <Textarea
            id="memory-style-notes"
            value={customNotes}
            maxLength={600}
            onChange={(e) => onCustomNotesChange(e.target.value)}
            placeholder={t('styleNotesPlaceholder')}
            className="text-sm min-h-[80px]"
            data-testid="style-notes-input"
          />
          <p className="text-[11px] text-ink-3">{t('styleNotesHint')}</p>
        </div>

        {/* Save bar */}
        <div className="flex items-center gap-3 pt-1">
          <Button
            type="button"
            size="sm"
            disabled={saving}
            onClick={onSave}
            data-testid="style-save-btn"
            className="h-8 text-xs bg-brand hover:bg-brand-hover text-brand-foreground"
          >
            {saving ? t('styleSaving') : t('styleSave')}
          </Button>
          {savedRecently && (
            <span
              data-testid="style-saved-badge"
              className="inline-flex items-center gap-1 rounded-full border border-success-border bg-success-soft px-2.5 py-0.5 text-xs font-medium text-success"
            >
              <Check className="size-3" aria-hidden />
              {t('styleSavedBadge')}
            </span>
          )}
        </div>
      </div>

      {/* Learned draft-edit signals */}
      <div className="rounded-lg border border-line bg-surface/60 p-4 space-y-3" data-testid="style-learned-section">
        <div className="flex items-start gap-2">
          <Sparkles className="size-4 text-brand-accent shrink-0 mt-0.5" aria-hidden />
          <div>
            <h4 className="text-xs font-semibold text-ink">{t('styleLearnedHeading')}</h4>
            <p className="text-xs text-muted-foreground mt-0.5">{t('styleLearnedHint')}</p>
          </div>
        </div>

        {learnedSignals.length === 0 ? (
          <p className="text-xs text-ink-3 italic" data-testid="style-learned-empty">
            {t('styleLearnedEmpty')}
          </p>
        ) : (
          <div className="divide-y rounded-md border border-line bg-raised overflow-hidden">
            {learnedSignals.map((sig) => {
              const isBusy = busySignalId === sig.id;
              return (
                <div
                  key={sig.id}
                  data-testid="style-signal-row"
                  className="px-3 py-2.5 flex flex-wrap items-center justify-between gap-2"
                >
                  <div className="min-w-0 flex-1">
                    <p className="text-xs text-ink font-medium leading-snug">{sig.hint}</p>
                    <p className="text-[11px] text-ink-3 mt-0.5 tabular-nums">
                      {t('styleObservedTimes', { count: sig.observedCount })}
                    </p>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={isBusy}
                      onClick={() => onPromoteSignal(sig.id)}
                      data-testid="style-promote-signal-btn"
                      className="h-7 text-xs"
                    >
                      <Check className="size-3 mr-1" aria-hidden />
                      {t('stylePromote')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={isBusy}
                      onClick={() => onDismissSignal(sig.id)}
                      data-testid="style-dismiss-signal-btn"
                      className="h-7 text-xs text-muted-foreground hover:text-destructive"
                    >
                      <X className="size-3 mr-1" aria-hidden />
                      {t('styleDismissSignal')}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export function MemoryStylePanel() {
  const t = useT('memoryStudio');
  const [tone, setTone] = useState<WritingStyleTone | null>(null);
  const [conciseness, setConciseness] = useState<WritingStyleConciseness | null>(null);
  const [signOff, setSignOff] = useState('');
  const [customNotes, setCustomNotes] = useState('');
  const [learnedSignals, setLearnedSignals] = useState<WritingStyleSignal[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savedRecently, setSavedRecently] = useState(false);
  const [busySignalId, setBusySignalId] = useState<string | null>(null);

  const hydrate = useCallback((p: WritingStyleProfile) => {
    setTone(p.tone);
    setConciseness(p.conciseness);
    setSignOff(p.signOff);
    setCustomNotes(p.customNotes);
    setLearnedSignals(p.learnedSignals);
  }, []);

  const loadStyle = useCallback(async () => {
    setLoading(true);
    try {
      const profile = await memoryStudioApi.getWritingStyle();
      hydrate(profile);
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, [hydrate]);

  useEffect(() => {
    void loadStyle();
  }, [loadStyle]);

  const handleSave = async () => {
    setSaving(true);
    setSavedRecently(false);
    try {
      const updated = await memoryStudioApi.saveWritingStyle({
        tone,
        conciseness,
        signOff,
        customNotes,
      });
      hydrate(updated);
      setSavedRecently(true);
      toast.success(t('styleSavedToast'));
    } catch {
      toast.error(t('styleSaveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handlePromoteSignal = async (signalId: string) => {
    setBusySignalId(signalId);
    try {
      const updated = await memoryStudioApi.saveWritingStyle({ promoteSignalId: signalId });
      hydrate(updated);
      toast.success(t('stylePromotedToast'));
    } catch {
      toast.error(t('styleSaveFailed'));
    } finally {
      setBusySignalId(null);
    }
  };

  const handleDismissSignal = async (signalId: string) => {
    setBusySignalId(signalId);
    try {
      const updated = await memoryStudioApi.saveWritingStyle({ dismissSignalIds: [signalId] });
      hydrate(updated);
      toast.success(t('styleDismissedToast'));
    } catch {
      toast.error(t('styleSaveFailed'));
    } finally {
      setBusySignalId(null);
    }
  };

  return (
    <MemoryStyleView
      tone={tone}
      conciseness={conciseness}
      signOff={signOff}
      customNotes={customNotes}
      learnedSignals={learnedSignals}
      loading={loading}
      loadError={loadError}
      saving={saving}
      savedRecently={savedRecently}
      busySignalId={busySignalId}
      onToneChange={(next) => {
        setTone(next);
        setSavedRecently(false);
      }}
      onConcisenessChange={(next) => {
        setConciseness(next);
        setSavedRecently(false);
      }}
      onSignOffChange={(next) => {
        setSignOff(next);
        setSavedRecently(false);
      }}
      onCustomNotesChange={(next) => {
        setCustomNotes(next);
        setSavedRecently(false);
      }}
      onSave={handleSave}
      onRetry={() => void loadStyle()}
      onPromoteSignal={handlePromoteSignal}
      onDismissSignal={handleDismissSignal}
    />
  );
}
