'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { authApi } from '@/lib/auth';
import { isDefinitiveAuthFailure } from '@/lib/api-client';
import { Spinner } from '@/components/ui/spinner';
import { AuthLoadError } from '@/components/ui/custom/auth-load-error';
import { cn } from '@/lib/utils';
import { Inbox, Gauge, MessageSquare, ScrollText, CalendarClock, Bot, Shield } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { PageBackButton } from '@/components/ui/page-back-button';
import { ScrollableTabBar } from '@/components/ui/scrollable-tab-bar';
import { InboxTab } from './InboxTab';
import { DashboardTab } from './DashboardTab';
import { SupervisorChatTab } from './SupervisorChatTab';
import { LogsTab } from './LogsTab';
import { SchedulesTab } from './SchedulesTab';
import { FrameworkTab } from './FrameworkTab';

type Tab = 'inbox' | 'dashboard' | 'framework' | 'supervisor' | 'logs' | 'schedules';

interface TabDef {
  id: Tab;
  label: string;
  icon: React.ElementType;
}

const TABS: TabDef[] = [
  // Inbox FIRST — it is the owner-attention surface (ticket 7705fec2).
  { id: 'inbox',      label: 'Inbox',           icon: Inbox         },
  { id: 'dashboard',  label: 'Dashboard',       icon: Gauge         },
  // Framework surface (ticket 9471d338): the platform's own project, de-fanged
  // from the sidebar into a hardened, scaffolded tab of its own.
  { id: 'framework',  label: 'Framework',       icon: Bot           },
  { id: 'supervisor', label: 'Supervisor Chat', icon: MessageSquare },
  { id: 'logs',       label: 'Logs',            icon: ScrollText    },
  { id: 'schedules',  label: 'Schedules',       icon: CalendarClock },
];

export default function ManagementPage() {
  const router = useRouter();
  const routerRef = useRef(router);
  routerRef.current = router;
  const [authed, setAuthed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState(false);
  const authReqRef = useRef(0);
  // TICKET d3d2ac90 (owner directive 2026-11-09: "only ADMINS should ever have
  // access to the Framework tab and acess to see anything related to the acutal
  // framework"). `isAdmin` is null until the server says who we are — NOTHING
  // framework-shaped may render or fetch while it is null, so a slow or failed
  // /auth/me can never flash the platform's repo/branch/agenda.
  const [isAdmin, setIsAdmin] = useState<boolean | null>(null);
  // A `?tab=framework` or `?tab=supervisor` deep link is PARKED here, never
  // honoured directly: it is applied only after the role comes back ADMIN.
  // Both Framework (ticket d3d2ac90) and Fleet Supervisor (ticket ddbf9bb7)
  // are admin/owner-only surfaces, so a regular user lands on the Dashboard
  // and never mounts FrameworkTab or SupervisorChatTab.
  const [pendingFrameworkTab] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    const params = new URLSearchParams(window.location.search);
    const tab = params.get('tab');
    return tab === 'framework';
  });
  const [pendingSupervisorTab] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    const params = new URLSearchParams(window.location.search);
    const tab = params.get('tab');
    return tab === 'supervisor';
  });
  // Dashboard Fleet-summary click-through: the wake note's message id the
  // Supervisor Chat tab should expand + scroll to (Issue 7).
  const [focusMessageId, setFocusMessageId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<Tab>(() => {
    // Support ?tab=inbox / ?tab=supervisor / ?tab=logs / ?tab=schedules deep
    // links (same pattern as Account — validated against the Tab union, any
    // unknown value falls back to the dashboard).
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const tab = params.get('tab');
      if (tab === 'inbox' || tab === 'supervisor' || tab === 'logs' || tab === 'schedules' || tab === 'framework') {
        // Admin-only deep links ('framework' and 'supervisor') are parked until
        // /auth/me confirms admin role; start on the Dashboard.
        return tab === 'framework' || tab === 'supervisor' ? 'dashboard' : tab;
      }
    }
    return 'dashboard';
  });

  const loadAuth = useCallback(() => {
    const reqId = ++authReqRef.current;
    setLoading(true);
    authApi.getCurrentUser()
      .then((u) => {
        if (reqId !== authReqRef.current) return;
        // Digby Kids: fleet management is adult-only (the backend rejects child
        // accounts with 403) — bounce them back to chat like Account does.
        if ((u as any)?.isChild) { routerRef.current.replace('/'); return; }
        // TICKET d3d2ac90: server-confirmed ADMIN only. The backend enforces the
        // same boundary on every framework surface — this decides what the nav
        // offers, never whether the data is protected.
        //
        // The predicate MIRRORS the server's (view/view-mode.ts isAdminViewer):
        // ADMIN role, OR the owner e-mail on production. Every other frontend
        // admin gate in this codebase carries that second leg
        // (admin/page.tsx isAdminUser, account/page.tsx), and the backend's
        // last-admin guard (account-security.service) exists precisely because
        // the owner row may not carry role='ADMIN'. Omitting it here would hide
        // the tab from the one person entitled to it while the server would have
        // served them — the review's finding 1.
        const admin = u?.role === 'ADMIN' || (u?.email ?? '').toLowerCase() === 'example-user@example.com';
        setIsAdmin(admin);
        if (admin && pendingFrameworkTab) setActiveTab('framework');
        else if (admin && pendingSupervisorTab) setActiveTab('supervisor');
        setAuthError(false);
        setAuthed(true);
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
  }, [pendingFrameworkTab, pendingSupervisorTab]);

  useEffect(() => {
    loadAuth();
    return () => { authReqRef.current += 1; };
  }, [loadAuth]);

  if (authError) {
    return <AuthLoadError onRetry={loadAuth} retrying={loading} />;
  }

  if (loading || !authed) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Spinner className="size-6 text-brand-accent" />
      </div>
    );
  }

  return (
    // fixed inset-0 + app-viewport vars (the chat-shell idiom, ticket b0edd255):
    // an in-flow h-dvh root gets pushed down by any top-of-body banner (e.g. a
    // persisting GPT anchor ad) and, with body scroll disabled app-wide, its
    // bottom banner-height strip is clipped unreachable — "management tab
    // doesnt display full height". Fixed positioning anchors to the viewport
    // and ignores in-flow insertions; --app-height/--app-top (set by
    // AppViewportVars for every /crossmodel route) pin it to the VISIBLE area.
    <div className="fixed inset-0 flex flex-col bg-background overflow-hidden" style={{ height: 'var(--app-height, 100dvh)', top: 'var(--app-top, 0px)' }}>
      {/* Header — fixed at top, never scrolls */}
      <div className="shrink-0 border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/60 z-10" style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}>
        <div className="max-w-7xl mx-auto px-4 py-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <PageBackButton onClick={() => router.push('/')} label="Back to chats" />
            <h1 className="text-base font-semibold">Management</h1>
          </div>
          {isAdmin === true ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => router.push(`/admin?tab=${activeTab}`)}
              className="h-8 gap-1.5 text-xs shrink-0"
              data-testid="management-open-admin"
            >
              <Shield className="size-3.5 text-brand-accent" aria-hidden />
              Admin console
            </Button>
          ) : isAdmin === false ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => router.push('/')}
              className="h-8 gap-1.5 text-xs shrink-0"
              data-testid="management-ask-projects"
            >
              <MessageSquare className="size-3.5 text-muted-foreground" aria-hidden />
              Ask about my projects
            </Button>
          ) : null}
        </div>

        <div className="max-w-7xl mx-auto px-4">
          <ScrollableTabBar
            ariaLabel="Management sections"
            value={activeTab}
            // TICKET d3d2ac90 + ddbf9bb7: even a programmatic switch to
            // 'framework' or 'supervisor' is refused for a non-admin — both
            // surfaces are admin/owner-only, and the backend refuses them too.
            onChange={(next) => {
              if ((next === 'framework' || next === 'supervisor') && isAdmin !== true) return;
              setActiveTab(next);
            }}
            // TICKET d3d2ac90 + ddbf9bb7: Framework and Fleet Supervisor Chat
            // are offered to server-confirmed ADMINs only.
            tabs={isAdmin === true ? TABS : TABS.filter((t) => t.id !== 'framework' && t.id !== 'supervisor')}
          />
        </div>
      </div>

      {/* Content — the ordinary tabs stack and PAGE-scroll here. The supervisor
          tab is HEIGHT-CONSTRAINED instead (overflow-hidden + h-full): its thread
          div then owns the scroll (internal overflow engages), which is what makes
          auto-scroll-to-newest and the pinned-scroll discipline work at all — a
          page-scrolled thread left the window at the top on load and pushed the
          composer below the fold (owner report: "doesn't automatically scroll to
          most recent message"). */}
      <div id="main" tabIndex={-1} className={cn(
        'flex-1 overscroll-y-contain outline-none',
        activeTab === 'supervisor' ? 'overflow-hidden' : 'overflow-y-auto',
      )}>
        <div className={cn(
          // Data-dense fleet overview — use the width (ticket f9ab1be1: the old
          // max-w-3xl rendered as a thin column with huge gutters on desktop).
          'mx-auto w-full max-w-7xl px-4 flex flex-col',
          // The supervisor tab locks to the viewport height so the thread owns the scroll.
          activeTab === 'supervisor' ? 'h-full py-4' : 'min-h-full py-6',
        )}>
          {activeTab === 'inbox'      && <InboxTab />}
          {activeTab === 'dashboard'  && <DashboardTab
            isAdmin={isAdmin === true}
            onGoSupervisor={() => { if (isAdmin === true) setActiveTab('supervisor'); }}
            onOpenWake={(mid) => { if (isAdmin === true) { setFocusMessageId(mid); setActiveTab('supervisor'); } }} />}
          {activeTab === 'supervisor' && isAdmin === true && <SupervisorChatTab onGoLogs={() => setActiveTab('logs')} focusMessageId={focusMessageId ?? undefined} />}
          {activeTab === 'logs'       && <LogsTab />}
          {activeTab === 'schedules'  && <SchedulesTab />}
          {activeTab === 'framework'  && isAdmin === true && <FrameworkTab />}
        </div>
      </div>
    </div>
  );
}
