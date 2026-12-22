'use client';

import { useState, useEffect, useCallback } from 'react';
import {
  adminApi,
  type DeepResearchUsageEntry,
  type AdminUser,
  type AdminStats,
  type ApiCostData,
  type JobHealthData,
} from '@/lib/api/digby';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { relativeTime, absoluteDate } from '@/lib/relative-time';
import { ScrollableTabBar } from '@/components/ui/scrollable-tab-bar';
import { useT } from '@/lib/i18n/client';
import { LoadErrorState } from '@/components/ui/load-error-state';
import JobsSection from './JobsSection';
import { ModelEndpointsSection } from './ModelEndpointsSection';
import { ModelRolesSection } from './ModelRolesSection';
import { ServingPlansPanel } from './ServingPlansPanel';
import { CloudLinkSection } from './CloudLinkSection';
// Supervisor OFF switch (owner 2026-09-26): the Settings section's "Supervisors" panel.
import { SupervisorsSection } from './SupervisorsSection';
import { CodingRolesSection } from './CodingRolesSection';
import { PluginsSection } from './PluginsSection';
import { SkillRegistrySection } from './SkillRegistrySection';
import { WorkspacesSection } from './WorkspacesSection';
import { WebSearchSection } from './WebSearchSection';
import { SetupSection } from './SetupSection';
import { DebugModeSection } from './DebugModeSection';
// Always-Auto depth policy (audit 2026-09-26): the Settings section's "Depth policy" panel.
import { PatienceAutoOnlySection } from './PatienceAutoOnlySection';
// Phase 2 Cloud — seasonal/holiday branding packs (todo 61dc8aaf).
import { BrandingPacksSection } from './BrandingPacksSection';
import { OrgBrandingSection } from './OrgBrandingSection';
// Tenant (workspace) operator surface — workspaces list, suspend/reinstate, quotas.
import { OrgAdminSection } from '../admin/OrgAdminSection';
// Phase 3 Enterprise licence UI (todo 63514e72): the customer-facing surface for
// GET/PUT/DELETE /orgs/:orgId/licence — previously shell + API only.
import { LicenceSection } from './LicenceSection';
import { ConnectedInstancesSection } from '../components/ConnectedInstancesSection';
// Users & traffic (owner 2026-10-07): first-party visitor analytics — sources, users table, user flow.
import { TrafficSection } from './TrafficSection';
// Held tickets (audit 2026-10-08 W5-1a): approve another account's ticket for an auto-merging ticket lane.
import { HeldTicketsSection } from './HeldTicketsSection';
// Delegation ledger (build 2026-10-08 D): the SHADOW delegation task ledger + tool-intent journal readout.
import { DelegationTasksSection } from './DelegationTasksSection';
import { ObservabilitySection } from './ObservabilitySection';
// ENG-17: training trajectories — the instance switch, defaults, PII redaction, exports (local disk only).
import { TrainingDataSection } from './TrainingDataSection';
import { TelephonyAdminSection } from './TelephonyAdminSection';
import { WorkSourcesSection } from './WorkSourcesSection';
import {
  Server,
  Settings,
  Users,
  RefreshCw,
  Save,
  Loader2,
  Shield,
  ShieldCheck,
  Zap,
  DollarSign,
  TrendingUp,
  MessageSquare,
  Calendar,
  BarChart2,
  AlertCircle,
  Crown,
  Activity,
  Trash2,
  Cable,
  Cloud,
  Globe,
  Inbox,
  Wrench,
  Palette,
  Building2,
  Phone,
  Layers,
  UserX,
  UserCheck,
  KeyRound,
  FolderSync,
} from 'lucide-react';

type AdminSection = 'overview' | 'setup' | 'jobs' | 'users' | 'traffic' | 'feedback' | 'costs' | 'settings' | 'endpoints' | 'cloud' | 'instances' | 'branding' | 'org-branding' | 'workspaces' | 'licence' | 'phone' | 'work-sources';
type EndpointsSubTab = 'endpoints' | 'roles' | 'plans' | 'decision';
export type { AdminSection };

export interface AdminTabProps {
  /** When hosted inside the dedicated /admin console, the parent controls which section is shown. */
  controlledSection?: AdminSection;
  onSectionChange?: (section: AdminSection) => void;
  /** Optional initial sub-tab when landing directly on Models & endpoints (e.g. ?tab=roles). */
  initialEndpointsTab?: EndpointsSubTab;
  /** Hide the inner header + tab bar when hosted inside /admin's grouped sidebar shell. */
  hideChrome?: boolean;
  /** Bubble up job error-spike state so the outer nav can show a live alert badge. */
  onJobErrorSpikeChange?: (hasSpike: boolean) => void;
}

export function AdminTab({
  controlledSection,
  onSectionChange,
  initialEndpointsTab = 'endpoints',
  hideChrome = false,
  onJobErrorSpikeChange,
}: AdminTabProps = {}) {
  const tWorkSync = useT('workSync');
  const [internalSection, setInternalSection] = useState<AdminSection>('overview');
  const [endpointsTab, setEndpointsTab] = useState<EndpointsSubTab>(initialEndpointsTab);
  useEffect(() => {
    setEndpointsTab(initialEndpointsTab);
  }, [initialEndpointsTab]);
  const section = controlledSection ?? internalSection;
  const setSection = useCallback((next: AdminSection) => {
    setInternalSection(next);
    onSectionChange?.(next);
  }, [onSectionChange]);
  // SUP-7: the Phone section's label comes from the `telephony` catalog.
  const tPhone = useT('telephony');
  const [settings, setSettings] = useState<Record<string, string>>({});
  const [usage, setUsage] = useState<DeepResearchUsageEntry[]>([]);
  const [usageDate, setUsageDate] = useState('');
  const [currentLimit, setCurrentLimit] = useState('5');
  const [editLimit, setEditLimit] = useState('5');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [apiCosts, setApiCosts] = useState<ApiCostData | null>(null);
  const [apiCostsError, setApiCostsError] = useState<string | null>(null);
  const [retryingCosts, setRetryingCosts] = useState(false);
  const [costDays, setCostDays] = useState(30);
  const [accessToken, setAccessToken] = useState('');
  const [deletingUserId, setDeletingUserId] = useState<string | null>(null);
  const [confirmDeleteUser, setConfirmDeleteUser] = useState<AdminUser | null>(null);
  const [confirmRole, setConfirmRole] = useState<{ user: AdminUser; role: 'ADMIN' | 'USER' } | null>(null);
  const [roleSavingId, setRoleSavingId] = useState<string | null>(null);
  // Admin security controls (goal 6c5459d9): deactivate/reactivate + password reset.
  // Deactivation is reversible and never deletes data, so it gets a confirm dialog
  // (it signs the user out everywhere) while reactivation is a direct action.
  const [statusSavingId, setStatusSavingId] = useState<string | null>(null);
  const [confirmDeactivateUser, setConfirmDeactivateUser] = useState<AdminUser | null>(null);
  const [confirmResetPasswordUser, setConfirmResetPasswordUser] = useState<AdminUser | null>(null);
  const [resetPasswordValue, setResetPasswordValue] = useState('');
  const [resetPasswordError, setResetPasswordError] = useState<string | null>(null);
  const [jobHealth, setJobHealth] = useState<JobHealthData | null>(null);
  const [jobHealthLoading, setJobHealthLoading] = useState(false);

  const loadData = useCallback(async (): Promise<boolean> => {
    try {
      const [settingsData, usageData, statsData, usersData, costsResult] = await Promise.all([
        adminApi.getSettings(),
        adminApi.getDeepResearchUsage(),
        adminApi.getStats(),
        adminApi.getUsers(),
        adminApi.getApiCosts(costDays)
          .then((data) => ({ ok: true as const, data }))
          .catch((err: any) => ({ ok: false as const, err })),
      ]);
      setSettings(settingsData);
      const limit = settingsData.deep_research_daily_limit || '5';
      setCurrentLimit(limit);
      setEditLimit(limit);
      setUsage(usageData.usage);
      setUsageDate(usageData.date);
      setStats(statsData);
      setUsers(usersData);
      if (costsResult.ok) {
        setApiCosts(costsResult.data);
        setApiCostsError(null);
      } else {
        setApiCostsError(costsResult.err?.response?.data?.error || costsResult.err?.message || 'Failed to load API cost data.');
      }
      return costsResult.ok;
    } catch (err: any) {
      setApiCostsError(err?.response?.data?.error || err?.message || 'Failed to load API cost data.');
      toast.error('Failed to load admin data');
      return false;
    } finally {
      setLoading(false);
    }
  }, [costDays]);

  const retryApiCosts = useCallback(async () => {
    setRetryingCosts(true);
    setApiCostsError(null);
    try {
      const costsData = await adminApi.getApiCosts(costDays);
      setApiCosts(costsData);
    } catch (err: any) {
      setApiCostsError(err?.response?.data?.error || err?.message || 'Failed to load API cost data.');
    } finally {
      setRetryingCosts(false);
    }
  }, [costDays]);

  useEffect(() => { loadData(); }, [loadData]);

  const handleSaveLimit = async () => {
    const num = parseInt(editLimit, 10);
    if (isNaN(num) || num < 0) { toast.error('Limit must be a non-negative number'); return; }
    setSaving(true);
    try {
      await adminApi.updateSetting('deep_research_daily_limit', String(num));
      setCurrentLimit(String(num));
      toast.success(`Deep research daily limit updated to ${num}`);
    } catch { toast.error('Failed to update setting'); }
    finally { setSaving(false); }
  };

  const handleRefresh = async () => {
    setRefreshing(true);
    const ok = await loadData();
    setRefreshing(false);
    // loadData already toasts its own failure — only claim success when it IS one.
    if (ok) toast.success('Data refreshed');
  };

  const handleDeleteUser = async (u: AdminUser) => {
    setDeletingUserId(u.id);
    try {
      await adminApi.deleteUser(u.id);
      setUsers(prev => prev.filter(x => x.id !== u.id));
      toast.success(`Deleted ${u.email}`);
    } catch {
      toast.error('Failed to delete user');
    } finally {
      setDeletingUserId(null);
      setConfirmDeleteUser(null);
    }
  };

  // Promote / demote (owner 2026-10-16). The server refuses your own row, the owner account and Digby Kids accounts.
  const handleSetRole = async (u: AdminUser, role: 'ADMIN' | 'USER') => {
    setRoleSavingId(u.id);
    try {
      await adminApi.setUserRole(u.id, role);
      setUsers(prev => prev.map(x => (x.id === u.id ? { ...x, role } : x)));
      toast.success(role === 'ADMIN' ? `${u.email} is now an admin` : `${u.email} is now a user`, {
        description: 'Takes effect on their next sign-in, or within 15 minutes.',
      });
    } catch (e: any) {
      toast.error(e?.response?.data?.error || 'Failed to change role');
    } finally {
      setRoleSavingId(null);
      setConfirmRole(null);
    }
  };

  /**
   * Deactivate / reactivate an account (goal 6c5459d9).
   *
   * Deactivation signs the user out of every device and stops their live runs,
   * so it goes through a confirm dialog; reactivation is the safe inverse and
   * runs directly. The server is the authority on the last-admin rule — this
   * only surfaces its refusal verbatim instead of inventing a client-side rule
   * that could drift from it.
   */
  const handleSetStatus = async (u: AdminUser, isActive: boolean) => {
    setStatusSavingId(u.id);
    try {
      const res = await adminApi.setUserStatus(u.id, isActive);
      setUsers(prev => prev.map(x => (x.id === u.id ? { ...x, isActive: res.isActive } : x)));
      if (isActive) {
        toast.success(`Reactivated ${u.email}`);
      } else {
        const revoked = res.refreshTokensRevoked ?? 0;
        toast.success(`Deactivated ${u.email}`, {
          description: `${revoked} session${revoked === 1 ? '' : 's'} revoked${res.runsCancelled ? `, ${res.runsCancelled} run(s) stopped` : ''}. Their data is preserved.`,
        });
        // A cutoff that never reached Redis is a real limitation, not noise:
        // an access token already in a browser keeps working until it expires.
        if (res.accessTokensCutOff === false) {
          toast.warning('Access-token cutoff did not reach Redis', {
            description: 'Their refresh sessions are revoked, but an access token already in a browser may keep working until it expires.',
          });
        }
      }
    } catch (e: any) {
      toast.error(e?.response?.data?.error || `Failed to ${isActive ? 'reactivate' : 'deactivate'} user`);
    } finally {
      setStatusSavingId(null);
      setConfirmDeactivateUser(null);
    }
  };

  /**
   * Admin password RESET (goal 6c5459d9). Sets a password the admin chooses and
   * signs the account out everywhere; the plaintext lives only in this form
   * field and the request body — it is never logged, echoed back, or stored in
   * component state beyond the dialog's lifetime.
   */
  const handleResetPassword = async () => {
    const target = confirmResetPasswordUser;
    if (!target) return;
    const password = resetPasswordValue;
    if (password.trim().length < 8) {
      setResetPasswordError('Password must be at least 8 characters');
      return;
    }
    setStatusSavingId(target.id);
    try {
      await adminApi.resetUserPassword(target.id, password);
      toast.success(`Password reset for ${target.email}`, {
        description: 'Every session was signed out; they must sign in with the new password.',
      });
      setConfirmResetPasswordUser(null);
      setResetPasswordValue('');
      setResetPasswordError(null);
    } catch (e: any) {
      setResetPasswordError(e?.response?.data?.error || 'Failed to reset password');
    } finally {
      setStatusSavingId(null);
    }
  };

  // --- HOOKS MUST BE DECLARED BEFORE ANY EARLY RETURN (React Rules of Hooks) ---
  // Violating this causes React #310 "Rendered more hooks than during the previous render"
  // when `loading` flips false and the post-return hooks run for the first time.

  const loadJobHealth = useCallback(async () => {
    setJobHealthLoading(true);
    try { setJobHealth(await adminApi.getJobHealth()); }
    catch { toast.error('Failed to load job health'); }
    finally { setJobHealthLoading(false); }
  }, []);

  // Load job health when Jobs tab is selected
  useEffect(() => { if (section === 'jobs' && !jobHealth) loadJobHealth(); }, [section, jobHealth, loadJobHealth]);
  useEffect(() => {
    onJobErrorSpikeChange?.(!!jobHealth?.errorSummary?.errorSpike);
  }, [jobHealth, onJobErrorSpikeChange]);

  // Keep the Bearer token in sync for OrgAdminSection (refreshes after loadData / tab switches).
  useEffect(() => {
    if (typeof window !== 'undefined') {
      setAccessToken(localStorage.getItem('accessToken') || '');
    }
  }, [section, loading]);

  // --- End hooks. Safe to early-return now. ---

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <Loader2 className="size-5 animate-spin text-brand-accent" />
      </div>
    );
  }

  const totalUsageToday = usage.reduce((sum, u) => sum + u.count, 0);
  const limit = parseInt(currentLimit, 10) || 5;

  const MODEL_LABELS: Record<string, string> = {
    'kimi-k3': 'Kimi K3 (Moonshot)', 'kimi-k2.6': 'Kimi K2.6 (Moonshot)',
    'glm-5.3': 'GLM-5.3 (Z.ai)', 'glm-5.2': 'GLM-5.2 (Z.ai)',
    'deepseek-flash': 'DeepSeek V4.1 Flash', 'deepseek-v4-pro': 'DeepSeek V4 Pro', 'deepseek-v4-flash': 'DeepSeek V4 Flash',
    'qwen3.6-27b': 'Qwen 3.6 27B', unknown: 'Unknown model',
  };
  // Provider color legend — categorical (one distinguishing hue per provider,
  // like canvas-meta TYPE_COLORS), NOT success/brand semantics: keep raw.
  const MODEL_COLORS: Record<string, string> = {
    'kimi-k3': 'bg-pink-500', 'kimi-k2.6': 'bg-pink-400', // palette-keep
    'glm-5.3': 'bg-purple-500', 'glm-5.2': 'bg-purple-400', // palette-keep
    'deepseek-flash': 'bg-cyan-500', 'deepseek-v4-pro': 'bg-cyan-600', 'deepseek-v4-flash': 'bg-cyan-400', // palette-keep
    'qwen3.6-27b': 'bg-amber-500', unknown: 'bg-gray-400', // palette-keep
  };

  const sections: { id: AdminSection; label: string; icon: React.ElementType; badge?: number }[] = [
    { id: 'overview', label: 'Overview', icon: BarChart2 },
    // Self-host setup hardening (2026-10-20): what THIS instance has configured + how to fix each gap.
    { id: 'setup', label: 'Setup', icon: Wrench },
    { id: 'jobs', label: 'Jobs', icon: Activity, badge: jobHealth?.errorSummary?.errorSpike ? 1 : undefined },
    { id: 'users', label: 'Users', icon: Users },
    { id: 'traffic', label: 'Users & traffic', icon: Globe },
    { id: 'feedback', label: 'Feedback', icon: Inbox },
    { id: 'costs', label: 'API Costs', icon: DollarSign },
    { id: 'endpoints', label: 'Endpoints', icon: Cable },
    { id: 'instances', label: 'Instances', icon: Server },
    // Phase 2 Cloud (todo 61dc8aaf): seasonal/holiday skins an operator can put
    // on and take off at runtime — no rebuild, no frontend fork.
    { id: 'branding', label: 'Branding packs', icon: Palette },
    // Phase 3 Enterprise (todo 9a19e00a): PER-ORGANIZATION white-label. Distinct
    // from 'branding' above, which is the instance-wide seasonal skin — keeping
    // them as two entries makes the scope difference visible instead of leaving
    // an operator to guess which one paints their own workspace.
    { id: 'org-branding', label: 'White-label', icon: Building2 },
    // Tenant (workspace) operator surface — workspaces list, suspension, quotas.
    { id: 'workspaces', label: 'Workspaces', icon: Layers },
    // Phase 3 Enterprise (todo 63514e72): licence + support terms. Reads are
    // open to OWNER/ADMIN/BILLING (the payer must see seats and support), and
    // install/uninstall are OWNER-only server-side.
    { id: 'licence', label: 'Licence', icon: ShieldCheck },
    // SUP-7: phone calls and texts — the provider, numbers and their assignment, caps, the metadata-only log.
    { id: 'phone', label: tPhone('adminSection'), icon: Phone },
    { id: 'cloud', label: 'Cloud link', icon: Cloud },
    // AGT-8: org work sources — SharePoint libraries / Google shared drives synced with their sharing.
    { id: 'work-sources', label: tWorkSync('adminTabLabel'), icon: FolderSync },
    { id: 'settings', label: 'Settings', icon: Settings },
  ];

  return (
    <div className="space-y-6">
      {/* Header + tab bar — shown standalone; hidden when /admin owns the grouped nav chrome */}
      {!hideChrome ? (
        <>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Shield className="size-5 text-brand-accent" />
              <h2 className="text-lg font-semibold">Admin Panel</h2>
            </div>
            <button onClick={handleRefresh} disabled={refreshing}
              className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors">
              <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} />
              Refresh
            </button>
          </div>

          <ScrollableTabBar
            ariaLabel="Admin sections"
            size="sm"
            value={section}
            onChange={setSection}
            tabs={sections}
            className="border-b"
          />
        </>
      ) : (
        <div className="flex items-center justify-end">
          <button
            type="button"
            onClick={handleRefresh}
            disabled={refreshing}
            className="inline-flex items-center gap-1.5 rounded-md border border-line bg-card px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground hover:bg-hover transition-colors disabled:opacity-50"
          >
            <RefreshCw className={cn('size-3.5', refreshing && 'animate-spin')} />
            Refresh
          </button>
        </div>
      )}

      {/* OVERVIEW */}
      {section === 'overview' && (
        <div className="space-y-6">
          {stats && (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {[
                { label: 'Total Users', value: stats.totalUsers, icon: <Users className="size-4 text-brand-accent" /> },
                { label: 'Total Chats', value: stats.totalChats, icon: <MessageSquare className="size-4 text-ink-2" /> },
                { label: 'New Today', value: stats.newUsersToday, icon: <TrendingUp className="size-4 text-success-accent" /> },
                { label: 'New 7d', value: stats.newUsers7d, icon: <Calendar className="size-4 text-warn-ink" /> },
                { label: 'New 30d', value: stats.newUsers30d, icon: <BarChart2 className="size-4 text-warn-ink" /> },
                { label: 'Open Tickets', value: stats.openTickets, icon: <AlertCircle className="size-4 text-destructive" /> },
              ].map(s => (
                <div key={s.label} className="rounded-lg border bg-card p-3">
                  <div className="flex items-center gap-2 mb-1">
                    {s.icon}
                    <span className="text-[11px] text-muted-foreground font-medium">{s.label}</span>
                  </div>
                  <div className="text-2xl font-bold tabular-nums">{s.value}</div>
                </div>
              ))}
            </div>
          )}

          {/* Deep Research Usage Today */}
          <div className="rounded-lg border bg-card p-5 space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Zap className="size-4 text-warn-ink" />
                <h3 className="text-sm font-semibold">Deep Research Today</h3>
              </div>
              <span className="text-xs text-muted-foreground">{usageDate}</span>
            </div>
            {usage.length === 0 ? (
              <p className="text-xs text-muted-foreground py-2 text-center">No deep research queries today.</p>
            ) : (
              <>
                <div className="text-xs text-muted-foreground">
                  {usage.length} user{usage.length !== 1 ? 's' : ''} &middot; {totalUsageToday} total &middot; limit {limit}/user/day
                </div>
                <div className="rounded-md border overflow-hidden overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="bg-muted/50 text-xs text-muted-foreground">
                        <th className="text-left px-3 py-2 font-medium">User</th>
                        <th className="text-right px-3 py-2 font-medium">Used</th>
                        <th className="text-right px-3 py-2 font-medium">Left</th>
                      </tr>
                    </thead>
                    <tbody>
                      {/* Sort a copy — in-place .sort() mutates state during render */}
                      {[...usage].sort((a, b) => b.count - a.count).map(u => {
                        const rem = Math.max(0, limit - u.count);
                        return (
                          <tr key={u.userId} className="border-t">
                            <td className="px-3 py-2">
                              <div className="text-sm font-medium">{u.email}</div>
                              {u.name && <div className="text-xs text-muted-foreground">{u.name}</div>}
                            </td>
                            <td className="text-right px-3 py-2 tabular-nums">
                              <span className={cn('font-medium', u.count >= limit ? 'text-destructive' : '')}>{u.count}</span>
                              <span className="text-muted-foreground">/{limit}</span>
                            </td>
                            <td className="text-right px-3 py-2 tabular-nums">
                              <span className={cn(rem === 0 ? 'text-destructive' : 'text-success')}>{rem}</span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>

          {/* Quick cost summary */}
          {apiCosts && (
            <div className="rounded-lg border bg-card p-5 space-y-3">
              <div className="flex items-center gap-2">
                <DollarSign className="size-4 text-success-accent" />
                <h3 className="text-sm font-semibold">Cost Summary (Last {apiCosts.days} Days)</h3>
              </div>
              <div className="grid grid-cols-3 gap-3">
                <div className="text-center">
                  <div className="text-xl font-bold tabular-nums">{apiCosts.totalMessages.toLocaleString()}</div>
                  <div className="text-[10px] text-muted-foreground">Total Queries</div>
                </div>
                <div className="text-center">
                  <div className="text-xl font-bold tabular-nums text-success">${apiCosts.totalSpendUsd.toFixed(2)}</div>
                  <div className="text-[10px] text-muted-foreground">Spend ({apiCosts.spendWindowDays}d recorded)</div>
                </div>
                <div className="text-center">
                  <div className="text-xl font-bold tabular-nums">{apiCosts.totalMessages > 0 ? (apiCosts.totalSpendUsd / apiCosts.totalMessages * 100).toFixed(1) : '0'}&cent;</div>
                  <div className="text-[10px] text-muted-foreground">Avg Spend/Query</div>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* JOBS */}
      {section === 'jobs' && (<JobsSection jh={jobHealth} loading={jobHealthLoading} onRefresh={loadJobHealth} />)}
      {/* Delegation ledger (build 2026-10-08 D): the SHADOW task ledger + tool-intent journal, read-only. */}
      {section === 'jobs' && <div className="mt-4"><DelegationTasksSection /></div>}
      {/* Observability (roadmap SEC-6): the READ-ONLY OTLP / Langfuse telemetry export status. */}
      {section === 'jobs' && <div className="mt-4"><ObservabilitySection /></div>}


      {/* USERS */}
      {section === 'users' && (
        <div className="space-y-4">
          <div className="text-xs text-muted-foreground">{users.length} registered users</div>
          <div className="rounded-md border overflow-hidden overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-muted/50 text-xs text-muted-foreground">
                  <th className="text-left px-3 py-2 font-medium">User</th>
                  <th className="text-left px-3 py-2 font-medium">Role</th>
                  <th className="text-right px-3 py-2 font-medium">Chats</th>
                  <th className="text-right px-3 py-2 font-medium">Messages</th>
                  <th className="text-left px-3 py-2 font-medium">Joined</th>
                  <th className="text-left px-3 py-2 font-medium">Last Active</th>
                  <th className="px-3 py-2 font-medium w-10"></th>
                </tr>
              </thead>
              <tbody>
                {users.map(u => {
                  const isOwner = u.email?.toLowerCase() === 'example-user@example.com';
                  const isAdmin = u.role === 'ADMIN' || isOwner;
                  return (
                    <tr key={u.id} className={cn('border-t', isAdmin && 'bg-brand-faint')}>
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-1.5">
                          {isAdmin && <Crown className="size-3 text-warn-ink flex-shrink-0" />}
                          <div>
                            <div className="text-sm font-medium">{u.email}</div>
                            {u.name && <div className="text-xs text-muted-foreground">{u.name}</div>}
                          </div>
                        </div>
                      </td>
                      <td className="px-3 py-2">
                        {isOwner ? (
                          <Badge variant="outline" className="rounded-full px-2 py-0.5 text-[10px] bg-active text-ink border-line">Owner</Badge>
                        ) : (
                          <div className="flex items-center gap-1.5">
                            <select
                              value={isAdmin ? 'ADMIN' : 'USER'}
                              disabled={roleSavingId === u.id}
                              onChange={(e) => setConfirmRole({ user: u, role: e.target.value as 'ADMIN' | 'USER' })}
                              aria-label={`Role for ${u.email}`}
                              data-testid={`role-select-${u.id}`}
                              className="h-7 rounded-md border border-line bg-background px-1.5 text-xs text-foreground disabled:opacity-50"
                            >
                              <option value="USER">User</option>
                              <option value="ADMIN">Admin</option>
                            </select>
                            {roleSavingId === u.id && <Loader2 className="size-3 animate-spin text-ink-3" />}
                          </div>
                        )}
                      </td>
                      <td className="text-right px-3 py-2 tabular-nums">{u.chatCount}</td>
                      <td className="text-right px-3 py-2 tabular-nums">{u.messageCount}</td>
                      <td className="px-3 py-2 text-xs text-muted-foreground">{absoluteDate(u.createdAt)}</td>
                      <td className="px-3 py-2 text-xs text-muted-foreground">
                        {u.lastActive ? relativeTime(u.lastActive) : '\u2014'}
                      </td>
                      <td className="px-3 py-2 text-center">
                        <div className="flex items-center justify-center gap-1">
                          {/* Deactivate / reactivate (goal 6c5459d9). Shown for every
                              row including admins and your own — the server refuses
                              only when you are the last remaining admin, and says so. */}
                          <button
                            onClick={() => (u.isActive
                              ? setConfirmDeactivateUser(u)
                              : handleSetStatus(u, true))}
                            disabled={statusSavingId === u.id}
                            title={u.isActive ? `Deactivate ${u.email}` : `Reactivate ${u.email}`}
                            aria-label={u.isActive ? `Deactivate ${u.email}` : `Reactivate ${u.email}`}
                            data-testid={`status-toggle-${u.id}`}
                            className={cn(
                              'inline-flex items-center justify-center size-7 rounded-md transition-colors disabled:opacity-50',
                              u.isActive
                                ? 'text-muted-foreground hover:text-warn-ink hover:bg-warn/10'
                                : 'text-success hover:bg-success/10',
                            )}
                          >
                            {statusSavingId === u.id
                              ? <Loader2 className="size-3.5 animate-spin" />
                              : u.isActive
                                ? <UserX className="size-3.5" />
                                : <UserCheck className="size-3.5" />}
                          </button>
                          {/* Password reset is not offered for a Digby Kids child
                              account: its parent owns that credential. */}
                          {!u.isChild && (
                            <button
                              onClick={() => {
                                setConfirmResetPasswordUser(u);
                                setResetPasswordValue('');
                                setResetPasswordError(null);
                              }}
                              disabled={statusSavingId === u.id}
                              title={`Reset password for ${u.email}`}
                              aria-label={`Reset password for ${u.email}`}
                              data-testid={`reset-password-${u.id}`}
                              className="inline-flex items-center justify-center size-7 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted transition-colors disabled:opacity-50"
                            >
                              <KeyRound className="size-3.5" />
                            </button>
                          )}
                          {!isAdmin && (
                            <button
                              onClick={() => setConfirmDeleteUser(u)}
                              disabled={deletingUserId === u.id}
                              title={`Delete ${u.email}`}
                              className="inline-flex items-center justify-center size-7 rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10 dark:hover:bg-destructive/20 transition-colors disabled:opacity-50"
                            >
                              {deletingUserId === u.id
                                ? <Loader2 className="size-3.5 animate-spin" />
                                : <Trash2 className="size-3.5" />}
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Role change confirmation */}
          <AlertDialog open={!!confirmRole} onOpenChange={(open) => !open && setConfirmRole(null)}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle className="flex items-center gap-2">
                  <Crown className="size-5 text-warn-ink" />
                  {confirmRole?.role === 'ADMIN' ? 'Make admin' : 'Remove admin'}
                </AlertDialogTitle>
                <AlertDialogDescription>
                  {confirmRole?.role === 'ADMIN'
                    ? <>Make <strong>{confirmRole?.user.email}</strong> an admin? They will see this Admin page, every user, API costs, endpoints and settings, and the full debug view of chats.</>
                    : <>Make <strong>{confirmRole?.user.email}</strong> a regular user? They lose access to the Admin page and see the minimal view.</>}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => confirmRole && handleSetRole(confirmRole.user, confirmRole.role)}
                  disabled={!!confirmRole && roleSavingId === confirmRole.user.id}
                  data-testid="confirm-role-change"
                >
                  {confirmRole?.role === 'ADMIN' ? 'Make admin' : 'Remove admin'}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          {/* Deactivate confirmation dialog (goal 6c5459d9). Reversible: the row
              and everything it owns stay put; only access is revoked. */}
          <AlertDialog open={!!confirmDeactivateUser} onOpenChange={(open) => !open && setConfirmDeactivateUser(null)}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle className="flex items-center gap-2">
                  <UserX className="size-5" />
                  Deactivate account
                </AlertDialogTitle>
                <AlertDialogDescription>
                  Deactivate <strong>{confirmDeactivateUser?.email}</strong>? They will be signed out of every
                  device immediately, their running work will be stopped, and they will not be able to sign in.
                  Their chats, messages and data are <strong>kept</strong> — you can reactivate the account at any time.
                  {confirmDeactivateUser?.role === 'ADMIN' && users.filter(x => x.role === 'ADMIN' && x.isActive).length <= 1 && (
                    <span className="mt-2 block text-xs text-warn-ink">
                      This is an administrator. If it is the last active one, the server will refuse.
                    </span>
                  )}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => confirmDeactivateUser && handleSetStatus(confirmDeactivateUser, false)}
                  disabled={!!confirmDeactivateUser && statusSavingId === confirmDeactivateUser.id}
                  data-testid="confirm-deactivate"
                  className="gap-1.5"
                >
                  {confirmDeactivateUser && statusSavingId === confirmDeactivateUser.id
                    ? <Loader2 className="size-3.5 animate-spin" />
                    : <UserX className="size-3.5" />}
                  Deactivate
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          {/* Admin password reset (goal 6c5459d9). The value is sent once and never
              returned; the dialog clears it on close so it cannot linger in state. */}
          <AlertDialog
            open={!!confirmResetPasswordUser}
            onOpenChange={(open) => {
              if (!open) {
                setConfirmResetPasswordUser(null);
                setResetPasswordValue('');
                setResetPasswordError(null);
              }
            }}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle className="flex items-center gap-2">
                  <KeyRound className="size-5" />
                  Reset password
                </AlertDialogTitle>
                <AlertDialogDescription>
                  Set a new password for <strong>{confirmResetPasswordUser?.email}</strong>. Every one of their
                  sessions will be signed out and any running work will be stopped, so they must sign in again
                  with the new password. You will not be able to see the password afterwards.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <div className="space-y-2">
                <label htmlFor="admin-reset-password" className="text-xs font-medium text-muted-foreground">
                  New password (at least 8 characters)
                </label>
                <input
                  id="admin-reset-password"
                  type="password"
                  autoComplete="new-password"
                  value={resetPasswordValue}
                  onChange={(e) => { setResetPasswordValue(e.target.value); setResetPasswordError(null); }}
                  data-testid="reset-password-input"
                  className="w-full h-9 rounded-md border border-line bg-background px-2.5 text-sm text-foreground"
                />
                {resetPasswordError && (
                  <div className="text-xs text-destructive" role="alert" data-testid="reset-password-error">
                    {resetPasswordError}
                  </div>
                )}
              </div>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  onClick={(e) => { e.preventDefault(); void handleResetPassword(); }}
                  disabled={!!confirmResetPasswordUser && statusSavingId === confirmResetPasswordUser.id}
                  data-testid="confirm-reset-password"
                  className="gap-1.5"
                >
                  {confirmResetPasswordUser && statusSavingId === confirmResetPasswordUser.id
                    ? <Loader2 className="size-3.5 animate-spin" />
                    : <KeyRound className="size-3.5" />}
                  Reset password
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>

          {/* Delete confirmation dialog */}
          <AlertDialog open={!!confirmDeleteUser} onOpenChange={(open) => !open && setConfirmDeleteUser(null)}>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle className="flex items-center gap-2 text-destructive">
                  <Trash2 className="size-5" />
                  Delete User
                </AlertDialogTitle>
                <AlertDialogDescription>
                  Are you sure you want to permanently delete <strong>{confirmDeleteUser?.email}</strong>?
                  This will remove all their chats ({confirmDeleteUser?.chatCount}), messages ({confirmDeleteUser?.messageCount}), memory, and other data. This action cannot be undone.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => confirmDeleteUser && handleDeleteUser(confirmDeleteUser)}
                  disabled={!!confirmDeleteUser && deletingUserId === confirmDeleteUser.id}
                  className="bg-destructive hover:bg-destructive/90 text-destructive-foreground gap-1.5"
                >
                  {confirmDeleteUser && deletingUserId === confirmDeleteUser.id
                    ? <Loader2 className="size-3.5 animate-spin" />
                    : <Trash2 className="size-3.5" />}
                  Delete User
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      )}

      {/* USERS & TRAFFIC — first-party visitor analytics (owner 2026-10-07): traffic sources, the users table with
          per-user API cost + ip hash, and each user's flow. Fetches only while selected. */}
      {section === 'traffic' && <TrafficSection />}

      {/* FEEDBACK — held tickets awaiting an admin's "Approve for a ticket lane" (audit 2026-10-08 W5-1a) */}
      {section === 'feedback' && <HeldTicketsSection />}

      {/* API COSTS */}
      {section === 'costs' && !apiCosts && (
        <LoadErrorState
          message={apiCostsError ?? 'Failed to load API cost data.'}
          onRetry={() => void retryApiCosts()}
          retrying={retryingCosts}
        />
      )}
      {section === 'costs' && apiCosts && (
        <div className="space-y-6">
          {apiCostsError && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
              <span>{apiCostsError} Showing the last loaded data.</span>
              <button
                type="button"
                onClick={() => void retryApiCosts()}
                disabled={retryingCosts}
                className="rounded-md border border-destructive/40 px-2 py-0.5 text-xs font-medium hover:bg-destructive/10 disabled:opacity-50"
              >
                {retryingCosts ? 'Retrying…' : 'Retry'}
              </button>
            </div>
          )}
          {/* Date range selector */}
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">Period:</span>
            {[7, 14, 30, 60, 90].map(d => (
              <button key={d} onClick={() => setCostDays(d)}
                className={cn(
                  'rounded-md px-2.5 py-1 text-xs font-medium transition-colors',
                  costDays === d ? 'bg-brand text-brand-foreground' : 'bg-muted text-muted-foreground hover:text-foreground'
                )}>
                {d}d
              </button>
            ))}
          </div>

          {/* Summary cards — RECORDED spend (loop_metrics run_spend rows) + truthful chat query count */}
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
            <div className="rounded-lg border bg-card p-4 text-center">
              <div className="text-2xl font-bold tabular-nums text-success">${apiCosts.totalSpendUsd.toFixed(2)}</div>
              <div className="text-[10px] text-muted-foreground mt-1">Total Spend ({apiCosts.spendWindowDays}d recorded)</div>
            </div>
            <div className="rounded-lg border bg-card p-4 text-center">
              <div className="text-2xl font-bold tabular-nums">${apiCosts.surfaceSpend.coding.toFixed(2)}</div>
              <div className="text-[10px] text-muted-foreground mt-1">Coding Sessions</div>
            </div>
            <div className="rounded-lg border bg-card p-4 text-center">
              <div className="text-2xl font-bold tabular-nums">${apiCosts.surfaceSpend.chat.toFixed(2)}</div>
              <div className="text-[10px] text-muted-foreground mt-1">Chat + Research (${apiCosts.surfaceSpend.chatResearch.toFixed(2)})</div>
            </div>
            <div className="rounded-lg border bg-card p-4 text-center">
              <div className="text-2xl font-bold tabular-nums">{apiCosts.totalMessages.toLocaleString()}</div>
              <div className="text-[10px] text-muted-foreground mt-1">Chat Queries ({apiCosts.days}d)</div>
            </div>
          </div>

          {/* Seats govern sessions (2026-09-28): what governed each coding run's model (run_spend meta.modelSource) */}
          {Array.isArray(apiCosts.modelGovernance) && apiCosts.modelGovernance.length > 0 && (
            <div className="rounded-lg border bg-card p-4" data-testid="model-governance">
              <h3 className="text-sm font-semibold mb-1">What governed the coding model ({apiCosts.spendWindowDays}d)</h3>
              <p className="text-[11px] text-muted-foreground mb-2">Per coding run, from its run_spend row: <span className="font-mono">seat</span> = the Workspace default seat resolved live · <span className="font-mono">project</span> = a human-set project pick · <span className="font-mono">preference</span> = a personal pick the user made themselves · <span className="font-mono">explicit</span> = a session-level pick (set_session_model / spawn model) · <span className="font-mono">stamp</span> = the stored session model (seat unresolvable) · <span className="font-mono">unstamped</span> = runs older than the change.</p>
              <div className="flex flex-wrap gap-2">
                {apiCosts.modelGovernance.map(g => (
                  <div key={g.source} className="rounded-md border px-2.5 py-1.5 text-xs">
                    <span className="font-mono font-medium">{g.source}</span>
                    <span className="text-muted-foreground"> · {g.runs.toLocaleString()} run{g.runs === 1 ? '' : 's'} · ${g.usd.toFixed(2)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* audit 2026-10-08 W3-2: prompt-cache hit rate per profile — cached input bills at a fraction of the input rate. */}
          {Array.isArray(apiCosts.promptCacheByProfile) && apiCosts.promptCacheByProfile.length > 0 && (
            <div className="rounded-lg border bg-card p-4" data-testid="prompt-cache-by-profile">
              <h3 className="text-sm font-semibold mb-1">Prompt cache hits ({apiCosts.spendWindowDays}d)</h3>
              <p className="text-[11px] text-muted-foreground mb-2">Share of input tokens the provider served from its prompt cache, per profile (runs recorded since the cache fields shipped). The per-model share is on each row below.</p>
              <div className="flex flex-wrap gap-2">
                {apiCosts.promptCacheByProfile.map(c => (
                  <div key={c.profile} className="rounded-md border px-2.5 py-1.5 text-xs">
                    <span className="font-mono font-medium">{c.profile}</span>
                    <span className="text-muted-foreground"> · {c.cacheHitPct.toFixed(1)}% cached · {c.runs.toLocaleString()} run{c.runs === 1 ? '' : 's'}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Per-model breakdown — real recorded tokens; built-ins priced at list, custom endpoints token-tracked */}
          <div className="rounded-lg border bg-card p-5 space-y-4">
            <h3 className="text-sm font-semibold flex items-center gap-2">
              <Activity className="size-4 text-ink-2" />
              Per-Model Breakdown (recorded tokens, {apiCosts.spendWindowDays}d)
            </h3>
            {(() => {
              // Decision-gate rows (profile 'decision') render in their own group: same vendor id, different seat, different price table.
              const builtIn = apiCosts.models.filter(m => !m.custom && m.profile !== 'decision');
              const custom = apiCosts.models.filter(m => m.custom && m.profile !== 'decision');
              const decision = apiCosts.models.filter(m => m.profile === 'decision');
              const totalList = apiCosts.models.reduce((s, m) => s + m.listCostUsd, 0);
              const fmtTok = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}K` : String(n);
              const renderRow = (m: typeof apiCosts.models[number]) => {
                const pct = totalList > 0 ? (m.listCostUsd / totalList) * 100 : 0;
                return (
                  <div key={m.model} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <div className="flex items-center gap-2">
                        <div className={cn('size-2.5 rounded-full', MODEL_COLORS[m.model] || 'bg-ink-3')} />
                        <span className="font-medium">{MODEL_LABELS[m.model] || m.model}</span>
                        {m.estimated && <span className="text-[9px] text-muted-foreground">(some turns estimated)</span>}
                        {m.profile === 'decision' && <span className="text-[9px] text-muted-foreground" title={m.priceNote}>decision gate{m.priceSource ? ` · ${m.priceSource === 'self_hosted' ? 'self-hosted' : m.priceSource === 'env' ? 'env price' : m.priceSource === 'registry' ? 'registry price' : m.priceSource}` : ''}</span>}
                        {m.unpriced && <span className="text-[9px] text-warning" title={m.priceNote}>{m.priceSource === 'self_hosted' ? 'self-hosted — no registry price set' : 'unpriced'}</span>}
                      </div>
                      <div className="flex items-center gap-3 tabular-nums">
                        <span className="text-muted-foreground">{m.runs.toLocaleString()} runs · {fmtTok(m.inTokens)} in / {fmtTok(m.outTokens)} out{typeof m.cacheHitPct === 'number' && m.profile !== 'decision' ? ` · cache ${m.cacheHitPct.toFixed(1)}%` : ''}</span>
                        <span className="font-medium text-success">${m.listCostUsd.toFixed(2)}</span>
                      </div>
                    </div>
                    <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                      <div className={cn('h-full rounded-full', MODEL_COLORS[m.model] || 'bg-ink-3')}
                        style={{ width: `${Math.min(100, pct)}%` }} />
                    </div>
                  </div>
                );
              };
              return (
                <>
                  <div className="space-y-2">{builtIn.map(renderRow)}</div>
                  {custom.length > 0 && (
                    <div className="space-y-2 pt-2 border-t">
                      <div className="text-[10px] text-muted-foreground">
                        Custom endpoints — tokens recorded across your own providers; exact $ is tracked on your provider's bill (list-price estimate shown).
                      </div>
                      {custom.map(renderRow)}
                    </div>
                  )}
                  {decision.length > 0 && (
                    <div className="space-y-2 pt-2 border-t" data-testid="api-costs-decision-models">
                      <div className="text-[10px] text-muted-foreground">
                        Decision gate backends — the harness's own typed decisions (TypeSafe Jev at its list price, a self-hosted decision model at its registry price, the DeepSeek logprob readout at list). One "run" = one decision call.
                      </div>
                      {decision.map(renderRow)}
                    </div>
                  )}
                  {apiCosts.models.length === 0 && (
                    <div className="text-xs text-muted-foreground">No recorded spend in this window (spend telemetry began {apiCosts.spendRecordedSince}).</div>
                  )}
                </>
              );
            })()}
          </div>

          {/* Decision gate — the harness's own typed decisions (owner 2026-09-28: "did you make sure to add jev to api costs as well") */}
          {apiCosts.decisionGate && (() => {
            const dg = apiCosts.decisionGate;
            const fmtTok = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}K` : String(n);
            const fmtUsd = (n: number) => n >= 1 ? `$${n.toFixed(2)}` : n > 0 ? `$${n.toFixed(4)}` : '$0';
            const unpricedBackends = dg.byBackend.filter(b => b.unpriced);
            const unbackfilled = dg.totals.calls - dg.totals.pricedCalls;
            const replacedTotal = dg.replaced.reduce((s, r) => s + (r.estimateUsd ?? 0), 0);
            return (
              <div className="rounded-lg border bg-card p-5 space-y-3" data-testid="api-costs-decision-gate">
                <h3 className="text-sm font-semibold flex items-center gap-2">
                  <DollarSign className="size-4 text-ink-2" />
                  Decision gate ({dg.windowDays}d)
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
                  <div className="rounded-md bg-muted/40 p-3 text-center">
                    <div className="text-lg font-bold tabular-nums">{dg.totals.calls.toLocaleString()}</div>
                    <div className="text-[10px] text-muted-foreground">Decision calls{dg.totals.memoHits > 0 ? ` (+${dg.totals.memoHits.toLocaleString()} memo hits, free)` : ''}</div>
                  </div>
                  <div className="rounded-md bg-muted/40 p-3 text-center">
                    <div className="text-lg font-bold tabular-nums">{fmtTok(dg.totals.inputTokens)}</div>
                    <div className="text-[10px] text-muted-foreground">Input tokens</div>
                  </div>
                  <div className="rounded-md bg-muted/40 p-3 text-center">
                    <div className="text-lg font-bold tabular-nums text-success">{fmtUsd(dg.totals.usd)}</div>
                    <div className="text-[10px] text-muted-foreground">Recorded spend{unbackfilled > 0 ? ` (${dg.totals.pricedCalls.toLocaleString()} of ${dg.totals.calls.toLocaleString()} calls priced)` : ''}</div>
                  </div>
                  <div className="rounded-md bg-muted/40 p-3 text-center">
                    <div className="text-lg font-bold tabular-nums">{dg.replaced.length ? `≈ ${fmtUsd(replacedTotal)}` : '—'}</div>
                    <div className="text-[10px] text-muted-foreground">What it replaced (estimate)</div>
                  </div>
                </div>
                {unpricedBackends.length > 0 && (
                  <div className="text-[11px] text-warning">
                    {unpricedBackends.map(b => b.backend).join(', ')}: {unpricedBackends.some(b => b.priceSource === 'self_hosted') ? 'self-hosted — $0 until a registry price (usdPerMTokIn / usdPerMTokOut on the model or the endpoint) is set' : `unpriced — set ${dg.pricing.envIn}`}.
                  </div>
                )}
                {unbackfilled > 0 && (
                  <div className="text-[11px] text-muted-foreground">{unbackfilled.toLocaleString()} historical decision calls in this window predate spend tracking and are excluded from the dollar total.</div>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <div className="text-[11px] font-medium mb-1">Per backend</div>
                    <table className="w-full text-[11px]">
                      <thead><tr className="text-left text-muted-foreground"><th className="py-0.5 pr-2 font-medium">Backend</th><th className="py-0.5 pr-2 font-medium text-right">Calls</th><th className="py-0.5 pr-2 font-medium text-right">Input</th><th className="py-0.5 pr-2 font-medium text-right">p50</th><th className="py-0.5 font-medium text-right">$</th></tr></thead>
                      <tbody>
                        {dg.byBackend.map(b => (
                          <tr key={b.backend} className="border-t border-dashed" data-testid={`api-costs-decision-backend-${b.backend}`}>
                            <td className="py-0.5 pr-2">{b.backend}{b.model ? <code className="ml-1 font-mono text-[10px] text-muted-foreground">{b.model}</code> : null}{b.unpriced && <span className="ml-1 text-[9px] text-warning">{b.priceSource === 'self_hosted' ? 'self-hosted' : 'unpriced'}</span>}</td>
                            <td className="py-0.5 pr-2 text-right tabular-nums">{b.calls.toLocaleString()}</td>
                            <td className="py-0.5 pr-2 text-right tabular-nums">{fmtTok(b.inputTokens)}</td>
                            <td className="py-0.5 pr-2 text-right tabular-nums">{b.p50Ms === null ? '—' : `${b.p50Ms} ms`}</td>
                            <td className="py-0.5 text-right tabular-nums font-medium">{fmtUsd(b.usd)}</td>
                          </tr>
                        ))}
                        {dg.byBackend.length === 0 && <tr><td colSpan={5} className="py-1 text-muted-foreground">No decision calls in this window.</td></tr>}
                      </tbody>
                    </table>
                  </div>
                  <div>
                    <div className="text-[11px] font-medium mb-1">Per purpose</div>
                    <div className="max-h-52 overflow-y-auto">
                      <table className="w-full text-[11px]">
                        <thead><tr className="text-left text-muted-foreground"><th className="py-0.5 pr-2 font-medium">Purpose</th><th className="py-0.5 pr-2 font-medium text-right">Calls</th><th className="py-0.5 pr-2 font-medium text-right">Input</th><th className="py-0.5 pr-2 font-medium text-right">p50</th><th className="py-0.5 font-medium text-right">$</th></tr></thead>
                        <tbody>
                          {dg.byPurpose.map(p => (
                            <tr key={p.purpose} className="border-t border-dashed">
                              <td className="py-0.5 pr-2"><code className="font-mono">{p.purpose}</code></td>
                              <td className="py-0.5 pr-2 text-right tabular-nums">{p.calls.toLocaleString()}</td>
                              <td className="py-0.5 pr-2 text-right tabular-nums">{fmtTok(p.inputTokens)}</td>
                              <td className="py-0.5 pr-2 text-right tabular-nums">{p.p50Ms === null ? '—' : `${p.p50Ms} ms`}</td>
                              <td className="py-0.5 text-right tabular-nums font-medium">{fmtUsd(p.usd)}</td>
                            </tr>
                          ))}
                          {dg.byPurpose.length === 0 && <tr><td colSpan={5} className="py-1 text-muted-foreground">—</td></tr>}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
                {dg.replaced.length > 0 && (
                  <div className="rounded-md border border-dashed p-2 text-[11px] space-y-0.5" data-testid="api-costs-decision-replaced">
                    <div className="font-medium">What it replaced — an ESTIMATE, not a saving claim</div>
                    {dg.replaced.map(r => (
                      <div key={r.purpose} className="text-muted-foreground" title={r.basis}>
                        <code className="font-mono">{r.purpose}</code>: {r.avoided.toLocaleString()} {r.unit}{r.avoided === 1 ? '' : 's'} × {r.meanRunUsd === null ? 'no comparable runs in the window' : `${fmtUsd(r.meanRunUsd)} mean run (n=${r.runsSampled})`} {r.estimateUsd === null ? '' : `≈ ${fmtUsd(r.estimateUsd)}`}
                      </div>
                    ))}
                  </div>
                )}
                <p className="text-[10px] text-muted-foreground">
                  TypeSafe Jev priced at ${dg.pricing.typesafe.usdPerMTokIn}/M input, ${dg.pricing.typesafe.usdPerMTokOut}/M output ({dg.pricing.typesafe.source === 'env' ? `${dg.pricing.envIn} override` : <a className="underline" href={dg.pricing.typesafe.url} target="_blank" rel="noreferrer">vendor list price</a>}); the DeepSeek readout at its list rate; a self-hosted decision model at the registry price you set on the endpoint. Memo hits cost nothing and are not counted as calls. Spend attributes to the chat the decision served, else to the synthetic <code className="font-mono">decision-gate</code> session (excluded from per-user rows).
                </p>
              </div>
            );
          })()}

          {/* Per-user spend — who is spending what, and on which surface */}
          <div className="rounded-lg border bg-card p-5 space-y-3">
            <h3 className="text-sm font-semibold flex items-center gap-2">
              <Users className="size-4 text-ink-2" />
              Per-User Spend ({apiCosts.spendWindowDays}d)
            </h3>
            {apiCosts.perUser.length > 0 ? (
              <div className="max-h-60 overflow-y-auto rounded-md border">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="bg-muted/50 text-muted-foreground sticky top-0">
                      <th className="text-left px-3 py-1.5 font-medium">User</th>
                      <th className="text-right px-3 py-1.5 font-medium">Total</th>
                      <th className="text-right px-3 py-1.5 font-medium">Coding</th>
                      <th className="text-right px-3 py-1.5 font-medium">Chat</th>
                    </tr>
                  </thead>
                  <tbody>
                    {apiCosts.perUser.map(u => (
                      <tr key={u.userId ?? '(deleted)'} className="border-t">
                        <td className="px-3 py-1.5">{u.email}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums font-medium">${u.totalUsd.toFixed(2)}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums">${u.codingUsd.toFixed(2)}</td>
                        <td className="px-3 py-1.5 text-right tabular-nums">${u.chatUsd.toFixed(2)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="text-xs text-muted-foreground">No recorded spend in this window.</div>
            )}
            <p className="text-[10px] text-muted-foreground">
              Recorded spend since {apiCosts.spendRecordedSince}; telemetry retention 30d (spend window clamps at {apiCosts.spendWindowDays}d).
              Per-model $ is a list-price estimate from recorded tokens; the headline total is recorded spend.
              Machine-triggered runs: ${apiCosts.triggerSpend.machine.toFixed(2)} · scheduled: ${apiCosts.triggerSpend.schedule.toFixed(2)} · hook wakes: ${apiCosts.triggerSpend.hook.toFixed(2)} · user-triggered: ${apiCosts.triggerSpend.user.toFixed(2)}{typeof apiCosts.triggerSpend.decision === 'number' ? ` · decision gate: $${apiCosts.triggerSpend.decision.toFixed(4)}` : ''}.
              Utility/background calls (titles, digests) are unmetered.
            </p>
          </div>

          {/* Mode breakdown */}
          <div className="rounded-lg border bg-card p-5 space-y-3">
            <h3 className="text-sm font-semibold">Query Mode Distribution</h3>
            <div className="grid grid-cols-3 gap-3">
              {Object.entries(apiCosts.modeCounts).map(([mode, count]) => (
                <div key={mode} className="rounded-md bg-muted/40 p-3 text-center">
                  <div className="text-lg font-bold tabular-nums">{count.toLocaleString()}</div>
                  <div className="text-[10px] text-muted-foreground capitalize">{mode.replace('_', ' ')}</div>
                </div>
              ))}
            </div>
          </div>

          {/* Daily trend */}
          {apiCosts.dailyTrend.length > 0 && (
            <div className="rounded-lg border bg-card p-5 space-y-3">
              <h3 className="text-sm font-semibold">Daily Query Volume</h3>
              <div className="max-h-60 overflow-y-auto overflow-x-auto rounded-md border">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="bg-muted/50 text-muted-foreground sticky top-0">
                      <th className="text-left px-3 py-1.5 font-medium">Date</th>
                      <th className="text-right px-3 py-1.5 font-medium">Queries</th>
                      <th className="px-3 py-1.5 font-medium">Volume</th>
                    </tr>
                  </thead>
                  <tbody>
                    {apiCosts.dailyTrend.slice().reverse().map(d => {
                      const maxTotal = Math.max(...apiCosts.dailyTrend.map(x => x.total));
                      const pct = maxTotal > 0 ? (d.total / maxTotal) * 100 : 0;
                      return (
                        <tr key={d.date} className="border-t">
                          <td className="px-3 py-1.5 font-mono">{d.date}</td>
                          <td className="text-right px-3 py-1.5 tabular-nums font-medium">{d.total}</td>
                          <td className="px-3 py-1.5">
                            <div className="h-2 rounded-full bg-muted overflow-hidden w-full">
                              <div className="h-full rounded-full bg-brand-accent" style={{ width: `${pct}%` }} />
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* MODEL ENDPOINTS (Digby Edge — custom OpenAI-compatible registry)
          + MODEL ROLES (which model serves each named seat of the experience)
          + AI SERVING PLANS + DECISION GATE (advanced) */}
      {section === 'endpoints' && (
        <div className="space-y-6">
          <div
            role="tablist"
            aria-label="Models and endpoints views"
            data-testid="endpoints-subtabs"
            className="flex flex-wrap items-center gap-1.5 border-b pb-3"
          >
            {([
              { id: 'endpoints' as const, label: 'Endpoints', icon: Cable },
              { id: 'roles' as const, label: 'Model roles', icon: Layers },
              { id: 'plans' as const, label: 'Serving plans', icon: KeyRound },
              { id: 'decision' as const, label: 'Decision gate', icon: ShieldCheck, badge: 'Advanced' },
            ]).map(tab => {
              const Icon = tab.icon;
              const active = endpointsTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-testid={`endpoints-subtab-${tab.id}`}
                  onClick={() => setEndpointsTab(tab.id)}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors',
                    active
                      ? 'bg-brand-accent/15 text-brand-text border border-brand-accent/30'
                      : 'text-muted-foreground hover:text-foreground hover:bg-muted/60 border border-transparent',
                  )}
                >
                  <Icon className="size-3.5 shrink-0" />
                  <span>{tab.label}</span>
                  {tab.badge && (
                    <Badge variant="outline" className="text-[10px] px-1.5 py-0 font-normal">
                      {tab.badge}
                    </Badge>
                  )}
                </button>
              );
            })}
          </div>
          {endpointsTab === 'endpoints' && <ModelEndpointsSection />}
          {endpointsTab === 'roles' && <ModelRolesSection mode="roles" onOpenDecisionGate={() => setEndpointsTab('decision')} />}
          {endpointsTab === 'plans' && <ServingPlansPanel />}
          {endpointsTab === 'decision' && <ModelRolesSection mode="decision" />}
        </div>
      )}

      {/* CONNECTED INSTANCES (Digby Edge — paired edge instances, cloud side) */}
      {section === 'instances' && (
        <div className="max-w-sm">
          <p className="text-xs text-muted-foreground mb-2">
            Self-hosted Digby instances paired to this one. Expand an instance to browse its chats; the full browser lives at /instances.
          </p>
          <div className="rounded-xl border bg-card">
            <ConnectedInstancesSection />
          </div>
        </div>
      )}

      {/* CLOUD LINK (Digby Edge — this instance paired TO a cloud, edge side) */}
      {section === 'cloud' && <CloudLinkSection />}
      {section === 'work-sources' && <WorkSourcesSection />}

      {/* BRANDING PACKS (Phase 2 Cloud, todo 61dc8aaf) — seasonal/holiday skins
          an admin puts on and takes off at runtime; no rebuild, no fork. */}
      {section === 'branding' && <BrandingPacksSection />}
      {section === 'org-branding' && <OrgBrandingSection />}
      {section === 'workspaces' && <OrgAdminSection token={accessToken} />}
      {section === 'licence' && <LicenceSection />}
      {section === 'phone' && <TelephonyAdminSection />}

      {/* SETUP (self-host setup hardening 2026-10-20): what this instance has configured + how to fix each gap */}
      {section === 'setup' && <SetupSection />}

      {/* SETTINGS */}
      {section === 'settings' && (
        <div className="space-y-6">
          {/* Core everyday instance settings */}
          <WebSearchSection />

          {/* Supervisors — the fleet / project supervisor OFF switches (owner 2026-09-26) */}
          <SupervisorsSection />

          {/* Deep Research Daily Limit */}
          <div className="rounded-lg border bg-card p-5 space-y-4">
            <div className="flex items-center gap-2">
              <Zap className="size-4 text-warn-ink" />
              <h3 className="text-sm font-semibold">Deep Research Daily Limit</h3>
            </div>
            <p className="text-xs text-muted-foreground">
              Max deep research queries per user per day. Resets at midnight UTC.
            </p>
            <div className="flex items-center gap-3">
              <input type="number" min={0} max={1000} value={editLimit}
                onChange={(e) => setEditLimit(e.target.value)}
                className="w-24 rounded-md border bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-accent" />
              <span className="text-xs text-muted-foreground">/ user / day</span>
              <button onClick={handleSaveLimit} disabled={saving || editLimit === currentLimit}
                className={cn('flex items-center gap-1.5 rounded-md px-3 py-2 text-xs font-medium transition-colors',
                  editLimit !== currentLimit ? 'bg-brand text-brand-foreground hover:bg-brand-hover' : 'bg-muted text-muted-foreground cursor-not-allowed')}>
                {saving ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                Save
              </button>
            </div>
            {editLimit !== currentLimit && (
              <p className="text-xs text-warn-ink">Current: {currentLimit} &rarr; New: {editLimit}</p>
            )}
          </div>

          {/* Progressive disclosure: advanced / developer / internal system panels stay collapsed by default */}
          <details
            className="rounded-xl border bg-card/60"
            data-testid="admin-advanced-settings"
          >
            <summary className="cursor-pointer select-none px-5 py-4 flex items-center justify-between gap-3">
              <div className="space-y-0.5">
                <div className="text-sm font-semibold">Advanced &amp; developer settings</div>
                <p className="text-xs text-muted-foreground">
                  Debug view, routing policy, coding worker roles, plugins, skill registry, execution workspaces, training exports, and raw system keys.
                </p>
              </div>
              <Badge variant="outline" className="text-[10px] shrink-0 font-normal">8 panels</Badge>
            </summary>
            <div className="px-5 pb-5 pt-2 space-y-6 border-t">
              {/* Debug mode — this admin's full view vs the minimal view users see (owner 2026-10-16) */}
              <DebugModeSection />

              {/* Depth policy — the always-Auto switch patience_auto_only (audit 2026-09-26) */}
              <PatienceAutoOnlySection />

              {/* Worker roles — the coding agent's delegated worker definitions: overrides + custom roles (ENG-8) */}
              <CodingRolesSection />

              {/* Plugins — the instance plugins in the server's plugin directory: hooks + tools, enable / disable (ENG-9) */}
              <PluginsSection />

              {/* Skill registry — publish signed skills, import signed bundles (no network), the trusted keys, scan findings with override, revoke (ENG-20) */}
              <SkillRegistrySection />

              {/* Workspaces — where coding runs execute: Docker / SSH / Kubernetes / remote runner targets, network-off, sandbox runtime (ENG-11, SEC-9) */}
              <WorkspacesSection />

              {/* Training data — export finished runs as training trajectories to this server's disk (ENG-17) */}
              <TrainingDataSection />

              {/* All Settings */}
              <div className="rounded-lg border bg-card p-5 space-y-4">
                <div className="flex items-center gap-2">
                  <Settings className="size-4 text-muted-foreground" />
                  <h3 className="text-sm font-semibold">All System Settings</h3>
                </div>
                {Object.keys(settings).length === 0 ? (
                  <p className="text-xs text-muted-foreground">No settings configured.</p>
                ) : (
                  <div className="space-y-2">
                    {Object.entries(settings).map(([key, value]) => (
                      <div key={key} className="flex items-center justify-between rounded-md bg-muted/40 px-3 py-2">
                        <code className="text-xs font-mono text-muted-foreground">{key}</code>
                        <span className="text-sm font-medium">{value}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </details>
        </div>
      )}
    </div>
  );
}
