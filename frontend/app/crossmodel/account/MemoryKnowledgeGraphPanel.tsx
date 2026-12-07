'use client';

import { useState, useEffect, useCallback } from 'react';
import {
  memoryStudioApi,
  type StudioGraphEdge,
  type StudioGraphEntity,
} from '@/lib/api/memory-studio';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from '@/components/ui/empty';
import { useT } from '@/lib/i18n/client';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import { Network, Search, Trash2, RefreshCw, ArrowRight, Clock } from 'lucide-react';

function formatShortDate(iso: string | null | undefined): string {
  if (!iso) return '';
  return iso.slice(0, 10);
}

function formatPredicate(predicate: string): string {
  return predicate.replace(/_/g, ' ');
}

export interface MemoryKnowledgeGraphViewProps {
  entities: StudioGraphEntity[];
  edges: StudioGraphEdge[];
  loading: boolean;
  loadError: boolean;
  searchQuery: string;
  includeExpired: boolean;
  expiringEdgeId: string | null;
  onSearchChange: (next: string) => void;
  onToggleIncludeExpired: () => void;
  onRefresh: () => void;
  onForgetEdge: (edgeId: string) => void;
}

export function MemoryKnowledgeGraphView({
  entities,
  edges,
  loading,
  loadError,
  searchQuery,
  includeExpired,
  expiringEdgeId,
  onSearchChange,
  onToggleIncludeExpired,
  onRefresh,
  onForgetEdge,
}: MemoryKnowledgeGraphViewProps) {
  const t = useT('memoryStudio');

  return (
    <div className="space-y-4" data-testid="memory-kg-panel">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-ink mb-0.5">{t('kgTitle')}</h3>
          <p className="text-xs text-muted-foreground">{t('kgSubtitle')}</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            onClick={onToggleIncludeExpired}
            data-testid="kg-toggle-expired-btn"
          >
            <Clock className="size-3 mr-1" aria-hidden />
            {includeExpired ? t('kgHideExpired') : t('kgShowExpired')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            onClick={onRefresh}
            disabled={loading}
            data-testid="kg-refresh-btn"
          >
            <RefreshCw className={cn('size-3 mr-1', loading && 'animate-spin')} aria-hidden />
            {t('kgRefresh')}
          </Button>
        </div>
      </div>

      {/* Search bar */}
      <div className="relative">
        <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 size-3.5 text-muted-foreground" aria-hidden />
        <Input
          value={searchQuery}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder={t('kgSearchPlaceholder')}
          aria-label={t('kgSearchAria')}
          className="h-8 text-sm pl-8"
          data-testid="kg-search-input"
        />
      </div>

      {loading && edges.length === 0 && entities.length === 0 ? (
        <div className="flex justify-center py-8">
          <Spinner className="size-5 text-brand-accent" />
        </div>
      ) : loadError ? (
        <LoadErrorState message={t('kgLoadError')} onRetry={onRefresh} />
      ) : (
        <>
          {/* Entities strip */}
          {entities.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-ink-3">
                {t('kgEntitiesHeading', { count: entities.length })}
              </p>
              <div className="flex flex-wrap gap-1.5" data-testid="kg-entities-list">
                {entities.slice(0, 24).map((ent) => {
                  const selected = searchQuery.trim().toLowerCase() === ent.canonicalName.toLowerCase();
                  return (
                    <button
                      key={ent.id}
                      type="button"
                      onClick={() => onSearchChange(selected ? '' : ent.canonicalName)}
                      data-testid="kg-entity-pill"
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-colors',
                        selected
                          ? 'border-brand-accent bg-brand-soft text-brand-text font-medium'
                          : 'border-line bg-surface text-ink-2 hover:bg-hover hover:text-ink',
                      )}
                    >
                      <span className="truncate max-w-[160px]">{ent.canonicalName}</span>
                      <span className="text-[10px] text-ink-3 tabular-nums">
                        {t('kgEdgeCount', { count: ent.activeEdgeCount })}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Empty states */}
          {edges.length === 0 && !searchQuery.trim() && (
            <Empty className="border p-8">
              <EmptyHeader>
                <EmptyMedia>
                  <Network className="size-8 text-muted-foreground/40" aria-hidden />
                </EmptyMedia>
                <EmptyDescription className="text-sm text-muted-foreground">
                  {t('kgEmptyTitle')}
                </EmptyDescription>
                <EmptyDescription className="text-xs">
                  {t('kgEmptyBody')}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}

          {edges.length === 0 && searchQuery.trim() && (
            <div className="rounded-lg border border-dashed p-6 text-center">
              <Search className="size-6 mx-auto mb-2 text-muted-foreground/40" aria-hidden />
              <p className="text-sm text-muted-foreground">
                {t('kgNoMatches', { query: searchQuery.trim() })}
              </p>
            </div>
          )}

          {/* Bi-temporal edges list */}
          {edges.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs font-medium text-ink-3">
                {t('kgEdgesHeading', { count: edges.length })}
              </p>
              <div className="divide-y rounded-lg border border-line overflow-hidden bg-raised">
                {edges.map((edge) => {
                  const isExpired = edge.validUntil !== null;
                  const isBusy = expiringEdgeId === edge.id;
                  const pct = Math.round(Math.max(0, Math.min(1, edge.confidence)) * 100);
                  return (
                    <div
                      key={edge.id}
                      data-testid="kg-edge-card"
                      className={cn(
                        'px-3.5 py-3 flex items-start justify-between gap-3',
                        isExpired && 'opacity-70 bg-muted/30',
                      )}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5 text-xs">
                          <span className="font-semibold text-ink">{edge.subjectName}</span>
                          <ArrowRight className="size-3 text-ink-3 shrink-0" aria-hidden />
                          <span className="rounded bg-surface border border-line px-1.5 py-0.5 text-[11px] text-ink-2">
                            {formatPredicate(edge.predicate)}
                          </span>
                          <ArrowRight className="size-3 text-ink-3 shrink-0" aria-hidden />
                          <span className="font-medium text-ink">{edge.objectName}</span>
                        </div>
                        <p className="text-xs text-ink-2 leading-snug break-words">
                          {edge.factText}
                        </p>
                        <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink-3 pt-0.5">
                          <span className="rounded-full bg-surface border border-line px-2 py-0.5">
                            {edge.scopeType === 'project' ? t('kgScopeProject') : t('kgScopeUser')}
                          </span>
                          <span>{t('kgValidFrom', { date: formatShortDate(edge.validFrom) })}</span>
                          {isExpired && (
                            <span className="text-warning">
                              {t('kgValidUntil', { date: formatShortDate(edge.validUntil) })}
                            </span>
                          )}
                          <span className="tabular-nums">{t('kgConfidence', { pct })}</span>
                        </div>
                      </div>
                      {!isExpired && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={isBusy}
                          onClick={() => onForgetEdge(edge.id)}
                          data-testid="kg-forget-edge-btn"
                          className="h-7 text-xs shrink-0 text-muted-foreground hover:text-destructive hover:border-destructive/40"
                        >
                          <Trash2 className="size-3 mr-1" aria-hidden />
                          {isBusy ? t('kgForgetting') : t('kgForgetAction')}
                        </Button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function MemoryKnowledgeGraphPanel() {
  const t = useT('memoryStudio');
  const [entities, setEntities] = useState<StudioGraphEntity[]>([]);
  const [edges, setEdges] = useState<StudioGraphEdge[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [includeExpired, setIncludeExpired] = useState(false);
  const [expiringEdgeId, setExpiringEdgeId] = useState<string | null>(null);

  const loadGraph = useCallback(
    async (q: string, expired: boolean) => {
      setLoading(true);
      try {
        const data = await memoryStudioApi.getKnowledgeGraph({
          q: q.trim() || undefined,
          includeExpired: expired,
        });
        setEntities(data.entities);
        setEdges(data.edges);
        setLoadError(false);
      } catch {
        setLoadError(true);
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    if (!searchQuery.trim()) {
      void loadGraph('', includeExpired);
      return;
    }
    const timer = setTimeout(() => {
      void loadGraph(searchQuery, includeExpired);
    }, 220);
    return () => clearTimeout(timer);
  }, [searchQuery, includeExpired, loadGraph]);

  const handleForgetEdge = async (edgeId: string) => {
    setExpiringEdgeId(edgeId);
    try {
      const res = await memoryStudioApi.expireKnowledgeGraphEdge(edgeId);
      setEdges((prev) =>
        includeExpired
          ? prev.map((e) => (e.id === edgeId ? { ...e, validUntil: res.validUntil } : e))
          : prev.filter((e) => e.id !== edgeId),
      );
      toast.success(t('kgForgetSuccess'));
    } catch {
      toast.error(t('kgForgetFailed'));
    } finally {
      setExpiringEdgeId(null);
    }
  };

  return (
    <MemoryKnowledgeGraphView
      entities={entities}
      edges={edges}
      loading={loading}
      loadError={loadError}
      searchQuery={searchQuery}
      includeExpired={includeExpired}
      expiringEdgeId={expiringEdgeId}
      onSearchChange={setSearchQuery}
      onToggleIncludeExpired={() => setIncludeExpired((prev) => !prev)}
      onRefresh={() => void loadGraph(searchQuery, includeExpired)}
      onForgetEdge={handleForgetEdge}
    />
  );
}
