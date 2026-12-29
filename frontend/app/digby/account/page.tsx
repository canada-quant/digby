'use client';

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { authApi } from '@/lib/auth';
import { isDefinitiveAuthFailure } from '@/lib/api-client';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { AuthLoadError } from '@/components/ui/custom/auth-load-error';
import { cn } from '@/lib/utils';
import {
  User2,
  Brain,
  Palette,
  MessageSquarePlus,
  Plug,
  Shield,
  Baby,
  Code2,
  KeyRound,
  Puzzle,
  ShieldCheck,
  KeySquare,
  SquareSlash,
  FileUp,
  Settings2,
  Sparkles,
  LayoutGrid,
  Phone,
  ChevronDown,
  ChevronUp,
  CalendarClock,
  BarChart3,
} from 'lucide-react';
import { PageBackButton } from '@/components/ui/page-back-button';
import { ScrollableTabBar } from '@/components/ui/scrollable-tab-bar';
import {
  SettingsMobileSubNav,
  SettingsSidebarNav,
  findGroupForItem,
  type SettingsNavGroup,
} from '@/components/ui/settings-nav';
import { usePreferences, TEXT_SIZE_MAP, type ChatTextSize, type SidebarDefault } from '@/lib/preferences';
import { MemoryTab } from './MemoryTab';
import { ProfileTab } from './ProfileTab';
import { UsageTab } from './UsageTab';
import { FeedbackTab } from './FeedbackTab';
import { IntegrationsTab } from './IntegrationsTab';
import { KidsTab } from './KidsTab';
import { CodingTab } from './CodingTab';
import { AgentTokensTab } from './AgentTokensTab';
import { SkillsTab } from './SkillsTab';
import { ApprovalsTab } from './ApprovalsTab';
import { SavedLoginsTab } from './SavedLoginsTab';
import { PromptsTab } from './PromptsTab';
import { RoutinesSection } from './RoutinesSection';
// SUP-7 (SUP-7): Account → Phone — verify your phone, your own Digby number.
import { PhoneTab } from './PhoneTab';
import { telephonyApi } from '@/lib/api/telephony';
import { LanguageSection } from './LanguageSection';
import { FollowUpSuggestionsSection } from './FollowUpSuggestionsSection';
import { A11yTargetsSection } from './A11yTargetsSection';
import { HomePanelsSection } from './HomePanelsSection';
import { ImportChatsSection } from './ImportChatsSection';
import {
  countSecondaryAccountTabs,
  filterAccountTabsForDisclosure,
  isSecondaryAccountTab,
  type AccountTabId,
} from './account-tabs';
import { useT } from '@/lib/i18n/client';
import type { MessageKey } from '@/lib/i18n/translate';

type Tab = AccountTabId;

type GroupId = 'general' | 'assistant' | 'connections' | 'dev' | 'more';

interface TabDef {
  id: Tab;
  /** SEC-8: the tab name's key in the account catalog (rendered with t()). */
  label: MessageKey<'account'>;
  icon: React.ElementType;
}

interface GroupDef {
  id: GroupId;
  label: MessageKey<'account'>;
  icon: React.ElementType;
}

const GROUPS: readonly GroupDef[] = [
  { id: 'general',     label: 'groupGeneral',     icon: Settings2  },
  { id: 'assistant',   label: 'groupAssistant',   icon: Sparkles   },
  { id: 'connections', label: 'groupConnections', icon: Plug       },
  { id: 'dev',         label: 'groupDeveloper',   icon: Code2      },
  { id: 'more',        label: 'groupMore',        icon: LayoutGrid },
];

const TAB_GROUP: Record<Tab, GroupId> = {
  profile:      'general',
  appearance:   'general',
  usage:        'general',
  import:       'general',
  memory:       'assistant',
  prompts:      'assistant',
  routines:     'assistant',
  skills:       'assistant',
  integrations: 'connections',
  logins:       'connections',
  approvals:    'connections',
  phone:        'connections',
  coding:       'dev',
  developer:    'dev',
  kids:         'more',
  feedback:     'more',
};

const TABS: TabDef[] = [
  // General
  { id: 'profile',      label: 'tabProfile',      icon: User2             },
  { id: 'appearance',   label: 'tabAppearance',   icon: Palette           },
  // Personal token & usage reporting across chats, coding sessions, schedules, agents & background tasks (?tab=usage).
  { id: 'usage',        label: 'tabUsage',        icon: BarChart3         },
  // CHAT-5: moved out of the sidebar account menu into Settings → General → Import & data.
  { id: 'import',       label: 'tabImport',       icon: FileUp            },
  // Assistant
  { id: 'memory',       label: 'tabMemory',       icon: Brain             },
  // CHAT-9 (public 71d16a1) — saved prompts, inserted in any chat by typing "/" (deep link: ?tab=prompts).
  { id: 'prompts',      label: 'tabPrompts',      icon: SquareSlash       },
  // Phase 2C / G12 — user-facing recurring routines & clock-time schedules (deep link: ?tab=routines).
  { id: 'routines',     label: 'tabRoutines',     icon: CalendarClock     },
  // ENG-6 (public b9dda22) — SKILL.md skills Digby loads on demand in chats and coding sessions (deep link: ?tab=skills).
  { id: 'skills',       label: 'tabSkills',       icon: Puzzle            },
  // Connections
  { id: 'integrations', label: 'tabIntegrations', icon: Plug              },
  // AGT-4 (public 0954a18) — sign-ins the browser agent may reuse (deep link: ?tab=logins).
  { id: 'logins',       label: 'tabLogins',       icon: KeySquare         },
  // SUP-1 (public 05e880a) — when Digby asks first or hands an action to you; rules only tighten (deep link: ?tab=approvals).
  { id: 'approvals',    label: 'tabApprovals',    icon: ShieldCheck       },
  // SUP-7 (SUP-7) — verify your phone, your own Digby number (deep link: ?tab=phone).
  // Hidden for a child account and on an air-gapped Digby.
  { id: 'phone',        label: 'tabPhone',        icon: Phone             },
  // Developer
  { id: 'coding',       label: 'tabCoding',       icon: Code2             },
  { id: 'developer',    label: 'tabDeveloper',    icon: KeyRound          },
  // More
  { id: 'kids',         label: 'tabKids',         icon: Baby              },
  { id: 'feedback',     label: 'tabFeedback',     icon: MessageSquarePlus },
  // (The Feeds tab was retired with the topic-feeds subsystem, ticket 43c24152, 2026-10-20.)
  // (The Advanced tab was retired 2026-10-27 — ticket c99b404a.)
  // (Admin settings moved to the dedicated /admin console; ?tab=admin redirects there for admins.)
];

const TEXT_SIZE_OPTIONS: { value: ChatTextSize; label: MessageKey<'account'>; desc: MessageKey<'account'> }[] = [
  { value: 'small',  label: 'textSizeSmall',  desc: 'textSizeSmallDesc'  },
  { value: 'medium', label: 'textSizeMedium', desc: 'textSizeMediumDesc' },
  { value: 'large',  label: 'textSizeLarge',  desc: 'textSizeLargeDesc'  },
];

export default function AccountPage() {
  const router = useRouter();
  const routerRef = useRef(router);
  routerRef.current = router;
  const t = useT('account');
  const [user, setUser] = useState<{ email: string; role: string; isChild?: boolean } | null>(null);
  const [pendingAdminRedirect] = useState<{ redirect: boolean; section: string | null }>(() => {
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      if (params.get('tab') === 'admin') {
        return { redirect: true, section: params.get('section') };
      }
    }
    return { redirect: false, section: null };
  });
  const [activeTab, setActiveTab] = useState<Tab>(() => {
    // Support ?tab=<id> deep links (OAuth callbacks land on integrations; the
    // rest are linkable from chat / docs). Every tab id is accepted.
    if (typeof window !== 'undefined') {
      const tab = new URLSearchParams(window.location.search).get('tab');
      if (tab && TABS.some((item) => item.id === tab)) return tab as Tab;
      // SEC-8: the Language picker lives in Appearance (?tab=language links there).
      if (tab === 'language') return 'appearance';
      if (tab === 'data') return 'import';
      if (tab === 'schedules' || tab === 'jobs') return 'routines';
      if (tab === 'tokens' || tab === 'spend') return 'usage';
    }
    return 'profile';
  });
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState(false);
  // Progressive disclosure (Phase 2B / G11): collapse secondary/power-user tabs
  // behind "More settings" by default, auto-expanding on any secondary `?tab=...` deep link.
  const [showMoreSettings, setShowMoreSettings] = useState<boolean>(() => isSecondaryAccountTab(activeTab));
  // SUP-7 (SUP-7): an air-gapped Digby has no phone features — the Phone tab is hidden there.
  const [phoneHidden, setPhoneHidden] = useState(false);
  const authReqRef = useRef(0);
  const { prefs, update } = usePreferences();

  useEffect(() => {
    if (isSecondaryAccountTab(activeTab)) {
      setShowMoreSettings(true);
    }
  }, [activeTab]);

  const isAdmin = user?.role === 'ADMIN' || user?.email?.toLowerCase() === 'example-user@example.com';

  // Child accounts get a trimmed settings surface — no Kids management, no
  // integrations, no developer tokens.
  const accountTabs = user?.isChild
    ? TABS.filter((t) => !['kids', 'integrations', 'developer'].includes(t.id))
    : TABS;
  // SUP-7 (SUP-7): no Phone tab for a child account or on an air-gapped Digby.
  // Phase 2C / G12: Routines are adult-only (rejectChild on /jobs).
  const baseTabs = accountTabs.filter(
    (t) => (t.id !== 'phone' || (!phoneHidden && !user?.isChild)) && (t.id !== 'routines' || !user?.isChild) && (t.id !== 'usage' || !user?.isChild),
  );
  const secondaryTabCount = useMemo(() => countSecondaryAccountTabs(baseTabs), [baseTabs]);
  const visibleTabs = useMemo(
    () => filterAccountTabsForDisclosure(baseTabs, showMoreSettings, activeTab),
    [baseTabs, showMoreSettings, activeTab],
  );

  const navGroups: SettingsNavGroup<GroupId, Tab>[] = useMemo(() => {
    return GROUPS
      .map((group) => ({
        id: group.id,
        label: t(group.label),
        icon: group.icon,
        items: visibleTabs
          .filter((tab) => TAB_GROUP[tab.id] === group.id)
          .map((tab) => ({ id: tab.id, label: t(tab.label), icon: tab.icon })),
      }))
      .filter((group) => group.items.length > 0);
  }, [visibleTabs, t]);

  // SUP-7: hide Phone when telephony is off or air-gapped, and redirect stale ?tab=phone deep links.
  useEffect(() => {
    telephonyApi.me()
      .then((m) => setPhoneHidden(m.state === 'airgap' || m.state === 'off'))
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (phoneHidden && activeTab === 'phone') {
      setActiveTab('profile');
    }
  }, [phoneHidden, activeTab]);

  const activeGroup = findGroupForItem(navGroups, activeTab);
  const activeTabDef = baseTabs.find((tab) => tab.id === activeTab) ?? baseTabs[0];

  const selectTab = useCallback((next: Tab) => {
    setActiveTab(next);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', next);
      window.history.replaceState({}, '', `${url.pathname}${url.search}`);
    }
  }, []);

  const selectGroup = useCallback((groupId: GroupId) => {
    const group = navGroups.find((g) => g.id === groupId);
    if (!group || group.items.length === 0) return;
    if (group.items.some((item) => item.id === activeTab)) return;
    selectTab(group.items[0].id);
  }, [navGroups, activeTab, selectTab]);

  const mobileGroupTabs = useMemo(
    () => navGroups.map((g) => ({ id: g.id, label: g.label, icon: g.icon })),
    [navGroups],
  );

  const loadUser = useCallback(() => {
    const reqId = ++authReqRef.current;
    setLoading(true);
    authApi.getCurrentUser()
      .then((u) => {
        if (reqId !== authReqRef.current) return;
        // Digby Kids: child accounts have no settings — bounce them back to chat.
        if ((u as any)?.isChild) { routerRef.current.replace('/'); return; }
        const admin = u?.role === 'ADMIN' || u?.email?.toLowerCase() === 'example-user@example.com';
        // Legacy ?tab=admin deep links now live in the dedicated /admin console.
        if (pendingAdminRedirect.redirect && admin) {
          const qs = pendingAdminRedirect.section
            ? `?tab=${encodeURIComponent(pendingAdminRedirect.section)}`
            : '';
          routerRef.current.replace(`/admin${qs}`);
          return;
        }
        setAuthError(false);
        setUser(u);
        setLoading(false);
      })
      .catch((err) => {
        if (reqId !== authReqRef.current) return;
        // 05303f58: bounce only on a definitive 401 (refresh already failed) —
        // a network blip/5xx keeps the token and surfaces a retryable error panel.
        if (isDefinitiveAuthFailure(err)) {
          routerRef.current.push('/login');
        } else {
          console.warn('getCurrentUser failed (non-auth) — staying put', err);
          setAuthError(true);
          setLoading(false);
        }
      });
  }, [pendingAdminRedirect]);

  useEffect(() => {
    loadUser();
    return () => { authReqRef.current += 1; };
  }, [loadUser]);

  if (authError) {
    return <AuthLoadError onRetry={loadUser} retrying={loading} />;
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Spinner className="size-6 text-brand-accent" />
      </div>
    );
  }

  return (
    // fixed inset-0 + app-viewport vars — the chat-shell idiom (ticket b0edd255):
    // pins the shell to the VISIBLE viewport and ignores top-of-body banners.
    <div className="fixed inset-0 flex flex-col bg-background overflow-hidden" style={{ height: 'var(--app-height, 100dvh)', top: 'var(--app-top, 0px)' }}>
      {/* Header — fixed at top, never scrolls */}
      <div className="shrink-0 border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60 z-10" style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}>
        <div className="max-w-6xl mx-auto px-4 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <PageBackButton onClick={() => router.push('/')} label={t('backToChats')} />
            <h1 className="text-base font-semibold truncate">{t('title')}</h1>
          </div>
          {isAdmin && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => router.push('/admin')}
              title={t('openAdminConsoleTitle')}
              className="h-8 gap-1.5 text-xs shrink-0"
              data-testid="settings-open-admin"
            >
              <Shield className="size-3.5 text-brand-accent" aria-hidden />
              {t('openAdminConsole')}
            </Button>
          )}
        </div>

        {/* Mobile 2-tier navigation: compact everyday groups + progressive "More settings" toggle */}
        <div className="md:hidden">
          <div className="px-4 flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <ScrollableTabBar
                ariaLabel={t('sectionsAria')}
                value={activeGroup?.id ?? 'general'}
                onChange={selectGroup}
                tabs={mobileGroupTabs}
              />
            </div>
            {secondaryTabCount > 0 && (
              <button
                type="button"
                onClick={() => setShowMoreSettings((prev) => !prev)}
                aria-expanded={showMoreSettings}
                data-testid="account-more-settings-toggle-mobile"
                className="shrink-0 inline-flex items-center gap-1 rounded-full border border-line bg-background px-2.5 py-1.5 text-xs font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink min-h-8 [@media(pointer:coarse)]:min-h-10"
              >
                {showMoreSettings ? (
                  <>
                    <span>{t('fewerSettings')}</span>
                    <ChevronUp className="size-3.5 shrink-0" aria-hidden />
                  </>
                ) : (
                  <>
                    <span>{t('moreSettings')}</span>
                    <ChevronDown className="size-3.5 shrink-0" aria-hidden />
                  </>
                )}
              </button>
            )}
          </div>
          {activeGroup && (
            <SettingsMobileSubNav
              ariaLabel={t('subSectionsAria')}
              items={activeGroup.items}
              activeId={activeTab}
              onSelect={selectTab}
            />
          )}
        </div>
      </div>

      {/* Body — desktop grouped sidebar + scrollable content area */}
      <div className="flex-1 min-h-0 flex max-w-6xl w-full mx-auto overflow-hidden">
        <SettingsSidebarNav
          ariaLabel={t('sidebarAria')}
          groups={navGroups}
          activeId={activeTab}
          onSelect={selectTab}
          footer={
            secondaryTabCount > 0 ? (
              <div className="space-y-1.5">
                <button
                  type="button"
                  onClick={() => setShowMoreSettings((prev) => !prev)}
                  aria-expanded={showMoreSettings}
                  data-testid="account-more-settings-toggle"
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-ring/70"
                >
                  <span className="truncate">
                    {showMoreSettings
                      ? t('fewerSettings')
                      : t('moreSettingsCount', { count: secondaryTabCount })}
                  </span>
                  {showMoreSettings
                    ? <ChevronUp className="size-4 shrink-0 text-ink-3" aria-hidden />
                    : <ChevronDown className="size-4 shrink-0 text-ink-3" aria-hidden />}
                </button>
                {!showMoreSettings && (
                  <p className="px-2.5 text-[11px] leading-snug text-ink-3">
                    {t('moreSettingsHint')}
                  </p>
                )}
              </div>
            ) : undefined
          }
        />

        <div id="main" tabIndex={-1} className="flex-1 min-w-0 overflow-y-auto overscroll-y-contain outline-none">
          <div className="max-w-4xl mx-auto w-full px-4 sm:px-6 lg:px-8 py-6 sm:py-8 pb-[calc(2rem+env(safe-area-inset-bottom,0px))]">
            {activeTabDef && (
              <div className="mb-6 hidden md:flex items-center gap-2 border-b border-line/70 pb-3">
                <activeTabDef.icon className="size-4 text-brand-accent shrink-0" aria-hidden />
                <h2 className="text-base font-semibold">{t(activeTabDef.label)}</h2>
              </div>
            )}

            {activeTab === 'profile'      && <ProfileTab isChild={!!user?.isChild} email={user?.email} />}
            {activeTab === 'usage'        && <UsageTab />}
            {activeTab === 'import'       && <ImportChatsSection />}
            {activeTab === 'memory'       && <MemoryTab />}
            {activeTab === 'skills'       && <SkillsTab />}
            {activeTab === 'approvals'    && <ApprovalsTab />}
            {/* SUP-7 (SUP-7) — your own Digby number. */}
            {activeTab === 'phone'        && !phoneHidden && <PhoneTab />}
            {activeTab === 'logins'       && <SavedLoginsTab />}
            {activeTab === 'prompts'      && <PromptsTab />}
            {activeTab === 'routines'     && <RoutinesSection />}
            {activeTab === 'coding'       && <CodingTab isAdmin={isAdmin} />}
            {activeTab === 'developer'    && <AgentTokensTab />}
            {activeTab === 'feedback'     && <FeedbackTab />}
            {activeTab === 'integrations' && <IntegrationsTab />}
            {activeTab === 'kids'         && <KidsTab />}
            {activeTab === 'appearance' && (() => {
              const sizes = TEXT_SIZE_MAP[prefs.chatTextSize];
              return (
              <div className="space-y-8 max-w-2xl">
                {/* Language (SEC-8) — saved per user; also the chat agent's reply language. */}
                <LanguageSection />
                {/* Follow-up suggestion chips (ticket 110e5fee) — the account-level
                    default; each chat can override in its own Settings. */}
                <FollowUpSuggestionsSection />

                {/* Large tap targets (ticket dc5961ff) — the account-level
                    accessibility mode; expands control hit areas to ≥ 44px. */}
                <A11yTargetsSection />

                {/* Home screen panel visibility (Waiting on you / Task board & Live panels). */}
                <HomePanelsSection />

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
                    <p className={cn(sizes.h2, 'font-semibold text-foreground')}>{t('previewHeading')}</p>
                    <p className={cn(sizes.p, 'text-foreground/90')}>
                      {t.rich('previewParagraph', { bold: <strong className="font-semibold">{t('previewBold')}</strong> })}
                    </p>
                    <ul className="pl-6 list-disc space-y-1 marker:text-muted-foreground">
                      <li className={cn(sizes.li, 'text-foreground/90')}>{t('previewBullet')}</li>
                      <li className={cn(sizes.li, 'text-foreground/90')}>{t('previewBullet2')}</li>
                    </ul>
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

                {/* The Mac desktop-app download moved to Integrations → "Your Mac"
                    (owner audit 2026-09-21). */}
              </div>
              );
            })()}
          </div>
        </div>
      </div>
    </div>
  );
}
