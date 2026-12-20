'use client';

/**
 * G20 — Prompt-Built Live Refreshable Home Panels.
 *
 * Compact, scannable live widget grid shown on the `/digby` Home view for
 * signed-in non-child users:
 *   - When the user has pinned panels (`panels.length > 0`), renders a responsive
 *     card grid with 1-click Refresh, Open, and Unpin actions.
 *   - When the user has zero pinned panels, renders NO empty grid — only a
 *     subtle "+ Pin panel" pill when `showEmptyTrigger` is true (or `null` for
 *     brand-new users so there is zero clutter).
 *
 * Strictly uses Phase 3 semantic design tokens (zero raw violet or emerald utilities),
 * full en-CA / fr-CA i18n parity via the `home` catalog, and works identically
 * in Minimal View and Full View.
 */

import { useEffect, useState, type FormEvent } from 'react';
import {
  ArrowUpRight,
  CalendarDays,
  CheckCircle2,
  EyeOff,
  Landmark,
  LayoutGrid,
  PinOff,
  Plug,
  Plus,
  RefreshCw,
  Repeat,
  Sparkles,
  X,
} from 'lucide-react';
import {
  MAX_HOME_PANELS,
  type HomePanel,
  type HomePanelKind,
  type PinHomePanelInput,
} from '@/lib/api/home-panels';
import { useFormat, useT } from '@/lib/i18n/client';
import { cn } from '@/lib/utils';

type HomeTranslator = ReturnType<typeof useT<'home'>>;

function panelKindLabel(kind: HomePanelKind, t: HomeTranslator): string {
  switch (kind) {
    case 'commitments':
      return t('livePanelsKindCommitments');
    case 'routines':
      return t('livePanelsKindRoutines');
    case 'calendar':
      return t('livePanelsKindCalendar');
    case 'plaid':
      return t('livePanelsKindPlaid');
    case 'mcp':
      return t('livePanelsKindMcp');
    case 'custom_prompt':
    default:
      return t('livePanelsKindCustom');
  }
}

function panelKindTone(kind: HomePanelKind): string {
  switch (kind) {
    case 'commitments':
      return 'bg-warn/15 text-warn-ink';
    case 'routines':
      return 'bg-brand-soft text-brand';
    case 'calendar':
      return 'bg-success-muted text-success-strong';
    case 'plaid':
      return 'bg-success-muted text-success-strong';
    case 'mcp':
      return 'bg-brand-soft text-brand';
    case 'custom_prompt':
    default:
      return 'bg-bg-2 text-ink-2';
  }
}

function panelEmptyCopy(kind: HomePanelKind, t: HomeTranslator): string {
  switch (kind) {
    case 'commitments':
      return t('livePanelsEmptyCommitments');
    case 'routines':
      return t('livePanelsEmptyRoutines');
    case 'calendar':
      return t('livePanelsEmptyCalendar');
    case 'plaid':
      return t('livePanelsEmptyPlaid');
    case 'mcp':
      return t('livePanelsEmptyMcp');
    case 'custom_prompt':
    default:
      return t('livePanelsEmptyCustom');
  }
}

function PanelKindIcon({ kind }: { kind: HomePanelKind }) {
  switch (kind) {
    case 'commitments':
      return <CheckCircle2 className="size-3 shrink-0" aria-hidden="true" />;
    case 'routines':
      return <Repeat className="size-3 shrink-0" aria-hidden="true" />;
    case 'calendar':
      return <CalendarDays className="size-3 shrink-0" aria-hidden="true" />;
    case 'plaid':
      return <Landmark className="size-3 shrink-0" aria-hidden="true" />;
    case 'mcp':
      return <Plug className="size-3 shrink-0" aria-hidden="true" />;
    case 'custom_prompt':
    default:
      return <Sparkles className="size-3 shrink-0" aria-hidden="true" />;
  }
}

export interface LiveHomePanelsProps {
  panels: HomePanel[];
  busyId?: string | null;
  pinning?: boolean;
  showEmptyTrigger?: boolean;
  onPin: (input: PinHomePanelInput) => Promise<boolean> | boolean | void;
  onRefresh: (panelId: string) => void;
  onUnpin: (panelId: string) => void;
  onOpen: (panel: HomePanel) => void;
  onHideFromHome?: () => void;
}

export default function LiveHomePanels({
  panels,
  busyId = null,
  pinning = false,
  showEmptyTrigger = true,
  onPin,
  onRefresh,
  onUnpin,
  onOpen,
  onHideFromHome,
}: LiveHomePanelsProps) {
  const t = useT('home');
  const fmt = useFormat();

  const [pickerOpen, setPickerOpen] = useState(false);
  const [customTitle, setCustomTitle] = useState('');
  const [customPrompt, setCustomPrompt] = useState('');

  useEffect(() => {
    if (!pickerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPickerOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pickerOpen]);

  const hasPanels = panels.length > 0;
  const atCap = panels.length >= MAX_HOME_PANELS;

  if (!hasPanels && !showEmptyTrigger) {
    return null;
  }

  const pinnedPresetKinds = new Set<HomePanelKind>(
    panels.filter((p) => p.kind !== 'custom_prompt').map((p) => p.kind),
  );

  const handlePinPreset = async (kind: Exclude<HomePanelKind, 'custom_prompt'>) => {
    if (pinning || atCap) return;
    const res = await onPin({ kind });
    if (res !== false) {
      setPickerOpen(false);
    }
  };

  const handlePinCustom = async (e: FormEvent) => {
    e.preventDefault();
    const prompt = customPrompt.trim();
    if (!prompt || pinning || atCap) return;
    const title = customTitle.trim() || undefined;
    const res = await onPin({ kind: 'custom_prompt', title, prompt });
    if (res !== false) {
      setCustomTitle('');
      setCustomPrompt('');
      setPickerOpen(false);
    }
  };

  const presets: Array<{
    kind: Exclude<HomePanelKind, 'custom_prompt'>;
    label: string;
    desc: string;
  }> = [
    {
      kind: 'commitments',
      label: t('livePanelsKindCommitments'),
      desc: t('livePanelsPresetCommitmentsDesc'),
    },
    {
      kind: 'routines',
      label: t('livePanelsKindRoutines'),
      desc: t('livePanelsPresetRoutinesDesc'),
    },
    {
      kind: 'calendar',
      label: t('livePanelsKindCalendar'),
      desc: t('livePanelsPresetCalendarDesc'),
    },
    {
      kind: 'plaid',
      label: t('livePanelsKindPlaid'),
      desc: t('livePanelsPresetPlaidDesc'),
    },
    {
      kind: 'mcp',
      label: t('livePanelsKindMcp'),
      desc: t('livePanelsPresetMcpDesc'),
    },
  ];

  return (
    <section
      aria-label={t('livePanelsTitle')}
      data-testid="live-home-panels"
      className={cn(
        'dg-rise-late mx-auto w-full max-w-[52rem] px-4 text-left sm:px-6',
        hasPanels ? 'pt-7' : 'pt-4',
      )}
    >
      {hasPanels ? (
        <div className="mb-2.5 flex items-center justify-between gap-2 px-1">
          <div className="flex items-center gap-2 text-ink">
            <LayoutGrid className="size-3.5 text-ink-2" aria-hidden="true" />
            <h2 className="m-0 text-[13.5px] font-medium text-ink">
              {t('livePanelsTitle')}
            </h2>
            <span className="inline-flex min-w-[20px] items-center justify-center rounded-full bg-bg-2 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-ink-2">
              {panels.length}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            {!atCap && (
              <button
                type="button"
                onClick={() => setPickerOpen((prev) => !prev)}
                aria-expanded={pickerOpen}
                data-testid="live-home-panels-pin-trigger"
                className="inline-flex items-center gap-1 rounded-full border border-line bg-raised px-2.5 py-1 text-[12px] font-medium text-ink-2 transition-colors hover:border-line-2 hover:bg-hover hover:text-ink"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                {t('livePanelsPinTrigger')}
              </button>
            )}
            {onHideFromHome && (
              <button
                type="button"
                onClick={onHideFromHome}
                data-testid="live-home-panels-hide"
                aria-label={t('livePanelsHideFromHomeTitle')}
                title={t('livePanelsHideFromHomeTitle')}
                className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-medium text-ink-3 transition-colors hover:bg-hover hover:text-ink"
              >
                <EyeOff className="size-3.5" aria-hidden="true" />
                {t('livePanelsHideFromHome')}
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex items-center justify-end gap-1.5 px-1">
          <button
            type="button"
            onClick={() => setPickerOpen((prev) => !prev)}
            aria-expanded={pickerOpen}
            data-testid="live-home-panels-pin-trigger"
            className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-medium text-ink-3 transition-colors hover:bg-hover hover:text-ink"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            {t('livePanelsPinTrigger')}
          </button>
          {onHideFromHome && (
            <button
              type="button"
              onClick={onHideFromHome}
              data-testid="live-home-panels-hide"
              aria-label={t('livePanelsHideFromHomeTitle')}
              title={t('livePanelsHideFromHomeTitle')}
              className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[12px] font-medium text-ink-3 transition-colors hover:bg-hover hover:text-ink"
            >
              <EyeOff className="size-3.5" aria-hidden="true" />
              {t('livePanelsHideFromHome')}
            </button>
          )}
        </div>
      )}

      {pickerOpen && (
        <div
          data-testid="live-home-panels-picker"
          className="mb-3 rounded-xl border border-line bg-raised p-3.5 space-y-3"
        >
          <div className="flex items-start justify-between gap-2">
            <p className="m-0 text-[12px] text-ink-2">
              {atCap
                ? t('livePanelsMaxReached', { max: MAX_HOME_PANELS })
                : t('livePanelsPickerHint', { max: MAX_HOME_PANELS })}
            </p>
            <button
              type="button"
              onClick={() => setPickerOpen(false)}
              aria-label={t('livePanelsClosePicker')}
              title={t('livePanelsClosePicker')}
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-ink-3 transition-colors hover:bg-hover hover:text-ink"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          </div>

          <div className="grid gap-2 sm:grid-cols-3">
            {presets.map((preset) => {
              const already = pinnedPresetKinds.has(preset.kind);
              return (
                <button
                  key={preset.kind}
                  type="button"
                  disabled={pinning || atCap || already}
                  onClick={() => { void handlePinPreset(preset.kind); }}
                  data-pin-preset={preset.kind}
                  className="flex flex-col items-start gap-1 rounded-lg border border-line bg-bg-2/60 p-2.5 text-left transition-colors hover:border-line-2 hover:bg-hover disabled:cursor-not-allowed disabled:opacity-55"
                >
                  <div className="flex w-full items-center justify-between gap-1.5">
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
                        panelKindTone(preset.kind),
                      )}
                    >
                      <PanelKindIcon kind={preset.kind} />
                      {preset.label}
                    </span>
                    {already && (
                      <span className="text-[10.5px] font-medium text-ink-3">
                        {t('livePanelsAlreadyPinned')}
                      </span>
                    )}
                  </div>
                  <span className="text-[11.5px] leading-snug text-ink-2">
                    {preset.desc}
                  </span>
                </button>
              );
            })}
          </div>

          <form
            onSubmit={handlePinCustom}
            data-testid="live-home-panels-custom-form"
            className="space-y-2 border-t border-line pt-3"
          >
            <div className="text-[12px] font-medium text-ink">
              {t('livePanelsCustomHeading')}
            </div>
            <div className="grid gap-2 sm:grid-cols-3">
              <input
                type="text"
                value={customTitle}
                onChange={(e) => setCustomTitle(e.target.value)}
                maxLength={80}
                aria-label={t('livePanelsCustomTitleLabel')}
                placeholder={t('livePanelsCustomTitlePlaceholder')}
                className="h-8 rounded-lg border border-line bg-bg-2 px-2.5 text-[12.5px] text-ink placeholder:text-ink-3 focus:border-line-2 focus:outline-none"
              />
              <input
                type="text"
                value={customPrompt}
                onChange={(e) => setCustomPrompt(e.target.value)}
                maxLength={600}
                required
                aria-label={t('livePanelsCustomPromptLabel')}
                placeholder={t('livePanelsCustomPromptPlaceholder')}
                className="h-8 rounded-lg border border-line bg-bg-2 px-2.5 text-[12.5px] text-ink placeholder:text-ink-3 focus:border-line-2 focus:outline-none sm:col-span-2"
              />
            </div>
            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setPickerOpen(false)}
                className="inline-flex h-7 items-center rounded-lg px-2.5 text-[12px] font-medium text-ink-3 transition-colors hover:bg-hover hover:text-ink"
              >
                {t('livePanelsCancel')}
              </button>
              <button
                type="submit"
                disabled={pinning || atCap || !customPrompt.trim()}
                data-action="submit-custom-panel"
                className="inline-flex h-7 items-center gap-1 rounded-lg border border-brand-border bg-brand-soft px-3 text-[12px] font-medium text-brand transition-colors hover:bg-brand-muted disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                {pinning ? t('livePanelsPinning') : t('livePanelsCustomSubmit')}
              </button>
            </div>
          </form>
        </div>
      )}

      {hasPanels && (
        <div
          data-testid="live-home-panels-grid"
          className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3"
        >
          {panels.map((panel) => {
            const isBusy = busyId === panel.id;
            const visibleItems = (panel.items ?? []).slice(0, 3);
            const overflowCount = Math.max(0, (panel.items?.length ?? 0) - visibleItems.length);
            const refreshedLabel = panel.lastRefreshedAt
              ? t('livePanelsUpdated', { when: fmt.relative(panel.lastRefreshedAt) })
              : t('livePanelsNotRefreshed');

            return (
              <article
                key={panel.id}
                data-home-panel-id={panel.id}
                data-home-panel-kind={panel.kind}
                className="flex flex-col justify-between gap-2.5 rounded-xl border border-line bg-raised p-3.5 text-left transition-colors"
              >
                <div className="min-w-0 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={cn(
                        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium',
                        panelKindTone(panel.kind),
                      )}
                    >
                      <PanelKindIcon kind={panel.kind} />
                      {panelKindLabel(panel.kind, t)}
                    </span>
                    <span className="truncate text-[10.5px] text-ink-3">
                      {refreshedLabel}
                    </span>
                  </div>

                  <h3 className="m-0 truncate text-[13.5px] font-medium leading-snug text-ink">
                    {panel.title}
                  </h3>

                  {visibleItems.length > 0 ? (
                    <ul className="m-0 list-none space-y-1.5 p-0">
                      {visibleItems.map((item) => (
                        <li
                          key={item.id}
                          className="rounded-lg border border-line bg-bg-2/60 px-2 py-1.5"
                        >
                          <div className="truncate text-[12px] font-medium text-ink">
                            {item.title}
                          </div>
                          {item.subtitle && (
                            <div className="truncate text-[11px] text-ink-3">
                              {item.subtitle}
                            </div>
                          )}
                        </li>
                      ))}
                      {overflowCount > 0 && (
                        <li className="px-1 text-[11px] text-ink-3">
                          {t('livePanelsMoreItems', { count: overflowCount })}
                        </li>
                      )}
                    </ul>
                  ) : (
                    <p className="m-0 line-clamp-2 text-[12px] leading-snug text-ink-2">
                      {panel.cachedSummary || panelEmptyCopy(panel.kind, t)}
                    </p>
                  )}
                </div>

                <div className="flex items-center justify-between gap-1.5 border-t border-line pt-2">
                  <button
                    type="button"
                    onClick={() => onOpen(panel)}
                    data-action="open-panel"
                    className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-bg-2 px-2.5 text-[12px] font-medium text-ink transition-colors hover:border-line-2 hover:bg-hover"
                  >
                    {t('livePanelsOpen')}
                    <ArrowUpRight className="size-3.5" aria-hidden="true" />
                  </button>

                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => onRefresh(panel.id)}
                      data-action="refresh-panel"
                      aria-label={t('livePanelsRefreshAria', { title: panel.title })}
                      title={t('livePanelsRefresh')}
                      className="inline-flex h-7 items-center gap-1 rounded-lg border border-line px-2 text-[11.5px] font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
                    >
                      <RefreshCw
                        className={cn('size-3', isBusy && 'animate-spin')}
                        aria-hidden="true"
                      />
                      {t('livePanelsRefresh')}
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => onUnpin(panel.id)}
                      data-action="unpin-panel"
                      aria-label={t('livePanelsUnpinAria', { title: panel.title })}
                      title={t('livePanelsUnpin')}
                      className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11.5px] font-medium text-ink-3 transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
                    >
                      <PinOff className="size-3" aria-hidden="true" />
                      {t('livePanelsUnpin')}
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
