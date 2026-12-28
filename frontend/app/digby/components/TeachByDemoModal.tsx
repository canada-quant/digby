'use client';

/**
 * B3 (G18) — "Teach Digby (Watch Me Once)" Browser Demo Recorder & Compiler Modal.
 *
 * Works in two seamless modes:
 *   1. Native macOS Digby.app (`window.__digbyDesktop.canTeachDemo`): live sidebar
 *      browser recording (`startTeachDemo` / `stopTeachDemo`) listening for
 *      `digby:demo-steps` events with client-side JS + Swift secret redaction.
 *   2. Web / any browser: interactive step builder & review table.
 *
 * Compiles steps via `homePanelsApi.compileDemo` (`POST /api/crossmodel/home-panels/compile-demo`),
 * previews the generated `SKILL.md` with explicit badges for scrubbed credentials
 * (`{{saved_login:<host>}}`) and `[STOP-AT-CONFIRM]` approval gates, and saves
 * directly as a reusable user skill via `skillsApi.create` (`POST /api/crossmodel/skills`).
 */

import { useCallback, useEffect, useId, useState } from 'react';
import {
  CheckCircle2,
  Circle,
  Loader2,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { useT } from '@/lib/i18n/client';
import { cn } from '@/lib/utils';
import {
  homePanelsApi,
  type BrowserDemoStep,
  type BrowserDemoStepType,
  type CompiledBrowserDemoSkill,
} from '@/lib/api/home-panels';
import { skillApiErrorMessage, skillsApi, type UserSkill } from '@/lib/api/skills';

export const TEACH_DEMO_STEPS_EVENT = 'digby:demo-steps';

export interface RawRecordedDemoStep {
  type: BrowserDemoStepType | 'submit';
  url?: string;
  selector?: string;
  label?: string;
  value?: string;
  fieldType?: string;
  isSecret?: boolean;
  redacted?: boolean;
}

export interface DesktopTeachDemoDetail {
  recording?: boolean;
  status?: string;
  startUrl?: string;
  currentUrl?: string;
  steps?: RawRecordedDemoStep[];
}

interface DigbyDesktopWindow {
  __digbyDesktop?: {
    canTeachDemo?: boolean;
  };
  webkit?: {
    messageHandlers?: {
      digby?: {
        postMessage?: (msg: unknown) => void;
      };
    };
  };
}

export function desktopShellCanTeachDemo(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as DigbyDesktopWindow;
  return Boolean(w.__digbyDesktop?.canTeachDemo)
    && Boolean(w.webkit?.messageHandlers?.digby?.postMessage);
}

export function startDesktopTeachDemo(url?: string): boolean {
  if (!desktopShellCanTeachDemo()) return false;
  try {
    const msg: Record<string, unknown> = { type: 'startTeachDemo' };
    if (url?.trim()) msg.url = url.trim();
    (window as unknown as DigbyDesktopWindow).webkit!.messageHandlers!.digby!.postMessage!(msg);
    return true;
  } catch {
    return false;
  }
}

export function stopDesktopTeachDemo(): boolean {
  if (!desktopShellCanTeachDemo()) return false;
  try {
    (window as unknown as DigbyDesktopWindow).webkit!.messageHandlers!.digby!.postMessage!({
      type: 'stopTeachDemo',
    });
    return true;
  } catch {
    return false;
  }
}

const VALID_COMPILE_TYPES: ReadonlySet<string> = new Set<BrowserDemoStepType>([
  'navigate',
  'click',
  'fill',
  'select',
  'wait',
]);

/**
 * Normalize captured steps for `POST /api/crossmodel/home-panels/compile-demo`
 * (`demoStepSchema.strict()`): maps `submit` → `click`, strips non-schema keys
 * such as `redacted`, and ensures secret/redacted steps NEVER carry plaintext values.
 */
export function normalizeRecordedStepsForCompile(
  rawSteps: readonly RawRecordedDemoStep[],
): BrowserDemoStep[] {
  const out: BrowserDemoStep[] = [];
  for (const step of rawSteps) {
    if (!step || typeof step !== 'object') continue;
    const rawType = String(step.type || '').toLowerCase();
    const mappedType: BrowserDemoStepType | null =
      rawType === 'submit'
        ? 'click'
        : VALID_COMPILE_TYPES.has(rawType)
          ? (rawType as BrowserDemoStepType)
          : null;
    if (!mappedType) continue;

    const normalized: BrowserDemoStep = { type: mappedType };
    if (typeof step.url === 'string' && step.url.trim()) normalized.url = step.url.trim();
    if (typeof step.selector === 'string' && step.selector.trim()) normalized.selector = step.selector.trim();
    if (typeof step.label === 'string' && step.label.trim()) {
      normalized.label = step.label.trim();
    } else if (rawType === 'submit') {
      normalized.label = 'Submit';
    }
    if (typeof step.fieldType === 'string' && step.fieldType.trim()) {
      normalized.fieldType = step.fieldType.trim();
    }

    const secret = step.isSecret === true || step.redacted === true;
    if (secret) {
      normalized.isSecret = true;
      // Never send plaintext secret text — backend compiler resolves {{saved_login:<host>}}.
    } else if (typeof step.value === 'string' && step.value.trim()) {
      normalized.value = step.value.trim();
    }

    out.push(normalized);
  }
  return out;
}

/**
 * Strip YAML front-matter (`---\n...\n---`) from compiled SKILL.md so `POST /api/crossmodel/skills`
 * stores clean Markdown instructions in `body` alongside `name` and `description`.
 */
export function extractSkillBodyFromMarkdown(skillMarkdown: string): string {
  const match = skillMarkdown.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/);
  const body = match ? skillMarkdown.slice(match[0].length).trim() : skillMarkdown.trim();
  return body || skillMarkdown.trim();
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export interface TeachByDemoModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialUrl?: string;
  onSaved?: (skill: UserSkill) => void;
}

const INPUT_CLS = 'w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50';

export default function TeachByDemoModal({
  open,
  onOpenChange,
  initialUrl = '',
  onSaved,
}: TeachByDemoModalProps) {
  const t = useT('chatCapabilities');
  const tCommon = useT('common');
  const ids = useId();

  const [canLiveRecord, setCanLiveRecord] = useState<boolean>(() => desktopShellCanTeachDemo());
  const [name, setName] = useState('');
  const [startUrl, setStartUrl] = useState(initialUrl);
  const [description, setDescription] = useState('');
  const [steps, setSteps] = useState<RawRecordedDemoStep[]>([]);
  const [isRecording, setIsRecording] = useState(false);

  // Manual step composer (works on web + desktop for adding/tweaking steps)
  const [newStepType, setNewStepType] = useState<BrowserDemoStepType>('click');
  const [newStepUrl, setNewStepUrl] = useState('');
  const [newStepLabel, setNewStepLabel] = useState('');
  const [newStepSelector, setNewStepSelector] = useState('');
  const [newStepValue, setNewStepValue] = useState('');
  const [newStepSecret, setNewStepSecret] = useState(false);

  const [compiling, setCompiling] = useState(false);
  const [compiled, setCompiled] = useState<CompiledBrowserDemoSkill | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedSkill, setSavedSkill] = useState<UserSkill | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setCanLiveRecord(desktopShellCanTeachDemo());
  }, [open]);

  useEffect(() => {
    if (open && initialUrl && !startUrl) {
      setStartUrl(initialUrl);
    }
  }, [open, initialUrl, startUrl]);

  // Listen for live recorded steps streamed from the native macOS SidebarBrowser.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onDemoSteps = (ev: Event) => {
      const detail = (ev as CustomEvent<DesktopTeachDemoDetail>).detail;
      if (!detail || typeof detail !== 'object') return;
      if (typeof detail.recording === 'boolean') {
        setIsRecording(detail.recording);
      } else if (detail.status === 'recording') {
        setIsRecording(true);
      } else if (detail.status === 'stopped') {
        setIsRecording(false);
      }
      if (typeof detail.startUrl === 'string' && detail.startUrl.trim()) {
        setStartUrl((prev) => prev.trim() || detail.startUrl!.trim());
      }
      if (Array.isArray(detail.steps)) {
        setSteps(detail.steps);
        setCompiled(null);
        setSavedSkill(null);
        setError(null);
      }
    };
    window.addEventListener(TEACH_DEMO_STEPS_EVENT, onDemoSteps);
    return () => window.removeEventListener(TEACH_DEMO_STEPS_EVENT, onDemoSteps);
  }, []);

  const handleToggleWatching = useCallback(() => {
    setError(null);
    if (isRecording) {
      stopDesktopTeachDemo();
      setIsRecording(false);
    } else {
      const started = startDesktopTeachDemo(startUrl.trim() || undefined);
      if (started) {
        setIsRecording(true);
        setCompiled(null);
        setSavedSkill(null);
      }
    }
  }, [isRecording, startUrl]);

  const handleAddManualStep = useCallback(() => {
    const step: RawRecordedDemoStep = { type: newStepType };
    if (newStepType === 'navigate') {
      const u = newStepUrl.trim();
      if (!isValidHttpUrl(u)) return;
      step.url = u;
      if (!startUrl.trim()) setStartUrl(u);
    } else {
      if (newStepLabel.trim()) step.label = newStepLabel.trim();
      if (newStepSelector.trim()) step.selector = newStepSelector.trim();
      if (newStepType === 'fill' || newStepType === 'select') {
        if (newStepSecret) {
          step.isSecret = true;
          step.redacted = true;
          step.fieldType = 'password';
        } else if (newStepValue.trim()) {
          step.value = newStepValue.trim();
        }
      }
      if (!step.label && !step.selector && !step.value && !step.isSecret) return;
    }

    setSteps((prev) => [...prev, step]);
    setNewStepUrl('');
    setNewStepLabel('');
    setNewStepSelector('');
    setNewStepValue('');
    setNewStepSecret(false);
    setCompiled(null);
    setSavedSkill(null);
    setError(null);
  }, [newStepType, newStepUrl, newStepLabel, newStepSelector, newStepValue, newStepSecret, startUrl]);

  const handleRemoveStep = useCallback((idx: number) => {
    setSteps((prev) => prev.filter((_, i) => i !== idx));
    setCompiled(null);
    setSavedSkill(null);
  }, []);

  const handleClearSteps = useCallback(() => {
    setSteps([]);
    setCompiled(null);
    setSavedSkill(null);
  }, []);

  const handleCompile = useCallback(async () => {
    const trimmedName = name.trim();
    const trimmedUrl = startUrl.trim();
    const normalizedSteps = normalizeRecordedStepsForCompile(steps);
    if (!trimmedName || !isValidHttpUrl(trimmedUrl) || normalizedSteps.length === 0) {
      setError(t('teachDemoValidationMissing'));
      return;
    }

    setError(null);
    setCompiling(true);
    setSavedSkill(null);
    try {
      const res = await homePanelsApi.compileDemo({
        name: trimmedName,
        startUrl: trimmedUrl,
        ...(description.trim() ? { description: description.trim() } : {}),
        steps: normalizedSteps,
      });
      setCompiled(res);
    } catch (err) {
      setError(skillApiErrorMessage(err, t('teachDemoCompileFailed')));
    } finally {
      setCompiling(false);
    }
  }, [name, startUrl, description, steps, t]);

  const handleSaveSkill = useCallback(async () => {
    if (!compiled) return;
    setError(null);
    setSaving(true);
    try {
      const resolvedDesc = description.trim()
        || `Replay the recorded ${compiled.title} browser workflow on ${compiled.domain}.`;
      const saved = await skillsApi.create({
        name: compiled.slug,
        description: resolvedDesc.replace(/[\r\n]+/g, ' ').slice(0, 1024),
        body: extractSkillBodyFromMarkdown(compiled.skillMarkdown),
      });
      setSavedSkill(saved);
      toast.success(t('teachDemoSavedToast', { name: saved.name }));
      onSaved?.(saved);
    } catch (err) {
      setError(skillApiErrorMessage(err, t('teachDemoSaveFailed')));
    } finally {
      setSaving(false);
    }
  }, [compiled, description, onSaved, t]);

  const stepTypeLabel = (type: RawRecordedDemoStep['type']): string => {
    switch (type) {
      case 'navigate': return t('teachDemoStepTypeNavigate');
      case 'click':
      case 'submit': return t('teachDemoStepTypeClick');
      case 'fill': return t('teachDemoStepTypeFill');
      case 'select': return t('teachDemoStepTypeSelect');
      case 'wait': return t('teachDemoStepTypeWait');
      default: return t('teachDemoStepTypeClick');
    }
  };

  const canAddManual = newStepType === 'navigate'
    ? isValidHttpUrl(newStepUrl)
    : Boolean(newStepLabel.trim() || newStepSelector.trim() || newStepValue.trim() || newStepSecret);

  const canCompile = Boolean(
    name.trim() && isValidHttpUrl(startUrl) && steps.length > 0 && !compiling,
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-xl max-h-[85vh] overflow-y-auto"
        data-testid="teach-demo-modal"
      >
        <DialogTitle className="flex items-center gap-2">
          <Sparkles className="size-4 text-ink-2 shrink-0" aria-hidden="true" />
          <span>{t('teachDemoModalTitle')}</span>
        </DialogTitle>
        <DialogDescription>{t('teachDemoModalIntro')}</DialogDescription>

        <div className="space-y-4">
          {/* Metadata fields */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label htmlFor={`${ids}-name`} className="block text-[11px] font-medium text-ink-3">
                {t('teachDemoNameLabel')}
              </label>
              <input
                id={`${ids}-name`}
                type="text"
                value={name}
                maxLength={120}
                onChange={(e) => { setName(e.target.value); setCompiled(null); }}
                placeholder={t('teachDemoNamePlaceholder')}
                className={INPUT_CLS}
                data-testid="teach-demo-name-input"
              />
            </div>
            <div className="space-y-1">
              <label htmlFor={`${ids}-url`} className="block text-[11px] font-medium text-ink-3">
                {t('teachDemoStartUrlLabel')}
              </label>
              <input
                id={`${ids}-url`}
                type="url"
                value={startUrl}
                maxLength={2048}
                onChange={(e) => { setStartUrl(e.target.value); setCompiled(null); }}
                placeholder={t('teachDemoStartUrlPlaceholder')}
                className={INPUT_CLS}
                data-testid="teach-demo-url-input"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor={`${ids}-desc`} className="block text-[11px] font-medium text-ink-3">
              {t('teachDemoDescriptionLabel')}
            </label>
            <input
              id={`${ids}-desc`}
              type="text"
              value={description}
              maxLength={500}
              onChange={(e) => { setDescription(e.target.value); setCompiled(null); }}
              placeholder={t('teachDemoDescriptionPlaceholder')}
              className={INPUT_CLS}
              data-testid="teach-demo-description-input"
            />
          </div>

          {/* Live native sidebar recorder (Digby.app) OR web guidance */}
          {canLiveRecord ? (
            <div className="rounded-lg border border-line bg-raised p-2.5 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={handleToggleWatching}
                  data-testid="teach-demo-watch-button"
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors',
                    isRecording
                      ? 'bg-destructive text-destructive-foreground hover:opacity-90'
                      : 'bg-send text-send-ink hover:opacity-90',
                  )}
                >
                  {isRecording
                    ? <Square className="size-3 fill-current shrink-0" aria-hidden="true" />
                    : <Circle className="size-3 fill-current shrink-0" aria-hidden="true" />}
                  <span>{isRecording ? t('teachDemoStopWatching') : t('teachDemoStartWatching')}</span>
                </button>
              </div>
              {isRecording && (
                <p
                  data-testid="teach-demo-watching-banner"
                  className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[11px] text-destructive"
                >
                  {t('teachDemoWatchingBanner')}
                </p>
              )}
            </div>
          ) : (
            <p className="rounded-lg border border-line bg-raised px-2.5 py-2 text-[11.5px] text-ink-3">
              {t('teachDemoWebHint')}
            </p>
          )}

          {/* Recorded steps list */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-[12px] font-medium text-ink-2">
                {t('teachDemoStepsHeading', { count: steps.length })}
              </h4>
              {steps.length > 0 && (
                <button
                  type="button"
                  onClick={handleClearSteps}
                  className="text-[11px] text-ink-3 underline underline-offset-2 hover:text-ink"
                >
                  {t('teachDemoClearSteps')}
                </button>
              )}
            </div>

            {steps.length === 0 ? (
              <p className="text-xs text-ink-3 py-1" data-testid="teach-demo-empty-steps">
                {t('teachDemoNoSteps')}
              </p>
            ) : (
              <ul
                data-testid="teach-demo-steps-list"
                className="max-h-40 overflow-y-auto space-y-1 rounded-lg border border-line bg-raised p-1.5"
              >
                {steps.map((step, i) => {
                  const isSecret = step.isSecret === true || step.redacted === true;
                  const summary = step.type === 'navigate'
                    ? (step.url || '')
                    : [step.label, step.selector].filter(Boolean).join(' · ') || stepTypeLabel(step.type);
                  return (
                    <li
                      key={`${step.type}-${i}`}
                      data-testid="teach-demo-step-item"
                      className="flex items-center gap-2 rounded-md bg-background px-2 py-1 text-xs"
                    >
                      <span className="text-[10.5px] font-mono text-ink-3 shrink-0">{i + 1}.</span>
                      <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-ink-2 shrink-0">
                        {stepTypeLabel(step.type)}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-ink">{summary}</span>
                      {isSecret ? (
                        <span
                          data-testid="teach-demo-step-secret-badge"
                          className="inline-flex items-center gap-1 rounded-full border border-success-border bg-success-soft px-1.5 py-0.5 text-[10px] font-medium text-success-strong shrink-0"
                        >
                          <ShieldCheck className="size-3 shrink-0" aria-hidden="true" />
                          <span>{t('teachDemoSecretBadge')}</span>
                        </span>
                      ) : step.value ? (
                        <span className="max-w-[110px] truncate font-mono text-[10.5px] text-ink-3 shrink-0">
                          {step.value}
                        </span>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => handleRemoveStep(i)}
                        aria-label={t('teachDemoRemoveStep')}
                        className="p-1 text-ink-3 hover:text-destructive transition-colors shrink-0"
                      >
                        <Trash2 className="size-3" aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          {/* Inline step builder */}
          <div className="rounded-lg border border-line bg-raised p-2.5 space-y-2">
            <p className="text-[11px] font-medium text-ink-3">{t('teachDemoAddStepHeading')}</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <select
                aria-label={t('teachDemoStepTypeLabel')}
                value={newStepType}
                onChange={(e) => setNewStepType(e.target.value as BrowserDemoStepType)}
                className={INPUT_CLS}
                data-testid="teach-demo-step-type-select"
              >
                <option value="navigate">{t('teachDemoStepTypeNavigate')}</option>
                <option value="click">{t('teachDemoStepTypeClick')}</option>
                <option value="fill">{t('teachDemoStepTypeFill')}</option>
                <option value="select">{t('teachDemoStepTypeSelect')}</option>
                <option value="wait">{t('teachDemoStepTypeWait')}</option>
              </select>

              {newStepType === 'navigate' ? (
                <input
                  type="url"
                  value={newStepUrl}
                  onChange={(e) => setNewStepUrl(e.target.value)}
                  placeholder={t('teachDemoStepUrlPlaceholder')}
                  aria-label={t('teachDemoStepUrlPlaceholder')}
                  className={cn(INPUT_CLS, 'sm:col-span-2')}
                  data-testid="teach-demo-step-url-input"
                />
              ) : (
                <>
                  <input
                    type="text"
                    value={newStepLabel}
                    onChange={(e) => setNewStepLabel(e.target.value)}
                    placeholder={t('teachDemoStepLabelPlaceholder')}
                    aria-label={t('teachDemoStepLabelPlaceholder')}
                    className={INPUT_CLS}
                    data-testid="teach-demo-step-label-input"
                  />
                  <input
                    type="text"
                    value={newStepSelector}
                    onChange={(e) => setNewStepSelector(e.target.value)}
                    placeholder={t('teachDemoStepSelectorPlaceholder')}
                    aria-label={t('teachDemoStepSelectorPlaceholder')}
                    className={INPUT_CLS}
                    data-testid="teach-demo-step-selector-input"
                  />
                </>
              )}
            </div>

            {(newStepType === 'fill' || newStepType === 'select') && (
              <div className="space-y-1.5">
                {!newStepSecret && (
                  <input
                    type="text"
                    value={newStepValue}
                    onChange={(e) => setNewStepValue(e.target.value)}
                    placeholder={t('teachDemoStepValuePlaceholder')}
                    aria-label={t('teachDemoStepValuePlaceholder')}
                    className={INPUT_CLS}
                    data-testid="teach-demo-step-value-input"
                  />
                )}
                <label className="flex items-center gap-2 text-[11px] text-ink-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={newStepSecret}
                    onChange={(e) => {
                      setNewStepSecret(e.target.checked);
                      if (e.target.checked) setNewStepValue('');
                    }}
                    data-testid="teach-demo-step-secret-checkbox"
                  />
                  <span>{t('teachDemoStepSecretToggle')}</span>
                </label>
              </div>
            )}

            <button
              type="button"
              disabled={!canAddManual}
              onClick={handleAddManualStep}
              data-testid="teach-demo-add-step-button"
              className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground hover:bg-muted disabled:opacity-50 transition-colors"
            >
              <Plus className="size-3.5 shrink-0" aria-hidden="true" />
              <span>{t('teachDemoAddStepButton')}</span>
            </button>
          </div>

          {/* Compile action */}
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className="rounded-md border border-border px-3 py-1.5 text-xs text-foreground hover:bg-muted transition-colors"
            >
              {tCommon('close')}
            </button>
            <button
              type="button"
              disabled={!canCompile}
              onClick={() => void handleCompile()}
              data-testid="teach-demo-compile-button"
              className="inline-flex items-center gap-1.5 rounded-md bg-send px-3 py-1.5 text-xs font-medium text-send-ink hover:opacity-90 disabled:opacity-50 transition-opacity"
            >
              {compiling && <Loader2 className="size-3.5 animate-spin shrink-0" aria-hidden="true" />}
              <span>{compiling ? t('teachDemoCompiling') : t('teachDemoCompileButton')}</span>
            </button>
          </div>

          {/* Compiled SKILL.md preview & 1-click Save */}
          {compiled && (
            <div
              data-testid="teach-demo-compiled-preview"
              className="rounded-xl border border-line bg-raised p-3 space-y-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-semibold text-ink">{t('teachDemoPreviewHeading')}</h4>
                <span className="rounded-full border border-line bg-background px-2 py-0.5 font-mono text-[10.5px] text-ink-3">
                  {compiled.domain}
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {compiled.scrubbedFieldsCount > 0 && (
                  <span
                    data-testid="teach-demo-scrubbed-badge"
                    className="inline-flex items-center gap-1 rounded-full border border-success-border bg-success-soft px-2 py-0.5 text-[11px] font-medium text-success-strong"
                  >
                    <ShieldCheck className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>{t('teachDemoScrubbedBadge', { count: compiled.scrubbedFieldsCount })}</span>
                    <code className="font-mono text-[10px] opacity-90">{`{{saved_login:${compiled.domain}}}`}</code>
                  </span>
                )}
                {compiled.stopAtConfirmCount > 0 && (
                  <span
                    data-testid="teach-demo-confirm-badge"
                    className="inline-flex items-center gap-1 rounded-full border border-warn/40 bg-warn/15 px-2 py-0.5 text-[11px] font-medium text-warn-ink"
                  >
                    <ShieldAlert className="size-3.5 shrink-0" aria-hidden="true" />
                    <span>{t('teachDemoConfirmGatesBadge', { count: compiled.stopAtConfirmCount })}</span>
                    <code className="font-mono text-[10px] opacity-90">{'[STOP-AT-CONFIRM]'}</code>
                  </span>
                )}
              </div>

              <pre
                data-testid="teach-demo-markdown-preview"
                className="max-h-52 overflow-auto rounded-lg border border-border bg-background p-2.5 font-mono text-[11px] leading-relaxed text-ink whitespace-pre-wrap break-words"
              >
                {compiled.skillMarkdown}
              </pre>

              {savedSkill ? (
                <p
                  data-testid="teach-demo-saved-banner"
                  className="flex items-center gap-1.5 rounded-md border border-success-border bg-success-soft px-2.5 py-2 text-xs text-success-strong"
                >
                  <CheckCircle2 className="size-4 shrink-0" aria-hidden="true" />
                  <span>{t('teachDemoSavedBanner', { name: savedSkill.name })}</span>
                </p>
              ) : (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleSaveSkill()}
                  data-testid="teach-demo-save-skill-button"
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-md bg-send px-3 py-2 text-xs font-semibold text-send-ink hover:opacity-90 disabled:opacity-50 transition-opacity"
                >
                  {saving && <Loader2 className="size-3.5 animate-spin shrink-0" aria-hidden="true" />}
                  <span>{saving ? t('teachDemoSavingSkill') : t('teachDemoSaveSkillButton')}</span>
                </button>
              )}
            </div>
          )}

          {error && (
            <p
              role="alert"
              data-testid="teach-demo-error"
              className="rounded-md border border-destructive/30 bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
            >
              {error}
            </p>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
