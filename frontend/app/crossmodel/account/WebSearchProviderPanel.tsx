'use client';

/**
 * Admin → Settings → Web search: the provider selector and the SearXNG /
 * Brave / Kagi panels (roadmap CHAT-6).
 *
 * Bright Data was the only search backend; an admin can now point every
 * search (chat search_engine, web_pipe, youtube_pipe, the news briefing) at:
 *   - SearXNG — a metasearch instance the operator runs (no third party sees
 *     the queries; air-gap safe when the instance is on the private network);
 *   - Brave Search API or Kagi Search API — hosted, keyed.
 * Selecting is explicit: nothing switches provider on its own, and a failing
 * provider never falls back to another one.
 *
 * Presentational + pure helpers only (the stateful orchestration lives in
 * WebSearchSection) so the selector renders under vitest's node environment.
 * Keys are write-only: the panel shows the masked preview the backend returns
 * ("set ••••1234" / "not set"), never a stored value.
 */

import { CheckCircle2, FlaskConical, Loader2, Save, Server, Trash2, XCircle } from 'lucide-react';
import type {
  AltWebSearchProviderId,
  WebSearchConfigSaveInput,
  WebSearchConfigStatus,
  WebSearchProviderId,
  WebSearchTestResult,
} from '@/lib/api/crossmodel';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export interface SearchProviderOption {
  id: WebSearchProviderId;
  label: string;
  /** Queries leave the operator's infrastructure. */
  hosted: boolean;
  blurb: string;
}

export const SEARCH_PROVIDER_OPTIONS: readonly SearchProviderOption[] = [
  { id: 'brightdata', label: 'Bright Data', hosted: true, blurb: 'Google/Bing results through Bright Data (also powers page reading). The default.' },
  { id: 'searxng', label: 'SearXNG', hosted: false, blurb: 'Your own SearXNG instance — no third-party search vendor, air-gap safe on a private network.' },
  { id: 'brave', label: 'Brave Search', hosted: true, blurb: 'Brave Search API (independent index). Needs an API key.' },
  { id: 'kagi', label: 'Kagi', hosted: true, blurb: 'Kagi Search API (paid per query). Needs an API token.' },
] as const;

export const providerLabel = (id: WebSearchProviderId | undefined | null): string =>
  SEARCH_PROVIDER_OPTIONS.find((p) => p.id === id)?.label ?? 'Bright Data';

/** The provider every search uses right now ('brightdata' for a backend that predates CHAT-6). */
export function activeProviderOf(status: WebSearchConfigStatus | null | undefined): WebSearchProviderId {
  return status?.activeProvider ?? 'brightdata';
}

/** Whether a provider has a usable configuration (Bright Data: a resolvable credential). */
export function providerConfigured(status: WebSearchConfigStatus | null | undefined, id: WebSearchProviderId): boolean {
  if (!status) return false;
  if (id === 'brightdata') return status.source !== null;
  return !!status.providers?.[id]?.configured;
}

/**
 * Where the queries go, in one sentence — the sovereign profile's egress
 * guard covers hosted MODEL APIs only, so a hosted search provider stays
 * reachable under it and the admin must be told so plainly.
 */
export function describeProviderPrivacy(id: WebSearchProviderId, sovereign: boolean): string {
  const opt = SEARCH_PROVIDER_OPTIONS.find((p) => p.id === id);
  if (!opt || !opt.hosted) {
    return 'Queries go only to the SearXNG instance you run (and from there to the engines enabled in its settings.yml) — no Digby-side third party.';
  }
  const base = `Search queries are sent to ${opt.label}, a third-party hosted service.`;
  return sovereign
    ? `${base} This instance runs MODEL_PROFILE=sovereign, but that profile only blocks hosted MODEL APIs — web-search providers stay reachable. Choose SearXNG to keep search on servers you run.`
    : base;
}

/** The save body for an alt provider's draft, or null when there is nothing to save. */
export function buildProviderSaveInput(id: AltWebSearchProviderId, draft: string): WebSearchConfigSaveInput | null {
  const v = draft.trim();
  if (!v) return null;
  if (id === 'searxng') return { searxng: { baseUrl: v } };
  return id === 'brave' ? { brave: { apiKey: v } } : { kagi: { apiKey: v } };
}

/** One-line summary of a test search. */
export function describeTestResult(r: WebSearchTestResult): string {
  if (!r.ok) return `${providerLabel(r.provider)} test failed${r.code ? ` (${r.code})` : ''}: ${r.error ?? 'no detail'}`;
  if (r.count === 0) return `${providerLabel(r.provider)} answered in ${r.ms} ms but returned no results for the probe query.`;
  return `${providerLabel(r.provider)} answered in ${r.ms} ms with ${r.count} result${r.count === 1 ? '' : 's'}.`;
}

// ── The selector ─────────────────────────────────────────────────────────────

export function WebSearchProviderPicker({
  status,
  selected,
  onSelect,
  disabled,
}: {
  status: WebSearchConfigStatus | null;
  /** The provider whose panel is shown (not necessarily the active one). */
  selected: WebSearchProviderId;
  onSelect: (id: WebSearchProviderId) => void;
  disabled?: boolean;
}) {
  const active = activeProviderOf(status);
  return (
    <div role="radiogroup" aria-label="Web-search provider" className="grid gap-2 sm:grid-cols-2" data-testid="web-search-provider-picker">
      {SEARCH_PROVIDER_OPTIONS.map((p) => {
        const isActive = p.id === active;
        const configured = providerConfigured(status, p.id);
        return (
          <button
            key={p.id}
            type="button"
            role="radio"
            aria-checked={selected === p.id}
            data-provider={p.id}
            disabled={disabled}
            onClick={() => onSelect(p.id)}
            className={`rounded-md border p-3 text-left text-xs transition-colors ${selected === p.id ? 'border-primary bg-primary/5' : 'hover:bg-muted/50'}`}
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-sm font-medium">{p.label}</span>
              {isActive && <Badge variant="default" data-testid={`provider-active-${p.id}`}>active</Badge>}
              {!isActive && configured && <Badge variant="secondary">configured</Badge>}
              {!configured && <Badge variant="outline">not configured</Badge>}
              <Badge variant="outline">{p.hosted ? 'hosted' : 'self-hosted'}</Badge>
            </div>
            <p className="mt-1 text-muted-foreground">{p.blurb}</p>
          </button>
        );
      })}
    </div>
  );
}

// ── SearXNG / Brave / Kagi panel ─────────────────────────────────────────────

export function AltProviderPanel({
  id,
  status,
  draft,
  saving,
  testing,
  testResult,
  onDraft,
  onSave,
  onClear,
  onActivate,
  onTest,
}: {
  id: AltWebSearchProviderId;
  status: WebSearchConfigStatus | null;
  draft: string;
  saving: boolean;
  testing: boolean;
  testResult: WebSearchTestResult | null;
  onDraft: (v: string) => void;
  onSave: () => void;
  onClear: () => void;
  onActivate: () => void;
  onTest: () => void;
}) {
  const row = status?.providers?.[id];
  const label = providerLabel(id);
  const isActive = activeProviderOf(status) === id;
  const configured = !!row?.configured;
  const isSearx = id === 'searxng';
  const inputId = `ws-${id}-input`;
  return (
    <div className="space-y-3" data-testid={`web-search-panel-${id}`}>
      <div className="rounded-md border bg-muted/30 p-3 text-xs space-y-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">{isSearx ? 'Base URL' : 'API key'}</span>
          {isSearx
            ? <span className="font-mono">{row?.baseUrl ?? 'not set'}</span>
            : (
              <span className="font-mono" data-testid={`web-search-${id}-key-state`}>
                {row?.keyPreview ? `set ${row.keyPreview}` : row && !row.readable ? 'unreadable — re-enter it' : 'not set'}
              </span>
            )}
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">Used for web search</span>
          {isActive ? <Badge variant="default">active</Badge> : <span>no — {providerLabel(activeProviderOf(status))} is active</span>}
        </div>
        {row?.updatedAt && (
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">Last saved</span>
            <span>{new Date(row.updatedAt).toLocaleString()}{row.updatedBy ? ` by ${row.updatedBy}` : ''}</span>
          </div>
        )}
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={inputId}>{isSearx ? 'SearXNG base URL' : `${label} API key`}</Label>
        <Input
          id={inputId}
          type={isSearx ? 'url' : 'password'}
          autoComplete="off"
          placeholder={isSearx
            ? (row?.baseUrl ?? 'http://searxng:8080')
            : (row?.keyPreview ? '•••• (unchanged unless you re-enter)' : id === 'brave' ? 'BSA…' : 'Kagi API token')}
          value={draft}
          onChange={(e) => onDraft(e.target.value)}
          disabled={saving}
        />
        <p className="text-[11px] text-muted-foreground">
          {isSearx ? (
            <>
              The instance must have the JSON format enabled: <code className="rounded bg-muted px-1">search: formats: [html, json]</code> in its
              {' '}<code className="rounded bg-muted px-1">settings.yml</code>. The URL is checked when you save — a SearXNG that refuses JSON is rejected with that fix named.
            </>
          ) : (
            <>Stored encrypted and never shown again — only the last four characters, to tell keys apart.</>
          )}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={saving || !draft.trim()} onClick={onSave}>
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
          Save
        </Button>
        {!isActive && (
          <Button size="sm" variant="secondary" disabled={saving || !configured} onClick={onActivate} data-testid={`web-search-activate-${id}`}>
            <Server className="h-4 w-4" /> Use {label} for web search
          </Button>
        )}
        <Button size="sm" variant="outline" disabled={testing || !configured} onClick={onTest}>
          {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : <FlaskConical className="h-4 w-4" />}
          Test search
        </Button>
        {configured && !isActive && (
          <Button size="sm" variant="outline" disabled={saving} onClick={onClear}>
            <Trash2 className="h-4 w-4" /> Clear
          </Button>
        )}
      </div>
      {isActive && configured && (
        <p className="text-[11px] text-muted-foreground">To clear {label}, select another provider first.</p>
      )}
      {testResult && testResult.provider === id && <TestResultLine result={testResult} />}
    </div>
  );
}

export function TestResultLine({ result }: { result: WebSearchTestResult }) {
  return (
    <div
      data-testid="web-search-test-result"
      className={`rounded-md border p-3 text-xs ${result.ok ? 'border-success-border bg-success-soft' : 'border-destructive/40 bg-destructive/10'}`}
    >
      <div className="flex items-center gap-2">
        {result.ok ? <CheckCircle2 className="h-4 w-4" /> : <XCircle className="h-4 w-4" />}
        <span>{describeTestResult(result)}</span>
      </div>
      {result.ok && result.sample.length > 0 && (
        <ul className="mt-1 list-disc pl-6">
          {result.sample.map((s) => <li key={s.url}><span className="font-medium">{s.title}</span> — <span className="font-mono">{s.url}</span></li>)}
        </ul>
      )}
    </div>
  );
}
