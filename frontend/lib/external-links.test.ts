// @vitest-environment node
import { describe, it, expect } from 'vitest';
import {
  detectDeviceRuntime,
  ensureSafeBlankAnchor,
  openExternalUrl,
  resolveExternalLinkProtocol,
  type ExternalLinkWindowLike,
} from './external-links';

const baseLocation = { origin: 'https://digby.ai' };

describe('external-links — device-aware link protocol mapping', () => {
  it('routes macOS Digby.app ≥ 0.2.0 to native WKWebView desktop-sidebar', () => {
    const win: ExternalLinkWindowLike = {
      location: baseLocation,
      __digbyDesktop: { version: '0.2.1', platform: 'mac', canSidebarBrowser: true },
      webkit: { messageHandlers: { digby: { postMessage: () => {} } } },
    };
    expect(detectDeviceRuntime(win)).toBe('macos-app-sidebar');
    expect(resolveExternalLinkProtocol('https://github.com/canada-quant/digby', win)).toEqual({
      protocol: 'desktop-sidebar',
      runtime: 'macos-app-sidebar',
    });
  });

  it('routes iOS home-screen PWA (iPhone + iPadOS) to native-sheet (SFSafariViewController), never iframe', () => {
    const iphonePwa: ExternalLinkWindowLike = {
      location: baseLocation,
      navigator: {
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15',
        standalone: true,
      },
    };
    expect(resolveExternalLinkProtocol('https://nytimes.com/article', iphonePwa)).toEqual({
      protocol: 'native-sheet',
      runtime: 'ios-pwa',
    });

    const ipadosPwa: ExternalLinkWindowLike = {
      location: baseLocation,
      matchMedia: (q) => ({ matches: q.includes('standalone') }),
      navigator: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
        platform: 'MacIntel',
        maxTouchPoints: 5,
      },
    };
    expect(resolveExternalLinkProtocol('https://github.com', ipadosPwa)).toEqual({
      protocol: 'native-sheet',
      runtime: 'ios-pwa',
    });
  });

  it('routes Android installed PWA to native-sheet (Chrome Custom Tabs), never iframe', () => {
    const androidPwa: ExternalLinkWindowLike = {
      location: baseLocation,
      matchMedia: (q) => ({ matches: q.includes('standalone') }),
      navigator: {
        userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131.0',
      },
    };
    expect(resolveExternalLinkProtocol('https://news.ycombinator.com', androidPwa)).toEqual({
      protocol: 'native-sheet',
      runtime: 'android-pwa',
    });
  });

  it('routes Desktop installed PWA and regular browser tabs to new-tab, never iframe', () => {
    const desktopPwa: ExternalLinkWindowLike = {
      location: baseLocation,
      matchMedia: (q) => ({ matches: q.includes('standalone') }),
      navigator: {
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0',
        platform: 'MacIntel',
        maxTouchPoints: 0,
      },
    };
    expect(resolveExternalLinkProtocol('https://docs.python.org', desktopPwa)).toEqual({
      protocol: 'new-tab',
      runtime: 'desktop-pwa',
    });

    const browserTab: ExternalLinkWindowLike = {
      location: baseLocation,
      matchMedia: () => ({ matches: false }),
      navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)' },
    };
    expect(resolveExternalLinkProtocol('https://docs.python.org', browserTab)).toEqual({
      protocol: 'new-tab',
      runtime: 'browser-tab',
    });
  });

  it('keeps legacy-iframe ONLY for older desktop shells without canSidebarBrowser (≤ 0.1.14)', () => {
    const legacyShell: ExternalLinkWindowLike = {
      location: baseLocation,
      __digbyDesktop: { version: '0.1.14', platform: 'mac' },
    };
    expect(resolveExternalLinkProtocol('https://example.com', legacyShell)).toEqual({
      protocol: 'legacy-iframe',
      runtime: 'legacy-desktop-shell',
    });
  });

  it('leaves same-origin URLs and OS schemes (mailto:, tel:, custom) untouched across all runtimes', () => {
    const iphonePwa: ExternalLinkWindowLike = {
      location: baseLocation,
      navigator: { userAgent: 'iPhone', standalone: true },
    };
    expect(resolveExternalLinkProtocol('/digby/account', iphonePwa).protocol).toBe('same-origin');
    expect(resolveExternalLinkProtocol('https://digby.ai/pricing', iphonePwa).protocol).toBe('same-origin');
    expect(resolveExternalLinkProtocol('#section-1', iphonePwa).protocol).toBe('same-origin');
    expect(resolveExternalLinkProtocol('mailto:hi@digby.ai', iphonePwa).protocol).toBe('os-scheme');
    expect(resolveExternalLinkProtocol('tel:+15551234567', iphonePwa).protocol).toBe('os-scheme');
  });

  it('ensureSafeBlankAnchor adds target=_blank and preserves existing rel tokens while enforcing noopener noreferrer', () => {
    const attrs = new Map<string, string>([['rel', 'ugc']]);
    const anchor = {
      getAttribute: (k: string) => attrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => { attrs.set(k, v); },
    };
    ensureSafeBlankAnchor(anchor);
    expect(attrs.get('target')).toBe('_blank');
    expect(attrs.get('rel')!.split(' ').sort()).toEqual(['noopener', 'noreferrer', 'ugc']);
  });

  it('openExternalUrl uses native sidebar on Digby.app ≥ 0.2.0 and window.open elsewhere', () => {
    const posted: unknown[] = [];
    const opened: unknown[] = [];
    const macWin: ExternalLinkWindowLike = {
      location: baseLocation,
      __digbyDesktop: { version: '0.2.1', platform: 'mac', canSidebarBrowser: true },
      webkit: { messageHandlers: { digby: { postMessage: (m) => posted.push(m) } } },
      open: (...args) => opened.push(args),
    };
    openExternalUrl('https://example.com/mac', macWin);
    expect(posted).toEqual([{ type: 'browser', action: 'open', url: 'https://example.com/mac' }]);
    expect(opened).toEqual([]);

    const iosWin: ExternalLinkWindowLike = {
      location: baseLocation,
      navigator: { userAgent: 'iPhone', standalone: true },
      open: (...args) => opened.push(args),
    };
    openExternalUrl('https://example.com/ios', iosWin);
    expect(opened).toEqual([['https://example.com/ios', '_blank', 'noopener,noreferrer']]);
  });
});
