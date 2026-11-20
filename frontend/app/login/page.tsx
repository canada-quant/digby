'use client';

import { useState, useEffect, Suspense } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { authApi } from '@/lib/auth';
import { safeRedirectTarget } from '@/lib/safe-redirect';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { toast } from 'sonner';
import { ArrowLeft, Loader2, Zap } from 'lucide-react';
import { cn } from '@/lib/utils';
import { BrandLogo } from '@/components/ui/custom/BrandLogo';
import { useBranding } from '@/app/branding/BrandingProvider';
import { PasswordToggle } from '@/components/ui/password-toggle';
import { Checkbox } from '@/components/ui/checkbox';
import { reportGoogleAdsSignup } from '@/lib/google-ads';
import { trackVisitEvent } from '@/lib/visitor-analytics';
import { currentFbc, newMetaEventId, reportMetaSignup } from '@/lib/meta-pixel';
import { useT } from '@/lib/i18n/client';
import { LanguageSwitch } from '@/components/i18n/LanguageSwitch';
import type { MessageKey } from '@/lib/i18n/translate';

type Tab = 'login' | 'signup';

/**
 * Login-panel feature grid (ticket ad9ef768). Every claim below is
 * repo-verifiable: multi-model council + synthesis (chat-agent), user memory
 * with forget-on-command (platform tools), canvas document/code/html/mermaid
 * with share + save, projects + knowledge documents (RAG), coding sessions
 * with their own worktree/branch/PR, schedules + inbound webhooks +
 * sub-sessions, MCP integrations (Gmail/Slack/Asana/GitHub/Google/X) and
 * paired computer use (Mac/PC agents). Keep it that way — no aspirational
 * features on a login page.
 */
// SEC-8: the card copy lives in the auth catalog (lib/i18n/catalogs/*/auth.ts).
const LOGIN_FEATURES: { icon: string; title: MessageKey<'auth'>; desc: MessageKey<'auth'>; wide?: boolean }[] = [
  { icon: '🧠', title: 'featureCouncilTitle', desc: 'featureCouncilDesc' },
  { icon: '🎭', title: 'featureMemoryTitle', desc: 'featureMemoryDesc' },
  { icon: '📋', title: 'featureCanvasTitle', desc: 'featureCanvasDesc' },
  { icon: '📁', title: 'featureProjectsTitle', desc: 'featureProjectsDesc' },
  { icon: '🚀', title: 'featureCodingTitle', desc: 'featureCodingDesc' },
  { icon: '⏰', title: 'featureFleetTitle', desc: 'featureFleetDesc' },
  { icon: '🛠️', title: 'featureToolsTitle', wide: true, desc: 'featureToolsDesc' },
];

function LoginContent() {
  const branding = useBranding();
  const t = useT('auth');
  const router = useRouter();
  const searchParams = useSearchParams();

  const [tab, setTab] = useState<Tab>(
    searchParams.get('signup') === 'true' ? 'signup' : 'login'
  );
  const [isLoading, setIsLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Login form
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');

  /**
   * Directory (LDAP / Active Directory) sign-in — roadmap SEC-7, docs/LDAP.md.
   * Offered only when GET /auth/ldap/status says the instance has LDAP_URL set;
   * any failure of that probe reads as "off", so the normal form is never
   * hidden behind a broken request. The same Sign In tab switches between the
   * email form and the directory form.
   */
  const [ldapEnabled, setLdapEnabled] = useState(false);
  const [loginMode, setLoginMode] = useState<'password' | 'directory'>('password');
  const [directoryUsername, setDirectoryUsername] = useState('');
  const [directoryPassword, setDirectoryPassword] = useState('');
  useEffect(() => {
    let live = true;
    void authApi.ldapStatus().then((s) => { if (live) setLdapEnabled(s.enabled); });
    return () => { live = false; };
  }, []);

  // Signup form
  const [signupEmail, setSignupEmail] = useState('');
  const [signupPassword, setSignupPassword] = useState('');
  const [signupConfirm, setSignupConfirm] = useState('');
  const [signupName, setSignupName] = useState('');
  /**
   * Phase 2 Cloud (todo ea95fa0b): affirmative Terms of Service / Acceptable Use
   * acceptance. Deliberately NOT defaulted to true — an acceptance we pre-tick is
   * not an acceptance, and the backend stores whatever we send as evidence.
   */
  const [acceptedTerms, setAcceptedTerms] = useState(false);

  // First-party visitor analytics (owner 2026-10-07): which auth form the visitor saw — a funnel step.
  useEffect(() => { trackVisitEvent(tab === 'signup' ? 'signup_view' : 'login_view'); }, [tab]);

  // Redirect back to /crossmodel after success (or wherever they came from).
  // SECURITY (ticket e7be64e7 review, D6): `redirect` is attacker-supplied via
  // the query string and `router.push()` would happily follow an absolute or
  // protocol-relative URL (`//evil.com`, `https://evil.com`) — an open redirect
  // that phishes a freshly-authenticated user. `safeRedirectTarget` admits only
  // same-origin path-absolute targets and is pinned by its own test.
  const redirectTo = safeRedirectTarget(searchParams.get('redirect'));

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loginEmail.trim() || !loginPassword) return;
    setFormError(null);
    setIsLoading(true);
    try {
      await authApi.login({ email: loginEmail.trim(), password: loginPassword.trim() });
      // Visitor analytics: the client copy of the login step (the server records it authoritatively too).
      trackVisitEvent('login', undefined, { flush: true });
      toast.success(t('welcomeBackToast'));
      router.push(redirectTo);
    } catch (error: any) {
      const msg = error.response?.data?.error || error.response?.data?.message || t('loginFailed');
      setFormError(msg);
      toast.error(msg);
    } finally {
      setIsLoading(false);
    }
  };

  const handleDirectoryLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    // An empty password is refused here AND by the backend: to a directory it is
    // an unauthenticated bind, never a credential.
    if (!directoryUsername.trim() || !directoryPassword) return;
    setFormError(null);
    setIsLoading(true);
    try {
      // The password is sent exactly as typed — a directory password may begin
      // or end with a space, so it is NOT trimmed like the email form's.
      await authApi.ldapLogin({ username: directoryUsername.trim(), password: directoryPassword });
      trackVisitEvent('login', undefined, { flush: true });
      toast.success(t('welcomeBackToast'));
      router.push(redirectTo);
    } catch (error: any) {
      const msg = error.response?.data?.error || error.response?.data?.message || t('directoryLoginFailed');
      setFormError(msg);
      toast.error(msg);
    } finally {
      setIsLoading(false);
    }
  };

  const handleSignup = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!signupEmail.trim() || !signupPassword) return;

    if (signupPassword.length < 8) {
      setFormError(t('passwordTooShort', { min: 8 }));
      toast.error(t('passwordTooShort', { min: 8 }));
      return;
    }
    if (signupConfirm && signupPassword !== signupConfirm) {
      setFormError(t('passwordsDontMatch'));
      toast.error(t('passwordsDontMatch'));
      return;
    }
    // Phase 2 Cloud (todo ea95fa0b): the acceptance is a real gate in the UI even
    // though the backend's `require_terms_acceptance` policy defaults OFF. The
    // policy switch exists to avoid refusing the pre-existing account back
    // catalogue; it is not a licence for a NEW signup to skip the checkbox.
    if (!acceptedTerms) {
      setFormError(t('acceptTermsRequired'));
      toast.error(t('acceptTermsRequired'));
      return;
    }

    setFormError(null);
    setIsLoading(true);
    try {
      // Split name into first/last
      const nameParts = signupName.trim().split(' ');
      const firstName = nameParts[0] || undefined;
      const lastName = nameParts.slice(1).join(' ') || undefined;

      // One Meta event id for the browser pixel AND the server's Conversions API event (deduplicated by Meta).
      const metaEventId = newMetaEventId();
      await authApi.register({
        email: signupEmail.trim(),
        password: signupPassword.trim(),
        firstName,
        lastName,
        metaEventId,
        metaFbc: currentFbc(),
        // Recorded as evidence against the new user by terms.service. Sent as
        // `true` only because the guard above refused every other path through.
        acceptedTerms: true,
      });
      // Google Ads sign-up conversion (owner 2026-10-04, lib/google-ads.ts) — never blocks or breaks the sign-up.
      reportGoogleAdsSignup();
      // Visitor analytics: the client copy of signup_complete (one row per account — deduped with the server's).
      trackVisitEvent('signup_complete', undefined, { flush: true });
      // Meta Pixel CompleteRegistration (owner 2026-10-07, lib/meta-pixel.ts) — never blocks or breaks the sign-up.
      reportMetaSignup(metaEventId);
      toast.success(t('accountCreatedToast', { brand: branding.name }));
      router.push(redirectTo);
    } catch (error: any) {
      const msg = error.response?.data?.error || error.response?.data?.message || t('signupFailed');
      setFormError(msg);
      toast.error(msg);
    } finally {
      setIsLoading(false);
    }
  };

  return (
    // Row shell is overflow-hidden. The RIGHT column is the scroll container
    // (min-h-0 + overflow-y-auto). A previous overflow-y-auto on this row
    // never scrolled: the form column stretched to h-dvh and justify-center
    // clipped the back control above the fold and “Continue without an
    // account” below it on 375×812.
    <div className="flex h-dvh min-h-0 overflow-hidden bg-background relative pwa-viewport-fill">
      {/* Left panel — branding. The panel is overflow-hidden (clips the
          decoration); the CONTENT scrolls in its own h-full container so the
          taller feature grid never clips on short viewports (same idiom as
          the right column: min-h-full + justify-center inside a
          flex-1 min-h-0 scroll wrapper). */}
      {/* Digby Frontier (2026-10-06): the brand gradient lives ONLY inside the
          hat logo now — the panel is a quiet ink field (constant dark in both
          themes, so the white type keeps its contrast). */}
      <div className="hidden lg:flex w-1/2 bg-[oklch(0.205_0_0)] dark:bg-[oklch(0.165_0_0)] flex-col text-white relative overflow-hidden">
        {/* Background decoration (absolute — stays put while content scrolls) */}
        <div className="absolute inset-0 opacity-10">
          <div className="absolute top-20 left-20 size-64 rounded-full bg-white blur-3xl" />
          <div className="absolute bottom-20 right-20 size-80 rounded-full bg-white blur-3xl" />
        </div>

        <div className="relative z-10 flex-1 min-h-0 overflow-y-auto">
        <div className="flex min-h-full flex-col items-center justify-center p-12">
        <div className="max-w-md text-center">
          {/* Logo */}
          <div className="size-24 rounded-3xl overflow-hidden mx-auto mb-8 shadow-2xl border border-white/30">
            <BrandLogo size={96} priority className="w-full h-full object-cover" />
          </div>

          <h1 className="font-serif text-[44px] font-normal tracking-[-0.015em] mb-3">{branding.name}</h1>
          <p className="text-xl text-white/80 mb-2 leading-relaxed">
            {branding.tagline}
          </p>
          <p className="text-sm text-white/60 mb-8 leading-relaxed">
            {t('panelPitch')}
          </p>

          <Separator className="bg-white/20 mb-8" />

          {/* Feature highlights */}
          <div className="grid grid-cols-2 gap-3 text-left">
            {LOGIN_FEATURES.map(({ icon, title, desc, wide }) => (
              <div
                key={title}
                className={`rounded-xl bg-white/5 border border-white/10 p-3${wide ? ' col-span-2' : ''}`}
              >
                <div className="flex items-center gap-2 mb-1.5">
                  <span className="text-xl flex-shrink-0" aria-hidden>{icon}</span>
                  <p className="font-semibold text-white text-sm leading-tight">{t(title)}</p>
                </div>
                <p className="text-xs text-white/70 leading-relaxed">{t(desc)}</p>
              </div>
            ))}
          </div>

          {/* Trust strip — every claim repo-verifiable (live deployment,
              LICENSE (AGPL-3.0), docker-compose.selfhost.yml, backend model
              lineup). L2 decoupling (todo 3c01f38c): this strip said "MIT
              licensed" (false — the repo is AGPL-3.0) and named digby.ai on
              every self-host, where it is both wrong and not the operator's
              claim to make. It now states only what is true of ANY instance. */}
          <div className="mt-8 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-xs text-white/50">
            <span>{t('trustSelfHost')}</span>
            <span aria-hidden>·</span>
            <span>{t('trustModels')}</span>
          </div>
        </div>
        </div>
        </div>
      </div>

      {/* Right panel — form. Scrolls independently; inner min-h-full +
          justify-center keeps short login centered and lets signup grow. */}
      <div
        id="main"
        tabIndex={-1}
        className="flex-1 min-h-0 min-w-0 overflow-y-auto overscroll-contain outline-none"
      >
        <div className="flex min-h-full flex-col items-center px-6 lg:px-12 pt-[max(1.25rem,env(safe-area-inset-top,0px))] pb-[max(6.5rem,calc(env(safe-area-inset-bottom,0px)+5.5rem))]">
        <div className="w-full max-w-md flex flex-1 flex-col justify-center py-2">
        {/* Back link + language switch (SEC-8: no user yet — the cookie carries the choice) */}
        <div className="w-full mb-6 flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => router.push('/')}
            aria-label={t('backToHomeAria')}
            className="inline-flex min-w-0 items-center gap-1.5 min-h-11 px-1 -ml-1 text-sm text-muted-foreground hover:text-foreground transition-colors touch-manipulation"
          >
            <ArrowLeft className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">{t('backToBrand', { brand: branding.name })}</span>
          </button>
          <LanguageSwitch />
        </div>

        {/* Mobile logo (hidden on lg) */}
        <div className="lg:hidden flex items-center gap-3 mb-8">
          <div className="size-10 rounded-xl overflow-hidden shadow-md flex-shrink-0">
            <BrandLogo size={40} className="w-full h-full object-cover" />
          </div>
          <div>
            <h1 className="text-lg font-bold tracking-tight leading-none">
              {branding.name}
            </h1>
            <p className="text-[10px] text-muted-foreground">{branding.tagline}</p>
          </div>
        </div>

        {/* Card */}
        <div className="w-full max-w-md">
          <div className="mb-6">
            <h2 className="text-2xl font-bold tracking-tight">
              {tab === 'login' ? t('welcomeBack') : t('createAnAccount')}
            </h2>
            <p className="text-muted-foreground mt-1">
              {tab === 'login' ? t('loginSubtitle') : t('signupSubtitle')}
            </p>
          </div>

          {/* Tab switcher */}
          <div className="flex items-center rounded-lg border p-0.5 bg-muted/40 mb-6 w-full">
            {(['login', 'signup'] as Tab[]).map((tabName) => (
              <button
                key={tabName}
                type="button"
                onClick={() => { setTab(tabName); setFormError(null); }}
                className={cn(
                  'flex-1 min-h-10 py-2 text-sm font-medium rounded-md transition-all',
                  tab === tabName
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                {tabName === 'login' ? t('tabSignIn') : t('tabSignUp')}
              </button>
            ))}
          </div>

          {/* ── DIRECTORY SIGN-IN TOGGLE (SEC-7) — only when the instance has LDAP on ── */}
          {tab === 'login' && ldapEnabled && (
            <button
              type="button"
              onClick={() => { setLoginMode((m) => (m === 'password' ? 'directory' : 'password')); setFormError(null); }}
              aria-pressed={loginMode === 'directory'}
              className="w-full min-h-11 mb-4 rounded-md border text-sm font-medium text-foreground hover:bg-muted/60 transition-colors touch-manipulation"
            >
              {loginMode === 'password' ? t('useDirectory') : t('useEmailInstead')}
            </button>
          )}

          {/* ── DIRECTORY LOGIN FORM (LDAP / Active Directory) ── */}
          {tab === 'login' && ldapEnabled && loginMode === 'directory' && (
            <form onSubmit={handleDirectoryLogin} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="directory-username">{t('directoryUsername')}</Label>
                <Input
                  id="directory-username"
                  type="text"
                  placeholder={t('directoryUsernamePlaceholder')}
                  value={directoryUsername}
                  onChange={(e) => setDirectoryUsername(e.target.value)}
                  required
                  disabled={isLoading}
                  autoComplete="username"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-invalid={!!formError}
                  className="h-11"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="directory-password">{t('password')}</Label>
                <div className="relative">
                  <Input
                    id="directory-password"
                    type={showPassword ? 'text' : 'password'}
                    placeholder={t('directoryPasswordPlaceholder')}
                    value={directoryPassword}
                    onChange={(e) => setDirectoryPassword(e.target.value)}
                    required
                    disabled={isLoading}
                    autoComplete="current-password"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    aria-invalid={!!formError}
                    className="h-11 pr-12"
                  />
                  <PasswordToggle
                    visible={showPassword}
                    onToggle={() => setShowPassword(v => !v)}
                  />
                </div>
              </div>
              {formError && (
                <p role="alert" className="text-sm text-destructive">{formError}</p>
              )}
              <Button
                type="submit"
                disabled={isLoading || !directoryUsername.trim() || !directoryPassword}
                className="w-full h-11 bg-send text-send-ink hover:opacity-90 border-0 font-semibold mt-2"
              >
                {isLoading ? <><Loader2 className="size-4 mr-2 animate-spin" />{t('signingIn')}</> : t('useDirectory')}
              </Button>
            </form>
          )}

          {/* ── LOGIN FORM ── */}
          {tab === 'login' && (!ldapEnabled || loginMode === 'password') && (
            <form onSubmit={handleLogin} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="login-email">{t('email')}</Label>
                <Input
                  id="login-email"
                  type="email"
                  placeholder={t('emailPlaceholder')}
                  value={loginEmail}
                  onChange={(e) => setLoginEmail(e.target.value)}
                  onAnimationStart={(e) => {
                    const val = (e.target as HTMLInputElement).value;
                    if (val && !loginEmail) setLoginEmail(val);
                  }}
                  required
                  disabled={isLoading}
                  autoComplete="email"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  aria-invalid={!!formError}
                  className="h-11"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="login-password">{t('password')}</Label>
                <div className="relative">
                    <Input
                      id="login-password"
                      type={showPassword ? 'text' : 'password'}
                      placeholder={t('passwordPlaceholder')}
                      value={loginPassword}
                      onChange={(e) => setLoginPassword(e.target.value)}
                      onAnimationStart={(e) => {
                        const val = (e.target as HTMLInputElement).value;
                        if (val && !loginPassword) setLoginPassword(val);
                      }}
                      required
                      disabled={isLoading}
                      autoComplete="current-password"
                      autoCapitalize="off"
                      autoCorrect="off"
                      spellCheck={false}
                      aria-invalid={!!formError}
                      className="h-11 pr-12"
                    />
                  <PasswordToggle
                    visible={showPassword}
                    onToggle={() => setShowPassword(v => !v)}
                  />
                </div>
              </div>
              {formError && (
                <p role="alert" className="text-sm text-destructive">{formError}</p>
              )}
              <Button
                type="submit"
                disabled={isLoading || !loginEmail.trim() || !loginPassword}
                className="w-full h-11 bg-send text-send-ink hover:opacity-90 border-0 font-semibold mt-2"
              >
                {isLoading ? <><Loader2 className="size-4 mr-2 animate-spin" />{t('signingIn')}</> : t('signIn')}
              </Button>

              <p className="text-center text-sm text-muted-foreground pt-2">
                {t('noAccount')}{' '}
                <button
                  type="button"
                  onClick={() => setTab('signup')}
                  className="text-ink hover:text-ink-2 font-medium transition-colors"
                >
                  {t('signUpFree')}
                </button>
              </p>
            </form>
          )}

          {/* ── SIGNUP FORM ── */}
          {tab === 'signup' && (
            <form onSubmit={handleSignup} className="space-y-4">
              <div className="space-y-1.5">
                <Label htmlFor="signup-name">{t('name')} <span className="text-muted-foreground font-normal">{t('optional')}</span></Label>
                <Input
                  id="signup-name"
                  type="text"
                  placeholder={t('namePlaceholder')}
                  value={signupName}
                  onChange={(e) => setSignupName(e.target.value)}
                  disabled={isLoading}
                  autoComplete="name"
                  className="h-11"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="signup-email">{t('email')}</Label>
                <Input
                  id="signup-email"
                  type="email"
                  placeholder={t('emailPlaceholder')}
                  value={signupEmail}
                  onChange={(e) => setSignupEmail(e.target.value)}
                  required
                  disabled={isLoading}
                  autoComplete="email"
                  className="h-11"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="signup-password">{t('password')}</Label>
                <div className="relative">
                  <Input
                    id="signup-password"
                    type={showPassword ? 'text' : 'password'}
                    placeholder={t('passwordMinPlaceholder', { min: 8 })}
                    value={signupPassword}
                    onChange={(e) => setSignupPassword(e.target.value)}
                    required
                    minLength={8}
                    disabled={isLoading}
                    autoComplete="new-password"
                    className="h-11 pr-12"
                  />
                  <PasswordToggle
                    visible={showPassword}
                    onToggle={() => setShowPassword(v => !v)}
                  />
                </div>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="signup-confirm">{t('confirmPassword')}</Label>
                <div className="relative">
                  <Input
                    id="signup-confirm"
                    type={showConfirm ? 'text' : 'password'}
                    placeholder={t('confirmPasswordPlaceholder')}
                    value={signupConfirm}
                    onChange={(e) => setSignupConfirm(e.target.value)}
                    disabled={isLoading}
                    autoComplete="new-password"
                    className={cn(
                      'h-11 pr-12',
                      signupConfirm && signupPassword !== signupConfirm
                        ? 'border-destructive focus-visible:ring-destructive'
                        : ''
                    )}
                  />
                  <PasswordToggle
                    visible={showConfirm}
                    onToggle={() => setShowConfirm(v => !v)}
                    showLabel={t('showConfirmPassword')}
                    hideLabel={t('hideConfirmPassword')}
                  />
                </div>
                {signupConfirm && signupPassword !== signupConfirm && (
                  <p role="alert" className="text-xs text-destructive">{t('passwordsDontMatch')}</p>
                )}
              </div>
              {formError && tab === 'signup' && (
                <p role="alert" className="text-sm text-destructive">{formError}</p>
              )}

              {/* Phase 2 Cloud (todo ea95fa0b) — affirmative ToS/AUP acceptance.
                  Unticked by default so the recorded acceptance is the user's,
                  not a pre-filled default the backend would store as evidence. */}
              <div className="flex items-start gap-2.5 pt-1">
                <Checkbox
                  id="signup-terms"
                  checked={acceptedTerms}
                  onCheckedChange={(v) => setAcceptedTerms(v === true)}
                  disabled={isLoading}
                  aria-describedby="signup-terms-label"
                  className="mt-0.5"
                />
                <label
                  id="signup-terms-label"
                  htmlFor="signup-terms"
                  className="text-xs leading-relaxed text-muted-foreground cursor-pointer select-none"
                >
                  {t.rich('acceptTerms', {
                    terms: (
                      <Link href="/terms" target="_blank" rel="noopener noreferrer" className="text-ink hover:text-ink-2 underline underline-offset-2">
                        {t('termsOfService')}
                      </Link>
                    ),
                    aup: (
                      <Link href="/terms#acceptable-use" target="_blank" rel="noopener noreferrer" className="text-ink hover:text-ink-2 underline underline-offset-2">
                        {t('acceptableUse')}
                      </Link>
                    ),
                  })}
                </label>
              </div>

              <Button
                type="submit"
                disabled={
                  isLoading ||
                  !signupEmail.trim() ||
                  !signupPassword ||
                  signupPassword.length < 8 ||
                  (!!signupConfirm && signupPassword !== signupConfirm)
                }
                className="w-full h-11 bg-send text-send-ink hover:opacity-90 border-0 font-semibold mt-2"
              >
                {isLoading ? <><Loader2 className="size-4 mr-2 animate-spin" />{t('creatingAccount')}</> : t('createAccount')}
              </Button>

              <p className="text-center text-xs text-muted-foreground pt-1">
                {t('anonymousChatsSaved')}
              </p>

              <p className="text-center text-sm text-muted-foreground">
                {t('haveAccount')}{' '}
                <button
                  type="button"
                  onClick={() => setTab('login')}
                  className="text-ink hover:text-ink-2 font-medium transition-colors"
                >
                  {t('signInLink')}
                </button>
              </p>
            </form>
          )}

          {/* Continue anonymously */}
          <div className="mt-6 pt-5 border-t text-center">
            <button
              onClick={() => router.push('/')}
              className="text-sm text-muted-foreground hover:text-foreground transition-colors flex items-center justify-center gap-1.5 mx-auto min-h-11 px-2 touch-manipulation"
            >
              <Zap className="size-3.5 text-warn" />
              {t('continueWithoutAccount')}
            </button>
          </div>
        </div>
        </div>
        </div>
      </div>

      <footer
        className="fixed bottom-0 left-0 right-0 z-10 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 px-4 py-2 bg-background/90 backdrop-blur-sm border-t text-xs text-muted-foreground"
        style={{ paddingBottom: 'max(0.5rem, env(safe-area-inset-bottom, 0.5rem))' }}
      >
        <span>© {new Date().getFullYear()} {branding.name}</span>
        <span className="text-muted-foreground/30">·</span>
        <Link href="/terms" className="hover:text-foreground transition-colors min-h-11 inline-flex items-center">{t('footerTerms')}</Link>
        <span className="text-muted-foreground/30">·</span>
        <Link href="/privacy" className="hover:text-foreground transition-colors min-h-11 inline-flex items-center">{t('footerPrivacy')}</Link>
        {/* L2/R2 review round 3 (blocking): this footer hardcoded OUR mailbox, so
            a self-hoster's users were routed to Digby — the same false claim
            /privacy had just stopped making. Resolve from the branding snapshot
            (a client bundle cannot read DIGBY_OPERATOR_CONTACT_EMAIL) and render
            nothing at all when the operator configured no address. */}
        {branding.contactEmail && (
          <>
            <span className="hidden sm:inline text-muted-foreground/30">·</span>
            <a href={`mailto:${branding.contactEmail}`} className="hidden sm:inline-flex hover:text-foreground transition-colors min-h-8 items-center">{branding.contactEmail}</a>
          </>
        )}
      </footer>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={
      <div className="flex min-h-screen items-center justify-center bg-background">
        <div className="size-8 rounded-xl overflow-hidden animate-pulse">
          <BrandLogo size={32} className="w-full h-full object-cover" />
        </div>
      </div>
    }>
      <LoginContent />
    </Suspense>
  );
}
