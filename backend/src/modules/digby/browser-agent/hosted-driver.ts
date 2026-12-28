/**
 * HostedBrowserDriver (ticket ea3ad8a8) — the hosted hardened browser: a
 * pinned-Chromium container with ONE persistent context per session (own
 * cookies/localStorage/cache, state persisted to disk). For users with NO
 * paired Mac/Windows desktop agent — the "saved cache / VM-style" browser.
 *
 * The driver speaks the same action vocabulary as cloud/local via the pure-HTTP
 * client (session-browser-client.ts). Interactive by design: clicks and typing
 * work (it is a real Chromium in a container, not a scrape proxy) — the
 * interaction ceiling is 'cdp'-equivalent ('cdp' is BrightData-specific
 * vocabulary for "live session" — reuse it rather than widen the union, so the
 * glm-loop's existing capability plumbing applies unchanged).
 *
 * Ticket c8c54edb — per-run tab ownership. The context key is the USER's
 * (`user:<id>`: one saved login across chats — that sharing is the feature), so
 * every browser_task of that user, every parallel worker and the sidebar's own
 * cloud-browser session all share ONE Chromium context. The service used to aim
 * every un-indexed action at the context's single "active page", so two
 * concurrent runs navigated each other's tab ("my e-tar.lt tab was replaced by
 * mevzuat.gov.tr"). This driver now claims a tab of its own and pins every
 * action to it by the service's STABLE tab id — never the shifting index — and
 * closes it when the run ends. An older service without stable ids is detected
 * once and the driver falls back to the legacy active-page behaviour.
 */

import logger from '../../../utils/logger';
import { BrowserAction, BrowserDriver, BrowserObservation, LiveViewFrame } from './types';
import { reduceObsUrl } from './report-guard';
import {
  sessionBrowserAction,
  sessionBrowserAvailable,
  sessionBrowserClose,
  type SessionBrowserAction,
  type SessionBrowserActionResponse,
  type SessionBrowserTab,
} from './session-browser-client';

const MAX_CONTENT_CHARS = 12_000;
const TAB_ACTION_TIMEOUT_MS = 15_000;

export interface HostedBrowserDriverOptions {
  closeOnFinish?: boolean;
  /** Ticket c8c54edb — fired whenever the run's owned tab changes (claimed,
   *  switched, closed), so the run record can carry the id for takeover. */
  onTabChange?: (tabId: string | null) => void;
}

function clip(s: string): { content: string; truncated: boolean } {
  if (s.length <= MAX_CONTENT_CHARS) return { content: s, truncated: false };
  return { content: s.slice(0, MAX_CONTENT_CHARS) + '\n…[truncated]', truncated: true };
}

type OwnedTab = { tabId: string | null } | { failed: SessionBrowserActionResponse };

export class HostedBrowserDriver implements BrowserDriver {
  readonly kind = 'hosted' as const;
  private hydrated = false;
  /** The stable id of the tab this run owns (null while un-pinned). */
  private ownedTabId: string | null = null;
  /** null = not probed yet; false = the service predates stable tab ids. */
  private tabIdCapable: boolean | null = null;
  /** Last tab list the service reported — maps a model-chosen index to a stable id. */
  private lastTabs: SessionBrowserTab[] = [];
  /** Review round 11 (main product line): the run scope the loop sets — the scope this driver's
   *  link references are made under and may be resolved by. None: no reference is made. */
  linkScope: string | null = null;

  constructor(
    private readonly sessionKey: string,
    private readonly opts: HostedBrowserDriverOptions = {},
  ) {
    // BrowserDriver.kind is 'cloud' | 'local' today; the union is widened in
    // types.ts to include 'hosted'. `as const` keeps this literal assignable.
  }

  /** The stable id of the tab this run currently owns (for the run record). */
  currentTabId(): string | null {
    return this.ownedTabId;
  }

  /** Follow a tab choice made OUTSIDE this driver — the user switching tabs in
   *  the tab bar during a takeover: the run keeps working in the tab they picked
   *  (null = the user closed it; the next action claims a fresh tab). */
  adoptTab(tabId: string | null): void {
    if (tabId && tabId !== this.ownedTabId) {
      this.ownedTabId = tabId;
      this.tabIdCapable = true;
      this.opts.onTabChange?.(tabId);
      return;
    }
    if (!tabId) this.release();
  }

  private userProfileId(): string | null {
    return this.sessionKey.startsWith('user:') ? this.sessionKey.slice('user:'.length) : null;
  }

  async isAvailable(): Promise<boolean> {
    return sessionBrowserAvailable(this.sessionKey);
  }

  private rememberTabs(tabs: SessionBrowserTab[] | undefined): void {
    if (Array.isArray(tabs)) this.lastTabs = tabs;
  }

  private adopt(tabId: string | undefined | null): void {
    if (typeof tabId !== 'string' || !tabId || tabId === this.ownedTabId) return;
    this.ownedTabId = tabId;
    this.tabIdCapable = true;
    this.opts.onTabChange?.(tabId);
  }

  private release(): void {
    if (!this.ownedTabId) return;
    this.ownedTabId = null;
    this.opts.onTabChange?.(null);
  }

  /** The stable id for a tab the model picked by index from list_tabs. */
  private idForIndex(tabIndex: number | undefined): string | undefined {
    if (typeof tabIndex !== 'number' || !Number.isInteger(tabIndex)) return undefined;
    const id = this.lastTabs[tabIndex]?.id;
    return typeof id === 'string' && id ? id : undefined;
  }

  /**
   * Make sure this run owns a tab, claiming one (un-activated: the user's own
   * view of the shared context is never pulled away) when it has none yet.
   * The first claim doubles as the capability probe: a service that answers
   * `new_tab` without a stable `tabId` predates ticket c8c54edb — the probe tab
   * is closed again and the run stays on the legacy active-page behaviour.
   */
  private async ensureOwned(): Promise<OwnedTab> {
    if (this.ownedTabId) return { tabId: this.ownedTabId };
    if (this.tabIdCapable === false) return { tabId: null };
    const res = await sessionBrowserAction(this.sessionKey, { name: 'new_tab', activate: false }, TAB_ACTION_TIMEOUT_MS);
    this.rememberTabs(res.tabs);
    if (res.ok && typeof res.tabId === 'string' && res.tabId) {
      this.adopt(res.tabId);
      return { tabId: res.tabId };
    }
    if (res.ok) {
      await this.closeProbeTab(res);
      return { tabId: null };
    }    return { failed: res }; // e.g. the service's 16-tab cap — surfaced to the model
  }

  /** A `new_tab` probe that answered WITHOUT a stable id came from a service
   *  that predates c8c54edb: close the un-activated tab it just created and
   *  keep the run on the legacy active-page behaviour. */
  private async closeProbeTab(res: SessionBrowserActionResponse): Promise<void> {
    this.tabIdCapable = false;
    const tabs = Array.isArray(res?.tabs) ? res.tabs : [];
    if (tabs.length) {
      await this.bestEffort({ name: 'close_tab', tabIndex: tabs.length - 1 });
    }
  }

  /** A cleanup call that must never throw: tab teardown is best-effort by
   *  design (a rejected call, a transport error or a non-answering client all
   *  resolve here instead of failing the caller's real action). */
  private async bestEffort(action: SessionBrowserAction): Promise<void> {
    try {
      await sessionBrowserAction(this.sessionKey, action, TAB_ACTION_TIMEOUT_MS);
    } catch { /* best-effort */ }
  }

  /** True once this run has no claimed tab left open in the shared context:
   *  it never had one, or the service confirmed the tab's close. */
  teardownConfirmed(): boolean {
    return !this.ownedTabId && this.ownedTabClosed;
  }

  private ownedTabClosed = true;

  /** Close the run's tab and report whether the service CONFIRMED it is closed
   *  (a transport error or a refused close is not a closed tab; "tab not found"
   *  is — it is already gone). */
  private async closeOwnedTab(tabId: string): Promise<boolean> {
    const res = await sessionBrowserAction(this.sessionKey, { name: 'close_tab', tabId }, TAB_ACTION_TIMEOUT_MS).catch(() => null);
    return !!res && (res.ok || res.errorCode === 'tab_not_found');
  }

  private toObservation(res: SessionBrowserActionResponse, action: BrowserAction): BrowserObservation {
    const clipped = typeof res.content === 'string' ? clip(res.content) : null;
    const obs: BrowserObservation = {
      ok: res.ok,
      driver: 'hosted',
      action: (res.action as BrowserAction['name']) || action.name,
      url: res.url,
      content: clipped ? clipped.content : res.content,
      links: res.links,
      error: res.error,
      truncated: Boolean(res.truncated || clipped?.truncated),
      screenshotBase64: res.screenshotBase64,
      screenshotMime: res.screenshotBase64 ? 'image/png' : undefined,
      // Ticket 3676aa63: the service's `download` answer (raw bytes fetched
      // with the context's own cookies — the glm-loop mints the file).
      ...(res.downloadBase64 ? {
        downloadBase64: res.downloadBase64,
        ...(typeof res.downloadBytes === 'number' ? { downloadBytes: res.downloadBytes } : {}),
        ...(res.filename ? { downloadFilename: res.filename } : {}),
        ...(res.mime ? { downloadMime: res.mime } : {}),
      } : {}),
      ...(Array.isArray(res.tabs) ? { tabs: res.tabs } : {}),
      ...(typeof res.proxyUsed === 'boolean' ? { proxyUsed: res.proxyUsed } : {}),
    };
    if (res.proxyEscalated) {
      logger.info(`hosted browser: auto-escalated ${(action.url || res.url) ? reduceObsUrl(action.url || res.url) : 'page'} to BrightData proxy (${res.proxyReason || 'bot-block'})`);
    }
    return obs;
  }

  async execute(action: BrowserAction): Promise<BrowserObservation> {
    const uid = this.userProfileId();
    if (uid && !this.hydrated) {
      this.hydrated = true;
      await this.hydrateProfile(uid);
    }
    return this.executeOwned(action, 0);
  }

  /** Profile hydration REPLACES the whole shared context (import_state closes
   *  it), which would tear down every other run's tab in that context. So it
   *  runs only while this box holds NO live context for the user yet — the
   *  case it exists for (a fresh box picking up the state another box
   *  exported). A live context is the newer source of truth: every run exports
   *  it again when it ends. */
  private async hydrateProfile(uid: string): Promise<void> {
    try {
      const probe = await sessionBrowserAction(this.sessionKey, { name: 'list_tabs' }, TAB_ACTION_TIMEOUT_MS);
      // Fail CLOSED: only a successful "no tab is open" may lead to a hydration
      // (importing replaces the whole shared context). A failed or malformed
      // probe leaves the context alone; the service re-checks atomically.
      if (!(probe.ok && Array.isArray(probe.tabs) && probe.tabs.length === 0)) return;
      const { hydrateSharedProfileState } = await import('./session-relay');
      await hydrateSharedProfileState(uid, true, { onlyWhenEmpty: true });
    } catch { /* best-effort: a missing profile never blocks the task */ }
  }

  private async executeOwned(action: BrowserAction, attempt: number): Promise<BrowserObservation> {
    const base: Omit<SessionBrowserAction, 'name'> = {
      url: action.url,
      format: action.format,
      selector: action.selector,
      ...(action.ref ? { ref: action.ref } : {}),
      ...(action.element ? { element: action.element } : {}),
      text: action.text,
      ...(typeof action.clear === 'boolean' ? { clear: action.clear } : {}),
      submit: action.submit,
      ...(action.value !== undefined ? { value: action.value } : {}),
      ...(action.label !== undefined ? { label: action.label } : {}),
      ...(typeof action.index === 'number' ? { index: action.index } : {}),
      ...(action.key ? { key: action.key } : {}),
      ...(Array.isArray(action.modifiers) && action.modifiers.length ? { modifiers: action.modifiers } : {}),
      ...(typeof action.seconds === 'number' ? { seconds: action.seconds } : {}),
      direction: action.direction,
      amount: action.amount,
      reasoning: action.reasoning,
      ...(typeof action.tabIndex === 'number' ? { tabIndex: action.tabIndex } : {}),
      ...(typeof action.activate === 'boolean' ? { activate: action.activate } : {}),
      ...(typeof action.newTab === 'boolean' ? { newTab: action.newTab } : {}),
      ...(action.uploadFile ? { file: action.uploadFile } : {}),
    };
    const send = async (extra: Partial<SessionBrowserAction>): Promise<{ obs: BrowserObservation; res: SessionBrowserActionResponse }> => {
      const res = this.linkScope
        ? await sessionBrowserAction(this.sessionKey, { ...base, name: action.name, ...extra }, undefined, this.linkScope)
        : await sessionBrowserAction(this.sessionKey, { ...base, name: action.name, ...extra });
      this.rememberTabs(res.tabs);
      if (!res.ok && res.errorCode === 'tab_not_found') {
        // The run's tab is gone (reset_profile / import_state on the shared
        // context, or a service restart). Drop the stale id so the next action
        // claims a fresh tab instead of failing for the rest of the run.
        this.release();
      }
      return { obs: this.toObservation(res, action), res };
    };
    const failedClaim = (res: SessionBrowserActionResponse): BrowserObservation => ({
      ok: false,
      driver: 'hosted',
      action: action.name,
      error: res.error || 'The hosted browser could not open a tab for this task.',
    });

    // The tab list is never pinned: the model sees every tab in the context.
    const actionName = String(action.name) as string;
    if (actionName === 'tabs' || actionName === 'list_tabs') {
      return (await send({})).obs;
    }

    if (action.name === 'new_tab') {
      if (this.tabIdCapable === false) return (await send({ activate: true })).obs;
      const { obs, res } = await send({ activate: false });
      if (res.ok && typeof res.tabId === 'string' && res.tabId) {
        this.adopt(res.tabId);
      } else if (res.ok) {
        await this.closeProbeTab(res);
        return (await send({ activate: true })).obs;
      }
      return obs;
    }

    if (action.name === 'switch_tab') {
      const tabId = this.idForIndex(action.tabIndex);
      if (tabId) {
        const { obs, res } = await send({ tabIndex: undefined, tabId, activate: false });
        if (res.ok) this.adopt(tabId);
        return obs;
      }
      return (await send({})).obs; // legacy service / unknown index
    }

    if (action.name === 'close_tab') {
      const tabId = action.tabIndex === undefined ? this.ownedTabId : this.idForIndex(action.tabIndex);
      if (tabId) {
        const { obs, res } = await send({ tabIndex: undefined, tabId });
        if (res.ok && tabId === this.ownedTabId) this.release();
        return obs;
      }
      return (await send({})).obs;
    }

    // Every other action targets the run's tab: the one the model named by
    // index (resolved to its stable id), a brand-new tab, or the owned tab.
    const tabId = this.idForIndex(action.tabIndex);
    if (action.name === 'navigate' && action.newTab === true && this.tabIdCapable !== false) {
      const { obs, res } = await send({ tabIndex: undefined, newTab: true, activate: false });
      if (res.ok) this.adopt(res.tabId);
      return obs;
    }
    if (tabId) {
      const { obs, res } = await send({ tabIndex: undefined, tabId });
      if (res.ok) this.adopt(tabId);
      return obs;
    }
    const owned = await this.ensureOwned();
    if ('failed' in owned) return failedClaim(owned.failed);
    const pinned: Partial<SessionBrowserAction> = owned.tabId ? { tabId: owned.tabId } : {};
    const { obs, res } = await send(pinned);
    if (res.ok && owned.tabId) this.adopt(res.tabId ?? owned.tabId);
    // A navigate whose owned tab vanished mid-run (the shared context was
    // reset by another caller) is safe to repeat once on a freshly claimed tab.
    if (!res.ok && res.errorCode === 'tab_not_found' && action.name === 'navigate' && attempt === 0) {
      return this.executeOwned(action, 1);
    }
    return obs;
  }

  async close(): Promise<void> {
    // Close the run's own tab FIRST (c8c54edb): cookies/storage live in the
    // shared context and persist, while unattended runs no longer leak one tab
    // each into the user's context up to the service's 16-tab cap. The tab is
    // closed before the slower profile export so a slow export can never leave
    // it open.
    if (this.ownedTabId) {
      const tabId = this.ownedTabId;
      this.release();
      this.ownedTabClosed = await this.closeOwnedTab(tabId);
      if (!this.ownedTabClosed) {
        // One retry: a transport blip must not leave the tab open for good.
        await new Promise((r) => setTimeout(r, 400));
        this.ownedTabClosed = await this.closeOwnedTab(tabId);
      }
    }
    // Sync encrypted cookies/storageState across boxes (A/B/C) so logins
    // persist regardless of which box serves the next chat or sidebar click.
    const uid = this.userProfileId();
    if (uid) {
      const { saveSharedProfileState } = await import('./session-relay');
      await saveSharedProfileState(uid).catch(() => {});
    }
    // Keep the context alive by default: persistence IS the feature (saved
    // cookies/cache resume next time). Only close when the caller asked.
    if (this.opts.closeOnFinish) {
      await sessionBrowserClose(this.sessionKey);
    } else {
      logger.debug(`hosted browser: keeping context alive for ${this.sessionKey} (persistent by design)`);
    }
  }

  /** Always interactive — a real Chromium. */
  interactionCapability(): 'cdp' {
    return 'cdp';
  }

  async liveView(): Promise<LiveViewFrame | null> {
    // The live view shows the RUN's tab — never whichever page another run or
    // the user has active in the shared context (c8c54edb).
    const owned = await this.ensureOwned().catch(() => ({ tabId: null }));
    const tabId = 'tabId' in owned && owned.tabId ? owned.tabId : undefined;
    const res = await sessionBrowserAction(
      this.sessionKey,
      { name: 'screenshot', imageFormat: 'jpeg', quality: 72, ...(tabId ? { tabId } : {}) },
      30_000,
    );
    this.rememberTabs(res.tabs);
    if (!res.ok || !res.screenshotBase64) return null;
    return {
      screenshotBase64: res.screenshotBase64,
      mime: res.mime || 'image/jpeg',
      url: res.url,
      ...(res.tabs ? { tabs: res.tabs } : {}),
      ...(typeof res.proxyUsed === 'boolean' ? { proxyUsed: res.proxyUsed } : {}),
    };
  }

  wasInteractiveRefused(): boolean {
    return false; // never refused while the service is up
  }

  /** AGT-4 — the user can take over this page in-app (input goes straight to
   *  this session's context through the same per-session token). */
  takeoverCapable(): boolean {
    return true;
  }

  /** Multi-tab awareness & control across all open tabs in this persistent Cloud Browser context. */
  multiTabCapable(): boolean {
    return true;
  }

  /** AGT-4 — Digby's own browser: sign-in details may be typed here. */
  /** Ticket b887f84b — the hosted Chromium sets file inputs via the service's
   *  `upload` action (setInputFiles). */
  uploadCapable(): boolean {
    return true;
  }

  /** Ticket 3676aa63 — the hosted service fetches a URL's bytes with the
   *  context's own cookie jar (context.request — no page JS runs). */
  downloadCapable(): boolean {
    return true;
  }

  credentialFillCapable(): boolean {
    return true;
  }
}
