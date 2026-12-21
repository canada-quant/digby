'use client';

/**
 * OrgAdminSection — the tenant (workspace) operator surface (todo 63514e72,
 * residual 2).
 *
 * ── THE GAP THIS CLOSES ────────────────────────────────────────────────────
 * The backend shipped three admin routes with tests behind them
 * (`org/org-admin.routes.ts`): list workspaces, suspend/reinstate, set a daily
 * message quota. Their own header comment states the intent — "so 'enforce the
 * free tier' and 'stop an abusive tenant' are actions an operator can actually
 * take from the app rather than from psql."
 *
 * The UI leg never landed: a repo-wide grep for `/admin/orgs` across
 * frontend/** returned ZERO callers. So the abuse kill switch and the free-tier
 * limit were reachable only by hand-crafting an authenticated API call — which
 * is exactly the state the routes were written to end. This component is that
 * missing leg.
 *
 * ── TWO SERVER RULES THIS UI MUST NOT "IMPROVE" ────────────────────────────
 * 1. A reason is REQUIRED to suspend (the route 400s without one). The form
 *    therefore cannot submit a bare suspend — the button stays disabled until
 *    the operator says why. An unattributed kill switch is not auditable, and
 *    the route logs the reason deliberately.
 * 2. `dailyMessageLimit: null` means UNLIMITED, and that is the normal
 *    self-host posture — not "no quota configured yet". It renders as
 *    "Unlimited", never as an empty cell or "0".
 *
 * ── WHAT IT DELIBERATELY DOES NOT DO ───────────────────────────────────────
 * No optimistic toggling. Suspend and quota are abuse/support actions whose
 * result must be the SERVER's answer, so each mutation re-renders from the row
 * the API returns and a failure shows the server's message instead of silently
 * flipping the badge back.
 */

import { useCallback, useEffect, useState, Fragment } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Loader2, RefreshCw, Search, Ban, CheckCircle2, Gauge, Shield, ChevronDown, ChevronRight } from 'lucide-react';
import { absoluteDate } from '@/lib/relative-time';
import { OrgGovernancePanel } from './OrgGovernancePanel';

const API = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api';

export interface AdminOrg {
  id: string;
  name: string;
  slug: string;
  plan: string | null;
  personal: boolean;
  suspended: boolean;
  suspendedReason: string | null;
  dailyMessageLimit: number | null;
  createdAt: string;
}

/** `null` is a MEANING here (unlimited), not a missing value. */
const quotaLabel = (n: number | null): string =>
  n === null || n === undefined ? 'Unlimited' : `${n}/day`;

export function OrgAdminSection({ token }: { token: string }) {
  const [orgs, setOrgs] = useState<AdminOrg[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState('');

  // Per-row drafts, keyed by org id — so editing one row never reshuffles another
  // (a single shared draft made the reason field jump between rows on refetch).
  const [reasonDraft, setReasonDraft] = useState<Record<string, string>>({});
  const [quotaDraft, setQuotaDraft] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [expandedGovOrgId, setExpandedGovOrgId] = useState<string | null>(null);

  const load = useCallback(async (search: string) => {
    setError(null);
    try {
      const qs = search.trim() ? `?q=${encodeURIComponent(search.trim())}` : '';
      const r = await fetch(`${API}/digby/admin/orgs${qs}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const body = await r.json();
      if (!r.ok || !body?.success) {
        setError(body?.message || `Could not load workspaces (HTTP ${r.status}).`);
        setOrgs([]);
        return;
      }
      setOrgs(body.data?.orgs ?? []);
    } catch (e: any) {
      setError(e?.message ?? 'Could not load workspaces.');
      setOrgs([]);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [token]);

  useEffect(() => {
    if (!token) return;
    void load('');
  }, [token, load]);

  /** Replace one row with the server's own projection of it. */
  const replaceRow = (updated: AdminOrg) =>
    setOrgs((prev) => prev.map((o) => (o.id === updated.id ? { ...o, ...updated } : o)));

  const setSuspended = async (org: AdminOrg, suspended: boolean) => {
    const reason = (reasonDraft[org.id] ?? '').trim();
    if (suspended && reason.length === 0) {
      // Client-side mirror of the server's 400: say why BEFORE the round trip.
      toast.error('A reason is required to suspend a workspace.');
      return;
    }
    setBusy(org.id);
    try {
      const r = await fetch(`${API}/digby/admin/orgs/${org.id}/suspension`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ suspended, reason: suspended ? reason : null }),
      });
      const body = await r.json();
      if (!r.ok || !body?.success) {
        toast.error(body?.message || `Could not ${suspended ? 'suspend' : 'reinstate'} that workspace.`);
        return;
      }
      replaceRow(body.data.org);
      setReasonDraft((prev) => ({ ...prev, [org.id]: '' }));
      toast.success(suspended ? 'Workspace suspended.' : 'Workspace reinstated.');
    } catch {
      toast.error(`Could not ${suspended ? 'suspend' : 'reinstate'} that workspace.`);
    } finally {
      setBusy(null);
    }
  };

  const setQuota = async (org: AdminOrg) => {
    const raw = (quotaDraft[org.id] ?? '').trim();
    // "" (or the literal word unlimited) clears the limit — the documented way
    // to restore the unlimited self-host posture. 0 is a VALID hard stop.
    let value: number | null;
    if (raw === '' || /^unlimited$/i.test(raw)) {
      value = null;
    } else {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0 || n > 100000) {
        toast.error('Quota must be a whole number between 0 and 100000, or blank for unlimited.');
        return;
      }
      value = n;
    }
    setBusy(org.id);
    try {
      const r = await fetch(`${API}/digby/admin/orgs/${org.id}/quota`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ dailyMessageLimit: value }),
      });
      const body = await r.json();
      if (!r.ok || !body?.success) {
        toast.error(body?.message || 'Could not set that quota.');
        return;
      }
      replaceRow(body.data.org);
      setQuotaDraft((prev) => ({ ...prev, [org.id]: '' }));
      toast.success(`Quota set to ${quotaLabel(body.data.org.dailyMessageLimit)}.`);
    } catch {
      toast.error('Could not set that quota.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div>
      <div className="flex items-center justify-between gap-3 mb-3">
        <h2 className="text-sm font-medium text-ink-3">Workspaces</h2>
        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="size-3.5 text-muted-foreground absolute left-2 top-1/2 -translate-y-1/2" />
            <Input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  setRefreshing(true);
                  void load(q);
                }
              }}
              placeholder="Search name or slug"
              className="h-7 pl-7 text-xs w-52"
              aria-label="Search workspaces"
            />
          </div>
          <Button
            variant="outline"
            size="sm"
            className="h-7 px-2.5 text-xs gap-1.5"
            onClick={() => {
              setRefreshing(true);
              void load(q);
            }}
            disabled={refreshing}
          >
            <RefreshCw className={`size-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            Refresh
          </Button>
        </div>
      </div>

      {loading ? (
        <Card className="border">
          <CardContent className="py-8 flex items-center justify-center">
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          </CardContent>
        </Card>
      ) : error ? (
        <Card className="border">
          <CardContent className="py-6 text-center">
            <p className="text-xs text-destructive">{error}</p>
          </CardContent>
        </Card>
      ) : orgs.length === 0 ? (
        <Card className="border">
          <CardContent className="py-8 text-center">
            <p className="text-sm text-muted-foreground">No workspaces found.</p>
          </CardContent>
        </Card>
      ) : (
        <Card className="border overflow-hidden">
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/40">
                <TableHead className="text-[11px] h-8 pl-4">Workspace</TableHead>
                <TableHead className="text-[11px] h-8">Plan</TableHead>
                <TableHead className="text-[11px] h-8">State</TableHead>
                <TableHead className="text-[11px] h-8">Quota</TableHead>
                <TableHead className="text-[11px] h-8 text-right pr-4">Controls</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {orgs.map((org) => (
                <Fragment key={org.id}>
                <TableRow className="text-xs align-top hover:bg-muted/30">
                  <TableCell className="pl-4 py-2">
                    <div className="font-medium">{org.name}</div>
                    <div className="text-[10px] text-muted-foreground font-mono">{org.slug}</div>
                    {org.personal && (
                      <Badge variant="outline" className="text-[10px] py-0 h-4 px-1.5 mt-1">
                        personal
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="py-2 text-muted-foreground">{org.plan || '—'}</TableCell>
                  <TableCell className="py-2">
                    {org.suspended ? (
                      <div>
                        <Badge
                          variant="outline"
                          className="text-[10px] py-0 h-5 px-2 bg-warn/10 text-warn-ink border-warn/40"
                        >
                          <Ban className="size-3 mr-1" />
                          suspended
                        </Badge>
                        {org.suspendedReason && (
                          <div className="text-[10px] text-muted-foreground mt-1 max-w-[180px]">
                            {org.suspendedReason}
                          </div>
                        )}
                      </div>
                    ) : (
                      <Badge
                        variant="outline"
                        className="text-[10px] py-0 h-5 px-2 bg-success-muted text-success-strong border-ok/40"
                      >
                        <CheckCircle2 className="size-3 mr-1" />
                        active
                      </Badge>
                    )}
                    <div className="text-[10px] text-muted-foreground mt-1">
                      {absoluteDate(org.createdAt, 'monthDay')}
                    </div>
                  </TableCell>
                  <TableCell className="py-2">
                    <div className="flex items-center gap-1 text-[11px]">
                      <Gauge className="size-3 text-muted-foreground" />
                      {quotaLabel(org.dailyMessageLimit)}
                    </div>
                  </TableCell>
                  <TableCell className="py-2 text-right pr-4">
                    <div className="flex flex-col items-end gap-1.5">
                      {org.suspended ? (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-6 px-2 text-[11px]"
                          disabled={busy === org.id}
                          onClick={() => void setSuspended(org, false)}
                        >
                          Reinstate
                        </Button>
                      ) : (
                        <div className="flex items-center gap-1">
                          <Input
                            value={reasonDraft[org.id] ?? ''}
                            onChange={(e) =>
                              setReasonDraft((prev) => ({ ...prev, [org.id]: e.target.value }))
                            }
                            placeholder="reason (required)"
                            aria-label={`Suspension reason for ${org.slug}`}
                            className="h-6 text-[11px] w-36"
                          />
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-6 px-2 text-[11px]"
                            disabled={busy === org.id || (reasonDraft[org.id] ?? '').trim() === ''}
                            onClick={() => void setSuspended(org, true)}
                          >
                            Suspend
                          </Button>
                        </div>
                      )}
                      <div className="flex items-center gap-1">
                        <Input
                          value={quotaDraft[org.id] ?? ''}
                          onChange={(e) =>
                            setQuotaDraft((prev) => ({ ...prev, [org.id]: e.target.value }))
                          }
                          placeholder="quota or blank"
                          aria-label={`Daily message quota for ${org.slug}`}
                          className="h-6 text-[11px] w-24"
                        />
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-6 px-2 text-[11px]"
                          disabled={busy === org.id}
                          onClick={() => void setQuota(org)}
                        >
                          Set
                        </Button>
                      </div>
                      <Button
                        size="sm"
                        variant={expandedGovOrgId === org.id ? 'secondary' : 'ghost'}
                        className="h-6 px-2 text-[11px] gap-1 text-muted-foreground"
                        aria-expanded={expandedGovOrgId === org.id}
                        onClick={() => setExpandedGovOrgId((cur) => (cur === org.id ? null : org.id))}
                      >
                        <Shield className="size-3" />
                        Governance
                        {expandedGovOrgId === org.id ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
                {expandedGovOrgId === org.id && (
                  <TableRow>
                    <TableCell colSpan={5} className="p-0">
                      <OrgGovernancePanel orgId={org.id} orgName={org.name} token={token} />
                    </TableCell>
                  </TableRow>
                )}
                </Fragment>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}

      <p className="text-[10px] text-muted-foreground mt-2">
        Suspending blocks sends for every member of that workspace but keeps their data
        readable, and it is reversible. A blank quota means unlimited, which is the
        normal self-host posture — 0 is a valid hard stop.
      </p>
    </div>
  );
}