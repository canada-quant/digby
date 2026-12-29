'use client';

/**
 * Browser program (UI overhaul Phase 6a + Enhanced Interactive Cloud Browser +
 * Multi-Tab macOS In-App Browser Hub) — unified browser launcher, live macOS
 * multi-tab controls, standalone interactive Cloud Browser, mid-run AGT-4
 * takeover, Teach Digby launcher, live screenshot, and action log.
 *
 *   - BrowserActivityView — editable URL launcher, quick action pills
 *     (In-App Browser on macOS, Cloud Browser, Teach Digby, Options), live
 *     macOS tab manager, full Browser Options Hub (In-App Browser, Cloud
 *     Browser, Teach Digby, Connected Mac / Computer Use, Saved Logins),
 *     interactive Cloud Browser / AGT-4 takeover, live screenshot, and
 *     reverse-chronological action log.
 *
 *   - BrowserBottomSheet — mobile bottom sheet (<md) reusing the same view.
 */

import { type FormEvent, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  ChevronDown,
  ChevronUp,
  Cloud,
  ExternalLink,
  Globe,
  KeyRound,
  Laptop,
  Loader2,
  Maximize2,
  Minimize2,
  Monitor,
  MousePointerClick,
  PanelRight,
  Plus,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { relativeTime } from '@/lib/relative-time';
import { useT } from '@/lib/i18n/client';
import { ExpandableDataImage } from '@/components/ui/custom/prompt/expandable-data-image';
import {
  browserActionLabel, browserHost, browserPageLabel,
  type BrowserActivityEntry, type BrowserActivityState,
} from '@/lib/browser-activity';
import {
  browserAgentApi,
  browserAgentErrorMessage,
  type BrowserRoutingPreference,
  type BrowserTabInfo,
  type CloudBrowserStatus,
  type DesktopSidebarClientEntry,
  type DesktopSidebarStatus,
  type TakeoverFrame,
} from '@/lib/api/browser-agent';
import { viewerHeaderKey, viewerIsHealthy, type ViewerState } from '@/lib/browser-viewer-state';
import { getActiveDesktopSidebarClientId } from './DesktopSidebarAgentBridge';
import { imessageApi, type IMessageStatus } from '@/lib/api/digby';
import { BrowserTakeover, InteractiveBrowserSurface } from './BrowserTakeover';
import TeachByDemoModal from './TeachByDemoModal';
import {
  closeDesktopSidebarBrowser,
  closeDesktopSidebarTab,
  desktopShellCanSidebarBrowser,
  desktopShellCanSidebarTabs,
  openDesktopSidebarBrowser,
  openDesktopSidebarNewTab,
  requestDesktopSidebarState,
  SIDEBAR_BROWSER_STATE_EVENT,
  switchDesktopSidebarTab,
  toggleDesktopSidebarBrowser,
  type DesktopSidebarBrowserState,
} from './InAppBrowser';
import { openExternalUrl } from '@/lib/external-links';

function normalizeLaunchUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (!/\s/.test(trimmed) && (trimmed.includes('.') || trimmed.startsWith('localhost'))) {
    const scheme = trimmed.startsWith('localhost') || trimmed.startsWith('127.0.0.1') ? 'http://' : 'https://';
    return `${scheme}${trimmed}`;
  }
  return `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`;
}

/** URL launcher + compact action strip so every browser option fits comfortably in a 320px rail. */
function BrowserUrlBar({
  panelMaximized,
  panelMaximizeUnavailable,
  onTogglePanelMaximize,
  activity,
  canNativeSidebar,
  nativeOpen,
  nativeTabCount,
  nativeUrl,
  cloudAvailable,
  cloudOpen,
  cloudOpening,
  optionsOpen,
  onLaunchUrl,
  onToggleNative,
  onNewNativeTab,
  onToggleCloud,
  onOpenTeach,
  onToggleOptions,
}: {
  /** Ticket 6fd8edd6 — Maximize / Restore for the workspace panel (web). */
  panelMaximized?: boolean;
  /** True when nothing can change: the panel already renders at its widest and
   *  there is no narrower width to return to. The button keeps its slot but is
   *  hidden and disabled, so the action strip does not shift. */
  panelMaximizeUnavailable?: boolean;
  onTogglePanelMaximize?: () => void;
  activity: BrowserActivityState;
  canNativeSidebar: boolean;
  nativeOpen: boolean;
  nativeTabCount: number;
  nativeUrl: string;
  cloudAvailable: boolean;
  cloudOpen: boolean;
  cloudOpening: boolean;
  optionsOpen: boolean;
  onLaunchUrl: (url: string) => void;
  onToggleNative: () => void;
  onNewNativeTab: () => void;
  onToggleCloud: () => void;
  onOpenTeach: () => void;
  onToggleOptions: () => void;
}) {
  const t = useT('chat');
  const tCap = useT('chatCapabilities');
  const mac = activity.currentDriver === 'computer';
  const activeUrl = (canNativeSidebar && nativeOpen && nativeUrl) || (mac ? '' : activity.currentUrl || '');
  const [urlDraft, setUrlDraft] = useState(activeUrl);

  useEffect(() => {
    setUrlDraft(activeUrl);
  }, [activeUrl]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const resolved = normalizeLaunchUrl(urlDraft);
    if (!resolved) return;
    onLaunchUrl(resolved);
  };

  return (
    <div className="flex flex-col border-b border-border bg-card/60 shrink-0">
      <form onSubmit={handleSubmit} className="flex items-center gap-1.5 px-2 py-1.5">
        {mac ? <Monitor className="size-3.5 text-ink-3 shrink-0" /> : <Globe className="size-3.5 text-ink-3 shrink-0" />}
        <input
          type="text"
          value={urlDraft}
          onChange={(e) => setUrlDraft(e.target.value)}
          placeholder={mac && activity.currentApp ? activity.currentApp : t('browserUrlPlaceholder')}
          aria-label={t('browserUrlPlaceholder')}
          className="flex-1 min-w-0 rounded-full border border-border bg-muted/40 px-2.5 py-1 text-[11.5px] text-foreground placeholder:text-muted-foreground/70 focus:outline-none focus:ring-1 focus:ring-ring"
        />
        <button
          type="submit"
          disabled={!urlDraft.trim()}
          className="rounded-full border border-line px-2 py-1 text-[11px] font-medium text-ink-2 hover:border-line-2 hover:bg-hover transition-colors shrink-0 disabled:opacity-40"
        >
          {t('browserUrlGo')}
        </button>
        {onTogglePanelMaximize && (
          <button
            type="button"
            onClick={onTogglePanelMaximize}
            disabled={panelMaximizeUnavailable}
            className={cn('hidden md:inline-flex p-1 rounded-lg hover:bg-muted text-muted-foreground shrink-0', panelMaximizeUnavailable && 'invisible')}
            title={panelMaximized ? t('browserPanelRestore') : t('browserPanelMaximize')}
            aria-label={panelMaximized ? t('browserPanelRestore') : t('browserPanelMaximize')}
            data-panel-maximize={panelMaximized ? 'restore' : 'maximize'}
          >
            {panelMaximized ? <Minimize2 className="size-3.5" aria-hidden="true" /> : <Maximize2 className="size-3.5" aria-hidden="true" />}
          </button>
        )}
        {activeUrl && (
          <button
            type="button"
            onClick={() => openExternalUrl(activeUrl)}
            className="p-1 rounded-lg hover:bg-muted text-muted-foreground shrink-0"
            title={t('browserOpenExternal')}
            aria-label={t('browserOpenExternal')}
          >
            <ExternalLink className="size-3.5" />
          </button>
        )}
      </form>

      {/* Compact browser-surface switcher strip */}
      <div className="flex items-center gap-1 px-2 pb-1.5 overflow-x-auto scrollbar-none">
        {canNativeSidebar && (
          <div className="inline-flex items-center shrink-0">
            <button
              type="button"
              onClick={onToggleNative}
              data-desktop-sidebar-toggle={nativeOpen ? 'open' : 'closed'}
              className={cn(
                'inline-flex items-center gap-1 rounded-l-full px-2 py-0.5 text-[11px] font-medium transition-colors',
                nativeOpen
                  ? 'bg-send text-send-ink'
                  : 'border border-line text-ink-2 hover:border-line-2 hover:bg-hover',
              )}
              title={nativeOpen ? t('browserInAppHide') : t('browserInAppOpen')}
            >
              <PanelRight className="size-3" aria-hidden="true" />
              <span>
                {t('browserInAppBadge')}
                {nativeTabCount > 1 ? ` (${nativeTabCount})` : ''}
              </span>
            </button>
            <button
              type="button"
              onClick={onNewNativeTab}
              data-desktop-sidebar-new-tab="true"
              className={cn(
                'inline-flex items-center justify-center rounded-r-full border-y border-r px-1.5 py-0.5 text-[11px] transition-colors',
                nativeOpen
                  ? 'border-send bg-send/90 text-send-ink hover:bg-send'
                  : 'border-line text-ink-2 hover:border-line-2 hover:bg-hover',
              )}
              title={t('browserNewTabAction')}
              aria-label={t('browserNewTabAction')}
            >
              <Plus className="size-3" aria-hidden="true" />
            </button>
          </div>
        )}

        {cloudAvailable && (
          <button
            type="button"
            onClick={onToggleCloud}
            disabled={cloudOpening}
            data-cloud-browser-toggle={cloudOpen ? 'open' : 'closed'}
            className={cn(
              'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors shrink-0 disabled:opacity-50',
              cloudOpen
                ? 'bg-send text-send-ink'
                : 'border border-line text-ink-2 hover:border-line-2 hover:bg-hover',
            )}
            title={cloudOpen ? t('browserCloseCloud') : t('browserOpenCloud')}
          >
            {cloudOpening
              ? <Loader2 className="size-3 animate-spin" />
              : <MousePointerClick className="size-3" />}
            <span>{cloudOpen ? t('browserCloseCloud') : t('browserCloudBadge')}</span>
          </button>
        )}

        <button
          type="button"
          onClick={onOpenTeach}
          data-testid="browser-teach-demo-button"
          title={tCap('teachDemoButton')}
          className="inline-flex items-center gap-1 rounded-full border border-line px-2 py-0.5 text-[11px] font-medium text-ink-2 hover:border-line-2 hover:bg-hover transition-colors shrink-0"
        >
          <Sparkles className="size-3" aria-hidden="true" />
          <span>{tCap('teachDemoShortButton')}</span>
        </button>

        <button
          type="button"
          onClick={onToggleOptions}
          aria-expanded={optionsOpen}
          data-browser-options-toggle={optionsOpen ? 'open' : 'closed'}
          className={cn(
            'ml-auto inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium transition-colors shrink-0',
            optionsOpen
              ? 'bg-muted text-foreground border border-line-2'
              : 'border border-line text-ink-3 hover:text-ink-2 hover:bg-hover',
          )}
          title={t('browserOptionsTitle')}
        >
          <SlidersHorizontal className="size-3" aria-hidden="true" />
          <span>{t('browserOptionsToggle')}</span>
          {optionsOpen ? <ChevronUp className="size-3" aria-hidden="true" /> : <ChevronDown className="size-3" aria-hidden="true" />}
        </button>
      </div>
    </div>
  );
}

/** Live multi-tab strip for the native macOS In-App Browser right inside the Browser sidebar tab. */
function DesktopNativeTabsCard({
  state,
  onToggleOpen,
  onNewTab,
  onSwitchTab,
  onCloseTab,
}: {
  state: DesktopSidebarBrowserState;
  onToggleOpen: () => void;
  onNewTab: () => void;
  onSwitchTab: (index: number, id?: string) => void;
  onCloseTab: (index: number, id?: string) => void;
}) {
  const t = useT('chat');
  const tabs = state.tabs;

  return (
    <div data-desktop-sidebar-tabs="true" className="mx-2.5 mt-2.5 rounded-xl border border-border bg-card/60 overflow-hidden">
      <div className="flex items-center gap-1.5 px-2.5 py-1.5 border-b border-border bg-muted/30">
        <span className={cn('size-2 rounded-full shrink-0', state.open ? 'bg-success-accent' : 'bg-muted-foreground/40')} />
        <span className="text-[11.5px] font-medium text-foreground truncate flex-1">
          {t('browserInAppOpenTabs', { count: tabs.length || 1 })}
        </span>
        <button
          type="button"
          onClick={onNewTab}
          className="inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-ink-2 hover:bg-hover transition-colors"
          title={t('browserNewTabAction')}
        >
          <Plus className="size-3" />
          <span>{t('browserNewTabAction')}</span>
        </button>
        <button
          type="button"
          onClick={onToggleOpen}
          className="rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground hover:text-foreground hover:bg-hover transition-colors"
        >
          {state.open ? t('browserInAppHide') : t('browserInAppOpen')}
        </button>
      </div>

      {tabs.length > 0 && (
        <ul role="tablist" aria-label={t('browserTabsAria')} className="divide-y divide-border/60">
          {tabs.map((tb) => {
            const host = browserHost(tb.url);
            return (
              <li
                key={tb.id || tb.index}
                className={cn(
                  'flex items-center gap-1.5 px-2.5 py-1.5 transition-colors',
                  tb.active ? 'bg-muted/50' : 'hover:bg-muted/30',
                )}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={tb.active}
                  onClick={() => onSwitchTab(tb.index, tb.id)}
                  className="flex items-center gap-2 min-w-0 flex-1 text-left"
                >
                  <span
                    className={cn(
                      'size-1.5 rounded-full shrink-0',
                      tb.agentDriving
                        ? 'bg-send animate-pulse'
                        : tb.isLoading
                          ? 'bg-amber-500 animate-pulse'
                          : tb.active
                            ? 'bg-success-accent'
                            : 'bg-muted-foreground/30',
                    )}
                  />
                  <span className="min-w-0 flex-1">
                    <span className={cn('block text-[11.5px] truncate', tb.active ? 'font-medium text-foreground' : 'text-ink-2')}>
                      {tb.title || host || t('browserNewTabLabel')}
                    </span>
                    {host && (
                      <span className="block text-[10px] text-muted-foreground truncate">{host}</span>
                    )}
                  </span>
                  {tb.agentDriving && (
                    <span className="rounded-full bg-send/15 px-1.5 py-0.5 text-[9.5px] font-medium text-send shrink-0">
                      {t('browserInAppAgentBadge')}
                    </span>
                  )}
                </button>
                {tabs.length > 1 && (
                  <button
                    type="button"
                    onClick={() => onCloseTab(tb.index, tb.id)}
                    aria-label={t('browserCloseTab')}
                    title={t('browserCloseTab')}
                    className="p-1 rounded hover:bg-muted text-muted-foreground hover:text-foreground shrink-0"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function formatConnectedClientLabel(
  client: Pick<DesktopSidebarClientEntry, 'platform' | 'deviceName'>,
  opts?: { isCurrentMac?: boolean; thisMacLabel?: string },
): string {
  if (opts?.isCurrentMac) return opts.thisMacLabel || 'This Mac';
  const name = typeof client.deviceName === 'string' ? client.deviceName.trim() : '';
  const p = (client.platform || '').trim().toLowerCase();
  if (p === 'ios') return name || 'iPhone';
  if (p === 'ipados') return name || 'iPad';
  if (p === 'android') return name || 'Android';
  return name || 'Mac';
}

/** Unified launcher showing ALL browser options available to the user on this device. */
function BrowserOptionsHub({
  canNativeSidebar,
  nativeOpen,
  desktopRemoteStatus,
  routingPref,
  routingSaving,
  cloudAvailable,
  cloudOpen,
  cloudOpening,
  macStatus,
  onChangeRoutingPref,
  onToggleNative,
  onNewNativeTab,
  onToggleCloud,
  onOpenTeach,
}: {
  canNativeSidebar: boolean;
  nativeOpen: boolean;
  desktopRemoteStatus: DesktopSidebarStatus | null;
  routingPref: BrowserRoutingPreference;
  routingSaving: boolean;
  cloudAvailable: boolean;
  cloudOpen: boolean;
  cloudOpening: boolean;
  macStatus: IMessageStatus | null;
  onChangeRoutingPref: (next: BrowserRoutingPreference) => void;
  onToggleNative: () => void;
  onNewNativeTab: () => void;
  onToggleCloud: () => void;
  onOpenTeach: () => void;
}) {
  const t = useT('chat');
  const macOnline = Boolean(macStatus?.online);
  const macDevice = macStatus?.deviceName || 'Your Mac';
  const macComputerReady = Boolean(macStatus?.computerUse?.available);
  const macBrowserReady = Boolean(macStatus?.localBrowser?.available);

  const currentClientId = canNativeSidebar ? getActiveDesktopSidebarClientId() : null;
  const connectedClients: DesktopSidebarClientEntry[] =
    desktopRemoteStatus?.clients && desktopRemoteStatus.clients.length > 0
      ? desktopRemoteStatus.clients
      : desktopRemoteStatus?.connected && desktopRemoteStatus.presence
        ? [{
            clientId: 'primary',
            version: desktopRemoteStatus.presence.version,
            platform: desktopRemoteStatus.presence.platform,
            deviceName: desktopRemoteStatus.presence.deviceName,
            connectedAt: desktopRemoteStatus.presence.connectedAt,
          }]
        : [];
  const primaryRemoteClient = connectedClients[0] ?? null;
  const remoteIsMac = primaryRemoteClient ? primaryRemoteClient.platform.toLowerCase() === 'mac' : false;

  const pinnedClient =
    routingPref.mode === 'client' && routingPref.clientId
      ? connectedClients.find((c) => c.clientId === routingPref.clientId) ?? null
      : null;

  const routingSummary = (() => {
    if (routingPref.mode === 'cloud') return t('browserRoutingPinnedCloud');
    if (routingPref.mode === 'client') {
      if (pinnedClient) {
        return t('browserRoutingPinnedDevice', {
          device: formatConnectedClientLabel(pinnedClient, {
            isCurrentMac: Boolean(currentClientId && pinnedClient.clientId === currentClientId),
            thisMacLabel: t('browserRoutingThisMac'),
          }),
        });
      }
      return t('browserRoutingPinnedOffline');
    }
    if (canNativeSidebar) return t('browserRoutingAutoMac');
    if (cloudAvailable) return t('browserRoutingAutoWebCloud');
    if (primaryRemoteClient) {
      return t('browserRoutingAutoDevice', { device: formatConnectedClientLabel(primaryRemoteClient) });
    }
    return t('browserRoutingAutoWebCloud');
  })();

  const realSwitchableClients = connectedClients.filter((c) => c.clientId !== 'primary');
  const showRoutingPills = (realSwitchableClients.length > 0 && cloudAvailable) || realSwitchableClients.length > 1 || routingPref.mode !== 'auto';

  return (
    <div data-browser-options-hub="true" className="p-2.5 space-y-2 border-b border-border">
      <div className="px-0.5">
        <p className="text-xs font-semibold text-foreground">{t('browserOptionsTitle')}</p>
        <p className="text-[11px] text-muted-foreground">{t('browserOptionsSubtitle')}</p>
      </div>

      {/* 0. Smart Device Routing summary + 1-tap target switcher */}
      <div data-browser-routing-card="true" className="rounded-xl border border-border bg-muted/25 p-2.5 space-y-2">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="size-1.5 rounded-full bg-success-accent shrink-0" />
          <span className="text-[11.5px] font-medium text-foreground truncate flex-1">{routingSummary}</span>
        </div>
        {showRoutingPills ? (
          <div className="flex flex-wrap items-center gap-1">
            <button
              type="button"
              disabled={routingSaving}
              onClick={() => onChangeRoutingPref({ mode: 'auto' })}
              data-routing-option="auto"
              className={cn(
                'rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-50',
                routingPref.mode === 'auto'
                  ? 'bg-send text-send-ink'
                  : 'border border-line text-ink-2 hover:border-line-2 hover:bg-hover',
              )}
            >
              {t('browserRoutingAuto')}
            </button>
            {realSwitchableClients.map((c) => {
              const selected = routingPref.mode === 'client' && routingPref.clientId === c.clientId;
              const label = formatConnectedClientLabel(c, {
                isCurrentMac: Boolean(currentClientId && c.clientId === currentClientId),
                thisMacLabel: t('browserRoutingThisMac'),
              });
              return (
                <button
                  key={c.clientId}
                  type="button"
                  disabled={routingSaving}
                  onClick={() => onChangeRoutingPref({ mode: 'client', clientId: c.clientId })}
                  data-routing-option={`client:${c.platform}`}
                  className={cn(
                    'rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-50',
                    selected
                      ? 'bg-send text-send-ink'
                      : 'border border-line text-ink-2 hover:border-line-2 hover:bg-hover',
                  )}
                >
                  {label}
                </button>
              );
            })}
            {cloudAvailable && (
              <button
                type="button"
                disabled={routingSaving}
                onClick={() => onChangeRoutingPref({ mode: 'cloud' })}
                data-routing-option="cloud"
                className={cn(
                  'rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-50',
                  routingPref.mode === 'cloud'
                    ? 'bg-send text-send-ink'
                    : 'border border-line text-ink-2 hover:border-line-2 hover:bg-hover',
                )}
              >
                {t('browserRoutingCloudShort')}
              </button>
            )}
          </div>
        ) : (
          <p className="text-[10.5px] text-muted-foreground leading-snug">{t('browserRoutingHint')}</p>
        )}
      </div>

      {/* 1. Native In-App Browser (Mac / iPhone / iPad / Android) */}
      <div className="rounded-xl border border-border bg-card/60 p-2.5 space-y-2">
        <div className="flex items-start gap-2">
          <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted/70 text-foreground">
            <PanelRight className="size-3.5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-medium text-foreground">{t('browserInAppTitle')}</span>
              {(canNativeSidebar || connectedClients.length > 0) && (
                <span className="size-1.5 rounded-full bg-success-accent shrink-0" />
              )}
            </div>
            <p className="text-[11px] text-muted-foreground leading-snug mt-0.5">
              {canNativeSidebar
                ? t('browserInAppDesc')
                : primaryRemoteClient
                  ? (remoteIsMac
                      ? t('browserInAppConnectedRemote', { version: primaryRemoteClient.version })
                      : t('browserInAppConnectedDevice', {
                          device: formatConnectedClientLabel(primaryRemoteClient),
                          version: primaryRemoteClient.version,
                        }))
                  : t('browserInAppMacOnlyHint')}
            </p>
          </div>
        </div>
        {canNativeSidebar && (
          <>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={onToggleNative}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11.5px] font-medium transition active:scale-[0.98]',
                  nativeOpen
                    ? 'border border-line text-ink-2 hover:bg-hover'
                    : 'bg-send text-send-ink',
                )}
              >
                <PanelRight className="size-3.5" />
                <span>{nativeOpen ? t('browserInAppHide') : t('browserInAppOpen')}</span>
              </button>
              <button
                type="button"
                onClick={onNewNativeTab}
                className="inline-flex items-center gap-1 rounded-full border border-line px-2.5 py-1 text-[11.5px] font-medium text-ink-2 hover:border-line-2 hover:bg-hover transition-colors"
              >
                <Plus className="size-3" />
                <span>{t('browserNewTabAction')}</span>
              </button>
            </div>
            <p className="text-[10.5px] text-muted-foreground/85 leading-snug">
              {t('browserInAppGoogle2faHint')}
            </p>
          </>
        )}
      </div>

      {/* 2. Persistent Cloud Browser */}
      <div className="rounded-xl border border-border bg-card/60 p-2.5 space-y-2">
        <div className="flex items-start gap-2">
          <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted/70 text-foreground">
            <Cloud className="size-3.5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-medium text-foreground">{t('browserCloudBadge')}</span>
              {cloudAvailable && <span className="size-1.5 rounded-full bg-success-accent shrink-0" />}
            </div>
            <p className="text-[11px] text-muted-foreground leading-snug mt-0.5">
              {cloudAvailable ? t('browserCloudOptionDesc') : t('browserCloudUnavailable')}
            </p>
          </div>
        </div>
        {cloudAvailable && (
          <button
            type="button"
            onClick={onToggleCloud}
            disabled={cloudOpening}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11.5px] font-medium transition active:scale-[0.98] disabled:opacity-50',
              cloudOpen || canNativeSidebar
                ? 'border border-line text-ink-2 hover:bg-hover'
                : 'bg-send text-send-ink',
            )}
          >
            {cloudOpening ? <Loader2 className="size-3.5 animate-spin" /> : <MousePointerClick className="size-3.5" />}
            <span>{cloudOpening ? t('browserOpeningCloud') : cloudOpen ? t('browserCloseCloud') : t('browserOpenCloud')}</span>
          </button>
        )}
      </div>

      {/* 3. Teach Digby (Watch Me Once) */}
      <div className="rounded-xl border border-border bg-card/60 p-2.5 flex items-center gap-2">
        <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted/70 text-foreground">
          <Sparkles className="size-3.5" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-medium text-foreground">{t('browserTeachTitle')}</p>
          <p className="text-[11px] text-muted-foreground leading-snug">{t('browserTeachDesc')}</p>
        </div>
        <button
          type="button"
          onClick={onOpenTeach}
          className="rounded-full border border-line px-2.5 py-1 text-[11px] font-medium text-ink-2 hover:border-line-2 hover:bg-hover transition-colors shrink-0"
        >
          {t('browserTeachAction')}
        </button>
      </div>

      {/* 4. Connected Mac / Computer Use + Saved Logins quick row */}
      <div className="rounded-xl border border-border bg-card/60 divide-y divide-border/70">
        <div className="p-2.5 flex items-center gap-2">
          <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted/70 text-foreground">
            <Laptop className="size-3.5" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-medium text-foreground truncate">{t('browserMacTitle')}</span>
              <span className={cn('size-1.5 rounded-full shrink-0', macOnline ? 'bg-success-accent' : 'bg-muted-foreground/35')} />
            </div>
            <p className="text-[11px] text-muted-foreground truncate">
              {macOnline && macComputerReady
                ? t('browserMacOnline', { device: macDevice })
                : macOnline && macBrowserReady
                  ? t('browserMacOnlineBrowserOnly', { device: macDevice })
                  : t('browserMacOffline')}
            </p>
          </div>
          <Link
            href="/digby/account?tab=integrations"
            className="rounded-full border border-line px-2.5 py-1 text-[11px] font-medium text-ink-2 hover:border-line-2 hover:bg-hover transition-colors shrink-0"
          >
            {t('browserMacManage')}
          </Link>
        </div>

        <div className="p-2.5 flex items-center gap-2">
          <div className="flex size-7 shrink-0 items-center justify-center rounded-lg bg-muted/70 text-foreground">
            <KeyRound className="size-3.5" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-medium text-foreground">{t('browserSavedLoginsTitle')}</p>
            <p className="text-[11px] text-muted-foreground truncate">{t('browserSavedLoginsDesc')}</p>
          </div>
          <Link
            href="/digby/account?tab=logins"
            className="rounded-full border border-line px-2.5 py-1 text-[11px] font-medium text-ink-2 hover:border-line-2 hover:bg-hover transition-colors shrink-0"
          >
            {t('browserSavedLoginsManage')}
          </Link>
        </div>
      </div>
    </div>
  );
}

function LogRow({ entry }: { entry: BrowserActivityEntry }) {
  return (
    <li className="flex items-start gap-2 px-2 py-1.5 rounded-md hover:bg-muted/40">
      <span
        className={cn('mt-1.5 size-1.5 rounded-full shrink-0', entry.ok ? 'bg-success-accent' : 'bg-destructive')}
        title={entry.ok ? 'OK' : 'Failed'}
      />
      <div className="flex-1 min-w-0">
        <div className="flex items-baseline gap-2">
          <span className="text-xs font-medium text-foreground truncate">{browserActionLabel(entry)}</span>
          <span className="ml-auto text-[10px] text-muted-foreground/70 whitespace-nowrap">{relativeTime(new Date(entry.ts).toISOString())}</span>
        </div>
        {(entry.reasoning || entry.preview) && (
          <p className="text-[11px] text-muted-foreground truncate" title={entry.reasoning || entry.preview}>
            {entry.reasoning || entry.preview}
          </p>
        )}
      </div>
    </li>
  );
}

/**
 * The shared browser view: URL launcher + multi-option browser switcher + live
 * macOS multi-tab strip + standalone Cloud Browser OR agent takeover + live
 * screenshot + reverse-chron action log.
 */
export function BrowserActivityView({ activity, live, className, panelMaximized, panelMaximizeUnavailable, onTogglePanelMaximize }: {
  activity: BrowserActivityState;
  live?: boolean;
  className?: string;
  /** Ticket 6fd8edd6 — Maximize / Restore the workspace panel; absent on
   *  surfaces that do not own a resizable rail (the mobile bottom sheet). */
  panelMaximized?: boolean;
  /** Nothing can change: the control keeps its slot, hidden and disabled. */
  panelMaximizeUnavailable?: boolean;
  onTogglePanelMaximize?: () => void;
}) {
  const t = useT('chat');
  const newestFirst = [...activity.entries].reverse();
  // AGT-4: while the user is in control of an agent run, takeover replaces the still.
  const inControl = activity.run?.takeover === 'active';

  // Native macOS Digby.app sidebar browser capability & live multi-tab state
  const [canNativeSidebar, setCanNativeSidebar] = useState(false);
  const [canNativeTabs, setCanNativeTabs] = useState(false);
  const [nativeState, setNativeState] = useState<DesktopSidebarBrowserState>({
    open: false,
    activeTabIndex: 0,
    currentUrl: '',
    tabs: [],
  });

  // Remote status probes (Cloud Browser, connected Mac, remote Digby.app / mobile clients)
  const [cloudStatus, setCloudStatus] = useState<CloudBrowserStatus | null>(null);
  const [desktopRemoteStatus, setDesktopRemoteStatus] = useState<DesktopSidebarStatus | null>(null);
  const [routingPref, setRoutingPref] = useState<BrowserRoutingPreference>({ mode: 'auto' });
  const [routingSaving, setRoutingSaving] = useState(false);
  const [macStatus, setMacStatus] = useState<IMessageStatus | null>(null);

  // Standalone per-user interactive Cloud Browser state
  const [cloudOpen, setCloudOpen] = useState(false);
  const [cloudOpening, setCloudOpening] = useState(false);
  const [cloudError, setCloudError] = useState<string | null>(null);
  const [cloudSeedFrame, setCloudSeedFrame] = useState<TakeoverFrame | null>(null);
  const [cloudSeedUrl, setCloudSeedUrl] = useState<string | undefined>(undefined);
  const [cloudSeedTabs, setCloudSeedTabs] = useState<BrowserTabInfo[]>([]);
  const [cloudProxyUsed, setCloudProxyUsed] = useState(false);
  // Ticket 6fd8edd6 — what the live view is showing; the surface reports its
  // phase and the header repeats it instead of a fixed "Live".
  const [cloudViewer, setCloudViewer] = useState<ViewerState>({ phase: 'connecting' });
  const [teachOpen, setTeachOpen] = useState(false);
  const [optionsExpanded, setOptionsExpanded] = useState(false);
  const [showMirrorPreview, setShowMirrorPreview] = useState(false);

  // Detect native macOS Digby.app sidebar capabilities & subscribe to live tab state events.
  useEffect(() => {
    const native = desktopShellCanSidebarBrowser();
    const tabsCap = desktopShellCanSidebarTabs();
    setCanNativeSidebar(native);
    setCanNativeTabs(tabsCap);
    if (!native) return;

    const onState = (e: Event) => {
      const detail = (e as CustomEvent<Partial<DesktopSidebarBrowserState>>).detail;
      if (!detail || typeof detail !== 'object') return;
      setNativeState((prev) => ({
        open: typeof detail.open === 'boolean' ? detail.open : prev.open,
        activeTabIndex: typeof detail.activeTabIndex === 'number' ? detail.activeTabIndex : prev.activeTabIndex,
        currentUrl: typeof detail.currentUrl === 'string' ? detail.currentUrl : prev.currentUrl,
        tabs: Array.isArray(detail.tabs) ? detail.tabs : prev.tabs,
        agentMode: typeof detail.agentMode === 'string' ? detail.agentMode : prev.agentMode,
        isTeaching: typeof detail.isTeaching === 'boolean' ? detail.isTeaching : prev.isTeaching,
      }));
    };
    window.addEventListener(SIDEBAR_BROWSER_STATE_EVENT, onState);
    requestDesktopSidebarState();
    return () => window.removeEventListener(SIDEBAR_BROWSER_STATE_EVENT, onState);
  }, []);

  useEffect(() => {
    let cancelled = false;
    if (typeof browserAgentApi.sessionStatus === 'function') {
      browserAgentApi.sessionStatus()
        .then((st) => { if (!cancelled) setCloudStatus(st); })
        .catch(() => { /* anonymous or unavailable — keep button hidden */ });
    }
    if (typeof browserAgentApi.desktopSidebarStatus === 'function') {
      browserAgentApi.desktopSidebarStatus()
        .then((st) => {
          if (cancelled) return;
          setDesktopRemoteStatus(st);
          if (st?.preference) setRoutingPref(st.preference);
        })
        .catch(() => {});
    }
    if (typeof imessageApi.getStatus === 'function') {
      imessageApi.getStatus()
        .then((st) => { if (!cancelled) setMacStatus(st); })
        .catch(() => {});
    }
    return () => { cancelled = true; };
  }, []);

  // Yield standalone view automatically when an active agent takeover engages.
  useEffect(() => {
    if (inControl && cloudOpen) setCloudOpen(false);
  }, [inControl, cloudOpen]);

  const cloudAvailable = Boolean(cloudStatus?.enabled && cloudStatus?.available);

  const openCloudBrowser = useCallback(async (seedUrl?: string) => {
    setCloudOpening(true);
    setCloudError(null);
    try {
      const res = await browserAgentApi.sessionOpen(seedUrl);
      setCloudSeedFrame(res.frame ?? null);
      setCloudSeedUrl(res.url || undefined);
      setCloudSeedTabs(res.tabs ?? []);
      setCloudProxyUsed(Boolean(res.proxyUsed ?? res.frame?.proxyUsed));
      setCloudOpen(true);
      setOptionsExpanded(false);
      return true;
    } catch (err) {
      setCloudError(browserAgentErrorMessage(err, t('browserTakeoverFailed')));
      return false;
    } finally {
      setCloudOpening(false);
    }
  }, [t]);

  const toggleCloudBrowser = useCallback(() => {
    if (cloudOpen) {
      setCloudOpen(false);
      return;
    }
    void openCloudBrowser(activity.currentUrl || undefined);
  }, [cloudOpen, openCloudBrowser, activity.currentUrl]);

  const handleToggleNative = useCallback(() => {
    if (!canNativeSidebar) return;
    if (nativeState.open) {
      closeDesktopSidebarBrowser();
      setNativeState((prev) => ({ ...prev, open: false }));
    } else if (canNativeTabs) {
      openDesktopSidebarBrowser();
      setNativeState((prev) => ({ ...prev, open: true }));
    } else {
      toggleDesktopSidebarBrowser();
      setNativeState((prev) => ({ ...prev, open: !prev.open }));
    }
  }, [canNativeSidebar, canNativeTabs, nativeState.open]);

  const handleNewNativeTab = useCallback(() => {
    if (!canNativeSidebar) return;
    if (canNativeTabs) {
      openDesktopSidebarNewTab();
    } else {
      openDesktopSidebarBrowser('https://duckduckgo.com');
    }
    setNativeState((prev) => ({ ...prev, open: true }));
  }, [canNativeSidebar, canNativeTabs]);

  const handleLaunchUrl = useCallback((url: string) => {
    if (canNativeSidebar) {
      openDesktopSidebarBrowser(url);
      setNativeState((prev) => ({ ...prev, open: true, currentUrl: url }));
      return;
    }
    if (cloudAvailable) {
      void openCloudBrowser(url);
      return;
    }
    openExternalUrl(url);
  }, [canNativeSidebar, cloudAvailable, openCloudBrowser]);

  const fetchCloudFrame = useCallback(async (signal?: AbortSignal): Promise<TakeoverFrame | null> => {
    const r = await browserAgentApi.sessionFrame(signal);
    if (typeof r.frame?.proxyUsed === 'boolean') setCloudProxyUsed(r.frame.proxyUsed);
    return r.frame;
  }, []);

  const sendCloudInput = useCallback(async (input: Parameters<typeof browserAgentApi.sessionInput>[0]): Promise<TakeoverFrame | null> => {
    const r = await browserAgentApi.sessionInput(input);
    if (typeof r.proxyUsed === 'boolean') setCloudProxyUsed(r.proxyUsed);
    else if (typeof r.frame?.proxyUsed === 'boolean') setCloudProxyUsed(r.frame.proxyUsed);
    return r.frame ?? null;
  }, []);

  const navigateCloud = useCallback(async (nav: Parameters<typeof browserAgentApi.sessionNavigate>[0]) => {
    const r = await browserAgentApi.sessionNavigate(nav);
    if (typeof r.proxyUsed === 'boolean') setCloudProxyUsed(r.proxyUsed);
    else if (typeof r.frame?.proxyUsed === 'boolean') setCloudProxyUsed(r.frame.proxyUsed);
    return { frame: r.frame ?? null, url: r.url ?? undefined, tabs: r.tabs };
  }, []);

  const streamCloud = useCallback(
    // `onEnd` carries the handshake's HTTP status when the stream was rejected
    // (conductor review of ticket 6fd8edd6): type it through, or the view can
    // only tell "failed" and reports an outage as a timeout.
    (onFrame: (f: TakeoverFrame) => void, onEnd: (status?: number) => void) =>
      browserAgentApi.streamSession((f) => {
        if (typeof f.proxyUsed === 'boolean') setCloudProxyUsed(f.proxyUsed);
        onFrame(f);
      }, onEnd),
    [],
  );

  const resetCloud = useCallback(async () => {
    await browserAgentApi.sessionReset();
    setCloudSeedFrame(null);
    setCloudSeedUrl(undefined);
    setCloudSeedTabs([]);
    setCloudProxyUsed(false);
  }, []);

  const handleChangeRoutingPref = useCallback(async (next: BrowserRoutingPreference) => {
    const prev = routingPref;
    setRoutingPref(next);
    if (typeof browserAgentApi.setRoutingPreference !== 'function') return;
    setRoutingSaving(true);
    try {
      const res = await browserAgentApi.setRoutingPreference(next);
      if (res?.preference) setRoutingPref(res.preference);
    } catch {
      setRoutingPref(prev);
    } finally {
      setRoutingSaving(false);
    }
  }, [routingPref]);

  const hasActivitySurface = inControl || cloudOpen || Boolean(activity.screenshot) || activity.entries.length > 0;
  const showOptionsHub = optionsExpanded || !hasActivitySurface;
  const showNativeTabsCard = canNativeSidebar && canNativeTabs && (nativeState.open || nativeState.tabs.some((tb) => Boolean(tb.url)));
  // Prevent "browser inception" (recursive Droste mirror): when computer_task
  // is actively capturing this Mac or the Digby window itself, painting the
  // full desktop screenshot live inside Digby's Browser tab causes the next
  // capture to photograph that preview inside itself. Pause live preview until
  // the run finishes (or the user explicitly opts in).
  const isLiveComputerMirrorRisk = Boolean(
    live &&
    activity.currentDriver === 'computer' &&
    (canNativeSidebar || (activity.currentApp || '').trim().toLowerCase() === 'digby'),
  );

  useEffect(() => {
    if (!isLiveComputerMirrorRisk) setShowMirrorPreview(false);
  }, [isLiveComputerMirrorRisk]);

  // Ticket 6fd8edd6 — the Cloud Browser header: green while frames flow, a
  // pulsing amber dot while connecting, red when the view failed or froze, and
  // the sentence that says which.
  const cloudViewerLabel = viewerHeaderKey(cloudViewer);
  const cloudViewerText = cloudViewerLabel ? t(cloudViewerLabel) : t('browserCloudLive');
  const cloudViewerDot = viewerIsHealthy(cloudViewer)
    ? 'bg-success-accent'
    : (cloudViewer.phase === 'failed' || cloudViewer.phase === 'stale')
      ? 'bg-destructive'
      : 'bg-warn animate-pulse';

  return (
    <div className={cn('flex flex-col h-full min-h-0 bg-background', className)}>
      <BrowserUrlBar
        panelMaximized={panelMaximized}
        panelMaximizeUnavailable={panelMaximizeUnavailable}
        onTogglePanelMaximize={onTogglePanelMaximize}
        activity={activity}
        canNativeSidebar={canNativeSidebar}
        nativeOpen={nativeState.open}
        nativeTabCount={nativeState.tabs.length}
        nativeUrl={nativeState.currentUrl}
        cloudAvailable={cloudAvailable && !inControl}
        cloudOpen={cloudOpen}
        cloudOpening={cloudOpening}
        optionsOpen={showOptionsHub}
        onLaunchUrl={handleLaunchUrl}
        onToggleNative={handleToggleNative}
        onNewNativeTab={handleNewNativeTab}
        onToggleCloud={toggleCloudBrowser}
        onOpenTeach={() => setTeachOpen(true)}
        onToggleOptions={() => setOptionsExpanded((v) => !v)}
      />
      <TeachByDemoModal
        open={teachOpen}
        onOpenChange={setTeachOpen}
        initialUrl={nativeState.currentUrl || activity.currentUrl || undefined}
      />
      {/* Ticket 6d26bb48 — `scrollbar-stable`: keep layout stable as the action log grows. */}
      <div className="flex-1 min-h-0 overflow-y-auto scrollbar-stable">
        {/* AGT-4 — "Take over" / "Hand back" for a takeover-capable (hosted / desktop) run. */}
        <BrowserTakeover activity={activity} live={live} fallbackSrc={activity.screenshot?.src} onReopen={openCloudBrowser} />

        {cloudError && (
          <p role="alert" className="px-3 py-2 text-[11.5px] text-destructive border-b border-border">
            {cloudError}
          </p>
        )}

        {/* Live multi-tab controls for the macOS native In-App Browser */}
        {showNativeTabsCard && (
          <DesktopNativeTabsCard
            state={nativeState}
            onToggleOpen={handleToggleNative}
            onNewTab={handleNewNativeTab}
            onSwitchTab={(idx, id) => {
              switchDesktopSidebarTab(id ? { tabId: id } : { tabIndex: idx });
              setNativeState((prev) => ({ ...prev, open: true, activeTabIndex: idx }));
            }}
            onCloseTab={(idx, id) => {
              closeDesktopSidebarTab(id ? { tabId: id, allowCloseSidebar: false } : { tabIndex: idx, allowCloseSidebar: false });
            }}
          />
        )}

        {/* Unified Browser Options Hub (always visible when idle, or toggled anytime via Options pill) */}
        {showOptionsHub && (
          <BrowserOptionsHub
            canNativeSidebar={canNativeSidebar}
            nativeOpen={nativeState.open}
            desktopRemoteStatus={desktopRemoteStatus}
            routingPref={routingPref}
            routingSaving={routingSaving}
            cloudAvailable={cloudAvailable && !inControl}
            cloudOpen={cloudOpen}
            cloudOpening={cloudOpening}
            macStatus={macStatus}
            onChangeRoutingPref={handleChangeRoutingPref}
            onToggleNative={handleToggleNative}
            onNewNativeTab={handleNewNativeTab}
            onToggleCloud={toggleCloudBrowser}
            onOpenTeach={() => setTeachOpen(true)}
          />
        )}

        {/* Standalone Interactive Cloud Browser (persistent per-user profile) */}
        {!inControl && cloudOpen ? (
          <div data-cloud-browser="active" className="border-b border-border">
            <div className="flex items-center gap-2 bg-muted/40 px-2.5 py-1.5 border-b border-border">
              <span data-cloud-browser-phase={cloudViewer.phase} className={cn('size-2 rounded-full shrink-0', cloudViewerDot)} />
              <span className="min-w-0 flex-1 text-[11.5px] text-muted-foreground truncate">
                {cloudViewerText}
              </span>
              {cloudProxyUsed && (
                <span
                  data-cloud-browser-proxy="brightdata"
                  title={t('browserProxyTooltip')}
                  className="inline-flex items-center gap-1 rounded-full border border-border bg-background px-2 py-0.5 text-[10px] font-medium text-ink-2 shrink-0"
                >
                  <ShieldCheck className="size-3 text-success-accent" />
                  <span>{t('browserProxyBadge')}</span>
                </span>
              )}
            </div>
            <InteractiveBrowserSurface
              sessionKey="standalone-cloud-browser"
              initialUrl={cloudSeedUrl}
              initialTabs={cloudSeedTabs}
              fallbackSrc={cloudSeedFrame?.screenshotBase64 ? `data:${cloudSeedFrame.mime || 'image/jpeg'};base64,${cloudSeedFrame.screenshotBase64}` : undefined}
              onSendInput={sendCloudInput}
              onFetchFrame={fetchCloudFrame}
              onNavigate={navigateCloud}
              onSubscribeStream={streamCloud}
              onResetSession={resetCloud}
              onNewSession={async () => {
                // "Reopen session" resumes / recreates the persistent cloud browser
                // (sessionOpen — it does not wipe the profile; "Clear cookies &
                // sign out" does). The view re-attaches only once it succeeded.
                if (!(await openCloudBrowser())) throw new Error(t('browserTakeoverFailed'));
              }}
              onViewerStateChange={setCloudViewer}
              showChrome
            />
          </div>
        ) : inControl ? null : isLiveComputerMirrorRisk && !showMirrorPreview ? (
          <div data-computer-mirror-guard="paused" className="mx-2.5 my-2 rounded-xl border border-border bg-muted/30 px-3 py-2.5 space-y-1.5">
            <div className="flex items-center gap-2">
              <Monitor className="size-3.5 text-ink-3 shrink-0" aria-hidden="true" />
              <p className="text-[11.5px] font-medium text-foreground flex-1 min-w-0">
                {t('browserComputerMirrorPausedTitle')}
              </p>
              <button
                type="button"
                onClick={() => setShowMirrorPreview(true)}
                data-computer-mirror-show="true"
                className="rounded-full border border-line px-2 py-0.5 text-[10.5px] font-medium text-ink-2 hover:border-line-2 hover:bg-hover transition-colors shrink-0"
              >
                {t('browserComputerMirrorShowPreview')}
              </button>
            </div>
            <p className="text-[11px] text-muted-foreground leading-snug">
              {t('browserComputerMirrorPausedDesc')}
            </p>
          </div>
        ) : activity.screenshot ? (
          <div className="p-2 border-b border-border">
            <ExpandableDataImage
              src={activity.screenshot.src}
              alt={activity.currentDriver === 'computer'
                ? `Screenshot of your Mac${activity.currentApp ? ` (${activity.currentApp})` : ''}`
                : `Screenshot of ${browserHost(activity.screenshot.url) || 'the page'}`}
              className="w-full max-h-[50vh] rounded-lg border border-border object-contain bg-white"
            />
            <p className="mt-1 text-[10px] text-muted-foreground/70 text-center">
              {activity.currentDriver === 'computer'
                ? (activity.currentApp || 'Your Mac')
                : (browserHost(activity.screenshot.url) || 'Screenshot')}
              {' · '}{relativeTime(new Date(activity.screenshot.ts).toISOString())}
              {live && <span className="ml-1 text-ink-3">· live</span>}
            </p>
          </div>
        ) : activity.entries.length > 0 ? (
          <p className="px-3 py-2 text-[11px] text-muted-foreground border-b border-border">
            {live
              ? (activity.currentDriver === 'cloud' ? 'Rendering a preview of this page…' : 'Waiting for the first screenshot…')
              : 'No visual preview was captured for this browse.'}
          </p>
        ) : null}

        {/* Action log — newest first, compact rows. */}
        {newestFirst.length > 0 && (
          <ul className="p-1">
            {newestFirst.map(e => <LogRow key={e.step} entry={e} />)}
          </ul>
        )}
      </div>
    </div>
  );
}

/**
 * Mobile bottom sheet (<md only): auto-opened by the view on browser activity
 * (lib/browser-activity.ts nextBrowserSheetState), dismissible, with the
 * open-in-new-tab escape hatch in the header.
 */
export function BrowserBottomSheet({ activity, live, open, onClose }: {
  activity: BrowserActivityState;
  live?: boolean;
  open: boolean;
  onClose: () => void;
}) {
  const t = useT('chat');
  if (!open || activity.entries.length === 0) return null;
  const url = activity.currentUrl;
  return (
    <div className="md:hidden">
      <div
        className="fixed inset-0 bg-black/40 z-(--z-overlay-backdrop)"
        style={{ height: 'var(--app-height, 100dvh)', top: 'var(--app-top, 0px)' }}
        onClick={onClose}
      />
      <div
        role="dialog"
        aria-label="Agent browser"
        className="fixed inset-x-0 bottom-0 z-(--z-overlay) flex flex-col rounded-t-2xl border-t border-border bg-background shadow-2xl max-h-[75dvh] animate-in slide-in-from-bottom-4"
      >
        <div className="mx-auto mt-1.5 h-1 w-9 rounded-full bg-muted-foreground/30" />
        <div className="flex items-center gap-2 px-3 py-2 border-b border-border shrink-0">
          <Globe className={cn('size-4 shrink-0', live ? 'text-ink-3 animate-pulse' : 'text-ink-3')} />
          <span className="flex-1 min-w-0 truncate text-sm font-medium text-foreground">{browserPageLabel(activity)}</span>
          {url && (
            <button
              onClick={() => openExternalUrl(url)}
              className="flex items-center gap-1 rounded-lg px-2 py-1 text-xs text-ink-2 hover:bg-muted transition-colors shrink-0"
            >
              <ExternalLink className="size-3.5" /> {t('browserOpenExternal')}
            </button>
          )}
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-muted text-muted-foreground shrink-0" aria-label="Close">
            <X className="size-4" />
          </button>
        </div>
        <div className="flex-1 min-h-0" style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}>
          <BrowserActivityView activity={activity} live={live} />
        </div>
      </div>
    </div>
  );
}
