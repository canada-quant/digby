/**
 * DesktopSidebarDriver — drives the native Safari/WebKit (`WKWebView`) sidebar
 * browser embedded right inside the user's open Digby macOS desktop app
 * (`Digby.app ≥ 0.2.1`).
 *
 * Advantages over cloud/hosted/headless browsers when the user is on macOS:
 *   - Real residential IP + real macOS Safari/WebKit TLS & JS fingerprint
 *     (bypasses datacenter IP blocks and headless-Chrome anti-bot checks with
 *     zero proxy cost).
 *   - Persistent local cookies (`WKWebsiteDataStore.default()`) that never
 *     leave the user's Mac.
 *   - Native 60/120fps rendering right beside the chat: when OAuth, Passkeys,
 *     2FA, or a CAPTCHA appears, the user clicks directly in the sidebar pane
 *     and hands control back in one click.
 *   - Needs NO separate LaunchAgent pairing, NO Screen Recording permission,
 *     and NO Accessibility permission (unlike computer-agent or local Playwright).
 */

import logger from '../../../utils/logger';
import { BrowserAction, BrowserDriver, BrowserObservation, LiveViewFrame } from './types';
import {
  DesktopSidebarActionPayload,
  dispatchDesktopSidebarCommand,
  isDesktopSidebarOnline,
} from './desktop-sidebar-relay';

const MAX_CONTENT_CHARS = 12_000;
const NAV_TIMEOUT_MS = 35_000;
const ACTION_TIMEOUT_MS = 25_000;
const LIVE_VIEW_TIMEOUT_MS = 12_000;
/** Ticket 14e25b25: the Swift ping imposes its own 5s JS-round-trip deadline
 *  (a JS error still counts alive — the deadline is what makes it always
 *  answer), so the dispatch budget only needs that plus the result-POST
 *  round-trip margin. */
const PING_TIMEOUT_MS = 9_000;
/** Ticket 14e25b25: restart re-creates the WKWebView synchronously on the
 *  Swift side (its completion fires before the reload finishes), so this only
 *  needs to cover the command/result round-trip. */
const RESTART_TIMEOUT_MS = 12_000;

function clipContent(s: string | undefined): { content?: string; truncated?: boolean } {
  if (typeof s !== 'string') return {};
  if (s.length <= MAX_CONTENT_CHARS) return { content: s, truncated: false };
  return { content: s.slice(0, MAX_CONTENT_CHARS) + '\n…[truncated]', truncated: true };
}

/**
 * Ticket 14e25b25: shape the Swift ping read-back defensively — it crosses two
 * JSON boundaries (native → web shell POST → controller whitelist) before it
 * reaches us, so trust nothing about its field types.
 */
function normalizeSidebarHealth(h: unknown): BrowserObservation['health'] {
  const o = (h && typeof h === 'object' ? h : {}) as Record<string, unknown>;
  return {
    jsAlive: Boolean(o.jsAlive),
    isLoading: Boolean(o.isLoading),
    estimatedProgress: typeof o.estimatedProgress === 'number' ? o.estimatedProgress : 0,
  };
}

export class DesktopSidebarDriver implements BrowserDriver {
  readonly kind = 'desktop' as const;

  constructor(
    private readonly userId: string,
    private readonly opts: { pollMs?: number; targetClientId?: string; platform?: string } = {},
  ) {}

  clientPlatform(): string {
    return (this.opts.platform || 'mac').toLowerCase();
  }

  targetClientId(): string | undefined {
    return this.opts.targetClientId;
  }

  async isAvailable(): Promise<boolean> {
    return isDesktopSidebarOnline(this.userId, this.opts.targetClientId);
  }

  async execute(action: BrowserAction): Promise<BrowserObservation> {
    const payload: DesktopSidebarActionPayload = {
      name: action.name,
      url: action.url,
      format: action.format,
      selector: action.selector,
      ref: action.ref,
      element: action.element,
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
      instruction: action.instruction,
      reasoning: action.reasoning,
      ...(typeof action.tabIndex === 'number' ? { tabIndex: action.tabIndex } : {}),
      ...(typeof action.tabId === 'string' && action.tabId ? { tabId: action.tabId } : {}),
      ...(typeof action.activate === 'boolean' ? { activate: action.activate } : {}),
      ...(typeof action.newTab === 'boolean' ? { newTab: action.newTab } : {}),
      ...(typeof action.background === 'boolean' ? { background: action.background } : {}),
    };
    const timeoutMs =
      action.name === 'navigate' || action.name === 'new_tab'
        ? NAV_TIMEOUT_MS
        : action.name === 'wait'
          ? Math.max(ACTION_TIMEOUT_MS, Math.round(Math.max(0.5, Math.min(10, Number(action.seconds) || 2)) * 1000) + 12_000)
          : ACTION_TIMEOUT_MS;
    const res = await dispatchDesktopSidebarCommand(this.userId, payload, timeoutMs, {
      ...(this.opts.pollMs ? { pollMs: this.opts.pollMs } : {}),
      ...(this.opts.targetClientId ? { targetClientId: this.opts.targetClientId } : {}),
      ...(this.opts.platform ? { platform: this.opts.platform } : {}),
    });

    // Graceful backward compatibility for older Digby.app builds (≤0.2.6) that
    // don't yet implement `wait`: wait locally and capture a fresh snapshot.
    if (!res.ok && action.name === 'wait' && /Unsupported sidebar browser action/i.test(res.error || '')) {
      const secs = Math.max(0.5, Math.min(10, Number(action.seconds) || 2));
      await new Promise((r) => setTimeout(r, Math.round(secs * 1000)));
      return this.execute({ name: 'get_content', format: 'snapshot', tabIndex: action.tabIndex, tabId: action.tabId });
    }

    if (!res.ok) {
      return {
        ok: false,
        driver: 'desktop',
        action: action.name,
        url: res.result?.url,
        error: res.error || 'Desktop sidebar browser action failed.',
      };
    }

    const r = res.result || {};
    const clipped = clipContent(r.content);
    return {
      ok: true,
      driver: 'desktop',
      action: action.name,
      url: r.url,
      content: clipped.content,
      truncated: r.truncated || clipped.truncated,
      links: Array.isArray(r.links) ? r.links.slice(0, 60) : undefined,
      screenshotBase64: r.screenshotBase64,
      screenshotMime: r.screenshotBase64 ? (r.screenshotMime || 'image/jpeg') : undefined,
      // Ticket 3676aa63: the Swift sidebar's `download` answer (raw bytes
      // fetched with the web view's own cookies; the glm-loop mints the file).
      ...(typeof r.downloadBase64 === 'string' ? {
        downloadBase64: r.downloadBase64,
        ...(typeof r.downloadBytes === 'number' ? { downloadBytes: r.downloadBytes } : {}),
        ...(typeof r.downloadFilename === 'string' ? { downloadFilename: r.downloadFilename } : {}),
        ...(typeof r.downloadMime === 'string' ? { downloadMime: r.downloadMime } : {}),
      } : {}),
      // Ticket 14e25b25: carry the health actions' read-backs through.
      ...(r.health ? { health: normalizeSidebarHealth(r.health) } : {}),
      ...(typeof r.restarted === 'boolean' ? { restarted: r.restarted } : {}),
      ...(Array.isArray(r.tabs) ? { tabs: r.tabs } : {}),
      ...(typeof r.activeTabIndex === 'number' ? { activeTabIndex: r.activeTabIndex } : {}),
    };
  }

  /**
   * Ticket 14e25b25: health probe — dispatches the Swift `ping` action (a
   * Date.now() JS round-trip with its own 5s native deadline, so it always
   * answers; a JS error still counts as alive). Not a model tool: the
   * glm-loop's dispatch-timeout recovery calls this to tell a hung web view
   * from a lost result envelope.
   */
  async ping(): Promise<BrowserObservation> {
    return this.dispatchHealthAction('ping', PING_TIMEOUT_MS);
  }

  /**
   * Ticket 14e25b25: hard reset — dispatches the Swift `restart` action, which
   * re-creates the sidebar WKWebView (the only reliable cure for a hung
   * WebContent process — reload() would ask the same hung process) and
   * reloads the previous URL. Not a model tool: the glm-loop attempts this
   * once per session before the 2-strike unresponsive abort.
   */
  async restart(): Promise<BrowserObservation> {
    return this.dispatchHealthAction('restart', RESTART_TIMEOUT_MS);
  }

  private async dispatchHealthAction(
    name: 'ping' | 'restart',
    timeoutMs: number,
  ): Promise<BrowserObservation> {
    const res = await dispatchDesktopSidebarCommand(this.userId, { name }, timeoutMs, {
      ...(this.opts.pollMs ? { pollMs: this.opts.pollMs } : {}),
      ...(this.opts.targetClientId ? { targetClientId: this.opts.targetClientId } : {}),
      ...(this.opts.platform ? { platform: this.opts.platform } : {}),
    });
    if (!res.ok) {
      return {
        ok: false,
        driver: 'desktop',
        action: name,
        url: res.result?.url,
        error: res.error || 'Desktop sidebar browser health action failed.',
      };
    }
    const r = res.result || {};
    return {
      ok: true,
      driver: 'desktop',
      action: name,
      url: r.url,
      ...(r.health ? { health: normalizeSidebarHealth(r.health) } : {}),
      ...(typeof r.restarted === 'boolean' ? { restarted: r.restarted } : {}),
    };
  }

  /** Update the native macOS sidebar banner (best-effort, non-blocking). */
  async setBanner(mode: 'driving' | 'takeover' | 'idle', info?: { runId?: string; reason?: string }): Promise<void> {
    try {
      await dispatchDesktopSidebarCommand(
        this.userId,
        {
          name: 'set_agent_status',
          mode,
          runId: info?.runId,
          reason: info?.reason,
        },
        5_000,
        {
          fireAndForget: true,
          ...(this.opts.targetClientId ? { targetClientId: this.opts.targetClientId } : {}),
          ...(this.opts.platform ? { platform: this.opts.platform } : {}),
        },
      );
    } catch (err: any) {
      logger.debug(`desktop sidebar banner update failed: ${err?.message || err}`);
    }
  }

  async close(): Promise<void> {
    // Keep the user's native sidebar open with their cookies & current page;
    // simply clear the "Digby is browsing" banner.
    await this.setBanner('idle');
  }

  /** Always fully interactive — real native Safari/WebKit WKWebView. */
  interactionCapability(): 'cdp' {
    return 'cdp';
  }

  wasInteractiveRefused(): boolean {
    return false;
  }

  /** Native live-view capture via WKWebView.takeSnapshot (no Screen Recording grant needed). */
  async liveView(): Promise<LiveViewFrame | null> {
    const res = await dispatchDesktopSidebarCommand(
      this.userId,
      { name: 'screenshot', imageFormat: 'jpeg', quality: 68 },
      LIVE_VIEW_TIMEOUT_MS,
      {
        ...(this.opts.pollMs ? { pollMs: this.opts.pollMs } : {}),
        ...(this.opts.targetClientId ? { targetClientId: this.opts.targetClientId } : {}),
        ...(this.opts.platform ? { platform: this.opts.platform } : {}),
      },
    );
    if (!res.ok || !res.result?.screenshotBase64) return null;
    return {
      screenshotBase64: res.result.screenshotBase64,
      mime: res.result.screenshotMime || 'image/jpeg',
      url: res.result.url,
      ...(Array.isArray(res.result.tabs) ? { tabs: res.result.tabs } : {}),
    };
  }

  /** Multi-tab awareness & control across all open native macOS sidebar tabs. */
  /** Ticket 3676aa63 — the Swift sidebar fetches a URL's bytes with the web
   *  view's cookie store (a native URLSession GET — no page JS runs). */
  downloadCapable(): boolean {
    return true;
  }

  multiTabCapable(): boolean {
    return true;
  }

  /**
   * Native takeover: the user interacts directly inside the 120fps macOS
   * sidebar pane (Keychain/AutoFill/Passkeys work natively) and clicks
   * "Hand back" when done.
   */
  takeoverCapable(): boolean {
    return true;
  }

  /**
   * Model-blind vault credential fill supported on the user's native macOS
   * WKWebView sidebar alongside native takeover (values stay encrypted in
   * transit and never enter the LLM context or transcript).
   */
  credentialFillCapable(): boolean {
    return true;
  }
}
