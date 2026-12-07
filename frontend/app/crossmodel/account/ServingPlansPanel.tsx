'use client';

/**
 * Account → Admin → Endpoints → "AI serving plans" (ticket 255b8910, 2026-11-12).
 *
 * The per-provider plan→direct quota ladder, owner-facing: enter the
 * coding-plan (subscription) key and the direct pay-as-you-go key per provider
 * (Moonshot / DashScope / Z.AI / DeepSeek), set soft quota thresholds, and
 * watch the live leg per provider, today's counters and the recent failover
 * log. Keys are WRITE-ONLY (stored AES-256-GCM server-side; the view carries
 * presence + a masked preview, never a value — the model-endpoints apiKey
 * contract).
 *
 * Self-loading and self-hiding on an older backend (the AutoPoolsPanel
 * pattern): a 404 / unexpected body ⇒ null ⇒ the panel renders nothing.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { Loader2, Coins, FlaskConical, RefreshCw, PlugZap } from 'lucide-react';
import { servingPlansApi, isServingPlansView, isServingPlansCatalogsView, type ServingPlansView, type ServingPlanProviderView, type ServingPlansSaveProvider, type ServingPlansCatalogProviderView } from '@/lib/api/model-endpoints';

interface ProviderDraft {
  planKey: string;
  directKey: string;
  clearPlanKey: boolean;
  clearDirectKey: boolean;
  enabled: boolean;
  thresholds: { rpm: string; rpd: string; tpd: string };
  planBaseUrl: string;
  planModels: string;
}

/** "kimi-k3=kimi-for-coding, glm-5.3" ⇄ { 'kimi-k3': 'kimi-for-coding', 'glm-5.3': 'glm-5.3' } */
export function parsePlanModels(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of text.split(/[,\n]/)) {
    const [from, to] = part.split('=').map(x => x.trim());
    if (from) out[from] = to || from;
  }
  return out;
}

export function formatPlanModels(map: Record<string, string> | undefined): string {
  return Object.entries(map ?? {}).map(([k, v]) => (k === v ? k : `${k}=${v}`)).join(', ');
}

function draftFrom(p: ServingPlanProviderView): ProviderDraft {
  return {
    planKey: '',
    directKey: '',
    clearPlanKey: false,
    clearDirectKey: false,
    enabled: p.enabled,
    thresholds: {
      rpm: p.thresholds.rpm ? String(p.thresholds.rpm) : '',
      rpd: p.thresholds.rpd ? String(p.thresholds.rpd) : '',
      tpd: p.thresholds.tpd ? String(p.thresholds.tpd) : '',
    },
    planBaseUrl: p.planBaseUrlCustom ? (p.planBaseUrl ?? '') : '',
    planModels: formatPlanModels(p.planModels),
  };
}

function numOrNull(v: string): number | null | undefined {
  const t = v.trim();
  if (!t) return undefined;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

type PinnedSeat = NonNullable<ServingPlanProviderView['pinnedSeats']>[number];

/** "Double Checker → zai-plan:glm-5.3", with the direct id when it differs. */
function pinnedSeatLabel(x: PinnedSeat): string {
  return `${x.seat}${x.slot === 'fallback' ? ' (fallback)' : ''} → ${x.spec}${x.directModel ? ` (pay-as-you-go id: ${x.directModel})` : ''}`;
}

/** Pinned seats whose model the vendor's pay-as-you-go API serves (2026-11-25). */
function pinnedOnDirect(p: ServingPlanProviderView): PinnedSeat[] {
  return (p.pinnedSeats ?? []).filter(x => x.directLeg === 'ok');
}

/** Pinned seats with no pay-as-you-go leg. An older backend sends no verdict —
 *  those stay in this list, which is what the panel said before. */
function pinnedWithoutDirect(p: ServingPlanProviderView): PinnedSeat[] {
  return (p.pinnedSeats ?? []).filter(x => x.directLeg !== 'ok');
}

/** Why a pinned seat has no pay-as-you-go leg, in the admin's words. */
function directLegWhy(v: PinnedSeat['directLeg']): string {
  switch (v) {
    case 'not_listed': return 'the pay-as-you-go API does not list this model';
    case 'plan_only': return 'that model is coding-plan-only — the pay-as-you-go key is not entitled to serve it';
    case 'direct_refused': return 'the pay-as-you-go endpoint refused this model on the direct key';
    case 'no_direct_key': return 'no direct key is stored';
    case 'ladder_off': return 'this provider is switched off here';
    case 'catalog_unknown': return 'the pay-as-you-go model list could not be read just now';
    case 'off': return 'pay-as-you-go failover is switched off on this server';
    default: return '';
  }
}

function dirtyProviderPatch(p: ServingPlanProviderView, d: ProviderDraft): ServingPlansSaveProvider | null {
  const patch: ServingPlansSaveProvider = { envKey: p.envKey };
  let dirty = false;
  if (d.enabled !== p.enabled) { patch.enabled = d.enabled; dirty = true; }
  if (d.planKey.trim()) { patch.planKey = d.planKey.trim(); dirty = true; }
  if (d.directKey.trim()) { patch.directKey = d.directKey.trim(); dirty = true; }
  if (d.clearPlanKey && p.planKey.present) { patch.clearPlanKey = true; dirty = true; }
  if (d.clearDirectKey && p.directKey.present) { patch.clearDirectKey = true; dirty = true; }
  const th = {
    rpm: numOrNull(d.thresholds.rpm),
    rpd: numOrNull(d.thresholds.rpd),
    tpd: numOrNull(d.thresholds.tpd),
  };
  const stored = p.thresholds;
  const thChanged = (th.rpm ?? undefined) !== stored.rpm || (th.rpd ?? undefined) !== stored.rpd || (th.tpd ?? undefined) !== stored.tpd;
  if (thChanged) {
    // null clears (empty input); a value sets it. Undefined = untouched — but
    // the draft always carries every field, so send only the CHANGED ones.
    const payload: Record<string, number> = {};
    if (th.rpm !== undefined) payload.rpm = th.rpm as number;
    if (th.rpd !== undefined) payload.rpd = th.rpd as number;
    if (th.tpd !== undefined) payload.tpd = th.tpd as number;
    patch.thresholds = Object.keys(payload).length ? payload : null;
    dirty = true;
  }
  const storedUrl = p.planBaseUrlCustom ? (p.planBaseUrl ?? '') : '';
  if (d.planBaseUrl.trim() !== storedUrl) { patch.planBaseUrl = d.planBaseUrl.trim() || null; dirty = true; }
  if (formatPlanModels(parsePlanModels(d.planModels)) !== formatPlanModels(p.planModels)) {
    const m = parsePlanModels(d.planModels);
    patch.planModels = Object.keys(m).length ? m : null;
    dirty = true;
  }
  return dirty ? patch : null;
}

export function ServingPlansPanel() {
  const [view, setView] = useState<ServingPlansView | null>(null);
  const [drafts, setDrafts] = useState<Record<string, ProviderDraft> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState<string | null>(null);
  const [planModelIds, setPlanModelIds] = useState<Record<string, string[]>>({});
  const [catalogs, setCatalogs] = useState<Record<string, ServingPlansCatalogProviderView> | null>(null);

  const loadCatalogs = useCallback(async () => {
    try {
      const c = await servingPlansApi.catalogs();
      if (isServingPlansCatalogsView(c)) setCatalogs(Object.fromEntries(c.providers.map(p => [p.envKey, p])));
    } catch { /* an older backend without the route — the staleness note simply stays hidden */ }
  }, []);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const v = await servingPlansApi.get();
      if (!isServingPlansView(v)) { setView(null); return; }
      setView(v);
      setEnabled(v.enabled);
      setDrafts(Object.fromEntries(v.providers.map(p => [p.envKey, draftFrom(p)])));
      void loadCatalogs();
    } catch (err: any) {
      if (err?.response?.status === 404) {
        setView(null); // a backend without the route — the panel hides
        return;
      }
      setLoadError(err?.response?.data?.error || err?.message || 'Could not load AI serving plans.');
    }
  }, [loadCatalogs]);
  useEffect(() => { void load(); }, [load]);

  const retryLoad = useCallback(async () => {
    setRetrying(true);
    try { await load(); } finally { setRetrying(false); }
  }, [load]);

  // Re-read the live status (leg, quota verdict, counters) WITHOUT touching
  // the drafts — a key test must not wipe what the operator is typing.
  const refreshStatus = useCallback(async () => {
    try {
      const v = await servingPlansApi.get();
      if (isServingPlansView(v)) setView(v);
    } catch { /* the Refresh button remains */ }
  }, []);

  if (loadError && !view) {
    return (
      <LoadErrorState
        message={loadError}
        onRetry={() => void retryLoad()}
        retrying={retrying}
        className="rounded-xl border py-6"
      />
    );
  }
  if (!view || !drafts) return null;

  const dirtyProviders = view.providers
    .map(p => ({ p, patch: dirtyProviderPatch(p, drafts[p.envKey]) }))
    .filter(x => x.patch) as Array<{ p: ServingPlanProviderView; patch: ServingPlansSaveProvider }>;
  const dirty = dirtyProviders.length > 0 || enabled !== view.enabled;

  const save = async () => {
    // Validate whole-number thresholds BEFORE the round trip (OrgAdminSection
    // pattern): a non-numeric or ≤0 value refuses locally with a toast.
    for (const { p } of dirtyProviders) {
      const d = drafts[p.envKey];
      if (d.planBaseUrl.trim() && !/^https:\/\/\S+$/i.test(d.planBaseUrl.trim())) {
        toast.error(`${p.envKey}: the plan base URL must start with https://`);
        return;
      }
      for (const [k, v] of Object.entries(d.thresholds)) {
        if (v.trim() && numOrNull(v) === null) {
          toast.error(`${p.envKey}: ${k.toUpperCase()} must be a whole number greater than 0`);
          return;
        }
      }
    }
    setSaving(true);
    try {
      const next = await servingPlansApi.update({
        ...(enabled !== view.enabled ? { enabled } : {}),
        ...(dirtyProviders.length ? { providers: dirtyProviders.map(x => x.patch) } : {}),
      });
      setView(next);
      setEnabled(next.enabled);
      setDrafts(Object.fromEntries(next.providers.map(p => [p.envKey, draftFrom(p)])));
      toast.success('AI serving plans saved');
      // MAJOR-3 net (review): encryption can't prove a key is VALID — a
      // typo'd key passes every save gate and silently replaces a working env
      // key for the whole provider. Probe each leg whose key was WRITTEN by
      // this save (present + newly configured) right away and surface a
      // warning toast on failure, so the operator sees it at save time.
      void (async () => {
        for (const { p, patch } of dirtyProviders) {
          const wrotePlan = (typeof patch.planKey === 'string' && patch.planKey.trim() !== '') || patch.planBaseUrl !== undefined;
          const wroteDirect = typeof patch.directKey === 'string' && patch.directKey.trim() !== '';
          const legs: Array<'plan' | 'direct'> = [
            ...(wrotePlan && next.providers.find(q => q.envKey === p.envKey)?.planKey.present ? ['plan' as const] : []),
            ...(wroteDirect && next.providers.find(q => q.envKey === p.envKey)?.directKey.present ? ['direct' as const] : []),
          ];
          for (const leg of legs) {
            try {
              const r = await servingPlansApi.test(p.envKey, leg);
              if (!r.ok) {
                toast.error(`⚠ ${p.envKey} ${leg} key was saved but FAILED its live probe${r.status ? ` (HTTP ${r.status})` : ''}: ${r.error ?? 'no detail'} — the ladder keeps the env built-in key as its safety net, but fix or re-enter this key`);
              }
            } catch { /* probe failures are advisory — the manual Test buttons remain */ }
          }
        }
      })();
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Failed to save the AI serving plans');
    } finally {
      setSaving(false);
    }
  };

  // 2026-11-25: a key the configured plan host refuses but the vendor's OTHER
  // plan product accepts — the toast carries a one-click "use that URL" (it
  // fills the field; nothing is saved until the admin presses Save).
  const suggestUrlToast = (envKey: string, s?: { name: string; url: string }) => (s
    ? { duration: 30000, action: { label: `Use the ${s.name} URL`, onClick: () => setDraft(envKey, x => ({ ...x, planBaseUrl: s.url })) } }
    : undefined);

  const testLeg = async (envKey: string, leg: 'plan' | 'direct') => {
    setTesting(`${envKey}:${leg}`);
    try {
      const r = await servingPlansApi.test(envKey, leg);
      if (leg === 'plan' && r.ok && r.models?.length) setPlanModelIds(prev => ({ ...prev, [envKey]: r.models! }));
      if (leg === 'plan') void loadCatalogs();
      if (leg === 'plan') void refreshStatus();
      // 2026-11-17: the key can be valid while the plan is spent — a green
      // toast beside a seat failing "Limit Exhausted" was the contradiction.
      if (r.ok && r.quota) toast.warning(`${envKey} plan key is VALID, but the plan's quota is spent — the provider answered${r.quota.status ? ` HTTP ${r.quota.status}` : ''}: ${r.quota.message}${r.quota.resetText ? ` (resets ${r.quota.resetText}, provider's clock)` : ''}. Details are on the provider card below.`, { duration: 15000 });
      else if (r.ok) toast.success(`${envKey} ${leg} key OK (${r.latencyMs ?? '?'} ms)${r.note ? ` — ${r.note}` : ''}${leg === 'plan' ? ' — this proves the KEY works; it does not by itself add the plan\'s models to Model roles (use "Register plan models for seats")' : ''}`);
      else toast.error(`${envKey} ${leg} key FAILED${r.status ? ` (HTTP ${r.status})` : ''}${r.url ? ` at ${r.url}` : ''}: ${r.error ?? 'no detail'}`, suggestUrlToast(envKey, r.suggestBaseUrl));
    } catch (err: any) {
      toast.error(err?.response?.data?.error || `Failed to test the ${leg} key`);
    } finally {
      setTesting(null);
    }
  };

  // Ticket 626cb6fc: a green plan-leg test proves the KEY and registers
  // NOTHING the seats can select — the ladder re-keys the built-in table,
  // it never creates a new selectable model. This button closes the loop:
  // it writes the plan endpoint (base URL + key + the plan's model ids) into
  // the admin model-endpoints registry, so its models appear in Model roles
  // pickers as '<label>:<modelId>' (e.g. moonshot-plan:kimi-for-coding)
  // without re-entering anything.
  const registerPlan = async (envKey: string) => {
    setTesting(`${envKey}:register`);
    try {
      const r = await servingPlansApi.register(envKey, planModelIds[envKey]);
      if (r.ok && r.label) {
        const bits: string[] = [];
        if (r.sync) {
          if (r.sync.added.length) bits.push(`${r.sync.added.length} added`);
          if (r.sync.retired.length) bits.push(`${r.sync.retired.length} retired`);
          if (r.sync.unretired.length) bits.push(`${r.sync.unretired.length} re-enabled`);
          if (!bits.length) bits.push('already in sync with the plan');
        }
        toast.success(`Registered "${r.label}"${r.updated ? ' (updated the existing row)' : ''}${bits.length ? ` — ${bits.join(', ')}` : ''} — pick ${r.specs?.length === 1 ? r.specs[0] : `${r.specs?.length ?? 0} models`} under Account → Admin → Endpoints → Model roles`);
        void loadCatalogs();
      } else {
        toast.error(`${envKey}: register failed — ${r.error ?? 'no detail'}`, suggestUrlToast(envKey, r.suggestBaseUrl));
      }
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Failed to register the plan endpoint');
    } finally {
      setTesting(null);
    }
  };

  const switchToPlan = async (envKey: string) => {
    setTesting(`${envKey}:reset`);
    try {
      const next = await servingPlansApi.resetLeg(envKey);
      if (isServingPlansView(next)) setView(prev => (prev ? { ...next, failovers: next.failovers ?? prev.failovers } : next));
      toast.success(`${envKey} is back on the plan key`);
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Failed to switch back to the plan key');
    } finally {
      setTesting(null);
    }
  };

  const setDraft = (envKey: string, fn: (d: ProviderDraft) => ProviderDraft) =>
    setDrafts(prev => (prev ? { ...prev, [envKey]: fn(prev[envKey]) } : prev));

  return (
    <div className="space-y-4 rounded-xl border p-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h3 className="flex items-center gap-2 text-base font-semibold"><Coins className="h-4 w-4" /> AI serving plans</h3>
          <p className="mt-1 text-sm text-muted-foreground">
            Spend each provider&apos;s coding-plan quota first (on the plan&apos;s own endpoint); on quota exhaustion, rate-limit or auth failure the same model serves from the direct pay-as-you-go key, reverting automatically when the plan quota resets. Keys are encrypted at rest and write-only.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={enabled}
              onChange={e => setEnabled(e.target.checked)}
              aria-label="Enable the AI serving plans ladder"
            />
            Ladder enabled
          </label>
        </div>
      </div>

      {loadError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <span>{loadError}</span>
          <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-xs" onClick={() => void retryLoad()} disabled={retrying}>
            {retrying ? 'Retrying…' : 'Retry'}
          </Button>
        </div>
      )}

      {view.killed && (
        <div className="rounded-lg border border-warn/40 bg-warn/10 text-warn-ink p-3 text-sm">
          The ladder is switched OFF on this instance (SERVING_PLANS_DISABLED=1 in the box environment) — providers serve from their environment keys regardless of this configuration.
        </div>
      )}

      <div className="space-y-3">
        {view.providers.map(p => {
          const d = drafts[p.envKey];
          const isDirty = dirtyProviders.some(x => x.p.envKey === p.envKey);
          return (
            <div key={p.envKey} className="space-y-3 rounded-lg border p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
                    <input
                      type="checkbox"
                      checked={d.enabled}
                      onChange={e => setDraft(p.envKey, x => ({ ...x, enabled: e.target.checked }))}
                      aria-label={`Enable the serving-plan ladder for ${p.envKey}`}
                    />
                    {p.label}
                  </label>
                  <code className="rounded bg-muted px-1 py-0.5 text-xs">{p.envKey}</code>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {p.leg === 'plan' && !p.planQuota && <Badge className="border-success-border bg-success-soft text-success-strong">serving: plan key</Badge>}
                  {p.leg === 'plan' && p.planQuota && (
                    <Badge className="bg-warn/10 text-warn-ink border-warn/40">
                      {p.directKey.present ? 'ladder still on plan key — its next call moves to the direct key' : 'ladder on plan key — no direct key to fall back to'}
                    </Badge>
                  )}
                  {p.planQuota && (
                    <Badge variant="destructive" data-testid={`plan-quota-badge-${p.envKey}`}>
                      plan quota spent{p.planQuota.resetText ? ` — resets ${p.planQuota.resetText}` : ''}
                    </Badge>
                  )}
                  {p.leg === 'direct' && <Badge className="bg-warn/10 text-warn-ink border-warn/40">serving: direct key{p.legReason ? ` — ${p.legReason}` : ''}</Badge>}
                  {p.leg === 'direct' && p.planKey.present && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-6 px-2 text-xs"
                      disabled={testing === `${p.envKey}:reset`}
                      onClick={() => void switchToPlan(p.envKey)}
                    >
                      {testing === `${p.envKey}:reset` ? <Loader2 className="h-3 w-3 animate-spin" /> : null} Switch back to plan now
                    </Button>
                  )}
                  {p.leg === null && p.enabled && <Badge variant="outline">no key configured</Badge>}
                  {p.thresholdPreferred && <Badge variant="outline" className="border-warn/40 text-warn-ink">over threshold — direct preferred</Badge>}
                  {p.decryptFailure && <Badge variant="destructive">stored key unreadable — re-enter</Badge>}
                  {p.today && (
                    <Badge variant="outline">today: {p.today.requests} req · {p.today.tokens.toLocaleString()} tok</Badge>
                  )}
                  {isDirty && <Badge variant="outline" className="border-warn/40 text-warn-ink">unsaved</Badge>}
                </div>
              </div>

              {/* 2026-11-17 — say what the provider said. The leg badge is the
                  LADDER's stored leg (built-in models only) and the key test
                  proves the key; neither says whether the plan can SERVE. */}
              {p.planQuota && (
                <div className="space-y-1.5 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm" data-testid={`plan-quota-note-${p.envKey}`}>
                  <p className="font-medium">
                    The coding plan&apos;s quota is spent{p.planQuota.resetText ? <> — the provider says it resets at <span className="font-mono">{p.planQuota.resetText}</span> (the provider&apos;s clock; it gives no time zone)</> : null}.
                  </p>
                  <p className="break-words text-xs text-muted-foreground">
                    Provider answer{p.planQuota.status ? ` (HTTP ${p.planQuota.status})` : ''}: {p.planQuota.message}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Seen {new Date(p.planQuota.at).toLocaleString()} via {p.planQuota.source}.
                    {p.planQuota.holdUntil ? (
                      <> Held until {new Date(p.planQuota.holdUntil).toLocaleString()} — the same window the failover ladder holds (reset stamp read as UTC, capped at 7 days), so the card and routing stay in step.</>
                    ) : null}
                    {' '}The plan key itself is fine — a key test stays green because a spent plan still lists its models.
                  </p>
                  <ul className="list-disc space-y-1 pl-5 text-xs">
                    <li>
                      <span className="font-medium">Built-in models</span> (picked in Model roles without a &quot;{p.registryLabel ?? 'plan'} ·&quot; prefix):{' '}
                      {p.directKey.present
                        ? (p.leg === 'direct'
                            ? 'already serving from the direct pay-as-you-go key.'
                            : 'fail over to the direct pay-as-you-go key automatically on their next call.')
                        : 'no direct key is stored, so they drop to their built-in fallback chains — add a direct key above to keep this provider serving.'}
                    </li>
                    {/* 2026-11-25: a plan row has a pay-as-you-go leg of its own
                        while the plan is spent — say which pinned seats are on
                        it, and name the ones that have none (and why). */}
                    {pinnedOnDirect(p).length > 0 && (
                      <li data-testid={`plan-pinned-direct-${p.envKey}`}>
                        <span className="font-medium">Serving on the pay-as-you-go key until the reset:</span>{' '}
                        {pinnedOnDirect(p).map(pinnedSeatLabel).join('; ')}.
                        {' '}Same model, pay-as-you-go price; they return to the plan by themselves when it resets.
                      </li>
                    )}
                    {pinnedWithoutDirect(p).length > 0 ? (
                      <li className="text-destructive">
                        <span className="font-medium">Failing until the reset:</span>{' '}
                        {pinnedWithoutDirect(p).map(x => `${pinnedSeatLabel(x)}${directLegWhy(x.directLeg) ? ` (${directLegWhy(x.directLeg)})` : ''}`).join('; ')}.
                        {' '}These seats are pinned to the plan endpoint itself and have no pay-as-you-go failover, so they run on their fallback. In Model roles, switch them to the built-in model of the same name or add a custom fallback.
                      </li>
                    ) : pinnedOnDirect(p).length === 0 ? (
                      <li>No seat is pinned to a &quot;{p.registryLabel ?? 'plan'} ·&quot; model, so nothing is stuck on the spent plan.</li>
                    ) : null}
                  </ul>
                </div>
              )}
              {!p.planQuota && p.pinnedSeats && p.pinnedSeats.length > 0 && (
                <div className="space-y-1 text-xs text-muted-foreground" data-testid={`plan-pinned-note-${p.envKey}`}>
                  {pinnedOnDirect(p).length > 0 && (
                    <p>
                      Pinned to the plan endpoint: {pinnedOnDirect(p).map(pinnedSeatLabel).join('; ')}.
                      {' '}If the plan runs out these are served on the pay-as-you-go key (same model) until it resets.
                    </p>
                  )}
                  {pinnedWithoutDirect(p).length > 0 && (
                    <p>
                      Pinned to the plan endpoint with no pay-as-you-go failover if the plan runs out:{' '}
                      {pinnedWithoutDirect(p).map(x => `${pinnedSeatLabel(x)}${directLegWhy(x.directLeg) ? ` (${directLegWhy(x.directLeg)})` : ''}`).join('; ')}.
                    </p>
                  )}
                </div>
              )}

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={`sp-plan-${p.envKey}`}>Coding-plan key {p.planKey.present && '(leave blank to keep)'}</Label>
                  <Input
                    id={`sp-plan-${p.envKey}`}
                    type="password"
                    autoComplete="new-password"
                    value={d.planKey}
                    onChange={e => setDraft(p.envKey, x => ({ ...x, planKey: e.target.value, clearPlanKey: false }))}
                    placeholder={p.planKey.present ? (p.planKey.preview ?? '•••• (stored)') : 'not configured — paste the coding-plan/subscription key'}
                  />
                  {p.planKey.present && (
                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={d.clearPlanKey}
                        onChange={e => setDraft(p.envKey, x => ({ ...x, clearPlanKey: e.target.checked, planKey: '' }))}
                      />
                      Clear the stored plan key
                    </label>
                  )}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`sp-direct-${p.envKey}`}>Direct pay-as-you-go key {p.directKey.present && '(leave blank to keep)'}</Label>
                  <Input
                    id={`sp-direct-${p.envKey}`}
                    type="password"
                    autoComplete="new-password"
                    value={d.directKey}
                    onChange={e => setDraft(p.envKey, x => ({ ...x, directKey: e.target.value, clearDirectKey: false }))}
                    placeholder={p.directKey.present ? (p.directKey.preview ?? '•••• (stored)') : 'not configured — paste the direct API key'}
                  />
                  {p.directKey.present && (
                    <label className="flex items-center gap-2 text-xs text-muted-foreground">
                      <input
                        type="checkbox"
                        checked={d.clearDirectKey}
                        onChange={e => setDraft(p.envKey, x => ({ ...x, clearDirectKey: e.target.checked, directKey: '' }))}
                      />
                      Clear the stored direct key
                    </label>
                  )}
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor={`sp-url-${p.envKey}`}>Coding-plan base URL</Label>
                  <Input
                    id={`sp-url-${p.envKey}`}
                    value={d.planBaseUrl}
                    onChange={e => setDraft(p.envKey, x => ({ ...x, planBaseUrl: e.target.value }))}
                    placeholder={p.planBaseUrlDefault ?? 'same as the direct endpoint'}
                  />
                  <p className="text-xs text-muted-foreground">
                    A plan key only works on the plan&apos;s own endpoint — on the pay-as-you-go URL it is rejected (401). Leave blank for the default.
                  </p>
                  {(p.planBaseUrlAlternatives ?? []).length ? (
                    <div className="space-y-1 text-xs text-muted-foreground">
                      <p>This provider sells more than one plan, each on its own URL. Use the one shown on your plan&apos;s page:</p>
                      <div className="flex flex-wrap gap-1.5">
                        <Button
                          type="button" size="sm" variant={d.planBaseUrl ? 'outline' : 'secondary'}
                          onClick={() => setDraft(p.envKey, x => ({ ...x, planBaseUrl: '' }))}
                        >
                          Coding Plan (default)
                        </Button>
                        {(p.planBaseUrlAlternatives ?? []).map(alt => (
                          <Button
                            key={alt.url} type="button" size="sm" variant={d.planBaseUrl === alt.url ? 'secondary' : 'outline'}
                            onClick={() => setDraft(p.envKey, x => ({ ...x, planBaseUrl: alt.url }))}
                          >
                            {alt.name}
                          </Button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`sp-models-${p.envKey}`}>Plan models (optional)</Label>
                  <Input
                    id={`sp-models-${p.envKey}`}
                    value={d.planModels}
                    onChange={e => setDraft(p.envKey, x => ({ ...x, planModels: e.target.value }))}
                    placeholder="explicit ours=plan id map — e.g. kimi-k3=kimi-for-coding"
                  />
                  <p className="text-xs text-muted-foreground">
                    Comma-separated. When set, only these models use the plan (as <code>ours=plan id</code>); the rest go straight to the direct key. When unset, the plan still only serves the models its own catalog lists (below / Register) — models the plan does not serve go straight to the direct key.
                  </p>
                  {planModelIds[p.envKey]?.length ? (
                    <p className="break-words text-xs text-muted-foreground">
                      This plan serves: {planModelIds[p.envKey].join(', ')}
                    </p>
                  ) : null}
                  {/* Ticket ec60ea61 — the durable catalog snapshot + its drift
                      against the registry row Register created. Previously the
                      listing lived ONLY in the pressing tab's state, so every
                      other view read "not fetched yet" (indistinguishable from
                      stale). Server-persisted since the ticket, with its age
                      and the exact missing/stale ids named. */}
                  {catalogs?.[p.envKey] ? (
                    <div className="rounded-md border bg-muted/20 p-2 text-xs" data-testid={`plan-catalog-note-${p.envKey}`}>
                      {catalogs[p.envKey].models.length ? (
                        <>
                          <p className="break-words">
                            <span className="font-medium">Plan catalog</span> (listed {catalogs[p.envKey].listedAt ? new Date(catalogs[p.envKey].listedAt).toLocaleString() : 'unknown'}): {catalogs[p.envKey].models.join(', ')}
                          </p>
                          {catalogs[p.envKey].registry && (
                            catalogs[p.envKey].registry!.missing.length || catalogs[p.envKey].registry!.stale.length ? (
                              <p className="mt-1 text-warn-ink">
                                Registry row &quot;{catalogs[p.envKey].registry!.label}&quot; is out of sync with the plan:
                                {catalogs[p.envKey].registry!.missing.length > 0 && <> missing {catalogs[p.envKey].registry!.missing.length} model{catalogs[p.envKey].registry!.missing.length === 1 ? '' : 's'} ({catalogs[p.envKey].registry!.missing.join(', ')})</>}
                                {catalogs[p.envKey].registry!.missing.length > 0 && catalogs[p.envKey].registry!.stale.length > 0 && <>;</>}
                                {catalogs[p.envKey].registry!.stale.length > 0 && <> {catalogs[p.envKey].registry!.stale.length} stale id{catalogs[p.envKey].registry!.stale.length === 1 ? '' : 's'} the plan no longer lists ({catalogs[p.envKey].registry!.stale.join(', ')})</>}
                                . Press “Register plan models for seats” to re-sync.
                              </p>
                            ) : (
                              <p className="mt-1 text-success">
                                Registry row &quot;{catalogs[p.envKey].registry!.label}&quot; is in sync with the plan ({catalogs[p.envKey].registry!.models.length} model{catalogs[p.envKey].registry!.models.length === 1 ? '' : 's'} selectable).
                              </p>
                            )
                          )}
                        </>
                      ) : (
                        <p className="text-muted-foreground">No plan catalog stored yet — press Plan (test) or Register to fetch the plan&apos;s live model list.</p>
                      )}
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-4">
                <div className="space-y-1.5">
                  <Label htmlFor={`sp-rpm-${p.envKey}`}>Soft RPM limit</Label>
                  <Input
                    id={`sp-rpm-${p.envKey}`}
                    inputMode="numeric"
                    value={d.thresholds.rpm}
                    onChange={e => setDraft(p.envKey, x => ({ ...x, thresholds: { ...x.thresholds, rpm: e.target.value.replace(/[^0-9]/g, '') } }))}
                    placeholder="off"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`sp-rpd-${p.envKey}`}>Soft requests/day</Label>
                  <Input
                    id={`sp-rpd-${p.envKey}`}
                    inputMode="numeric"
                    value={d.thresholds.rpd}
                    onChange={e => setDraft(p.envKey, x => ({ ...x, thresholds: { ...x.thresholds, rpd: e.target.value.replace(/[^0-9]/g, '') } }))}
                    placeholder="off"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor={`sp-tpd-${p.envKey}`}>Soft tokens/day</Label>
                  <Input
                    id={`sp-tpd-${p.envKey}`}
                    inputMode="numeric"
                    value={d.thresholds.tpd}
                    onChange={e => setDraft(p.envKey, x => ({ ...x, thresholds: { ...x.thresholds, tpd: e.target.value.replace(/[^0-9]/g, '') } }))}
                    placeholder="off"
                  />
                </div>
                <div className="flex items-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!p.planKey.present || testing === `${p.envKey}:plan`}
                    onClick={() => void testLeg(p.envKey, 'plan')}
                  >
                    {testing === `${p.envKey}:plan` ? <Loader2 className="h-4 w-4 animate-spin" /> : <FlaskConical className="h-4 w-4" />} Plan
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!p.directKey.present || testing === `${p.envKey}:direct`}
                    onClick={() => void testLeg(p.envKey, 'direct')}
                  >
                    {testing === `${p.envKey}:direct` ? <Loader2 className="h-4 w-4 animate-spin" /> : <FlaskConical className="h-4 w-4" />} Direct
                  </Button>
                </div>
              </div>

              {/* Ticket 626cb6fc: the honest-scope line + the bridge. A green
                  plan key test re-keys the built-in chains (coding sessions
                  AND seats served by these providers) but never creates a NEW
                  selectable model — Model roles pickers read the Endpoints
                  registry, which the ladder does not write. The Register
                  button is the one-click bridge: it writes the plan endpoint
                  (base URL + stored key + the plan's model ids) into that
                  registry so its models appear as '<label>:<modelId>'. */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2">
                <p className="text-xs text-muted-foreground" data-testid={`plan-scope-note-${p.envKey}`}>
                  A green key test proves the KEY only — it re-keys the built-in model chains for this provider; it does <span className="font-semibold">not</span> add the plan&apos;s models to Account → Admin → Endpoints → Model roles by itself.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="shrink-0"
                  disabled={!p.planKey.present || testing === `${p.envKey}:register`}
                  title="Writes the plan endpoint (its base URL + the stored plan key + the plan's model ids) into the Endpoints registry, so its models become selectable under Model roles without re-entering anything. Safe to press again — an existing row is updated."
                  onClick={() => void registerPlan(p.envKey)}
                >
                  {testing === `${p.envKey}:register` ? <Loader2 className="h-4 w-4 animate-spin" /> : <PlugZap className="h-4 w-4" />} Register plan models for seats
                </Button>
              </div>
            </div>
          );
        })}
      </div>

      {view.failovers && view.failovers.length > 0 && (
        <div className="space-y-1.5">
          <h4 className="text-sm font-medium">Recent leg changes</h4>
          <div className="max-h-40 space-y-1 overflow-y-auto rounded-lg border p-2 text-xs">
            {view.failovers.map((f, i) => (
              <div key={i} className="flex flex-wrap items-center gap-2">
                <span className="text-muted-foreground">{f.at ? new Date(f.at).toLocaleString() : ''}</span>
                <code className="rounded bg-muted px-1">{f.provider ?? '?'}</code>
                <span>{f.from} → {f.to}</span>
                <span className="text-muted-foreground">{f.reason}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          The ladder applies to every seat served by these providers&apos; built-in chains; the existing built-in fallback chains remain the final safety net beneath both legs.
        </p>
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => void load()}>
            <RefreshCw className="h-4 w-4" /> Refresh
          </Button>
          <Button type="button" size="sm" disabled={!dirty || saving} onClick={() => void save()}>
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null} Save serving plans
          </Button>
        </div>
      </div>
    </div>
  );
}
