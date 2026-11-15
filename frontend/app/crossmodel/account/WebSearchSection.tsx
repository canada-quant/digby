'use client';

/**
 * Admin → Settings → "Web search" panel (ticket 6f4d42f2).
 *
 * On self-hosted / Digby Edge instances there was NO way for an admin to
 * supply Bright Data credentials — the installer's env file is the only input
 * surface, so search_engine / web_pipe / scrape tools failed outright with
 * generic unreachable errors. This panel is the admin surface: a Bright Data
 * API key + zone name, stored SERVER-SIDE ENCRYPTED (searchProviderConfig,
 * AES-256-GCM at rest) and NEVER echoed back after save — the status read
 * carries a masked preview only (env keys are not echoed at all).
 *
 * Resolution contract (backend platform/search-provider-config.ts): env
 * BRIGHTDATA_API_TOKEN takes precedence when present (cloud-deploy backwards
 * compatibility); the store key arms the direct tier within the resolver's
 * 30 s cache — no process restart. With NOTHING configured, the search tools
 * answer "search not configured — set a Bright Data key in Admin → Settings".
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Globe, Loader2, Save, Trash2, AlertTriangle } from 'lucide-react';
import { adminApi, type WebSearchConfigStatus } from '@/lib/api/crossmodel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';

const SOURCE_COPY: Record<string, string> = {
  env: 'Env (BRIGHTDATA_API_TOKEN) — the admin store key is ignored while env is set (precedence)',
  store: 'Admin store — the key saved here arms the search backend within ~30 s (no restart)',
};

/**
 * The one-line truth about the zone (ticket 02f8c83f).
 *
 * The trap this replaces: a null stored zone rendered as
 * "(default: web_unlocker1)" with nothing else, so a default that does NOT
 * exist on the account looked exactly as healthy as a verified one while every
 * search and page read answered HTTP 200 with an empty body. This never says
 * "fine" about a zone that is unverified or known-dead.
 */
export function describeZoneState(s: Pick<WebSearchConfigStatus, 'resolvedZone' | 'zoneVerified' | 'zoneProbeError' | 'zoneError' | 'zone'>): string {
  if (!s.resolvedZone) return 'No zone resolved — search is not configured.';
  const fromDefault = s.zone === null;
  const which = fromDefault
    ? `Zone "${s.resolvedZone}" (the built-in default — no zone is saved)`
    : `Zone "${s.resolvedZone}"`;
  if (s.zoneVerified === false) {
    return `${which} does NOT exist on this Bright Data account. Every search and page read answers HTTP 200 with an empty body, `
      + 'so search is silently dead. Save one of the account\'s real zone names below — the API key itself is fine.';
  }
  if (s.zoneError && !s.zoneVerified) {
    return `${which} was REFUSED by Bright Data (${s.zoneError.code} at ${new Date(s.zoneError.at).toLocaleString()}) — `
      + 'the account does not have it. Search is silently dead until a real zone is saved.';
  }
  if (s.zoneVerified === null) {
    return `${which} could not be verified${s.zoneProbeError ? ` (${s.zoneProbeError})` : ''}. `
      + 'That is NOT the same as healthy: a zone that does not exist makes every search answer HTTP 200 with an empty body. '
      + 'Check the account\'s real zone names (GET https://api.brightdata.com/zone/get_active_zones) before relying on it.';
  }
  return `${which} exists on this Bright Data account.`;
}

export function WebSearchSection() {
  const [status, setStatus] = useState<WebSearchConfigStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [apiKey, setApiKey] = useState('');
  const [zone, setZone] = useState('');
  const [serpZone, setSerpZone] = useState('');
  const [browserZone, setBrowserZone] = useState('');
  const [saving, setSaving] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    try {
      const s = await adminApi.getWebSearchConfig();
      setStatus(s);
      setZone(s.zone ?? '');
      setSerpZone(s.serpZone ?? '');
      setBrowserZone(s.browserZone ?? '');
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const save = useCallback(async (input: { apiKey?: string; zone?: string; serpZone?: string; browserZone?: string; enabled?: boolean; clear?: boolean }): Promise<void> => {
    setSaving(true);
    try {
      const s = await adminApi.saveWebSearchConfig(input);
      setStatus(s);
      setZone(s.zone ?? '');
      setSerpZone(s.serpZone ?? '');
      setBrowserZone(s.browserZone ?? '');
      setApiKey('');
      toast.success(input.clear ? 'Web-search configuration cleared' : 'Web-search configuration saved');
    } catch (err: any) {
      toast.error(err?.response?.data?.error || 'Failed to save web-search configuration');
    } finally {
      setSaving(false);
    }
  }, []);

  if (loading) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading web-search configuration…
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="text-sm text-destructive">
        Failed to load the web-search configuration. <Button variant="link" className="h-auto p-0" onClick={() => void load()}>Retry</Button>
      </div>
    );
  }

  const notConfigured = status?.source === null;

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <Globe className="h-4 w-4" />
        <h3 className="text-sm font-semibold">Web search (Bright Data)</h3>
        {status?.source === 'env' && <Badge variant="secondary">env key in use</Badge>}
        {status?.source === 'store' && <Badge variant="default">admin key in use</Badge>}
        {notConfigured && <Badge variant="destructive">not configured</Badge>}
        {status?.storeConfigured && !status.storeEnabled && <Badge variant="outline">stored key disabled</Badge>}
        {status?.storeConfigured && status.storeReadable === false && <Badge variant="destructive">stored key unreadable — re-enter</Badge>}
      </div>

      <p className="text-xs text-muted-foreground">
        The Bright Data key web search (search_engine / web_pipe / page reads) authenticates with. On a self-hosted
        instance this is the ONLY way to configure search — the installer&apos;s env file never asks for it. The key is
        stored encrypted and never echoed back; a saved key arms search within ~30 s without a restart. An env{' '}
        <code className="rounded bg-muted px-1">BRIGHTDATA_API_TOKEN</code>, when set, always takes precedence.
      </p>

      {notConfigured && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs">
          No search credential is configured — web-search tools currently fail with &ldquo;search not configured&rdquo;.
          Enter a Bright Data API key below to enable search on this instance.
        </div>
      )}

      {/* Zone health (ticket 02f8c83f) — a zone that does not exist is the
          silent-death trap: the key saves fine and EVERY search answers HTTP
          200 with an empty body. Never render that as healthy. */}
      {status && status.source !== null && (
        status.zoneVerified === false ? (
          <div
            data-testid="web-search-zone-problem"
            className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs"
          >
            <div className="mb-1 flex items-center gap-2 font-semibold">
              <AlertTriangle className="h-4 w-4" /> Zone does not exist — search is silently dead
            </div>
            <p>{describeZoneState(status)}</p>
            {status.activeZones.length > 0 && (
              <p className="mt-1">
                Active zones on this account:{' '}
                <span className="font-mono">{status.activeZones.join(', ')}</span>
              </p>
            )}
          </div>
        ) : status.zoneVerified === null ? (
          <div
            data-testid="web-search-zone-unverified"
            className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs"
          >
            <p>{describeZoneState(status)}</p>
          </div>
        ) : null
      )}

      {/* Zone in use + verdict (ticket 02f8c83f) — renders for EVERY source,
          including env-only instances where there is no store row at all
          (reviewer F4: docs promise the panel always shows the zone in use). */}
      {status && status.source !== null && status.resolvedZone && (
        <div className="rounded-md border bg-muted/30 p-3 text-xs space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Zone in use</span>
            <span className="font-mono" data-testid="web-search-zone-in-use">
              {status.resolvedZone}
              {status.zone === null ? ' (default)' : ''}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Zone exists on the account</span>
            {status.zoneVerified === true && <Badge variant="secondary">verified</Badge>}
            {status.zoneVerified === false && (
              <Badge variant="destructive">does not exist — search is dead</Badge>
            )}
            {status.zoneVerified === null && (
              <Badge variant="outline">unverified{status.zoneProbeError ? ` — ${status.zoneProbeError}` : ''}</Badge>
            )}
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Search zone (search_engine)</span>
            <span className="flex items-center gap-1.5">
              <span className="font-mono" data-testid="web-search-serp-zone-in-use">
                {status.resolvedSerpZone}
                {status.serpZone === null ? ' (unlocker fallback)' : ''}
              </span>
              {status.serpZoneType === 'serp' && <Badge variant="secondary">serp</Badge>}
              {status.serpZoneType === 'unblocker' && (
                <Badge variant="outline">unblocker — set a SERP zone for cleaner search</Badge>
              )}
              {(status.serpZoneType === null || (status.serpZoneType !== 'serp' && status.serpZoneType !== 'unblocker')) && (
                <Badge variant="outline">unverified</Badge>
              )}
            </span>
          </div>
        </div>
      )}

      {status?.storeConfigured && (
        <div className="rounded-md border bg-muted/30 p-3 text-xs space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Stored key</span>
            <span className="font-mono">{status.storePreview ?? '(unreadable — re-enter it)'}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Use the stored key</span>
            <Switch
              checked={status.enabled}
              disabled={saving}
              onCheckedChange={(checked) => void save({ enabled: checked })}
            />
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Resolves from</span>
            <span>{SOURCE_COPY[status.source ?? ''] ?? 'nothing — search is not configured'}</span>
          </div>
          {status.updatedAt && (
            <div className="flex items-center justify-between gap-2">
              <span className="text-muted-foreground">Last saved</span>
              <span>{new Date(status.updatedAt).toLocaleString()}{status.updatedBy ? ` by ${status.updatedBy}` : ''}</span>
            </div>
          )}
        </div>
      )}

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Label htmlFor="bd-api-key">Bright Data API key</Label>
          <Input
            id="bd-api-key"
            type="password"
            autoComplete="off"
            placeholder={status?.storeConfigured ? '•••• (unchanged unless you re-enter)' : 'brd-api-key-…'}
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            disabled={saving}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="bd-zone">Zone (optional)</Label>
          <Input
            id="bd-zone"
            type="text"
            placeholder="web_unlocker1"
            value={zone}
            onChange={(e) => setZone(e.target.value)}
            disabled={saving}
          />
          <p className="text-[11px] text-muted-foreground">
            Web unlocker zone — page reads (scrape_as_markdown / web_pipe) and screenshots.
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="bd-browser-zone">Browser zone — Scraping Browser (optional)</Label>
          <Input
            id="bd-browser-zone"
            type="text"
            list="bd-browser-zone-options"
            placeholder="scraping_browser1"
            value={browserZone}
            onChange={(e) => setBrowserZone(e.target.value)}
            disabled={saving}
          />
          <datalist id="bd-browser-zone-options">
            {(status?.activeBrowserZones ?? []).map((z) => <option key={z} value={z} />)}
          </datalist>
          <p className="text-[11px] text-muted-foreground">
            A <code className="rounded bg-muted px-1">browser_api</code>-type zone for the <code className="rounded bg-muted px-1">browser_*</code> tools (agent
            browsing). Used by the local MCP gateway (<code className="rounded bg-muted px-1">--profile mcp</code>); the stored zone is the validated source
            of truth — set the same value as <code className="rounded bg-muted px-1">BRIGHTDATA_BROWSER_ZONE</code> when you arm the gateway.
            {(status?.activeBrowserZones ?? []).length > 0
              ? ` This account's browser zones: ${(status?.activeBrowserZones ?? []).join(', ')}.`
              : ' This account has no browser_api-type zone — the browser tools stay off.'}
          </p>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="bd-serp-zone">Search zone — SERP (optional)</Label>
          <Input
            id="bd-serp-zone"
            type="text"
            list="bd-serp-zone-options"
            placeholder="mcp_serp"
            value={serpZone}
            onChange={(e) => setSerpZone(e.target.value)}
            disabled={saving}
          />
          <datalist id="bd-serp-zone-options">
            {(status?.activeSerpZones ?? []).map((z) => <option key={z} value={z} />)}
          </datalist>
          <p className="text-[11px] text-muted-foreground">
            A <code className="rounded bg-muted px-1">serp</code>-type zone — the purpose-built product for{' '}
            <code className="rounded bg-muted px-1">search_engine</code> (parsed results, no bot-defense fighting).
            {(status?.activeSerpZones ?? []).length > 0
              ? ` This account's serp zones: ${(status?.activeSerpZones ?? []).join(', ')}.`
              : ' This account has no serp-type zone — leave empty and search keeps riding the unlocker zone.'}
          </p>
        </div>
      </div>

      <div className="flex items-center gap-2">
        <Button
          size="sm"
          disabled={saving || (!apiKey.trim() && !status?.storeConfigured && zone === (status?.zone ?? '') && serpZone === (status?.serpZone ?? '') && browserZone === (status?.browserZone ?? ''))}
          onClick={() => void save({ ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}), ...(zone !== (status?.zone ?? '') ? { zone: zone.trim() } : {}), ...(serpZone !== (status?.serpZone ?? '') ? { serpZone: serpZone.trim() } : {}), ...(browserZone !== (status?.browserZone ?? '') ? { browserZone: browserZone.trim() } : {}) })}
        >
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
          Save
        </Button>
        {status?.storeConfigured && (
          <Button size="sm" variant="outline" disabled={saving} onClick={() => setConfirmClear(true)}>
            <Trash2 className="h-4 w-4" /> Clear
          </Button>
        )}
      </div>

      {confirmClear && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs space-y-2">
          <p>Remove the stored Bright Data key? Web search will fail with &ldquo;search not configured&rdquo; until a key is saved again{status?.source === 'env' ? ' (an env key, if set, keeps working)' : ''}.</p>
          <div className="flex gap-2">
            <Button size="sm" variant="destructive" disabled={saving} onClick={() => { setConfirmClear(false); void save({ clear: true }); }}>
              Remove key
            </Button>
            <Button size="sm" variant="outline" onClick={() => setConfirmClear(false)}>Cancel</Button>
          </div>
        </div>
      )}
    </div>
  );
}
