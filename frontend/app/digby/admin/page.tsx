'use client';

/**
 * Dedicated Admin Console (/admin) — consolidates:
 *  - Management (Inbox, Dashboard, Framework, Supervisor Chat, Schedules, Logs)
 *  - Admin Operations & Settings (Overview, API Costs, Users & Traffic, Jobs,
 *    Users, Workspaces, Held Feedback, Licence, Models & Endpoints, Instances,
 *    Cloud Link, Work Sources, Setup, Branding Packs, White-label, System Settings)
 *
 * Uses the same grouped left-sidebar (desktop) + 2-tier category/sub-pill bar
 * (mobile) shell as personal Settings (/account), with viewport-pinned height
 * (ticket b0edd255) and full-height scroll ownership for Supervisor Chat.
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { authApi } from '@/lib/auth';
import { confirmationsApi } from '@/lib/api/digby';
import { isDefinitiveAuthFailure } from '@/lib/api-client';
import { AuthLoadError } from '@/components/ui/custom/auth-load-error';
import { Spinner } from '@/components/ui/spinner';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { PageBackButton } from '@/components/ui/page-back-button';
import { ScrollableTabBar } from '@/components/ui/scrollable-tab-bar';
import {
  SettingsMobileSubNav,
  SettingsSidebarNav,
  findGroupForItem,
  groupBadgeTotal,
  type SettingsNavGroup,
} from '@/components/ui/settings-nav';
import { cn } from '@/lib/utils';
import { AdminTab, type AdminSection } from '../account/AdminTab';
import { InboxTab } from '../management/InboxTab';
import { DashboardTab } from '../management/DashboardTab';
import { FrameworkTab } from '../management/FrameworkTab';
import { SupervisorChatTab } from '../management/SupervisorChatTab';
import { SchedulesTab } from '../management/SchedulesTab';
import { LogsTab } from '../management/LogsTab';
import {
  Shield,
  Settings,
  Gauge,
  Inbox,
  Bot,
  MessageSquare,
  CalendarClock,
  ScrollText,
  BarChart2,
  DollarSign,
  Globe,
  Activity,
  Users,
  Layers,
  ShieldCheck,
  Cable,
  Server,
  Cloud,
  FolderSync,
  Phone,
  Wrench,
  Palette,
  Building2,
  Sliders,
  ChevronDown,
  ChevronUp,
  Sparkles,
} from 'lucide-react';
import {
  countSecondaryAdminTabs,
  filterAdminGroupsForDisclosure,
  isSecondaryAdminTab,
} from './admin-tabs';

/** ADMIN role, or the owner e-mail (production convenience; a self-host admin has the role). Used by BOTH gates below. */
const isAdminUser = (u: { role?: string; email?: string | null } | null | undefined): boolean =>
  u?.role === 'ADMIN' || (u?.email ?? '').toLowerCase() === 'example-user@example.com';

type ManagementSection = 'inbox' | 'dashboard' | 'framework' | 'supervisor' | 'schedules' | 'logs';
export type AdminConsoleTab = ManagementSection | AdminSection;
type AdminGroupId = 'management' | 'analytics' | 'people' | 'infra' | 'system';

const MANAGEMENT_SECTIONS = new Set<string>([
  'inbox',
  'dashboard',
  'framework',
  'supervisor',
  'schedules',
  'logs',
]);

const ALL_ADMIN_CONSOLE_TABS: readonly AdminConsoleTab[] = [
  // Management
  'inbox',
  'dashboard',
  'framework',
  'supervisor',
  'schedules',
  'logs',
  // Overview & Analytics
  'overview',
  'costs',
  'traffic',
  'jobs',
  // Users & Orgs
  'users',
  'workspaces',
  'feedback',
  'licence',
  // SUP-7 (SUP-7): Admin → Phone — the provider, numbers, caps
  // and the metadata-only log (reviewer defect 1: without this whitelist entry the
  // section is unreachable — the /admin console controls AdminTab via controlledSection).
  'phone',
  // Models & Infrastructure
  'endpoints',
  'instances',
  'cloud',
  'work-sources',
  // System & Branding
  'setup',
  'branding',
  'org-branding',
  'settings',
];

function isValidConsoleTab(value: string | null): value is AdminConsoleTab {
  return value !== null && (ALL_ADMIN_CONSOLE_TABS as readonly string[]).includes(value);
}

function isManagementSection(tab: AdminConsoleTab): tab is ManagementSection {
  return MANAGEMENT_SECTIONS.has(tab);
}

type EndpointsSubTab = 'endpoints' | 'roles' | 'plans' | 'decision';

const ENDPOINTS_SUBTAB_ALIASES: Readonly<Record<string, EndpointsSubTab>> = {
  roles: 'roles',
  'model-roles': 'roles',
  plans: 'plans',
  'serving-plans': 'plans',
  decision: 'decision',
  'decision-gate': 'decision',
};

function resolveInitialAdminRoute(): { tab: AdminConsoleTab; endpointsSubTab: EndpointsSubTab } {
  if (typeof window !== 'undefined') {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get('tab') ?? params.get('section');
    const sub = params.get('sub');
    if (raw && raw in ENDPOINTS_SUBTAB_ALIASES) {
      return { tab: 'endpoints', endpointsSubTab: ENDPOINTS_SUBTAB_ALIASES[raw] };
    }
    if (isValidConsoleTab(raw)) {
      const subResolved = sub && (sub === 'endpoints' || sub in ENDPOINTS_SUBTAB_ALIASES)
        ? (sub === 'endpoints' ? 'endpoints' : ENDPOINTS_SUBTAB_ALIASES[sub])
        : 'endpoints';
      return { tab: raw, endpointsSubTab: subResolved };
    }
  }
  return { tab: 'overview', endpointsSubTab: 'endpoints' };
}

export default function AdminPage() {
  const router = useRouter();
  const routerRef = useRef(router);
  routerRef.current = router;
  const [user, setUser] = useState<{ email: string; role?: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState(false);
  const authReqRef = useRef(0);

  const [pendingDecisions, setPendingDecisions] = useState(0);
  const [jobErrorSpike, setJobErrorSpike] = useState(false);
  const [focusMessageId, setFocusMessageId] = useState<string | null>(null);

  const initialRoute = useMemo(() => resolveInitialAdminRoute(), []);
  const [activeTab, setActiveTab] = useState<AdminConsoleTab>(initialRoute.tab);
  const [initialEndpointsSubTab, setInitialEndpointsSubTab] = useState<EndpointsSubTab>(initialRoute.endpointsSubTab);
  const [showMoreAdmin, setShowMoreAdmin] = useState<boolean>(() => isSecondaryAdminTab(activeTab));

  useEffect(() => {
    if (isSecondaryAdminTab(activeTab)) {
      setShowMoreAdmin(true);
    }
  }, [activeTab]);

  const selectTab = useCallback((next: AdminConsoleTab) => {
    setActiveTab(next);
    if (next !== 'endpoints') setInitialEndpointsSubTab('endpoints');
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', next);
      url.searchParams.delete('section');
      if (next !== 'endpoints') url.searchParams.delete('sub');
      window.history.replaceState({}, '', `${url.pathname}${url.search}`);
    }
  }, []);

  const allNavGroups: SettingsNavGroup<AdminGroupId, AdminConsoleTab>[] = useMemo(() => [
    {
      id: 'management',
      label: 'Management',
      icon: Gauge,
      items: [
        { id: 'inbox',      label: 'Inbox',           icon: Inbox,         badge: pendingDecisions > 0 ? pendingDecisions : undefined },
        { id: 'dashboard',  label: 'Dashboard',       icon: Gauge         },
        { id: 'framework',  label: 'Framework',       icon: Bot           },
        { id: 'supervisor', label: 'Supervisor Chat', icon: MessageSquare },
        { id: 'schedules',  label: 'Schedules',       icon: CalendarClock },
        { id: 'logs',       label: 'Logs',            icon: ScrollText    },
      ],
    },
    {
      id: 'analytics',
      label: 'Overview & Analytics',
      icon: BarChart2,
      items: [
        { id: 'overview', label: 'Overview',        icon: BarChart2  },
        { id: 'costs',    label: 'API Costs',       icon: DollarSign },
        { id: 'traffic',  label: 'Users & traffic', icon: Globe      },
        { id: 'jobs',     label: 'Jobs & health',   icon: Activity, badge: jobErrorSpike ? 1 : undefined },
      ],
    },
    {
      id: 'people',
      label: 'Users & Orgs',
      icon: Users,
      items: [
        { id: 'users',      label: 'Users',        icon: Users       },
        { id: 'workspaces', label: 'Workspaces',   icon: Layers      },
        { id: 'feedback',   label: 'Held tickets', icon: Inbox       },
        { id: 'licence',    label: 'Licence',      icon: ShieldCheck },
        { id: 'phone',      label: 'Phone',        icon: Phone       },
      ],
    },
    {
      id: 'infra',
      label: 'Models & Infra',
      icon: Server,
      items: [
        { id: 'endpoints',    label: 'Models & endpoints', icon: Cable      },
        { id: 'instances',    label: 'Instances',          icon: Server     },
        { id: 'cloud',        label: 'Cloud link',         icon: Cloud      },
        { id: 'work-sources', label: 'Work sources',       icon: FolderSync },
      ],
    },
    {
      id: 'system',
      label: 'System & Branding',
      icon: Settings,
      items: [
        { id: 'setup',        label: 'Setup',           icon: Wrench    },
        { id: 'branding',     label: 'Branding packs',  icon: Palette   },
        { id: 'org-branding', label: 'White-label',     icon: Building2 },
        { id: 'settings',     label: 'System settings', icon: Sliders   },
      ],
    },
  ], [pendingDecisions, jobErrorSpike]);

  const secondaryTabCount = useMemo(() => countSecondaryAdminTabs(allNavGroups), [allNavGroups]);
  const navGroups = useMemo(
    () => filterAdminGroupsForDisclosure(allNavGroups, showMoreAdmin, activeTab),
    [allNavGroups, showMoreAdmin, activeTab],
  );

  const activeGroup = findGroupForItem(navGroups, activeTab);
  const activeItem = activeGroup?.items.find((item) => item.id === activeTab);

  const mobileGroupTabs = useMemo(
    () => navGroups.map((g) => ({
      id: g.id,
      label: g.label,
      icon: g.icon,
      badge: groupBadgeTotal(g),
    })),
    [navGroups],
  );

  const selectGroup = useCallback((groupId: AdminGroupId) => {
    const group = navGroups.find((g) => g.id === groupId);
    if (!group || group.items.length === 0) return;
    if (group.items.some((item) => item.id === activeTab)) return;
    selectTab(group.items[0].id);
  }, [navGroups, activeTab, selectTab]);

  const loadPendingCount = useCallback(() => {
    confirmationsApi.getPending()
      .then((list) => setPendingDecisions(Array.isArray(list) ? list.length : 0))
      .catch(() => { /* best-effort badge */ });
  }, []);

  const loadAuth = useCallback(() => {
    const reqId = ++authReqRef.current;
    setLoading(true);
    authApi.getCurrentUser()
      .then((u) => {
        if (reqId !== authReqRef.current) return;
        setAuthError(false);
        setUser(u);
        if (!isAdminUser(u)) {
          routerRef.current.replace('/');
          return;
        }
        setLoading(false);
        loadPendingCount();
      })
      .catch((err) => {
        if (reqId !== authReqRef.current) return;
        if (isDefinitiveAuthFailure(err)) {
          routerRef.current.replace('/login');
        } else {
          console.warn('getCurrentUser failed (non-auth) — staying put', err);
          setAuthError(true);
          setLoading(false);
        }
      });
  }, [loadPendingCount]);

  useEffect(() => {
    loadAuth();
    return () => { authReqRef.current += 1; };
  }, [loadAuth]);

  // Keep the Inbox pending-decisions badge fresh as the admin switches tabs.
  useEffect(() => {
    if (user && isAdminUser(user)) loadPendingCount();
  }, [activeTab, user, loadPendingCount]);

  if (authError) {
    return <AuthLoadError onRetry={loadAuth} retrying={loading} />;
  }

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Spinner className="size-6 text-brand-accent" />
      </div>
    );
  }

  if (!user || !isAdminUser(user)) return null;

  const isSupervisor = activeTab === 'supervisor';
  const isMgmt = isManagementSection(activeTab);

  return (
    <div
      className="fixed inset-0 flex flex-col bg-background overflow-hidden"
      style={{ height: 'var(--app-height, 100dvh)', top: 'var(--app-top, 0px)' }}
    >
      {/* Header — fixed at top, never scrolls */}
      <div
        className="shrink-0 border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60 z-10"
        style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}
      >
        <div className="max-w-7xl mx-auto px-4 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <PageBackButton onClick={() => router.push('/')} label="Back to chats" />
            <Shield className="size-4 text-brand-accent shrink-0" aria-hidden />
            <h1 className="text-base font-semibold truncate">Admin</h1>
            <Badge className="hidden sm:inline-flex text-[10px] bg-warn/10 text-warn-ink border-warn/40 dark:bg-warn/15 truncate max-w-[200px]">
              {user.email}
            </Badge>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => router.push('/setup')}
              title="Open interactive Setup Wizard"
              className="h-8 gap-1.5 text-xs"
              data-testid="admin-open-setup-wizard"
            >
              <Sparkles className="size-3.5 text-brand-accent" aria-hidden />
              <span className="hidden sm:inline">Setup Wizard</span>
              <span className="sm:hidden">Setup</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => router.push('/account')}
              title="Open personal Settings"
              className="h-8 gap-1.5 text-xs"
              data-testid="admin-open-settings"
            >
              <Settings className="size-3.5" aria-hidden />
              Settings
            </Button>
          </div>
        </div>

        {/* Mobile 2-tier navigation: 5 compact top-level groups + progressive "More" toggle */}
        <div className="md:hidden">
          <div className="px-4 flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <ScrollableTabBar
                ariaLabel="Admin categories"
                value={activeGroup?.id ?? 'analytics'}
                onChange={selectGroup}
                tabs={mobileGroupTabs}
              />
            </div>
            {secondaryTabCount > 0 && (
              <button
                type="button"
                onClick={() => setShowMoreAdmin((prev) => !prev)}
                aria-expanded={showMoreAdmin}
                data-testid="admin-more-tools-toggle-mobile"
                className="shrink-0 inline-flex items-center gap-1 rounded-full border border-line bg-background px-2.5 py-1.5 text-xs font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink min-h-8 [@media(pointer:coarse)]:min-h-10"
              >
                {showMoreAdmin ? (
                  <>
                    <span>Fewer</span>
                    <ChevronUp className="size-3.5 shrink-0" aria-hidden />
                  </>
                ) : (
                  <>
                    <span>More</span>
                    <ChevronDown className="size-3.5 shrink-0" aria-hidden />
                  </>
                )}
              </button>
            )}
          </div>
          {activeGroup && (
            <SettingsMobileSubNav
              ariaLabel="Admin sections"
              items={activeGroup.items}
              activeId={activeTab}
              onSelect={selectTab}
            />
          )}
        </div>
      </div>

      {/* Body — desktop grouped sidebar + main content */}
      <div className="flex-1 min-h-0 flex max-w-7xl w-full mx-auto overflow-hidden">
        <SettingsSidebarNav
          ariaLabel="Admin navigation"
          groups={navGroups}
          activeId={activeTab}
          onSelect={selectTab}
          footer={
            secondaryTabCount > 0 ? (
              <div className="space-y-1.5">
                <button
                  type="button"
                  onClick={() => setShowMoreAdmin((prev) => !prev)}
                  aria-expanded={showMoreAdmin}
                  data-testid="admin-more-tools-toggle"
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-[13px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-ring/70"
                >
                  <span className="truncate">
                    {showMoreAdmin
                      ? 'Fewer admin tools'
                      : `More admin tools (${secondaryTabCount})`}
                  </span>
                  {showMoreAdmin
                    ? <ChevronUp className="size-4 shrink-0 text-ink-3" aria-hidden />
                    : <ChevronDown className="size-4 shrink-0 text-ink-3" aria-hidden />}
                </button>
                {!showMoreAdmin && (
                  <p className="px-2.5 text-[11px] leading-snug text-ink-3">
                    Enterprise, branding, telephony, cloud pairing, and fleet tools.
                  </p>
                )}
              </div>
            ) : undefined
          }
        />

        <div
          id="main"
          tabIndex={-1}
          className={cn(
            'flex-1 min-w-0 overscroll-y-contain outline-none',
            isSupervisor ? 'overflow-hidden' : 'overflow-y-auto',
          )}
        >
          <div
            className={cn(
              'mx-auto w-full px-4 sm:px-6 lg:px-8 flex flex-col',
              isMgmt ? 'max-w-6xl' : 'max-w-5xl',
              isSupervisor
                ? 'h-full py-4'
                : 'min-h-full py-6 pb-[calc(2rem+env(safe-area-inset-bottom,0px))]',
            )}
          >
            {!isSupervisor && activeItem && (
              <div className="mb-5 hidden md:flex items-center gap-2 border-b border-line/70 pb-3">
                <activeItem.icon className="size-4 text-brand-accent shrink-0" aria-hidden />
                <h2 className="text-base font-semibold">{activeItem.label}</h2>
              </div>
            )}

            {activeTab === 'inbox' && <InboxTab />}
            {activeTab === 'dashboard' && (
              <DashboardTab
                onGoSupervisor={() => selectTab('supervisor')}
                onOpenWake={(mid) => { setFocusMessageId(mid); selectTab('supervisor'); }}
              />
            )}
            {activeTab === 'framework' && <FrameworkTab />}
            {activeTab === 'supervisor' && (
              <SupervisorChatTab
                onGoLogs={() => selectTab('logs')}
                focusMessageId={focusMessageId ?? undefined}
              />
            )}
            {activeTab === 'schedules' && <SchedulesTab />}
            {activeTab === 'logs' && <LogsTab />}
            {!isMgmt && (
              <AdminTab
                controlledSection={activeTab}
                onSectionChange={selectTab}
                initialEndpointsTab={initialEndpointsSubTab}
                hideChrome
                onJobErrorSpikeChange={setJobErrorSpike}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
