'use client';

/**
 * SetupPromptBanner — subtle, non-blocking first-run home card shown ONLY to
 * administrators on a freshly unpacked self-hosted instance when required
 * configuration (such as the primary chat model seat) is still missing.
 *
 * Completely invisible on production and disappears automatically once
 * provisioning completes or the admin dismisses it.
 */

import { useEffect, useState } from 'react';
import NextLink from 'next/link';
import { motion, useReducedMotion } from 'motion/react';
import { ArrowRight, KeyRound, Sparkles, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { InstanceSetup } from '@/lib/api/digby';
import {
  SETUP_WIZARD_BANNER_DISMISS_KEY,
  shouldShowClaimFirstAdminPrompt,
  shouldShowFirstRunSetupBanner,
} from '@/lib/setup-wizard';

export interface SetupPromptBannerProps {
  setup: InstanceSetup | null;
}

export function SetupPromptBanner({ setup }: SetupPromptBannerProps) {
  const reducedMotion = useReducedMotion();
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    try {
      if (window.localStorage.getItem(SETUP_WIZARD_BANNER_DISMISS_KEY) === '1') {
        setDismissed(true);
      }
    } catch {
      // Storage blocked — keep banner visible
    }
  }, []);

  const showClaimPrompt = shouldShowClaimFirstAdminPrompt(setup, dismissed);
  const showAdminSetup = shouldShowFirstRunSetupBanner(setup, dismissed);

  if (!showClaimPrompt && !showAdminSetup) return null;

  const missingCount = setup!.summary.missingRequired.length;

  const handleDismiss = () => {
    setDismissed(true);
    try {
      window.localStorage.setItem(SETUP_WIZARD_BANNER_DISMISS_KEY, '1');
    } catch {
      // Ignore storage errors
    }
  };

  return (
    <motion.section
      aria-label={showClaimPrompt ? 'Claim administrator access' : 'Finish self-hosted instance setup'}
      data-testid={showClaimPrompt ? 'setup-claim-banner' : 'setup-prompt-banner'}
      initial={reducedMotion ? false : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={reducedMotion ? { duration: 0 } : { duration: 0.25, ease: [0.2, 0.8, 0.2, 1] }}
      className="mx-auto mt-5 w-full max-w-[42rem] rounded-2xl border border-line bg-raised p-4 text-left shadow-sm"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <div className="mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl border border-line bg-surface text-ink">
            {showClaimPrompt ? (
              <KeyRound className="size-4" aria-hidden />
            ) : (
              <Sparkles className="size-4" aria-hidden />
            )}
          </div>
          <div className="min-w-0 space-y-1">
            <h2 className="text-sm font-semibold text-ink">
              {showClaimPrompt
                ? 'Claim Administrator & launch the Setup Wizard'
                : 'Finish setting up your self-hosted Digby instance'}
            </h2>
            <p className="text-xs leading-relaxed text-ink-2">
              {showClaimPrompt
                ? 'No administrator has been set up on this instance yet. Enter your one-time Setup code from your server logs to unlock Admin access and connect your AI models.'
                : (
                  <>
                    {missingCount === 1
                      ? '1 required capability still needs configuration before chats can answer.'
                      : `${missingCount} required capabilities still need configuration before chats can answer.`}{' '}
                    Run the interactive Setup Wizard to connect your models, auto-assign seats, and verify everything live.
                  </>
                )}
            </p>
            <div className="flex flex-wrap items-center gap-2 pt-1.5">
              <Button size="sm" asChild className="h-8 gap-1.5 text-xs">
                <NextLink href="/setup" data-testid="setup-prompt-launch">
                  {showClaimPrompt ? 'Claim Admin & Set Up' : 'Launch Setup Wizard'}
                  <ArrowRight className="size-3.5" aria-hidden />
                </NextLink>
              </Button>
              <Button variant="ghost" size="sm" onClick={handleDismiss} className="h-8 text-xs text-ink-3 hover:text-ink">
                Dismiss
              </Button>
            </div>
          </div>
        </div>

        <button
          type="button"
          onClick={handleDismiss}
          aria-label="Dismiss setup prompt"
          className="flex size-7 shrink-0 items-center justify-center rounded-lg text-ink-3 transition-colors hover:bg-hover hover:text-ink"
        >
          <X className="size-4" aria-hidden />
        </button>
      </div>
    </motion.section>
  );
}

export default SetupPromptBanner;
