'use client';

import { useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import Image from 'next/image';
import { Sparkles, ArrowRight, User2, Database, KeyRound, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { authApi } from '@/lib/auth';
import { BrowserNotificationsSection } from './BrowserNotificationsSection';
import { useT, type ClientTranslator } from '@/lib/i18n/client';
import { TrainingDataPrivacySection } from './TrainingDataPrivacySection';

/** Matches the backend's register / change-password floor (auth.validation PASSWORD_MIN_LENGTH). */
export const NEW_PASSWORD_MIN_LENGTH = 8;

export function ProfileTab({ isChild = false, email }: { isChild?: boolean; email?: string }) {
  const router = useRouter();
  const t = useT('account');

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-sm font-semibold mb-1">{t('aiProfileTitle')}</h2>
        <p className="text-xs text-muted-foreground">
          {t('aiProfileHint')}
        </p>
      </div>

      {/* Main card */}
      <div className="rounded-xl border bg-gradient-to-br from-hover to-hover p-6">
        <div className="flex items-start gap-4">
          <div className="size-12 rounded-xl overflow-hidden shadow-md flex-shrink-0">
            <Image src="/digbyhat.png" alt="Digby" width={48} height={48} className="w-full h-full object-cover" />
          </div>
          <div className="flex-1 min-w-0">
            <h3 className="text-base font-semibold mb-1">{t('interviewTitle')}</h3>
            <p className="text-sm text-muted-foreground mb-4 leading-relaxed">
              {t('interviewBody')}
            </p>
            <Button
              onClick={() => router.push('/profile')}
              className="bg-send text-send-ink hover:opacity-90 border-0 gap-2"
            >
              <Sparkles className="size-4" />
              {t('openAiProfile')}
              <ArrowRight className="size-4" />
            </Button>
          </div>
        </div>
      </div>

      {/* Info items */}
      <div className="grid gap-3 sm:grid-cols-2">
        {[
          {
            icon: User2,
            title: t('profilePersonalisedTitle'),
            desc: t('profilePersonalisedDesc'),
          },
          {
            icon: Database,
            title: t('profileMemoryTitle'),
            desc: t('profileMemoryDesc'),
          },
          {
            icon: Sparkles,
            title: t('profileQuestionsTitle'),
            desc: t('profileQuestionsDesc'),
          },
          {
            icon: ArrowRight,
            title: t('profileRefreshTitle'),
            desc: t('profileRefreshDesc'),
          },
        ].map(({ icon: Icon, title, desc }) => (
          <div key={title} className="rounded-lg border bg-card p-4 flex gap-3">
            <Icon className="size-4 text-ink mt-0.5 flex-shrink-0" />
            <div>
              <p className="text-sm font-medium mb-0.5">{title}</p>
              <p className="text-xs text-muted-foreground leading-relaxed">{desc}</p>
            </div>
          </div>
        ))}
      </div>

      {/* Digby Kids: a child's password is set by the parent (Account → Kids). */}
      {!isChild && <ChangePasswordSection email={email} />}

      {/* AGT-1: per-browser opt-in to Web Push. Never for child accounts (the
          server refuses them too — same rule as mobile push and Telegram). */}
      {!isChild && <BrowserNotificationsSection />}

      {/* ENG-17: the person's own training-data choice. Never for child accounts (never exported). */}
      {!isChild && <TrainingDataPrivacySection />}
    </div>
  );
}

function errorMessage(err: unknown, t: ClientTranslator<'account'>): string {
  const data = (err as { response?: { data?: { error?: string; details?: Array<{ message?: string }> } } } | null)?.response?.data;
  return data?.details?.[0]?.message || data?.error || t('changePasswordFailed');
}

/**
 * Change password (2026-10-12). The server signs out every other device and
 * keeps this browser signed in (authApi.changePassword stores the fresh access
 * token). Fields are cleared after a successful change; after a refusal only
 * the current-password field is cleared so it is re-typed.
 */
export function ChangePasswordSection({ email }: { email?: string }) {
  const t = useT('account');
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [saving, setSaving] = useState(false);

  const tooShort = next.length > 0 && next.trim().length < NEW_PASSWORD_MIN_LENGTH;
  const mismatch = confirm.length > 0 && next !== confirm;
  const canSubmit = !saving && current.length > 0 && next.length > 0 && confirm.length > 0;

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    if (!current) { toast.error(t('enterCurrentPassword')); return; }
    if (next.trim().length < NEW_PASSWORD_MIN_LENGTH) {
      toast.error(t('newPasswordTooShort', { min: NEW_PASSWORD_MIN_LENGTH }));
      return;
    }
    if (next !== confirm) { toast.error(t('passwordsDoNotMatch')); return; }
    if (next.trim() === current.trim()) {
      toast.error(t('newPasswordSameAsCurrent'));
      return;
    }

    setSaving(true);
    try {
      const result = await authApi.changePassword({ currentPassword: current, newPassword: next });
      setCurrent('');
      setNext('');
      setConfirm('');
      toast.success(
        result?.accessTokensCutOff === false
          ? t('passwordChangedExpire')
          : t('passwordChangedCutOff'),
      );
    } catch (err) {
      setCurrent('');
      toast.error(errorMessage(err, t));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="rounded-xl border border-line bg-card p-6" data-testid="change-password">
      <div className="flex items-start gap-3 mb-4">
        <KeyRound className="size-4 text-ink mt-0.5 flex-shrink-0" />
        <div>
          <h3 className="text-sm font-semibold mb-0.5">{t('changePasswordTitle')}</h3>
          <p className="text-xs text-ink-3 leading-relaxed">
            {t('changePasswordHint')}
          </p>
        </div>
      </div>

      <form onSubmit={handleSubmit} className="space-y-3 max-w-sm" noValidate>
        {/* Lets password managers attach the new password to the right account. */}
        {email && (
          <input type="email" name="username" autoComplete="username" value={email} readOnly hidden />
        )}
        <div className="space-y-1">
          <label htmlFor="current-password" className="text-xs font-medium text-ink-2">{t('currentPassword')}</label>
          <Input
            id="current-password"
            name="current-password"
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={(e) => setCurrent(e.target.value)}
            disabled={saving}
          />
        </div>
        <div className="space-y-1">
          <label htmlFor="new-password" className="text-xs font-medium text-ink-2">{t('newPassword')}</label>
          <Input
            id="new-password"
            name="new-password"
            type="password"
            autoComplete="new-password"
            minLength={NEW_PASSWORD_MIN_LENGTH}
            value={next}
            onChange={(e) => setNext(e.target.value)}
            aria-invalid={tooShort || undefined}
            aria-describedby="new-password-hint"
            disabled={saving}
          />
          <p id="new-password-hint" className={tooShort ? 'text-xs text-destructive' : 'text-xs text-ink-3'}>
            {t('newPasswordHint', { min: NEW_PASSWORD_MIN_LENGTH })}
          </p>
        </div>
        <div className="space-y-1">
          <label htmlFor="confirm-new-password" className="text-xs font-medium text-ink-2">{t('confirmNewPassword')}</label>
          <Input
            id="confirm-new-password"
            name="confirm-new-password"
            type="password"
            autoComplete="new-password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            aria-invalid={mismatch || undefined}
            aria-describedby={mismatch ? 'confirm-new-password-error' : undefined}
            disabled={saving}
          />
          {mismatch && (
            <p id="confirm-new-password-error" className="text-xs text-destructive">{t('passwordsDoNotMatch')}</p>
          )}
        </div>
        <Button
          type="submit"
          disabled={!canSubmit}
          className="bg-send text-send-ink hover:opacity-90 border-0 gap-2"
        >
          {saving && <Loader2 className="size-4 animate-spin" />}
          {t('changePasswordTitle')}
        </Button>
      </form>
    </section>
  );
}
