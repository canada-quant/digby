'use client';

/**
 * LicenceSection — Account → Admin → Licence (Phase 3 Enterprise, todo 63514e72).
 *
 * The CUSTOMER-facing licence surface. Before this panel the licence existed
 * only as shell + API (`GET /orgs/:orgId/licence`), which meant a self-hosted
 * administrator had to be told the API URL to find out what they had bought —
 * gap #3 in `docs/SUPPORT_RUNBOOK.md` §"Gaps".
 *
 * THE ONE FACT THIS PANEL EXISTS TO TELL THE TRUTH ABOUT:
 *
 *   **No licence is a complete product.** An instance with no licence row has
 *   every entitlement, unlimited seats and nothing gated (`resolveLicence`
 *   returns `NO_LICENCE`). So `unlicensed` renders as a calm, informational
 *   state — never an error, never a red badge, never "unlock features". Support
 *   gets this backwards more than anything else on the platform, and a UI that
 *   shouted "UNLICENSED" would actively cause that mistake. It says what is
 *   true: nothing is gated, and a licence adds support terms and a seat cap.
 *
 * The workflow mirrors the server's deliberate split:
 *   PASTE → PREVIEW (verify, writes nothing) → INSTALL (irreversible) → UNINSTALL
 * Preview and install are separate buttons because collapsing them is how a
 * token minted for the wrong tenant gets installed.
 *
 * Roles: reads need `licence:read` (OWNER/ADMIN/BILLING — the payer must see
 * seats and support terms); install/uninstall need `licence:manage` (OWNER
 * alone). A non-owner sees the state and a clear note that changing it is the
 * owner's call, rather than a button that 403s.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import {
  AlertTriangle,
  Check,
  CreditCard,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import { LoadErrorState } from '@/components/ui/load-error-state';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { useCurrentOrg } from '@/lib/use-current-org';
import {
  OrgLicenceRequestError,
  SUPPORT_TIER_LABELS,
  VERDICT_COPY,
  orgLicenceApi,
  type LicenceEntitlementsView,
  type LicencePreview,
  type LicenceSummary,
} from '@/lib/api/org-licence';

/** Entitlement labels an operator recognises, with the fallback being the raw
 *  key so a newly-added entitlement is visible before it is prettified. */
const ENTITLEMENT_LABELS: Record<string, string> = {
  'sso.saml': 'SAML single sign-on',
  'sso.oidc': 'OIDC single sign-on',
  'scim.provisioning': 'SCIM user provisioning',
  'audit.siem': 'SIEM / webhook audit export',
  'audit.export': 'Audit log read + export',
  'rbac.advanced': 'Advanced org roles',
  'branding.whitelabel': 'White-label branding',
  'deployment.airgap': 'Air-gapped deployment',
};

const entitlementLabel = (key: string): string => ENTITLEMENT_LABELS[key] ?? key;

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleDateString(undefined, {
      year: 'numeric', month: 'short', day: 'numeric',
    });
  } catch {
    return iso;
  }
}

/** The state badge. `unlicensed` is deliberately `secondary` (neutral), not
 *  `warning` — see the file header. */
function StateBadge({ summary }: { summary: LicenceSummary }) {
  if (summary.state === 'unlicensed') {
    return <Badge variant="secondary">No licence — everything available</Badge>;
  }
  if (summary.state === 'degraded') {
    return <Badge variant="warning">Needs attention</Badge>;
  }
  const expiry = summary.daysUntilExpiry;
  if (typeof expiry === 'number' && expiry <= 30) {
    return <Badge variant="warning">Licensed — expires in {expiry} day(s)</Badge>;
  }
  return <Badge variant="success">Licensed</Badge>;
}

export function LicenceSection() {
  const { orgId, orgName, error: orgError } = useCurrentOrg();

  const [summary, setSummary] = useState<LicenceSummary | null>(null);
  const [ents, setEnts] = useState<LicenceEntitlementsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [token, setToken] = useState('');
  const [preview, setPreview] = useState<LicencePreview | null>(null);
  const [busy, setBusy] = useState<null | 'preview' | 'install' | 'remove'>(null);
  const [manageError, setManageError] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const load = useCallback(async (id: string) => {
    setLoading(true);
    setLoadError(null);
    try {
      const [s, e] = await Promise.all([
        orgLicenceApi.get(id),
        // The entitlements read is a convenience; never let its failure blank
        // the licence state the operator came for.
        orgLicenceApi.entitlements(id).catch(() => null),
      ]);
      setSummary(s);
      setEnts(e);
    } catch (err: any) {
      setLoadError(err?.message ?? 'Could not read the licence.');
      setSummary(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!orgId) return;
    void load(orgId);
  }, [orgId, load]);

  const resetDraft = () => {
    setToken('');
    setPreview(null);
    setManageError(null);
  };

  const doPreview = async () => {
    if (!orgId || token.trim().length < 16) {
      setManageError('Paste the full licence token — it is longer than 16 characters.');
      return;
    }
    setBusy('preview');
    setManageError(null);
    try {
      const p = await orgLicenceApi.preview(orgId, token.trim());
      setPreview(p);
      if (!p.ok) setManageError(VERDICT_COPY[p.code] ?? 'This licence could not be verified.');
    } catch (e: any) {
      setPreview(null);
      setManageError(e?.message ?? 'Could not verify that licence token.');
    } finally {
      setBusy(null);
    }
  };

  const doInstall = async () => {
    if (!orgId) return;
    setBusy('install');
    setManageError(null);
    try {
      const s = await orgLicenceApi.install(orgId, token.trim());
      setSummary(s);
      resetDraft();
      toast.success('Licence installed.');
      void load(orgId);
    } catch (e: any) {
      setManageError(
        e instanceof OrgLicenceRequestError && e.status === 403
          ? 'Only the workspace OWNER can install a licence.'
          : (e?.message ?? 'Could not install that licence.'),
      );
    } finally {
      setBusy(null);
    }
  };

  const doRemove = async () => {
    if (!orgId) return;
    setBusy('remove');
    setManageError(null);
    try {
      const s = await orgLicenceApi.remove(orgId);
      setSummary(s);
      setConfirmRemove(false);
      toast.success('Licence removed — this workspace is back to the complete unlicensed product.');
      void load(orgId);
    } catch (e: any) {
      setManageError(
        e instanceof OrgLicenceRequestError && e.status === 403
          ? 'Only the workspace OWNER can uninstall a licence.'
          : (e?.message ?? 'Could not uninstall the licence.'),
      );
      setConfirmRemove(false);
    } finally {
      setBusy(null);
    }
  };

  if (orgError) {
    return (
      <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm">
        <p className="font-medium">Licence unavailable</p>
        <p className="mt-1 text-ink-2">{orgError}</p>
      </div>
    );
  }

  if (loading && !summary) {
    return (
      <div className="flex items-center gap-2 p-4 text-sm text-ink-2">
        <Loader2 className="h-4 w-4 animate-spin" /> Reading licence…
      </div>
    );
  }

  if (loadError && !summary) {
    return (
      <LoadErrorState
        message={loadError}
        onRetry={orgId ? () => void load(orgId) : undefined}
      />
    );
  }

  if (!summary) return null;

  const unlicensed = summary.state === 'unlicensed';
  const installable = preview?.ok === true && preview.tenantMatches;

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <CardTitle className="flex items-center gap-2 text-sm">
              <ShieldCheck className="h-4 w-4" /> Licence and support
            </CardTitle>
            <div className="flex items-center gap-2">
              <StateBadge summary={summary} />
              <Button
                size="sm"
                variant="ghost"
                onClick={() => orgId && void load(orgId)}
                disabled={loading}
                aria-label="Refresh licence"
              >
                <RefreshCw className={loading ? 'h-4 w-4 animate-spin' : 'h-4 w-4'} />
              </Button>
            </div>
          </div>
          <CardDescription>
            {orgName ? <>For <span className="font-medium text-foreground">{orgName}</span>. </> : null}
            A workspace with no licence is a complete product: every feature is available and
            seats are unlimited. A licence adds a seat cap and a support contract — it does not
            switch features on.
          </CardDescription>
        </CardHeader>

        <CardContent className="space-y-5">
          {unlicensed ? (
            <p className="rounded-md border border-border bg-muted/40 p-3 text-sm text-ink-2">
              Nothing is gated on this instance. Install a licence only if you hold an Enterprise
              contract that includes a support tier or a seat limit.
            </p>
          ) : (
            <>
              <dl className="grid gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3">
                <div>
                  <dt className="text-xs text-ink-2">Licence ID</dt>
                  <dd className="font-mono text-xs break-all">{summary.licenceId ?? '—'}</dd>
                </div>
                <div>
                  <dt className="text-xs text-ink-2">Edition</dt>
                  <dd>{summary.edition ?? '—'}</dd>
                </div>
                <div>
                  <dt className="text-xs text-ink-2">Seats</dt>
                  <dd>
                    {summary.seats.used}
                    {summary.seats.limit === null ? ' of unlimited' : ` of ${summary.seats.limit}`}
                    {summary.seats.overage > 0 ? (
                      <span className="ml-2 text-destructive">
                        {summary.seats.overage} over the cap
                      </span>
                    ) : null}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-ink-2">Expires</dt>
                  <dd>
                    {formatDate(summary.expiresAt)}
                    {typeof summary.daysUntilExpiry === 'number' ? (
                      <span className="ml-2 text-ink-2">
                        ({summary.daysUntilExpiry} day(s) left)
                      </span>
                    ) : null}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-ink-2">Support</dt>
                  <dd>
                    {SUPPORT_TIER_LABELS[summary.support.tier] ?? summary.support.tier}
                    {summary.support.slaHours !== null ? (
                      <span className="text-ink-2"> · {summary.support.slaHours}h SLA</span>
                    ) : null}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-ink-2">Support until</dt>
                  <dd>
                    {formatDate(summary.support.until)}
                    {summary.support.tier !== 'none' && !summary.support.active ? (
                      <span className="ml-2 text-destructive">lapsed</span>
                    ) : null}
                  </dd>
                </div>
              </dl>

              {summary.degraded ? (
                <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
                  <p className="flex items-center gap-2 font-medium">
                    <AlertTriangle className="h-4 w-4" /> Licence in a degraded state
                  </p>
                  {/* Reproduce the server's reason verbatim — it names the
                      verdict code, which is what support will ask for. */}
                  <p className="mt-1 text-ink-2">{summary.degradedReason ?? 'See the server logs.'}</p>
                  {summary.state === 'degraded' ? (
                    <p className="mt-1 text-ink-2">
                      Entitlements continue for up to {summary.graceDays} days after expiry. The
                      seat cap keeps enforcing throughout.
                    </p>
                  ) : null}
                </div>
              ) : null}
            </>
          )}

          <Separator />

          {/* ENTITLEMENTS — "which of the eight do we have, and which did we never buy" */}
          <div className="space-y-2">
            <h3 className="flex items-center gap-2 text-sm font-medium">
              <KeyRound className="h-4 w-4" /> Feature entitlements
            </h3>
            {ents ? (
              <>
                {ents.source === 'unlicensed' ? (
                  <p className="text-sm text-ink-2">
                    No licence: all {ents.known.length} entitlements are available because nothing
                    is gated.
                  </p>
                ) : null}
                <ul className="grid gap-1.5 text-sm sm:grid-cols-2">
                  {ents.known.map((key) => {
                    const held = ents.held.includes(key);
                    return (
                      <li key={key} className="flex items-center gap-2">
                        {held ? (
                          <Check className="h-3.5 w-3.5 shrink-0 text-success-accent" />
                        ) : (
                          <span className="h-3.5 w-3.5 shrink-0 rounded-full border border-border" />
                        )}
                        <span className={held ? '' : 'text-ink-2'}>{entitlementLabel(key)}</span>
                        {!held ? <span className="text-xs text-ink-2">— not included</span> : null}
                      </li>
                    );
                  })}
                </ul>
                {ents.source === 'grace' ? (
                  <p className="text-xs text-ink-2">
                    Showing entitlements carried through the grace window.
                  </p>
                ) : null}
              </>
            ) : (
              <p className="text-sm text-ink-2">Entitlement detail unavailable — the licence state above is unaffected.</p>
            )}
          </div>
        </CardContent>
      </Card>

      {/* CHANGE — install / replace */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm">
            <CreditCard className="h-4 w-4" />
            {unlicensed ? 'Install a licence' : 'Replace the licence'}
          </CardTitle>
          <CardDescription>
            Paste the token from your Digby contract. Verify it first — verifying writes nothing.
            Installing decides which Enterprise features this workspace may configure, so only the
            workspace OWNER can do it.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="space-y-1.5">
            <Label htmlFor="licence-token">Licence token</Label>
            <Input
              id="licence-token"
              value={token}
              onChange={(e) => { setToken(e.target.value); setPreview(null); setManageError(null); }}
              placeholder="Paste the licence token"
              spellCheck={false}
              autoComplete="off"
              className="font-mono text-xs"
            />
          </div>

          {preview ? (
            <div
              className={
                preview.ok
                  ? 'rounded-md border border-border bg-muted/40 p-3 text-sm'
                  : 'rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm'
              }
            >
              <p className="font-medium">
                {preview.ok ? (
                  <span className="flex items-center gap-2"><Check className="h-4 w-4" /> Token verifies</span>
                ) : (
                  <span className="flex items-center gap-2"><AlertTriangle className="h-4 w-4" /> Token refused</span>
                )}
              </p>
              <p className="mt-1 text-ink-2">{VERDICT_COPY[preview.code] ?? preview.code}</p>
              {!preview.tenantMatches ? (
                <p className="mt-1 text-ink-2">
                  It was issued to a different workspace, so it will be refused on install.
                </p>
              ) : null}
              {preview.licence ? (
                <p className="mt-1 text-ink-2">
                  {preview.licence.edition ?? 'Enterprise'} · {preview.licence.seats.limit ?? 'unlimited'} seats ·{' '}
                  {SUPPORT_TIER_LABELS[preview.licence.support.tier] ?? preview.licence.support.tier} support · expires{' '}
                  {formatDate(preview.licence.expiresAt)}
                </p>
              ) : null}
            </div>
          ) : null}

          {manageError ? (
            <p className="text-sm text-destructive" role="alert">{manageError}</p>
          ) : null}

          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => void doPreview()}
              disabled={busy !== null || token.trim().length === 0}
            >
              {busy === 'preview' ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Verify token
            </Button>
            <Button
              size="sm"
              onClick={() => void doInstall()}
              disabled={busy !== null || !installable}
              title={installable ? undefined : 'Verify a matching token first'}
            >
              {busy === 'install' ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              {unlicensed ? 'Install licence' : 'Replace licence'}
            </Button>
            {!unlicensed ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setConfirmRemove(true)}
                disabled={busy !== null}
              >
                <Trash2 className="mr-2 h-4 w-4" /> Uninstall
              </Button>
            ) : null}
          </div>
        </CardContent>
      </Card>

      <AlertDialog open={confirmRemove} onOpenChange={setConfirmRemove}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Uninstall this licence?</AlertDialogTitle>
            <AlertDialogDescription>
              The workspace returns to the complete unlicensed product — nothing is gated and seats
              become unlimited. Any Enterprise features that were switched on through configuration
              stay configured, but contractual support terms stop applying.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy === 'remove'}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); void doRemove(); }}
              disabled={busy === 'remove'}
            >
              {busy === 'remove' ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Uninstall
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}