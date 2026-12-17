'use client';

/**
 * First-Session Onboarding Flow (Phase 2B / G11).
 *
 * A lightweight, non-blocking 3-step inline card shown once to new signed-in
 * non-child users who have not yet completed or dismissed onboarding:
 *   Step 1 — Connect your world (Google, Microsoft 365, Email Digby — skip allowed)
 *   Step 2 — Pick a standing daily helper (1-click arm via POST /api/crossmodel/jobs
 *            + browser IANA timezone, or built-in Inbox & Calendar Watch)
 *   Step 3 — Done (summary of what was armed + optional immediate first catch)
 *
 * Deliberately rendered inline (never a blocking full-screen backdrop modal) so
 * the user can always type into the composer immediately or dismiss with 1 click.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  CalendarClock,
  Check,
  CheckCircle2,
  Clock,
  Inbox,
  Loader2,
  Mail,
  Play,
  Sparkles,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { cn, copyTextToClipboard } from '@/lib/utils';
import { apiPrefix } from '@/lib/api-prefix';
import { crossModelApi, googleApi } from '@/lib/api/crossmodel';
import { microsoftApi, microsoftConnectUrl } from '@/lib/api/microsoft';
import { chatCapabilitiesApi } from '@/lib/api/chat-capabilities';
import { jobsApi } from '@/lib/api/jobs';
import { useBranding } from '@/app/branding/BrandingProvider';
import { useT } from '@/lib/i18n/client';
import type { MessageKey } from '@/lib/i18n/translate';

export const ONBOARDING_STORAGE_PREFIX = 'digby_onboarding_v1:';

export type OnboardingPresetId = 'morning_brief' | 'inbox_watch' | 'weekly_planning';

export interface OnboardingPreset {
  id: OnboardingPresetId;
  titleKey: MessageKey<'home'>;
  descKey: MessageKey<'home'>;
  cadenceKey: MessageKey<'home'>;
  jobName: string;
  cronExpr: string | null;
  kind: 'job' | 'inbox_watch';
  prompt: string;
  fallbackCronExpr?: string;
}

export const ONBOARDING_PRESETS: readonly OnboardingPreset[] = [
  {
    id: 'morning_brief',
    titleKey: 'onboardingPresetMorningTitle',
    descKey: 'onboardingPresetMorningDesc',
    cadenceKey: 'onboardingPresetMorningCadence',
    jobName: 'Weekday Morning Brief',
    cronExpr: '0 8 * * 1-5',
    kind: 'job',
    prompt:
      'Prepare my concise weekday morning brief: review today’s calendar, highlight any urgent unread emails or deadlines, and suggest my top 3 priorities. Read-only — do not send messages or modify events.',
  },
  {
    id: 'inbox_watch',
    titleKey: 'onboardingPresetWatchTitle',
    descKey: 'onboardingPresetWatchDesc',
    cadenceKey: 'onboardingPresetWatchCadence',
    jobName: 'Inbox & Calendar Watch',
    cronExpr: null,
    fallbackCronExpr: '0 9 * * 1-5',
    kind: 'inbox_watch',
    prompt:
      'Run a quiet read-only check of my recent inbox and upcoming calendar events, and flag only items that need my attention or preparation. Do not send replies or change anything.',
  },
  {
    id: 'weekly_planning',
    titleKey: 'onboardingPresetWeeklyTitle',
    descKey: 'onboardingPresetWeeklyDesc',
    cadenceKey: 'onboardingPresetWeeklyCadence',
    jobName: 'Weekly Planning Check-In',
    cronExpr: '0 9 * * 1',
    kind: 'job',
    prompt:
      'Run my Monday weekly planning check-in: summarise key meetings and deadlines this week, identify open follow-ups, and propose a focused plan for the week. Read-only — do not send messages.',
  },
];

/** Detect the viewer's browser IANA timezone with a safe UTC fallback. */
export function detectBrowserTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === 'string' && tz.trim().length > 0) return tz.trim();
  } catch {
    // Non-standard Intl implementation
  }
  return 'UTC';
}

export function isOnboardingDismissed(userId: string): boolean {
  if (typeof window === 'undefined' || !userId) return true;
  try {
    return Boolean(window.localStorage.getItem(`${ONBOARDING_STORAGE_PREFIX}${userId}`));
  } catch {
    return false;
  }
}

export function markOnboardingDismissed(userId: string, status: 'dismissed' | 'completed'): void {
  if (typeof window === 'undefined' || !userId) return;
  try {
    window.localStorage.setItem(`${ONBOARDING_STORAGE_PREFIX}${userId}`, status);
  } catch {
    // Storage unavailable
  }
}

export function googleConnectUrl(apiBase: string, token: string | null): string {
  const q = new URLSearchParams();
  if (token) q.set('token', token);
  const qs = q.toString();
  return `${apiPrefix(apiBase)}/google/auth${qs ? `?${qs}` : ''}`;
}

export interface ArmedHelperSummary {
  id: OnboardingPresetId;
  titleKey: MessageKey<'home'>;
  cadenceKey: MessageKey<'home'>;
  jobId?: string;
}

export interface OnboardingWizardProps {
  userId: string;
  isChild?: boolean;
  chatCount: number;
  chatsLoaded: boolean;
  /** Optional force flag (e.g., `?onboarding=1` or unit tests). */
  forceShow?: boolean;
  onOpenChat?: (chatId: string) => void;
  onFocusComposer?: () => void;
  onDismiss?: () => void;
}

export function OnboardingWizard({
  userId,
  isChild = false,
  chatCount,
  chatsLoaded,
  forceShow = false,
  onOpenChat,
  onFocusComposer,
  onDismiss,
}: OnboardingWizardProps) {
  const t = useT('home');
  const branding = useBranding();

  // Latch visible once eligibility triggers so creating a helper chat in Step 2
  // does not hide Step 3 ("Done") prematurely.
  const [visible, setVisible] = useState(false);
  const [dismissedLocally, setDismissedLocally] = useState(false);
  const [step, setStep] = useState<1 | 2 | 3>(1);

  // Step 1 connection status (probed quietly on mount)
  const [googleConnected, setGoogleConnected] = useState(false);
  const [microsoftConnected, setMicrosoftConnected] = useState(false);
  const [microsoftConfigured, setMicrosoftConfigured] = useState(true);

  // Step 2 helper selection
  const [selectedPresets, setSelectedPresets] = useState<Set<OnboardingPresetId>>(
    () => new Set<OnboardingPresetId>(['morning_brief']),
  );
  const [arming, setArming] = useState(false);
  const [armError, setArmError] = useState<string | null>(null);

  // Step 3 completion summary
  const [armed, setArmed] = useState<ArmedHelperSummary[]>([]);
  const [armedChatId, setArmedChatId] = useState<string | null>(null);
  const [firstJobId, setFirstJobId] = useState<string | null>(null);
  const [runningCatch, setRunningCatch] = useState(false);

  const timezone = useMemo(() => detectBrowserTimezone(), []);
  const inboundEmail = branding.contactEmail;

  useEffect(() => {
    if (dismissedLocally || isChild || !userId) return;
    if (forceShow) {
      setVisible(true);
      return;
    }
    if (!chatsLoaded) return;
    if (chatCount === 0 && !isOnboardingDismissed(userId)) {
      setVisible(true);
    }
  }, [userId, isChild, chatCount, chatsLoaded, forceShow, dismissedLocally]);

  useEffect(() => {
    if (!visible) return;
    let active = true;
    googleApi.getStatus()
      .then((s) => { if (active) setGoogleConnected(Boolean(s?.connected)); })
      .catch(() => undefined);
    microsoftApi.getStatus()
      .then((s) => {
        if (!active) return;
        setMicrosoftConnected(Boolean(s?.connected));
        setMicrosoftConfigured(s?.configured !== false);
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [visible]);

  const handleDismiss = useCallback((status: 'dismissed' | 'completed' = 'dismissed') => {
    markOnboardingDismissed(userId, status);
    setDismissedLocally(true);
    setVisible(false);
    onDismiss?.();
  }, [userId, onDismiss]);

  const handleConnectGoogle = useCallback(() => {
    const apiBase = process.env.NEXT_PUBLIC_API_URL || '/api';
    let token: string | null = null;
    try { token = window.localStorage.getItem('accessToken'); } catch { /* storage blocked */ }
    window.location.assign(googleConnectUrl(apiBase, token));
  }, []);

  const handleConnectMicrosoft = useCallback(() => {
    const apiBase = process.env.NEXT_PUBLIC_API_URL || '/api';
    let token: string | null = null;
    try { token = window.localStorage.getItem('accessToken'); } catch { /* storage blocked */ }
    window.location.assign(microsoftConnectUrl(apiBase, token));
  }, []);

  const handleEmailDigby = useCallback(async () => {
    if (!inboundEmail) return;
    try {
      await copyTextToClipboard(inboundEmail);
    } catch {
      // Clipboard may be blocked in headless contexts; toast still surfaces the address.
    }
    toast.success(t('onboardingEmailCopied', { email: inboundEmail }));
  }, [inboundEmail, t]);

  const togglePreset = useCallback((id: OnboardingPresetId) => {
    setSelectedPresets((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleArmStep2 = useCallback(async () => {
    const chosen = ONBOARDING_PRESETS.filter((p) => selectedPresets.has(p.id));
    if (chosen.length === 0) {
      setArmed([]);
      setArmedChatId(null);
      setFirstJobId(null);
      setStep(3);
      return;
    }

    setArming(true);
    setArmError(null);
    try {
      const chatTitle = chosen.length === 1 ? chosen[0].jobName : 'Daily Helpers';
      const createdChat = await crossModelApi.createChat({ title: chatTitle, mode: 'auto' });
      const chatId: string | undefined = createdChat?.data?.id ?? createdChat?.id;
      if (!chatId) {
        throw new Error('Could not create helper chat');
      }

      const armedResults: ArmedHelperSummary[] = [];
      let primaryJobId: string | null = null;

      for (const preset of chosen) {
        if (preset.kind === 'inbox_watch') {
          let enabledNativeWatch = false;
          try {
            await chatCapabilitiesApi.change(chatId, { kind: 'inbox_watch.enable' });
            enabledNativeWatch = true;
          } catch {
            // If no mail/calendar integration is connected yet, fall back cleanly
            // to a scheduled read-only daily catch job so 1-click arming succeeds.
          }

          if (enabledNativeWatch) {
            armedResults.push({
              id: preset.id,
              titleKey: preset.titleKey,
              cadenceKey: preset.cadenceKey,
            });
          } else {
            const job = await jobsApi.create({
              chatId,
              name: preset.jobName,
              prompt: preset.prompt,
              kind: 'recurring',
              cronExpr: preset.fallbackCronExpr ?? '0 9 * * 1-5',
              timezone,
            });
            if (!primaryJobId && job?.id) primaryJobId = job.id;
            armedResults.push({
              id: preset.id,
              titleKey: preset.titleKey,
              cadenceKey: preset.cadenceKey,
              jobId: job?.id,
            });
          }
        } else {
          const job = await jobsApi.create({
            chatId,
            name: preset.jobName,
            prompt: preset.prompt,
            kind: 'recurring',
            cronExpr: preset.cronExpr,
            timezone,
          });
          if (!primaryJobId && job?.id) primaryJobId = job.id;
          armedResults.push({
            id: preset.id,
            titleKey: preset.titleKey,
            cadenceKey: preset.cadenceKey,
            jobId: job?.id,
          });
        }
      }

      setArmed(armedResults);
      setArmedChatId(chatId);
      setFirstJobId(primaryJobId);
      setStep(3);
    } catch {
      setArmError(t('onboardingArmFailed'));
    } finally {
      setArming(false);
    }
  }, [selectedPresets, timezone, t]);

  const handleFinish = useCallback(() => {
    const targetChatId = armedChatId;
    handleDismiss('completed');
    if (targetChatId && onOpenChat) {
      onOpenChat(targetChatId);
    } else {
      onFocusComposer?.();
    }
  }, [armedChatId, handleDismiss, onOpenChat, onFocusComposer]);

  const handleRunFirstCatch = useCallback(async () => {
    setRunningCatch(true);
    try {
      if (firstJobId) {
        await jobsApi.runNow(firstJobId);
      }
    } catch {
      // Best-effort — still drop straight into the helper chat.
    } finally {
      setRunningCatch(false);
      handleFinish();
    }
  }, [firstJobId, handleFinish]);

  if (!visible || isChild) return null;

  return (
    <section
      aria-label={t('onboardingTitle')}
      data-testid="onboarding-wizard"
      className="mx-auto mt-6 w-full max-w-[42rem] rounded-2xl border border-line bg-raised/90 p-5 text-left shadow-sm"
    >
      {/* Header row */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-xs font-medium text-brand-text">
            <Sparkles className="size-3.5 text-brand-accent shrink-0" aria-hidden />
            <span>{t('onboardingTitle')}</span>
            <span className="text-ink-3" aria-hidden>·</span>
            <span className="text-ink-3" data-testid="onboarding-step-indicator">
              {t('onboardingStepOf', { step, total: 3 })}
            </span>
          </div>
          <h2 className="mt-1 text-base font-semibold text-ink">
            {step === 1
              ? t('onboardingStep1Title')
              : step === 2
                ? t('onboardingStep2Title')
                : t('onboardingStep3Title')}
          </h2>
          <p className="mt-0.5 text-xs leading-relaxed text-ink-3">
            {step === 1
              ? t('onboardingStep1Hint')
              : step === 2
                ? t('onboardingStep2Hint', { timezone })
                : armed.length > 0
                  ? t('onboardingStep3ArmedHint')
                  : t('onboardingStep3EmptyHint')}
          </p>
        </div>

        <button
          type="button"
          onClick={() => handleDismiss('dismissed')}
          aria-label={t('onboardingDismissAria')}
          data-testid="onboarding-dismiss-icon"
          className="flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-3 transition-colors hover:bg-hover hover:text-ink"
        >
          <X className="size-4" aria-hidden />
        </button>
      </div>

      {/* Step progress bar */}
      <div className="mt-4 flex gap-1.5" aria-hidden>
        {[1, 2, 3].map((n) => (
          <div
            key={n}
            className={cn(
              'h-1 flex-1 rounded-full transition-colors',
              n <= step ? 'bg-brand-accent' : 'bg-line',
            )}
          />
        ))}
      </div>

      {/* ── Step 1: Connect your world ── */}
      {step === 1 && (
        <div className="mt-4 space-y-2.5" data-testid="onboarding-step-1">
          <div className="grid gap-2 sm:grid-cols-3">
            <button
              type="button"
              onClick={handleConnectGoogle}
              data-testid="onboarding-connect-google"
              className="group flex flex-col justify-between rounded-xl border border-line bg-background/70 p-3 text-left transition-colors hover:border-line-2 hover:bg-hover"
            >
              <div className="flex items-center justify-between gap-2">
                <Mail className="size-4 text-brand-accent shrink-0" aria-hidden />
                {googleConnected && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-success-soft px-2 py-0.5 text-[11px] font-medium text-success-strong">
                    <Check className="size-3" aria-hidden />
                    {t('onboardingConnected')}
                  </span>
                )}
              </div>
              <div className="mt-2.5">
                <div className="text-[13px] font-medium text-ink">{t('onboardingConnectGoogle')}</div>
                <div className="mt-0.5 text-[11.5px] text-ink-3">{t('onboardingConnectGoogleHint')}</div>
              </div>
            </button>

            {microsoftConfigured && (
              <button
                type="button"
                onClick={handleConnectMicrosoft}
                data-testid="onboarding-connect-microsoft"
                className="group flex flex-col justify-between rounded-xl border border-line bg-background/70 p-3 text-left transition-colors hover:border-line-2 hover:bg-hover"
              >
                <div className="flex items-center justify-between gap-2">
                  <Inbox className="size-4 text-brand-accent shrink-0" aria-hidden />
                  {microsoftConnected && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-success-soft px-2 py-0.5 text-[11px] font-medium text-success-strong">
                      <Check className="size-3" aria-hidden />
                      {t('onboardingConnected')}
                    </span>
                  )}
                </div>
                <div className="mt-2.5">
                  <div className="text-[13px] font-medium text-ink">{t('onboardingConnectMicrosoft')}</div>
                  <div className="mt-0.5 text-[11.5px] text-ink-3">{t('onboardingConnectMicrosoftHint')}</div>
                </div>
              </button>
            )}

            {inboundEmail && (
              <button
                type="button"
                onClick={handleEmailDigby}
                data-testid="onboarding-email-digby"
                className="group flex flex-col justify-between rounded-xl border border-line bg-background/70 p-3 text-left transition-colors hover:border-line-2 hover:bg-hover"
              >
                <div className="flex items-center justify-between gap-2">
                  <Mail className="size-4 text-ink-2 shrink-0" aria-hidden />
                </div>
                <div className="mt-2.5">
                  <div className="text-[13px] font-medium text-ink">{t('onboardingEmailDigby')}</div>
                  <div className="mt-0.5 text-[11.5px] text-ink-3 break-all">
                    {t('onboardingEmailDigbyHint', { email: inboundEmail })}
                  </div>
                </div>
              </button>
            )}
          </div>

          <div className="flex items-center justify-between gap-3 pt-2">
            <button
              type="button"
              onClick={() => handleDismiss('dismissed')}
              data-testid="onboarding-skip"
              className="text-xs font-medium text-ink-3 transition-colors hover:text-ink"
            >
              {t('onboardingSkip')}
            </button>
            <Button
              type="button"
              size="sm"
              onClick={() => setStep(2)}
              data-testid="onboarding-next-step1"
              className="bg-send text-send-ink hover:opacity-90 gap-1.5"
            >
              {t('onboardingNext')}
              <ArrowRight className="size-3.5" aria-hidden />
            </Button>
          </div>
        </div>
      )}

      {/* ── Step 2: Pick a standing daily helper ── */}
      {step === 2 && (
        <div className="mt-4 space-y-2.5" data-testid="onboarding-step-2">
          <div className="space-y-2">
            {ONBOARDING_PRESETS.map((preset) => {
              const selected = selectedPresets.has(preset.id);
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="checkbox"
                  aria-checked={selected}
                  disabled={arming}
                  onClick={() => togglePreset(preset.id)}
                  data-testid={`onboarding-preset-${preset.id}`}
                  className={cn(
                    'flex w-full items-start gap-3 rounded-xl border p-3 text-left transition-colors',
                    selected
                      ? 'border-brand-border bg-brand-soft/60'
                      : 'border-line bg-background/70 hover:border-line-2 hover:bg-hover',
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      'mt-0.5 flex size-4 shrink-0 items-center justify-center rounded border transition-colors',
                      selected
                        ? 'border-brand-accent bg-brand-accent text-brand-foreground'
                        : 'border-line-2 bg-background',
                    )}
                  >
                    {selected && <Check className="size-3" strokeWidth={2.5} />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[13px] font-medium text-ink">{t(preset.titleKey)}</span>
                      <span className="inline-flex items-center gap-1 rounded-full bg-background/80 px-2 py-0.5 text-[11px] text-ink-3 border border-line/70">
                        {preset.kind === 'inbox_watch'
                          ? <Inbox className="size-3 shrink-0" aria-hidden />
                          : <CalendarClock className="size-3 shrink-0" aria-hidden />}
                        {t(preset.cadenceKey)}
                      </span>
                    </span>
                    <span className="mt-0.5 block text-[12px] leading-snug text-ink-3">
                      {t(preset.descKey)}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>

          {armError && (
            <p role="alert" className="text-xs text-destructive">{armError}</p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            <div className="flex items-center gap-3">
              <button
                type="button"
                disabled={arming}
                onClick={() => setStep(1)}
                className="text-xs font-medium text-ink-3 transition-colors hover:text-ink"
              >
                {t('onboardingBack')}
              </button>
              <button
                type="button"
                disabled={arming}
                onClick={() => handleDismiss('dismissed')}
                data-testid="onboarding-skip"
                className="text-xs font-medium text-ink-3 transition-colors hover:text-ink"
              >
                {t('onboardingSkip')}
              </button>
            </div>
            <Button
              type="button"
              size="sm"
              disabled={arming}
              onClick={handleArmStep2}
              data-testid="onboarding-arm-button"
              className="bg-send text-send-ink hover:opacity-90 gap-1.5"
            >
              {arming ? (
                <>
                  <Loader2 className="size-3.5 animate-spin" aria-hidden />
                  {t('onboardingArming')}
                </>
              ) : selectedPresets.size > 0 ? (
                <>
                  {t('onboardingArmHelpers')}
                  <ArrowRight className="size-3.5" aria-hidden />
                </>
              ) : (
                <>
                  {t('onboardingContinueWithout')}
                  <ArrowRight className="size-3.5" aria-hidden />
                </>
              )}
            </Button>
          </div>
        </div>
      )}

      {/* ── Step 3: Done ── */}
      {step === 3 && (
        <div className="mt-4 space-y-3" data-testid="onboarding-step-3">
          {armed.length > 0 && (
            <ul className="space-y-1.5" data-testid="onboarding-armed-list">
              {armed.map((item) => (
                <li
                  key={item.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-line bg-background/70 px-3 py-2 text-[13px]"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <CheckCircle2 className="size-4 text-success-strong shrink-0" aria-hidden />
                    <span className="truncate font-medium text-ink">{t(item.titleKey)}</span>
                  </span>
                  <span className="inline-flex items-center gap-1 text-[11.5px] text-ink-3 shrink-0">
                    <Clock className="size-3" aria-hidden />
                    {t(item.cadenceKey)}
                  </span>
                </li>
              ))}
            </ul>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            {firstJobId && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={runningCatch}
                onClick={handleRunFirstCatch}
                data-testid="onboarding-run-first-catch"
                className="gap-1.5"
              >
                {runningCatch ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden />
                ) : (
                  <Play className="size-3.5" aria-hidden />
                )}
                {runningCatch ? t('onboardingRunningFirstCatch') : t('onboardingRunFirstCatch')}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              onClick={handleFinish}
              data-testid="onboarding-done-button"
              className="bg-send text-send-ink hover:opacity-90 gap-1.5"
            >
              {t('onboardingStartChatting')}
              <ArrowRight className="size-3.5" aria-hidden />
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}

export default OnboardingWizard;
