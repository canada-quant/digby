'use client';

import { useState, useEffect, useCallback } from 'react';
import {
  memoryStudioApi,
  type StudioProceduralLearning,
} from '@/lib/api/memory-studio';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Spinner } from '@/components/ui/spinner';
import { LoadErrorState } from '@/components/ui/load-error-state';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia } from '@/components/ui/empty';
import { useT } from '@/lib/i18n/client';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import {
  Sparkles,
  Check,
  X,
  Pencil,
  Archive,
  RotateCcw,
  RefreshCw,
  ChevronDown,
  ChevronRight,
} from 'lucide-react';

export interface MemoryLearningsViewProps {
  items: StudioProceduralLearning[];
  loading: boolean;
  loadError: boolean;
  busyId: string | null;
  editingId: string | null;
  editTrigger: string;
  editRule: string;
  showArchived: boolean;
  onRefresh: () => void;
  onApprove: (item: StudioProceduralLearning) => void;
  onDismissOrArchive: (item: StudioProceduralLearning) => void;
  onRestore: (item: StudioProceduralLearning) => void;
  onStartEdit: (item: StudioProceduralLearning) => void;
  onEditTriggerChange: (value: string) => void;
  onEditRuleChange: (value: string) => void;
  onSaveEdit: (item: StudioProceduralLearning) => void;
  onCancelEdit: () => void;
  onToggleArchived: () => void;
}

export function MemoryLearningsView({
  items,
  loading,
  loadError,
  busyId,
  editingId,
  editTrigger,
  editRule,
  showArchived,
  onRefresh,
  onApprove,
  onDismissOrArchive,
  onRestore,
  onStartEdit,
  onEditTriggerChange,
  onEditRuleChange,
  onSaveEdit,
  onCancelEdit,
  onToggleArchived,
}: MemoryLearningsViewProps) {
  const t = useT('memoryStudio');

  const proposed = items.filter((it) => it.status === 'proposed');
  const active = items.filter((it) => it.status === 'active');
  const archived = items.filter((it) => it.status === 'archived');

  const renderCard = (item: StudioProceduralLearning, testId: string) => {
    const isEditing = editingId === item.id;
    const isBusy = busyId === item.id;
    const scopeLabel = item.scopeType === 'project' && item.scopeName
      ? item.scopeName
      : t('learningsScopePersonal');

    return (
      <div
        key={item.id}
        data-testid={testId}
        className={cn(
          'px-3.5 py-3 space-y-2',
          item.status === 'archived' && 'opacity-75 bg-muted/30',
        )}
      >
        {isEditing ? (
          <div className="space-y-2.5" data-testid="learning-edit-form">
            <div className="space-y-1">
              <label className="text-[11px] font-medium text-ink-3 block">
                {t('learningsTriggerLabel')}
              </label>
              <Input
                value={editTrigger}
                onChange={(e) => onEditTriggerChange(e.target.value)}
                placeholder={t('learningsTriggerPlaceholder')}
                maxLength={160}
                className="h-8 text-xs"
                data-testid="learning-edit-trigger"
              />
            </div>
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <label className="text-[11px] font-medium text-ink-3 block">
                  {t('learningsRuleLabel')}
                </label>
                <span className="text-[11px] tabular-nums text-ink-3">
                  {`${editRule.length}/360`}
                </span>
              </div>
              <Textarea
                value={editRule}
                onChange={(e) => onEditRuleChange(e.target.value)}
                placeholder={t('learningsRulePlaceholder')}
                maxLength={360}
                className="text-sm min-h-[68px]"
                data-testid="learning-edit-rule"
              />
            </div>
            {editRule.trim().length > 0 && editRule.trim().length < 8 && (
              <p className="text-xs text-warning">{t('learningsRuleTooShort')}</p>
            )}
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                className="h-7 text-xs bg-brand hover:bg-brand-hover text-brand-foreground"
                disabled={isBusy || editRule.trim().length < 8}
                onClick={() => onSaveEdit(item)}
                data-testid="learning-save-edit-btn"
              >
                <Check className="size-3 mr-1" aria-hidden />
                {t('learningsSave')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 text-xs"
                onClick={onCancelEdit}
                data-testid="learning-cancel-edit-btn"
              >
                <X className="size-3 mr-1" aria-hidden />
                {t('learningsCancel')}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <span className="rounded-full border border-line bg-surface px-2 py-0.5 font-medium text-ink-2">
                  {scopeLabel}
                </span>
                <span className="text-ink-3">{item.trigger}</span>
              </div>
              <p className="text-sm text-ink leading-snug break-words">{item.rule}</p>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              {item.status === 'proposed' && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    disabled={isBusy}
                    onClick={() => onApprove(item)}
                    data-testid="learning-approve-btn"
                    className="h-7 text-xs bg-brand hover:bg-brand-hover text-brand-foreground"
                  >
                    <Check className="size-3 mr-1" aria-hidden />
                    {t('learningsApprove')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isBusy}
                    onClick={() => onStartEdit(item)}
                    data-testid="learning-edit-btn"
                    className="h-7 text-xs"
                  >
                    <Pencil className="size-3 mr-1" aria-hidden />
                    {t('learningsEdit')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isBusy}
                    onClick={() => onDismissOrArchive(item)}
                    data-testid="learning-dismiss-btn"
                    className="h-7 text-xs"
                  >
                    <X className="size-3 mr-1" aria-hidden />
                    {t('learningsDismiss')}
                  </Button>
                </>
              )}
              {item.status === 'active' && (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={isBusy}
                    onClick={() => onStartEdit(item)}
                    data-testid="learning-edit-btn"
                    className="h-7 text-xs"
                  >
                    <Pencil className="size-3 mr-1" aria-hidden />
                    {t('learningsEdit')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={isBusy}
                    onClick={() => onDismissOrArchive(item)}
                    data-testid="learning-archive-btn"
                    className="h-7 text-xs text-muted-foreground hover:text-destructive"
                  >
                    <Archive className="size-3 mr-1" aria-hidden />
                    {t('learningsArchive')}
                  </Button>
                </>
              )}
              {item.status === 'archived' && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={isBusy}
                  onClick={() => onRestore(item)}
                  data-testid="learning-restore-btn"
                  className="h-7 text-xs"
                >
                  <RotateCcw className="size-3 mr-1" aria-hidden />
                  {t('learningsRestore')}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-4" data-testid="memory-learnings-panel">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-ink mb-0.5">{t('learningsTitle')}</h3>
          <p className="text-xs text-muted-foreground">{t('learningsSubtitle')}</p>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 text-xs shrink-0"
          onClick={onRefresh}
          disabled={loading}
          data-testid="learnings-refresh-btn"
        >
          <RefreshCw className={cn('size-3 mr-1', loading && 'animate-spin')} aria-hidden />
          {t('learningsRefresh')}
        </Button>
      </div>

      {loading && items.length === 0 ? (
        <div className="flex justify-center py-8">
          <Spinner className="size-5 text-brand-accent" />
        </div>
      ) : loadError ? (
        <LoadErrorState message={t('learningsLoadError')} onRetry={onRefresh} />
      ) : items.length === 0 ? (
        <Empty className="border p-8">
          <EmptyHeader>
            <EmptyMedia>
              <Sparkles className="size-8 text-muted-foreground/40" aria-hidden />
            </EmptyMedia>
            <EmptyDescription className="text-sm text-muted-foreground">
              {t('learningsEmptyTitle')}
            </EmptyDescription>
            <EmptyDescription className="text-xs">
              {t('learningsEmptyBody')}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="space-y-4">
          {/* Proposed approval queue */}
          {proposed.length > 0 && (
            <div className="space-y-2" data-testid="learnings-proposed-section">
              <p className="text-xs font-semibold text-warning">
                {t('learningsProposedHeading', { count: proposed.length })}
              </p>
              <div className="divide-y rounded-lg border border-brand-border bg-brand-faint overflow-hidden">
                {proposed.map((it) => renderCard(it, 'learning-proposed-card'))}
              </div>
            </div>
          )}

          {/* Active learnings */}
          {active.length > 0 && (
            <div className="space-y-2" data-testid="learnings-active-section">
              <p className="text-xs font-semibold text-success">
                {t('learningsActiveHeading', { count: active.length })}
              </p>
              <div className="divide-y rounded-lg border border-line bg-raised overflow-hidden">
                {active.map((it) => renderCard(it, 'learning-active-card'))}
              </div>
            </div>
          )}

          {/* Archived learnings (progressive disclosure, closed by default) */}
          {archived.length > 0 && (
            <div className="space-y-2" data-testid="learnings-archived-section">
              <button
                type="button"
                onClick={onToggleArchived}
                data-testid="learnings-toggle-archived-btn"
                className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-3 hover:text-ink transition-colors"
              >
                {showArchived ? (
                  <ChevronDown className="size-3.5" aria-hidden />
                ) : (
                  <ChevronRight className="size-3.5" aria-hidden />
                )}
                <span>
                  {showArchived
                    ? t('learningsHideArchived')
                    : t('learningsShowArchived', { count: archived.length })}
                </span>
              </button>
              {showArchived && (
                <div className="divide-y rounded-lg border border-line overflow-hidden">
                  {archived.map((it) => renderCard(it, 'learning-archived-card'))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function MemoryLearningsPanel() {
  const t = useT('memoryStudio');
  const [items, setItems] = useState<StudioProceduralLearning[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTrigger, setEditTrigger] = useState('');
  const [editRule, setEditRule] = useState('');
  const [showArchived, setShowArchived] = useState(false);

  const loadLearnings = useCallback(async () => {
    setLoading(true);
    try {
      const data = await memoryStudioApi.listLearnings({ status: 'all' });
      setItems(data.items);
      setLoadError(false);
    } catch {
      setLoadError(true);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadLearnings();
  }, [loadLearnings]);

  const applyUpdated = (updated: StudioProceduralLearning, supersededId?: string) => {
    setItems((prev) =>
      prev.map((it) => {
        if (it.id === updated.id) return updated;
        if (supersededId && it.id === supersededId) {
          return { ...it, status: 'archived', rawStatus: 'superseded' };
        }
        return it;
      }),
    );
  };

  const handleApprove = async (item: StudioProceduralLearning) => {
    setBusyId(item.id);
    try {
      const res = await memoryStudioApi.patchLearning(item.id, {
        status: 'active',
        scopeType: item.scopeType,
        scopeId: item.scopeId,
      });
      applyUpdated(res.learning, res.supersededId);
      toast.success(t('learningsApprovedToast'));
    } catch {
      toast.error(t('learningsActionFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const handleDismissOrArchive = async (item: StudioProceduralLearning) => {
    setBusyId(item.id);
    try {
      const res = await memoryStudioApi.patchLearning(item.id, {
        status: 'archived',
        scopeType: item.scopeType,
        scopeId: item.scopeId,
      });
      applyUpdated(res.learning);
      toast.success(item.status === 'proposed' ? t('learningsDismissedToast') : t('learningsArchivedToast'));
    } catch {
      toast.error(t('learningsActionFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const handleRestore = async (item: StudioProceduralLearning) => {
    setBusyId(item.id);
    try {
      const res = await memoryStudioApi.patchLearning(item.id, {
        status: 'active',
        scopeType: item.scopeType,
        scopeId: item.scopeId,
      });
      applyUpdated(res.learning, res.supersededId);
      toast.success(t('learningsApprovedToast'));
    } catch {
      toast.error(t('learningsActionFailed'));
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveEdit = async (item: StudioProceduralLearning) => {
    const trimmedRule = editRule.trim();
    if (trimmedRule.length < 8) return;
    setBusyId(item.id);
    try {
      const res = await memoryStudioApi.patchLearning(item.id, {
        trigger: editTrigger.trim(),
        rule: trimmedRule,
        scopeType: item.scopeType,
        scopeId: item.scopeId,
      });
      applyUpdated(res.learning);
      setEditingId(null);
      toast.success(t('learningsUpdatedToast'));
    } catch {
      toast.error(t('learningsActionFailed'));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <MemoryLearningsView
      items={items}
      loading={loading}
      loadError={loadError}
      busyId={busyId}
      editingId={editingId}
      editTrigger={editTrigger}
      editRule={editRule}
      showArchived={showArchived}
      onRefresh={() => void loadLearnings()}
      onApprove={handleApprove}
      onDismissOrArchive={handleDismissOrArchive}
      onRestore={handleRestore}
      onStartEdit={(item) => {
        setEditingId(item.id);
        setEditTrigger(item.trigger);
        setEditRule(item.rule);
      }}
      onEditTriggerChange={setEditTrigger}
      onEditRuleChange={setEditRule}
      onSaveEdit={handleSaveEdit}
      onCancelEdit={() => setEditingId(null)}
      onToggleArchived={() => setShowArchived((prev) => !prev)}
    />
  );
}
