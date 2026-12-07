/**
 * Device-aware external link protocol resolver.
 *
 * Different runtimes have very different native link capabilities — forcing
 * external links into an `<iframe>` fails ~80% of the time because modern sites
 * send `X-Frame-Options: DENY` or `CSP frame-ancestors 'none'`.
 *
 * This module maps every runtime to its best native protocol:
 *   - macOS Digby.app ≥ 0.2.0 (`__digbyDesktop.canSidebarBrowser`)
 *       → 'desktop-sidebar' (native WKWebView split pane via postMessage)
 *   - iOS Home-Screen PWA (`display-mode: standalone` / `navigator.standalone`)
 *       → 'native-sheet' (native `<a target="_blank" rel="noopener noreferrer">`
 *         triggers Apple's SFSafariViewController sheet with Done button,
 *         Safari cookies/AutoFill/Passkeys, and iOS Universal Links)
 *   - Android Installed PWA (`display-mode: standalone`)
 *       → 'native-sheet' (native `<a target="_blank" rel="noopener noreferrer">`
 *         triggers Chrome Custom Tabs inside the Digby task stack + App Links)
 *   - Desktop Installed PWA (Safari Web App / Chrome / Edge PWA)
 *       → 'new-tab' (opens a clean browser tab without replacing the PWA window)
 *   - Normal Browser Tab
 *       → 'new-tab' (standard browser link behavior)
 *   - Legacy Desktop Shell (`__digbyDesktop` without `canSidebarBrowser`, ≤ 0.1.14)
 *       → 'legacy-iframe' (preserves the ce014662 Back-to-Digby fallback)
 */

export type DeviceRuntimeKind =
  | 'macos-app-sidebar'
  | 'legacy-desktop-shell'
  | 'ios-pwa'
  | 'android-pwa'
  | 'desktop-pwa'
  | 'browser-tab';

export type ExternalLinkProtocol =
  | 'same-origin'
  | 'os-scheme'
  | 'desktop-sidebar'
  | 'native-sheet'
  | 'new-tab'
  | 'legacy-iframe';

export interface ExternalLinkWindowLike {
  __digbyDesktop?: {
    version?: string;
    platform?: string;
    canSidebarBrowser?: boolean;
  };
  webkit?: {
    messageHandlers?: {
      digby?: {
        postMessage?: (msg: unknown) => void;
      };
    };
  };
  matchMedia?: (query: string) => { matches: boolean } | null | undefined;
  navigator?: {
    userAgent?: string;
    platform?: string;
    maxTouchPoints?: number;
    standalone?: boolean;
  };
  location?: {
    origin?: string;
  };
  open?: (url: string, target?: string, features?: string) => unknown;
}

export function isIOSDevice(win?: ExternalLinkWindowLike): boolean {
  const w = win ?? (typeof window !== 'undefined' ? (window as unknown as ExternalLinkWindowLike) : undefined);
  const nav = w?.navigator;
  if (!nav) return false;
  const ua = nav.userAgent || '';
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  // iPadOS Safari reports a desktop Macintosh UA with touch points > 1.
  if ((nav.platform === 'MacIntel' || /Macintosh/i.test(ua)) && (nav.maxTouchPoints ?? 0) > 1) {
    return true;
  }
  return false;
}

export function isAndroidDevice(win?: ExternalLinkWindowLike): boolean {
  const w = win ?? (typeof window !== 'undefined' ? (window as unknown as ExternalLinkWindowLike) : undefined);
  const ua = w?.navigator?.userAgent || '';
  return /Android/i.test(ua);
}

export function isStandalonePwa(win?: ExternalLinkWindowLike): boolean {
  const w = win ?? (typeof window !== 'undefined' ? (window as unknown as ExternalLinkWindowLike) : undefined);
  if (!w) return false;
  return Boolean(
    w.matchMedia?.('(display-mode: standalone)')?.matches
    || w.matchMedia?.('(display-mode: fullscreen)')?.matches
    || w.matchMedia?.('(display-mode: minimal-ui)')?.matches
    || w.navigator?.standalone === true,
  );
}

export function detectDeviceRuntime(win?: ExternalLinkWindowLike): DeviceRuntimeKind {
  const w = win ?? (typeof window !== 'undefined' ? (window as unknown as ExternalLinkWindowLike) : undefined);
  if (!w) return 'browser-tab';
  if (w.__digbyDesktop) {
    if (w.__digbyDesktop.canSidebarBrowser && typeof w.webkit?.messageHandlers?.digby?.postMessage === 'function') {
      return 'macos-app-sidebar';
    }
    return 'legacy-desktop-shell';
  }
  if (isStandalonePwa(w)) {
    if (isIOSDevice(w)) return 'ios-pwa';
    if (isAndroidDevice(w)) return 'android-pwa';
    return 'desktop-pwa';
  }
  return 'browser-tab';
}

/**
 * Determine the optimal protocol for opening `href` on the current device/runtime.
 */
export function resolveExternalLinkProtocol(
  href: string,
  win?: ExternalLinkWindowLike,
): { protocol: ExternalLinkProtocol; runtime: DeviceRuntimeKind } {
  const w = win ?? (typeof window !== 'undefined' ? (window as unknown as ExternalLinkWindowLike) : undefined);
  const runtime = detectDeviceRuntime(w);
  const trimmed = (href || '').trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('/')) {
    return { protocol: 'same-origin', runtime };
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    // mailto:, tel:, sms:, custom app deep links → always let the OS handle natively.
    return { protocol: 'os-scheme', runtime };
  }
  const currentOrigin = w?.location?.origin;
  if (currentOrigin) {
    try {
      if (new URL(trimmed).origin === currentOrigin) {
        return { protocol: 'same-origin', runtime };
      }
    } catch {
      return { protocol: 'same-origin', runtime };
    }
  }

  switch (runtime) {
    case 'macos-app-sidebar':
      return { protocol: 'desktop-sidebar', runtime };
    case 'legacy-desktop-shell':
      return { protocol: 'legacy-iframe', runtime };
    case 'ios-pwa':
    case 'android-pwa':
      return { protocol: 'native-sheet', runtime };
    case 'desktop-pwa':
    case 'browser-tab':
      return { protocol: 'new-tab', runtime };
  }
}

/**
 * Ensure an anchor opens in a new browsing context (which triggers native
 * SFSafariViewController on iOS PWA, Chrome Custom Tabs on Android PWA, and
 * Universal/App Links when installed) without calling `preventDefault()`.
 */
export function ensureSafeBlankAnchor(anchor: {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
}): void {
  if (anchor.getAttribute('target') !== '_blank') {
    anchor.setAttribute('target', '_blank');
  }
  const tokens = new Set(
    (anchor.getAttribute('rel') || '')
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean),
  );
  tokens.add('noopener');
  tokens.add('noreferrer');
  anchor.setAttribute('rel', Array.from(tokens).join(' '));
}

/**
 * Programmatically open an external URL using the best protocol for the current
 * device (native macOS sidebar on Digby.app ≥ 0.2.0, native sheet / new tab everywhere else).
 */
export function openExternalUrl(url: string, win?: ExternalLinkWindowLike): void {
  const w = win ?? (typeof window !== 'undefined' ? (window as unknown as ExternalLinkWindowLike) : undefined);
  if (!w) return;
  const { protocol } = resolveExternalLinkProtocol(url, w);
  if (protocol === 'desktop-sidebar') {
    try {
      w.webkit?.messageHandlers?.digby?.postMessage?.({ type: 'browser', action: 'open', url });
      return;
    } catch {
      /* fall through to window.open */
    }
  }
  w.open?.(url, '_blank', 'noopener,noreferrer');
}
