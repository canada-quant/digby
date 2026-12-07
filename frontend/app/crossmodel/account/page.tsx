'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { authApi } from '@/lib/auth';
import { isDefinitiveAuthFailure } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { User2, Brain, Palette } from 'lucide-react';
import { PageBackButton } from '@/components/ui/page-back-button';
import { ScrollableTabBar } from '@/components/ui/scrollable-tab-bar';
import { usePreferences, TEXT_SIZE_MAP, type ChatTextSize, type SidebarDefault } from '@/lib/preferences';
import { MemoryTab } from './MemoryTab';
import { ProfileTab } from './ProfileTab';
import { FeedbackTab } from './FeedbackTab';
import { IntegrationsTab } from './IntegrationsTab';
import { AdminTab } from './AdminTab';
import { KidsTab } from './KidsTab';
import { CodingTab } from './CodingTab';
import { AgentTokensTab } from './AgentTokensTab';
import { PromptsTab } from './PromptsTab';
import { SkillsTab } from './SkillsTab';
import { ApprovalsTab } from './ApprovalsTab';
import { SavedLoginsTab } from './SavedLoginsTab';
import { PhoneTab } from './PhoneTab';
import { telephonyApi } from '@/lib/api/telephony';
import { LanguageSection } from './LanguageSection';
import { RoutinesSection } from './RoutinesSection';
import { FollowUpSuggestionsSection } from './FollowUpSuggestionsSection';
import { A11yTargetsSection } from './A11yTargetsSection';
import { ImportChatsSection } from './ImportChatsSection';
import { useT } from '@/lib/i18n/client';
import type { MessageKey } from '@/lib/i18n/translate';
import { MessageSquarePlus, Plug, Shield, Baby, Code2, KeyRound, SquareSlash, Puzzle, ShieldCheck, KeySquare, Phone, Repeat, Upload } from 'lucide-react';

type Tab = 'profile' | 'memory' | 'prompts' | 'skills' | 'routines' | 'approvals' | 'logins' | 'phone' | 'appearance' | 'import' | 'coding' | 'developer' | 'feedback' | 'integrations' | 'admin' | 'kids';

interface TabDef {
  id: Tab;
  /** SEC-8: the tab name's key in the account catalog (rendered with t()). */
  label: MessageKey<'account'>;
  icon: React.ElementType;
}

const TABS: TabDef[] = [
  { id: 'profile',      label: 'tabProfile',      icon: User2             },
  { id: 'memory',       label: 'tabMemory',       icon: Brain             },
  // CHAT-9 — saved prompts, inserted in any chat by typing "/" (deep link: ?tab=prompts).
  { id: 'prompts',      label: 'tabPrompts',      icon: SquareSlash       },
  // ENG-6 — SKILL.md skills Digby loads on demand in chats and coding sessions (deep link: ?tab=skills).
  { id: 'skills',       label: 'tabSkills',       icon: Puzzle            },
  { id: 'routines',     label: 'tabRoutines',     icon: Repeat            },
  // SUP-1 — when Digby acts, asks first, or hands an action to you (deep link: ?tab=approvals).
  { id: 'approvals',    label: 'tabApprovals',    icon: ShieldCheck       },
  // AGT-4 — sign-ins the browser agent may reuse (saved from the private sign-in form; deep link: ?tab=logins).
  { id: 'logins',       label: 'tabLogins',       icon: KeySquare         },
  // SUP-7 — verify your phone, your own Digby number (deep link: ?tab=phone). Hidden on an air-gapped Digby.
  { id: 'phone',        label: 'tabPhone',        icon: Phone             },
  { id: 'appearance',   label: 'tabAppearance',   icon: Palette           },
  { id: 'import',       label: 'tabImport',       icon: Upload            },
  // The Advanced tab (the retired depth-picker's last home, one read-only line
  // since roster 2026-10-06 B-3) was REMOVED 2026-10-27 — ticket c99b404a:
  // there was nothing to set in it ("Digby picks depth and models per
  // message" — Dig deeper under an answer is the only depth control).
  { id: 'coding',       label: 'tabCoding',       icon: Code2             },
  { id: 'developer',    label: 'tabDeveloper',    icon: KeyRound          },
  { id: 'feedback',     label: 'tabFeedback',     icon: MessageSquarePlus },
  { id: 'integrations', label: 'tabIntegrations', icon: Plug              },
  // (The Feeds tab was retired with the topic-feeds subsystem, ticket
  //  43c24152, 2026-10-20 — a topic digest is a schedule on a real chat.)
  { id: 'kids',         label: 'tabKids',         icon: Baby              },
];

const TEXT_SIZE_OPTIONS: { value: ChatTextSize; label: MessageKey<'account'>; desc: MessageKey<'account'> }[] = [
  { value: 'small',  label: 'textSizeSmall',  desc: 'textSizeSmallDesc'  },
  { value: 'medium', label: 'textSizeMedium', desc: 'textSizeMediumDesc' },
  { value: 'large',  label: 'textSizeLarge',  desc: 'textSizeLargeDesc'  },
];

export default function AccountPage() {
  const router = useRouter();
  const t = useT('account');
  const [user, setUser] = useState<{ email: string; role: string; isChild?: boolean } | null>(null);
  const [activeTab, setActiveTab] = useState<Tab>(() => {
    // Support ?tab=<id> deep links (OAuth callbacks land on integrations; the
    // rest are linkable from chat / docs). Every tab id is accepted — the
    // old allow-list silently dropped memory / appearance / coding
    // (settings audit 2026-09-21).
    if (typeof window !== 'undefined') {
      const tab = new URLSearchParams(window.location.search).get('tab');
      if (tab && (TABS.some((t) => t.id === tab) || tab === 'admin')) return tab as Tab;
      // SEC-8: the Language picker lives in Appearance (?tab=language links there).
      if (tab === 'language') return 'appearance';
    }
    return 'profile';
  });
  const [loading, setLoading] = useState(true);
  // SUP-7: an air-gapped Digby has no phone features — the Phone tab is hidden there.
  const [phoneHidden, setPhoneHidden] = useState(false);
  const { prefs, update } = usePreferences();

  const isAdmin = user?.role === 'ADMIN' || user?.email?.toLowerCase() === 'example-user@example.com';

  // Build tabs dynamically — include Admin tab right after Profile for admin users
  // (placed early so it's visible on mobile without horizontal scrolling)
  // Child accounts get a trimmed account page — no Kids management, no
  // integrations (all inert or off-limits for a child: the kid chat path
  // bypasses feeds/RAG/integrations entirely — the feeds tab itself was
  // retired 2026-10-20, ticket 43c24152).
  const accountTabs = user?.isChild
    ? TABS.filter((t) => !['kids', 'integrations', 'developer'].includes(t.id))
    : TABS;
  // SUP-7: no Phone tab for a child account or on an air-gapped Digby.
  const baseTabs = accountTabs.filter((t) => t.id !== 'phone' || (!phoneHidden && !user?.isChild));
  const visibleTabs: TabDef[] = isAdmin
    ? [baseTabs[0], { id: 'admin' as Tab, label: 'tabAdmin' as const, icon: Shield }, ...baseTabs.slice(1)]
    : baseTabs;
  const tabBarTabs = visibleTabs.map((tab) => ({ ...tab, label: t(tab.label) }));

  useEffect(() => {
    telephonyApi.me().then((m) => setPhoneHidden(m.state === 'airgap')).catch(() => undefined);
  }, []);

  useEffect(() => {
    authApi.getCurrentUser()
      .then((u) => {
        // Digby Kids: child accounts have no settings — bounce them back to chat.
        if ((u as any)?.isChild) { router.replace('/'); return; }
        setUser(u); setLoading(false);
      })
      .catch((err) => {
        // 05303f58: bounce only on a definitive 401 (refresh already failed) —
        // a network blip/5xx keeps the token and the loading state stays.
        if (isDefinitiveAuthFailure(err)) router.push('/login');
        else console.warn('getCurrentUser failed (non-auth) — staying put', err);
      });
  }, [router]);

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Spinner className="size-6 text-brand-accent" />
      </div>
    );
  }

  return (
    // fixed inset-0 + app-viewport vars — the chat-shell idiom (ticket
    // b0edd255): an in-flow h-dvh root is pushed down by any top-of-body
    // banner and its bottom strip is clipped (body scroll is disabled
    // app-wide); fixed + --app-height/--app-top pin the shell to the VISIBLE
    // viewport. Same vulnerable shape as the management route had.
    <div className="fixed inset-0 flex flex-col bg-background overflow-hidden" style={{ height: 'var(--app-height, 100dvh)', top: 'var(--app-top, 0px)' }}>
      {/* Header — fixed at top, never scrolls */}
      <div className="shrink-0 border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60 z-10" style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}>
        <div className="max-w-5xl mx-auto px-4 py-3 flex items-center gap-3">
          <PageBackButton onClick={() => router.push('/')} label={t('backToChats')} />
          <h1 className="text-base font-semibold">{t('title')}</h1>
        </div>

        <div className="max-w-5xl mx-auto px-4">
          <ScrollableTabBar
            ariaLabel={t('sectionsAria')}
            value={activeTab}
            onChange={setActiveTab}
            tabs={tabBarTabs}
          />
        </div>
      </div>

      {/* Content — scrollable area fills remaining viewport height */}
      <div id="main" tabIndex={-1} className="flex-1 overflow-y-auto overscroll-y-contain outline-none">
        {/* max-w-5xl (was 3xl): Settings read as a thin centered column on wide
            monitors (ticket f9ab1be1) — give the tabs room without going full-bleed. */}
        <div className="max-w-5xl mx-auto w-full px-4 py-8">
        {activeTab === 'profile'      && <ProfileTab isChild={!!user?.isChild} email={user?.email} />}
        {activeTab === 'memory'       && <MemoryTab />}
        {activeTab === 'prompts'      && <PromptsTab />}
        {activeTab === 'skills'       && <SkillsTab />}
        {activeTab === 'routines'     && <RoutinesSection />}
        {activeTab === 'approvals'    && <ApprovalsTab />}
        {activeTab === 'logins'       && <SavedLoginsTab />}
        {activeTab === 'phone' && !phoneHidden && <PhoneTab />}
        {activeTab === 'import'       && <ImportChatsSection />}
        {activeTab === 'coding'       && <CodingTab isAdmin={isAdmin} />}
        {activeTab === 'developer'    && <AgentTokensTab />}
        {activeTab === 'feedback'     && <FeedbackTab />}
        {activeTab === 'integrations' && <IntegrationsTab />}
        {activeTab === 'kids'         && <KidsTab />}
        {activeTab === 'admin' && isAdmin && <AdminTab />}
        {activeTab === 'appearance' && (() => {
          const sizes = TEXT_SIZE_MAP[prefs.chatTextSize];
          return (
          <div className="space-y-8">
            {/* Language (SEC-8) — saved per user; also the chat agent's reply language. */}
            <LanguageSection />

            {/* Chat Text Size */}
            <div>
              <h2 className="text-sm font-semibold mb-1">{t('textSizeTitle')}</h2>
              <p className="text-xs text-muted-foreground mb-4">{t('textSizeHint')}</p>
              <div className="flex flex-col gap-2">
                {TEXT_SIZE_OPTIONS.map(({ value, label, desc }) => (
                  <label
                    key={value}
                    className={cn(
                      'flex items-center gap-3 rounded-lg border px-4 py-3 cursor-pointer transition-colors',
                      prefs.chatTextSize === value
                        ? 'border-brand-accent bg-brand-soft'
                        : 'border-border hover:bg-muted/50'
                    )}
                  >
                    <input
                      type="radio"
                      name="chatTextSize"
                      value={value}
                      checked={prefs.chatTextSize === value}
                      onChange={() => update({ chatTextSize: value })}
                      className="accent-brand-accent"
                    />
                    <span className="flex flex-col">
                      <span className="text-sm font-medium">{t(label)}</span>
                      <span className="text-xs text-muted-foreground">{t(desc)}</span>
                    </span>
                  </label>
                ))}
              </div>

              {/* Live preview */}
              <div className="mt-6 rounded-lg border bg-muted/30 p-4 space-y-3">
                <p className="text-[12px] font-medium text-ink-3">{t('preview')}</p>
                {/* Simulated heading */}
                <p className={cn(sizes.h2, 'font-semibold text-foreground')}>{t('previewHeading')}</p>
                {/* Simulated AI response paragraph */}
                <p className={cn(sizes.p, 'text-foreground/90')}>
                  {t.rich('previewParagraph', { bold: <strong className="font-semibold">{t('previewBold')}</strong> })}
                </p>
                {/* Simulated list */}
                <ul className="pl-6 list-disc space-y-1 marker:text-muted-foreground">
                  <li className={cn(sizes.li, 'text-foreground/90')}>{t('previewBullet')}</li>
                  <li className={cn(sizes.li, 'text-foreground/90')}>{t('previewBullet2')}</li>
                </ul>
                {/* Simulated user message */}
                <div className="flex justify-end">
                  <div className="rounded-2xl rounded-br-sm bg-primary text-primary-foreground px-4 py-2.5">
                    <p className={cn(sizes.userMsg, 'whitespace-pre-wrap')}>{t('previewUserMessage')}</p>
                  </div>
                </div>
              </div>
            </div>

            {/* Sidebar Default */}
            <div>
              <h2 className="text-sm font-semibold mb-1">{t('sidebarDefaultTitle')}</h2>
              <p className="text-xs text-muted-foreground mb-4">{t('sidebarDefaultHint')}</p>
              <div className="flex gap-2">
                {(['open', 'closed'] as SidebarDefault[]).map((val) => (
                  <Button
                    key={val}
                    variant={prefs.sidebarDefault === val ? 'default' : 'outline'}
                    size="sm"
                    onClick={() => update({ sidebarDefault: val })}
                    className={prefs.sidebarDefault === val ? 'bg-brand hover:bg-brand-hover' : ''}
                  >
                    {val === 'open' ? t('sidebarOpen') : t('sidebarClosed')}
                  </Button>
                ))}
              </div>
            </div>

            {/* Follow-up suggestions & accessibility target sizing */}
            <FollowUpSuggestionsSection />
            <A11yTargetsSection />
          </div>
          );
        })()}
        </div>
      </div>
    </div>
  );
}
