'use client';

/**
 * Account → Approvals → Capped checkout limits (Phase 5C).
 *
 * Progressive disclosure by default:
 *  - Collapsed when disabled, showing a single scannable status summary
 *    ("Off — Digby cannot authorize payments") or active caps & pending count.
 *  - Expanding reveals the opt-in toggle, bounded per-tx (<= $500) / daily
 *    (<= $1,000) caps, merchant allowlist, honest notice when the server's
 *    card-issuing rail is unconfigured, and pending checkout requests with
 *    1-tap Approve / Deny.
 *  - Every user-visible string comes from the `telephony` i18n catalog.
 *  - Uses Phase-3 semantic Tailwind tokens only.
 */

import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronDown, ChevronRight, CreditCard, Loader2, X } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n/client';
import {
  commerceApi,
  commerceErrorCode,
  commerceErrorMessage,
  formatCommerceAmount,
  parseMerchantLines,
  type CappedCheckoutPolicy,
  type CappedCheckoutPolicyView,
  type CheckoutAuthorizationRequest,
  type CommerceCurrency,
} from '@/lib/api/commerce';

const INPUT =
  'w-full rounded-md border border-border bg-transparent px-2.5 py-1.5 text-sm outline-none focus:border-brand-ring ' +
  'aria-[invalid=true]:border-destructive';
const BTN_PRIMARY =
  'inline-flex items-center gap-1.5 rounded-md bg-brand px-3 py-1.5 text-xs font-medium text-brand-foreground disabled:opacity-40';
const BTN_GHOST =
  'inline-flex items-center gap-1.5 rounded-md border border-border px-2.5 py-1.5 text-xs hover:bg-muted disabled:opacity-40';

const DEFAULT_POLICY_VIEW: CappedCheckoutPolicyView = {
  policy: {
    enabled: false,
    perTxLimitCents: 0,
    dailyLimitCents: 0,
    currency: 'CAD',
    allowedMerchants: [],
    updatedAt: null,
  },
  dailySpentCents: 0,
  dailyRemainingCents: 0,
  railConfigured: false,
  limits: {
    maxPerTxCents: 50_000,
    maxDailyCents: 100_000,
    maxAllowedMerchants: 50,
  },
};

export interface CommerceLimitsDraft {
  enabled: boolean;
  currency: CommerceCurrency;
  perTxDollars: string;
  dailyDollars: string;
  merchantsText: string;
}

export function policyToDraft(p: CappedCheckoutPolicy): CommerceLimitsDraft {
  return {
    enabled: p.enabled,
    currency: p.currency,
    perTxDollars: p.perTxLimitCents > 0 ? (p.perTxLimitCents / 100).toFixed(2).replace(/\.00$/, '') : '0',
    dailyDollars: p.dailyLimitCents > 0 ? (p.dailyLimitCents / 100).toFixed(2).replace(/\.00$/, '') : '0',
    merchantsText: p.allowedMerchants.join('\n'),
  };
}

export function dollarsToCents(raw: string): number {
  const cleaned = String(raw ?? '').replace(/[^0-9.]/g, '').trim();
  if (!cleaned) return 0;
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed) || parsed < 0) return -1;
  return Math.round(parsed * 100);
}

export interface CommerceLimitsViewProps {
  view: CappedCheckoutPolicyView;
  requests: CheckoutAuthorizationRequest[];
  expanded: boolean;
  draft: CommerceLimitsDraft;
  loadError: boolean;
  saving: boolean;
  formError: string | null;
  busyRequestId: string | null;
  busyAction: 'approve' | 'deny' | null;
  onToggleExpanded: () => void;
  onRetry: () => void;
  onDraftChange: (patch: Partial<CommerceLimitsDraft>) => void;
  onSavePolicy: () => void;
  onApproveRequest: (id: string) => void;
  onDenyRequest: (id: string) => void;
}

/** Pure presentational view (also used by SSR i18n render checks). */
export function CommerceLimitsView({
  view,
  requests,
  expanded,
  draft,
  loadError,
  saving,
  formError,
  busyRequestId,
  busyAction,
  onToggleExpanded,
  onRetry,
  onDraftChange,
  onSavePolicy,
  onApproveRequest,
  onDenyRequest,
}: CommerceLimitsViewProps) {
  const t = useT('telephony');
  const ids = useId();
  const { policy, dailySpentCents, dailyRemainingCents, railConfigured, limits } = view;
  const pendingCount = requests.filter((r) => r.status === 'pending_approval').length;

  const statusLine = policy.enabled
    ? `${t('commerceSummaryOn', {
        perTx: formatCommerceAmount(policy.perTxLimitCents, policy.currency),
        daily: formatCommerceAmount(policy.dailyLimitCents, policy.currency),
      })} · ${t('commerceMerchantCount', { count: policy.allowedMerchants.length })}`
    : t('commerceSummaryOff');

  return (
    <section
      aria-labelledby={`${ids}-heading`}
      data-commerce-limits-section
      data-commerce-enabled={policy.enabled ? 'true' : 'false'}
      className="rounded-xl border border-border"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <CreditCard className="size-3.5 text-brand-accent" aria-hidden="true" />
            <h3 id={`${ids}-heading`} className="text-xs font-semibold text-foreground">
              {t('commerceTitle')}
            </h3>
            {pendingCount > 0 && (
              <span
                data-commerce-pending-badge
                className="rounded bg-brand-soft px-1.5 py-0.5 text-[11px] font-medium text-foreground"
              >
                {t('commercePendingBadge', { count: pendingCount })}
              </span>
            )}
          </div>
          <p data-commerce-status className="mt-0.5 text-[11.5px] text-muted-foreground">
            {statusLine}
          </p>
        </div>

        <button
          type="button"
          data-commerce-toggle
          aria-expanded={expanded}
          aria-controls={`${ids}-panel`}
          onClick={onToggleExpanded}
          className={BTN_GHOST}
        >
          {expanded ? <ChevronDown className="size-3.5" aria-hidden="true" /> : <ChevronRight className="size-3.5" aria-hidden="true" />}
          {expanded ? t('commerceCollapse') : t('commerceExpand')}
        </button>
      </div>

      {expanded && (
        <div id={`${ids}-panel`} data-commerce-panel className="space-y-4 border-t border-border px-3.5 py-3.5">
          <p className="text-[11.5px] text-muted-foreground">{t('commerceIntro')}</p>

          {loadError && (
            <div role="alert" data-commerce-load-error className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs">
              <span className="text-destructive">{t('commerceLoadError')}</span>
              <button type="button" onClick={onRetry} className={BTN_GHOST}>
                {t('commerceRetry')}
              </button>
            </div>
          )}

          {!railConfigured && (
            <div
              data-commerce-rail-notice
              className="flex items-start gap-2 rounded-lg border border-border bg-muted/50 px-3 py-2.5 text-xs"
            >
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
              <div>
                <p className="font-medium text-foreground">{t('commerceRailNoticeTitle')}</p>
                <p className="mt-0.5 text-[11.5px] text-muted-foreground">{t('commerceRailNoticeBody')}</p>
              </div>
            </div>
          )}

          {policy.enabled && (
            <p data-commerce-spend-summary className="text-[11.5px] text-muted-foreground tabular-nums">
              {t('commerceSpentSummary', {
                spent: formatCommerceAmount(dailySpentCents, policy.currency),
                remaining: formatCommerceAmount(dailyRemainingCents, policy.currency),
              })}
            </p>
          )}

          <form
            data-commerce-policy-form
            onSubmit={(e) => {
              e.preventDefault();
              onSavePolicy();
            }}
            noValidate
            className="space-y-3"
          >
            <label className="flex cursor-pointer items-start gap-2.5 text-xs">
              <input
                type="checkbox"
                data-commerce-enable-checkbox
                checked={draft.enabled}
                onChange={(e) => onDraftChange({ enabled: e.target.checked })}
                className="mt-0.5 accent-brand-accent"
              />
              <span className="flex flex-col">
                <span className="font-medium text-foreground">{t('commerceEnableLabel')}</span>
                <span className="text-[11.5px] text-muted-foreground">{t('commerceEnableHint')}</span>
              </span>
            </label>

            <div className="grid gap-3 sm:grid-cols-3">
              <div>
                <label htmlFor={`${ids}-currency`} className="mb-1 block text-xs font-medium text-foreground">
                  {t('commerceCurrencyLabel')}
                </label>
                <select
                  id={`${ids}-currency`}
                  data-commerce-currency
                  value={draft.currency}
                  onChange={(e) => onDraftChange({ currency: e.target.value === 'USD' ? 'USD' : 'CAD' })}
                  className={INPUT}
                >
                  <option value="CAD">{t('commerceCurrencyCad')}</option>
                  <option value="USD">{t('commerceCurrencyUsd')}</option>
                </select>
              </div>

              <div>
                <label htmlFor={`${ids}-pertx`} className="mb-1 block text-xs font-medium text-foreground">
                  {t('commercePerTxLabel', { max: formatCommerceAmount(limits.maxPerTxCents, draft.currency) })}
                </label>
                <input
                  id={`${ids}-pertx`}
                  data-commerce-pertx
                  type="number"
                  inputMode="decimal"
                  min={0}
                  max={limits.maxPerTxCents / 100}
                  step="1"
                  value={draft.perTxDollars}
                  onChange={(e) => onDraftChange({ perTxDollars: e.target.value })}
                  className={INPUT}
                />
              </div>

              <div>
                <label htmlFor={`${ids}-daily`} className="mb-1 block text-xs font-medium text-foreground">
                  {t('commerceDailyLabel', { max: formatCommerceAmount(limits.maxDailyCents, draft.currency) })}
                </label>
                <input
                  id={`${ids}-daily`}
                  data-commerce-daily
                  type="number"
                  inputMode="decimal"
                  min={0}
                  max={limits.maxDailyCents / 100}
                  step="1"
                  value={draft.dailyDollars}
                  onChange={(e) => onDraftChange({ dailyDollars: e.target.value })}
                  className={INPUT}
                />
              </div>
            </div>

            <div>
              <label htmlFor={`${ids}-merchants`} className="mb-1 block text-xs font-medium text-foreground">
                {t('commerceMerchantsLabel')}
              </label>
              <textarea
                id={`${ids}-merchants`}
                data-commerce-merchants
                rows={3}
                value={draft.merchantsText}
                placeholder={t('commerceMerchantsPlaceholder')}
                onChange={(e) => onDraftChange({ merchantsText: e.target.value })}
                className={INPUT}
              />
              <p className="mt-1 text-[11.5px] text-muted-foreground">{t('commerceMerchantsHint')}</p>
            </div>

            {formError && (
              <p role="alert" data-commerce-form-error className="text-[12px] text-destructive">
                {formError}
              </p>
            )}

            <div>
              <button type="submit" disabled={saving} data-commerce-save className={BTN_PRIMARY}>
                {saving && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
                {saving ? t('commerceSaving') : t('commerceSave')}
              </button>
            </div>
          </form>

          <div className="space-y-2 border-t border-border pt-3">
            <h4 className="text-xs font-semibold text-foreground">{t('commerceRequestsTitle')}</h4>
            {requests.length === 0 ? (
              <p data-commerce-requests-empty className="text-xs text-muted-foreground">
                {t('commerceRequestsEmpty')}
              </p>
            ) : (
              <ul data-commerce-requests-list className="space-y-2">
                {requests.map((req) => {
                  const isBusy = busyRequestId === req.id;
                  const statusLabel = req.status === 'approved'
                    ? t('commerceStatusApproved')
                    : req.status === 'denied'
                      ? t('commerceStatusDenied')
                      : t('commerceStatusPending');
                  return (
                    <li
                      key={req.id}
                      data-commerce-request={req.id}
                      data-commerce-request-status={req.status}
                      className="rounded-lg border border-border px-3 py-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium text-foreground">{req.merchant}</span>
                            <span className="font-mono text-foreground tabular-nums">
                              {formatCommerceAmount(req.amountCents, req.currency)}
                            </span>
                            <span
                              className={cn(
                                'rounded px-1.5 py-0.5 text-[11px] font-medium',
                                req.status === 'approved'
                                  ? 'bg-success-soft text-success'
                                  : req.status === 'denied'
                                    ? 'bg-muted text-muted-foreground'
                                    : 'bg-brand-soft text-foreground',
                              )}
                            >
                              {statusLabel}
                            </span>
                          </div>
                          <p className="mt-1 break-words text-[11.5px] text-muted-foreground">{req.reason}</p>
                          {req.token && (
                            <p data-commerce-token={req.id} className="mt-1 font-mono text-[11px] text-muted-foreground">
                              {t('commerceTokenSummary', { last4: req.token.last4, tokenId: req.token.checkoutTokenId })}
                            </p>
                          )}
                        </div>

                        {req.status === 'pending_approval' && (
                          <div className="flex shrink-0 items-center gap-1.5">
                            <button
                              type="button"
                              disabled={isBusy}
                              data-commerce-approve={req.id}
                              onClick={() => onApproveRequest(req.id)}
                              className={BTN_PRIMARY}
                            >
                              {isBusy && busyAction === 'approve'
                                ? <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                                : <Check className="size-3" aria-hidden="true" />}
                              {isBusy && busyAction === 'approve' ? t('commerceApproving') : t('commerceApprove')}
                            </button>
                            <button
                              type="button"
                              disabled={isBusy}
                              data-commerce-deny={req.id}
                              onClick={() => onDenyRequest(req.id)}
                              className={BTN_GHOST}
                            >
                              {isBusy && busyAction === 'deny'
                                ? <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                                : <X className="size-3" aria-hidden="true" />}
                              {isBusy && busyAction === 'deny' ? t('commerceDenying') : t('commerceDeny')}
                            </button>
                          </div>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

export function CommerceLimitsSection() {
  const t = useT('telephony');
  const [view, setView] = useState<CappedCheckoutPolicyView>(DEFAULT_POLICY_VIEW);
  const [requests, setRequests] = useState<CheckoutAuthorizationRequest[]>([]);
  const [draft, setDraft] = useState<CommerceLimitsDraft>(() => policyToDraft(DEFAULT_POLICY_VIEW.policy));
  const [expanded, setExpanded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [busyRequestId, setBusyRequestId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<'approve' | 'deny' | null>(null);
  // Unmount guard: an async settle after unmount must never touch state — a
  // post-teardown setState still reaches React's scheduler, which read `window`
  // and threw "ReferenceError: window is not defined" (ApprovalsTab.test flake).
  const mountedRef = useRef(true);

  const load = useCallback(async () => {
    setLoadError(false);
    try {
      const [policyView, reqRes] = await Promise.all([
        commerceApi.getPolicy(),
        commerceApi.listRequests(),
      ]);
      if (!mountedRef.current) return;
      setView(policyView);
      setDraft(policyToDraft(policyView.policy));
      setRequests(reqRes.requests);
    } catch {
      if (mountedRef.current) setLoadError(true);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void load();
    return () => { mountedRef.current = false; };
  }, [load]);

  const savePolicy = async () => {
    setFormError(null);
    const perTxLimitCents = dollarsToCents(draft.perTxDollars);
    const dailyLimitCents = dollarsToCents(draft.dailyDollars);
    const allowedMerchants = parseMerchantLines(draft.merchantsText);

    if (
      perTxLimitCents < 0
      || dailyLimitCents < 0
      || perTxLimitCents > view.limits.maxPerTxCents
      || dailyLimitCents > view.limits.maxDailyCents
    ) {
      setFormError(
        t('commerceValidationMaxCaps', {
          maxPerTx: formatCommerceAmount(view.limits.maxPerTxCents, draft.currency),
          maxDaily: formatCommerceAmount(view.limits.maxDailyCents, draft.currency),
        }),
      );
      return;
    }
    if (draft.enabled) {
      if (perTxLimitCents <= 0 || dailyLimitCents <= 0) {
        setFormError(t('commerceValidationEnableCaps'));
        return;
      }
      if (perTxLimitCents > dailyLimitCents) {
        setFormError(t('commerceValidationPerTxOverDaily'));
        return;
      }
      if (allowedMerchants.length === 0) {
        setFormError(t('commerceValidationMerchantsRequired'));
        return;
      }
    } else if (dailyLimitCents > 0 && perTxLimitCents > dailyLimitCents) {
      setFormError(t('commerceValidationPerTxOverDaily'));
      return;
    }

    setSaving(true);
    try {
      const updated = await commerceApi.updatePolicy({
        enabled: draft.enabled,
        perTxLimitCents,
        dailyLimitCents,
        currency: draft.currency,
        allowedMerchants,
      });
      if (!mountedRef.current) return;
      setView(updated);
      setDraft(policyToDraft(updated.policy));
      toast.success(t('commerceSavedToast'));
    } catch (err) {
      if (!mountedRef.current) return;
      const msg = commerceErrorMessage(err, t('commerceSaveFailed'));
      setFormError(msg);
      toast.error(msg);
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const approveRequest = async (id: string) => {
    setBusyRequestId(id);
    setBusyAction('approve');
    try {
      const updated = await commerceApi.approveRequest(id);
      if (!mountedRef.current) return;
      setRequests((cur) => cur.map((r) => (r.id === id ? updated : r)));
      const policyView = await commerceApi.getPolicy().catch(() => null);
      if (!mountedRef.current) return;
      if (policyView) setView(policyView);
      toast.success(t('commerceApprovedToast'));
    } catch (err) {
      if (!mountedRef.current) return;
      const code = commerceErrorCode(err);
      const msg = code === 'PAYMENT_RAIL_NOT_CONFIGURED'
        ? t('commerceRailError')
        : commerceErrorMessage(err, t('commerceActionFailed'));
      toast.error(msg);
    } finally {
      if (mountedRef.current) {
        setBusyRequestId(null);
        setBusyAction(null);
      }
    }
  };

  const denyRequest = async (id: string) => {
    setBusyRequestId(id);
    setBusyAction('deny');
    try {
      const updated = await commerceApi.denyRequest(id);
      if (!mountedRef.current) return;
      setRequests((cur) => cur.map((r) => (r.id === id ? updated : r)));
      toast.message(t('commerceDeniedToast'));
    } catch (err) {
      if (!mountedRef.current) return;
      toast.error(commerceErrorMessage(err, t('commerceActionFailed')));
    } finally {
      if (mountedRef.current) {
        setBusyRequestId(null);
        setBusyAction(null);
      }
    }
  };

  return (
    <CommerceLimitsView
      view={view}
      requests={requests}
      expanded={expanded}
      draft={draft}
      loadError={loadError}
      saving={saving}
      formError={formError}
      busyRequestId={busyRequestId}
      busyAction={busyAction}
      onToggleExpanded={() => setExpanded((v) => !v)}
      onRetry={() => void load()}
      onDraftChange={(patch) => setDraft((cur) => ({ ...cur, ...patch }))}
      onSavePolicy={() => void savePolicy()}
      onApproveRequest={(id) => void approveRequest(id)}
      onDenyRequest={(id) => void denyRequest(id)}
    />
  );
}

export default CommerceLimitsSection;
