'use client';

/**
 * Account → Integrations → the CONNECTOR CATALOGUE (roadmap AGT-7,
 * docs/CONNECTORS.md).
 *
 * One searchable list of everything Digby can connect to — built-ins, the
 * one-click MCP servers, the automation bridges and apps with no connector —
 * with a status per entry (connected / available / needs admin / coming / no
 * connector), category chips and a status filter. A search that finds nothing
 * (debounced) and every "Request a connector" press are recorded LOCALLY on
 * the instance (only the app name); admins see the ranked "Most requested"
 * list. Apps without a connector carry the "Use computer control" hint, and
 * the "Apps without a connector" setting (off / ask / allow) lives here.
 *
 * Picking an MCP template or a bridge fires CONNECTOR_PICK_EVENT; the MCP
 * servers section below opens its dialog. A built-in scrolls to its card.
 * Every string comes from the `connectors` catalog (useT). Presentational
 * pieces are exported for the tests.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { AlertCircle, CheckCircle2, CloudOff, ExternalLink, Loader2, MessageSquarePlus, Monitor, Plug, Search, Server, Workflow } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { useT } from '@/lib/i18n/client';
import type { MessageKey } from '@/lib/i18n/translate';
import {
  connectorsApi, type CatalogEntry, type CatalogStatus, type ConnectorCatalog, type DemandRow, type FallbackMode,
} from '@/lib/api/connectors';
import {
  CONNECTOR_PICK_EVENT, EMPTY_FILTER, SEARCH_MISS_DEBOUNCE_MS, builtinSectionId, canConnect, canRequest, filterCatalog, isSearchMiss,
  pickEventFor, showsComputerHint, type CatalogFilter,
} from '@/lib/connectors';

type Key = MessageKey<'connectors'>;
const STATUSES: CatalogStatus[] = ['connected', 'available', 'needs_admin', 'coming', 'no_connector'];
const FALLBACK_MODES: FallbackMode[] = ['off', 'ask', 'allow'];
const CHIP = 'h-7 px-2.5 rounded-full border text-[11px] whitespace-nowrap transition-colors';

function categoryKey(c: string): Key { return `category_${c}` as Key; }

// ── Presentational pieces (exported for tests) ──────────────────────────────

export function StatusBadge({ status }: { status: CatalogStatus }) {
  const t = useT('connectors');
  return (
    <Badge
      variant="outline"
      data-catalog-status={status}
      className={cn('text-[10px] h-5 px-1.5 gap-0.5 whitespace-nowrap',
        status === 'connected' && 'bg-success-muted text-success-strong border-ok/40',
        status === 'available' && 'text-ink-2',
        status === 'needs_admin' && 'border-warn/40 text-warn-ink',
        status === 'coming' && 'text-muted-foreground',
        status === 'no_connector' && 'border-dashed text-muted-foreground')}
    >
      {status === 'connected' && <CheckCircle2 className="size-2.5" aria-hidden="true" />}
      {t(`status_${status}` as Key)}
    </Badge>
  );
}

export function CatalogFilters({ categories, filter, onChange }: { categories: string[]; filter: CatalogFilter; onChange: (f: CatalogFilter) => void }) {
  const t = useT('connectors');
  return (
    <div className="space-y-2">
      <div className="relative">
        <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" aria-hidden="true" />
        <Input
          type="search"
          data-catalog-search
          aria-label={t('searchLabel')}
          placeholder={t('searchPlaceholder')}
          className="h-8 pl-8 text-xs"
          value={filter.query}
          onChange={(e) => onChange({ ...filter, query: e.target.value })}
        />
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <div role="group" aria-label={t('categoriesAria')} className="flex flex-wrap gap-1">
          <button type="button" data-catalog-category="" aria-pressed={filter.category === null} onClick={() => onChange({ ...filter, category: null })}
            className={cn(CHIP, filter.category === null ? 'bg-primary text-primary-foreground border-primary' : 'bg-muted/40 hover:bg-muted')}>
            {t('allCategories')}
          </button>
          {categories.map((c) => (
            <button key={c} type="button" data-catalog-category={c} aria-pressed={filter.category === c} onClick={() => onChange({ ...filter, category: filter.category === c ? null : c })}
              className={cn(CHIP, filter.category === c ? 'bg-primary text-primary-foreground border-primary' : 'bg-muted/40 hover:bg-muted')}>
              {t(categoryKey(c))}
            </button>
          ))}
        </div>
        <label className="ml-auto flex items-center gap-1.5 text-[11px] text-muted-foreground">
          {t('statusFilterLabel')}
          <select
            data-catalog-status-filter
            className="h-7 rounded-md border bg-background px-1.5 text-[11px] text-foreground"
            value={filter.status ?? ''}
            onChange={(e) => onChange({ ...filter, status: (e.target.value || null) as CatalogStatus | null })}
          >
            <option value="">{t('statusAny')}</option>
            {STATUSES.map((s) => <option key={s} value={s}>{t(`status_${s}` as Key)}</option>)}
          </select>
        </label>
      </div>
    </div>
  );
}

function computerHintKey(fallback: ConnectorCatalog['fallback']): Key {
  if (fallback.mode === 'off') return 'computerHint_off';
  if (fallback.computer !== 'ready' && fallback.browser !== 'act') return 'computerHintNoDevice';
  return fallback.mode === 'allow' ? 'computerHint_allow' : 'computerHint_ask';
}

export function ComputerControlHint({ fallback }: { fallback: ConnectorCatalog['fallback'] }) {
  const t = useT('connectors');
  return (
    <p data-computer-hint={fallback.mode} className="flex items-start gap-1.5 text-[11px] text-ink-2">
      <Monitor className="size-3.5 mt-px flex-shrink-0 text-brand-accent" aria-hidden="true" />
      <span><strong className="font-medium">{t('useComputerControl')}</strong> · {t(computerHintKey(fallback))}</span>
    </p>
  );
}

export interface ConnectorCardProps {
  entry: CatalogEntry;
  fallback: ConnectorCatalog['fallback'];
  requested?: boolean;
  onConnect?: (e: CatalogEntry) => void;
  onRequest?: (e: CatalogEntry) => void;
}

export function ConnectorCard({ entry: e, fallback, requested, onConnect, onRequest }: ConnectorCardProps) {
  const t = useT('connectors');
  const Icon = e.source === 'bridge' ? Workflow : e.network === 'local_only' || (e.source === 'template' && e.downloadsAtRuntime) ? Server : Plug;
  return (
    <li data-catalog-entry={e.id} className="rounded-xl border p-3 flex flex-col gap-1.5 min-w-0">
      <div className="flex items-start gap-2 min-w-0">
        <Icon className="size-4 mt-0.5 flex-shrink-0 text-brand-accent" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-xs font-semibold break-words">{e.name}</span>
            <StatusBadge status={e.status} />
          </div>
          <p className="text-[10px] text-muted-foreground">{t(`source_${e.source}` as Key)}</p>
        </div>
      </div>
      {e.description && <p className="text-[11px] text-ink-2 leading-relaxed line-clamp-3">{e.description}</p>}
      {e.statusReason && <p data-status-reason={e.statusReason} className="text-[11px] text-muted-foreground">{t(`reason_${e.statusReason}` as Key)}</p>}
      {e.connection && e.status === 'connected' && (
        <p data-catalog-tools={e.connection.toolCount} className="text-[11px] text-muted-foreground">
          {t('mcpToolCount', { count: e.connection.toolCount })}{e.connection.health === 'degraded' ? ` · ${t('mcpHealthFlaky')}` : ''}
        </p>
      )}
      {e.connection?.lastError && e.status !== 'connected' && (
        <p data-catalog-error className="text-[11px] text-destructive break-words">{e.connection.lastError}</p>
      )}
      {(e.downloadsAtRuntime || e.network === 'local_only' || e.network === 'your_server') && (
        <div className="flex flex-wrap gap-1">
          {(e.network === 'local_only' || (e.source === 'template' && e.downloadsAtRuntime)) && <Badge variant="outline" className="text-[10px] h-5 px-1.5">{t('badgeLocal')}</Badge>}
          {e.downloadsAtRuntime && <Badge variant="outline" className="text-[10px] h-5 px-1.5">{t('badgeDownloads')}</Badge>}
          {e.network === 'your_server' && <Badge variant="outline" className="text-[10px] h-5 px-1.5">{t('badgeYourServer')}</Badge>}
        </div>
      )}
      {e.tools && (e.tools.read.length > 0 || e.tools.write.length > 0) && (
        <dl className="text-[10px] text-muted-foreground space-y-0.5">
          {e.tools.read.length > 0 && <div><dt className="inline font-medium">{t('readsLabel')} </dt><dd className="inline">{e.tools.read.join(' · ')}</dd></div>}
          {e.tools.write.length > 0 && <div><dt className="inline font-medium">{t('changesLabel')} </dt><dd className="inline">{e.tools.write.join(' · ')}</dd></div>}
          {e.scopes && e.scopes.length > 0 && <div><dt className="inline font-medium">{t('scopesLabel')} </dt><dd className="inline">{e.scopes.join(' · ')}</dd></div>}
        </dl>
      )}
      {showsComputerHint(e) && <ComputerControlHint fallback={fallback} />}
      <div className="flex flex-wrap items-center gap-1.5 pt-0.5 mt-auto">
        {canConnect(e) && (
          <Button size="sm" variant="outline" className="h-7 text-[11px] gap-1" data-catalog-connect={e.id} onClick={() => onConnect?.(e)}>
            <Plug className="size-3" aria-hidden="true" /> {e.source === 'builtin' ? t('actionSetUp') : t('actionConnect')}
          </Button>
        )}
        {e.status === 'connected' && (
          <Button size="sm" variant="ghost" className="h-7 text-[11px]" data-catalog-manage={e.id} onClick={() => onConnect?.(e)}>{t('actionManage')}</Button>
        )}
        {canRequest(e) && (
          <Button size="sm" variant="ghost" className="h-7 text-[11px] gap-1" data-catalog-request={e.id} disabled={requested} onClick={() => onRequest?.(e)}>
            <MessageSquarePlus className="size-3" aria-hidden="true" /> {requested ? t('actionRequested') : t('actionRequest')}
          </Button>
        )}
        {e.docsUrl && (
          <a href={e.docsUrl} target="_blank" rel="noopener noreferrer" className="ml-auto inline-flex items-center gap-0.5 text-[10px] text-muted-foreground hover:text-foreground">
            {t('actionDocs')} <ExternalLink className="size-2.5" aria-hidden="true" />
          </a>
        )}
      </div>
    </li>
  );
}

export function CatalogEmpty({ query, filtered, fallback, requested, onRequest, onClear }: {
  query: string; filtered: boolean; fallback: ConnectorCatalog['fallback']; requested?: boolean; onRequest?: () => void; onClear?: () => void;
}) {
  const t = useT('connectors');
  if (filtered) {
    return (
      <div data-catalog-empty="filtered" className="rounded-xl border border-dashed p-4 text-center space-y-2">
        <p className="text-[11px] text-muted-foreground">{t('noResultsFiltered')}</p>
        <Button size="sm" variant="outline" className="h-7 text-[11px]" onClick={onClear}>{t('clearFilters')}</Button>
      </div>
    );
  }
  return (
    <div data-catalog-empty="miss" className="rounded-xl border border-dashed p-4 space-y-2">
      <p className="text-xs font-medium">{t('noResults', { query: query.trim() })}</p>
      <p className="text-[11px] text-muted-foreground">{t('noResultsRequest')}</p>
      <ComputerControlHint fallback={fallback} />
      <Button size="sm" variant="outline" className="h-7 text-[11px] gap-1" data-catalog-request-miss disabled={requested} onClick={onRequest}>
        <MessageSquarePlus className="size-3" aria-hidden="true" /> {requested ? t('actionRequested') : t('actionRequest')}
      </Button>
    </div>
  );
}

export function FallbackSetting({ fallback, saving, onChange }: { fallback: ConnectorCatalog['fallback']; saving?: boolean; onChange?: (m: FallbackMode) => void }) {
  const t = useT('connectors');
  return (
    <fieldset data-fallback-setting={fallback.mode} className="rounded-xl border p-3 space-y-2">
      <legend className="px-1 text-xs font-semibold flex items-center gap-1.5"><Monitor className="size-3.5 text-brand-accent" aria-hidden="true" /> {t('fallbackTitle')}</legend>
      <p className="text-[11px] text-muted-foreground leading-relaxed">{t('fallbackIntro')}</p>
      <div role="radiogroup" aria-label={t('fallbackLegend')} className="flex flex-wrap gap-1">
        {FALLBACK_MODES.map((m) => (
          <button key={m} type="button" role="radio" aria-checked={fallback.mode === m} data-fallback-mode={m} disabled={saving}
            onClick={() => onChange?.(m)}
            className={cn('h-7 px-2.5 rounded-md border text-[11px]', fallback.mode === m ? 'bg-primary text-primary-foreground border-primary' : 'bg-muted/40 hover:bg-muted')}>
            {t(`fallback_${m}` as Key)}
          </button>
        ))}
        {saving && <Loader2 className="size-3.5 animate-spin self-center text-muted-foreground" aria-hidden="true" />}
      </div>
      <p className="text-[11px] text-ink-2">{t(`fallbackHint_${fallback.mode}` as Key)}</p>
      <p className="text-[10px] text-muted-foreground">{t(`computer_${fallback.computer}` as Key)} {t(`browser_${fallback.browser}` as Key)}</p>
    </fieldset>
  );
}

export function MostRequested({ rows }: { rows: DemandRow[] }) {
  const t = useT('connectors');
  return (
    <section data-most-requested className="rounded-xl border p-3 space-y-2">
      <h3 className="text-xs font-semibold flex items-center gap-1.5"><MessageSquarePlus className="size-3.5 text-brand-accent" aria-hidden="true" /> {t('mostRequestedTitle')}</h3>
      <p className="text-[11px] text-muted-foreground">{t('mostRequestedIntro')}</p>
      {rows.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">{t('mostRequestedEmpty')}</p>
      ) : (
        <ol className="space-y-1">
          {rows.map((r, i) => (
            <li key={r.name} data-demand-row={r.name} className="flex items-center gap-2 text-[11px]">
              <span className="w-5 text-right tabular-nums text-muted-foreground">{i + 1}.</span>
              <span className="font-medium break-all">{r.name}</span>
              <span className="ml-auto text-muted-foreground whitespace-nowrap">{t('requestsCount', { count: r.requests })} · {t('searchesCount', { count: r.searches })}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

// ── The section ──────────────────────────────────────────────────────────────

export default function ConnectorCatalogSection() {
  const t = useT('connectors');
  const [catalog, setCatalog] = useState<ConnectorCatalog | null>(null);
  const [failed, setFailed] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [filter, setFilter] = useState<CatalogFilter>(EMPTY_FILTER);
  const [requested, setRequested] = useState<Set<string>>(new Set());
  const [savingFallback, setSavingFallback] = useState(false);
  const [demand, setDemand] = useState<DemandRow[] | null>(null);
  const recordedMisses = useRef<Set<string>>(new Set());

  const load = useCallback(async () => {
    try {
      const c = await connectorsApi.catalog();
      setCatalog(c);
      setFailed(false);
      if (c.admin) connectorsApi.demand(20).then((d) => setDemand(d.rows)).catch(() => setDemand(null));
    } catch (err: any) {
      // A child account (403) or a backend without the catalogue (404) shows nothing.
      if (err?.response?.status === 403 || err?.response?.status === 404) { setHidden(true); return; }
      setFailed(true);
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const visible = useMemo(() => (catalog ? filterCatalog(catalog.entries, filter) : []), [catalog, filter]);
  const miss = !!catalog && isSearchMiss(catalog.entries, filter);
  const missKey = filter.query.trim().toLowerCase();

  // A search that found nothing is recorded once the user stops typing — only the app name, only once per name per visit.
  useEffect(() => {
    if (!miss || recordedMisses.current.has(missKey)) return;
    const timer = setTimeout(() => {
      recordedMisses.current.add(missKey);
      connectorsApi.recordDemand('search_miss', filter.query.trim()).catch(() => { /* a hint, never an error */ });
    }, SEARCH_MISS_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [miss, missKey, filter.query]);

  const request = async (app: string, key: string) => {
    try {
      await connectorsApi.recordDemand('request', app);
      setRequested((s) => new Set(s).add(key));
      toast.success(t('requestedToast'));
    } catch {
      toast.error(t('requestFailed'));
    }
  };

  const connect = (e: CatalogEntry) => {
    const pick = pickEventFor(e);
    if (pick) { window.dispatchEvent(new CustomEvent(CONNECTOR_PICK_EVENT, { detail: pick })); return; }
    const section = builtinSectionId(e);
    if (section) document.querySelector(`[data-connector-section="${section}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const setFallback = async (mode: FallbackMode) => {
    if (!catalog || mode === catalog.fallback.mode) return;
    setSavingFallback(true);
    try {
      const saved = await connectorsApi.setPreferences(mode);
      setCatalog((c) => (c ? { ...c, fallback: { ...c.fallback, mode: saved.fallback } } : c));
      toast.success(t('fallbackSaved'));
    } catch {
      toast.error(t('fallbackSaveFailed'));
    } finally {
      setSavingFallback(false);
    }
  };

  if (hidden) return null;
  if (failed && !catalog) {
    return (
      <div data-connector-catalog="error" className="rounded-xl border border-destructive/30 bg-destructive/5 p-3 flex items-center gap-2 text-[11px] text-destructive">
        <AlertCircle className="size-3.5" aria-hidden="true" /> {t('loadError')}
        <button type="button" className="underline" onClick={() => void load()}>{t('retry')}</button>
      </div>
    );
  }
  if (!catalog) {
    return <p data-connector-catalog="loading" className="text-[11px] text-muted-foreground flex items-center gap-1"><Loader2 className="size-3 animate-spin" aria-hidden="true" /> {t('loading')}</p>;
  }

  const filtered = !miss && visible.length === 0;
  return (
    <section data-connector-catalog="ready" className="space-y-3" aria-label={t('title')}>
      <div className="flex items-center gap-2">
        <Plug className="size-5 text-brand-accent flex-shrink-0" aria-hidden="true" />
        <h2 className="text-sm font-semibold">{t('title')}</h2>
        <span className="ml-auto text-[10px] text-muted-foreground" data-catalog-count={visible.length}>{t('resultCount', { count: visible.length })}</span>
      </div>
      <p className="text-[11px] text-muted-foreground leading-relaxed">{t('intro')}</p>
      {catalog.airgap && catalog.hiddenForAirgap > 0 && (
        <p data-airgap-notice className="flex items-center gap-1.5 rounded-md bg-hover px-2.5 py-1.5 text-[11px] text-ink-2">
          <CloudOff className="size-3.5" aria-hidden="true" /> {t('airgapNotice', { count: catalog.hiddenForAirgap })}
        </p>
      )}
      <CatalogFilters categories={catalog.categories} filter={filter} onChange={setFilter} />
      {visible.length > 0 ? (
        <ul data-catalog-list className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {visible.map((e) => (
            <ConnectorCard key={e.id} entry={e} fallback={catalog.fallback} requested={requested.has(e.id)} onConnect={connect} onRequest={(x) => void request(x.name, x.id)} />
          ))}
        </ul>
      ) : (
        <CatalogEmpty
          query={filter.query}
          filtered={filtered}
          fallback={catalog.fallback}
          requested={requested.has(`q:${missKey}`)}
          onRequest={() => void request(filter.query.trim(), `q:${missKey}`)}
          onClear={() => setFilter(EMPTY_FILTER)}
        />
      )}
      <FallbackSetting fallback={catalog.fallback} saving={savingFallback} onChange={(m) => void setFallback(m)} />
      {catalog.admin && demand && <MostRequested rows={demand} />}
    </section>
  );
}
