/**
 * Mobile external link protocol mapper (iOS / Android Expo app).
 *
 * Maps tapped URLs to the best native OS protocol:
 *   - http(s): → native in-app browser sheet via expo-web-browser
 *     (SFSafariViewController on iOS with Done button + Safari cookies/AutoFill;
 *      Chrome Custom Tabs on Android with ✕ button + Chrome cookies).
 *     Falls back to Linking.openURL if the browser sheet cannot present.
 *   - mailto:, tel:, sms:, maps:, geo: → OS handoff via Linking.openURL.
 *   - javascript:, data:, file:, vbscript:, unknown schemes → blocked.
 */

import { Linking } from 'react-native';
import * as WebBrowser from 'expo-web-browser';

export type MobileLinkAction = 'in-app-browser' | 'os-linking' | 'blocked';

const ALLOWED_OS_SCHEMES = new Set(['mailto:', 'tel:', 'sms:', 'maps:', 'geo:']);

/** Pure classifier so link-protocol mapping is unit-tested in Node without RN runtime. */
export function classifyMobileLink(rawUrl: string): { action: MobileLinkAction; url: string } {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return { action: 'blocked', url: '' };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { action: 'blocked', url: '' };
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === 'https:' || protocol === 'http:') {
    return { action: 'in-app-browser', url: parsed.toString() };
  }
  if (ALLOWED_OS_SCHEMES.has(protocol)) {
    return { action: 'os-linking', url: parsed.toString() };
  }
  return { action: 'blocked', url: '' };
}

/**
 * Open an external URL from the Expo mobile app using the best native protocol
 * for its scheme (SFSafariViewController / Chrome Custom Tabs for web URLs,
 * OS Linking for mailto:/tel:/sms:). Never throws.
 */
export async function openExternalLink(rawUrl: string): Promise<boolean> {
  const { action, url } = classifyMobileLink(rawUrl);
  if (action === 'blocked') return false;
  if (action === 'in-app-browser') {
    try {
      await WebBrowser.openBrowserAsync(url, {
        presentationStyle: WebBrowser.WebBrowserPresentationStyle.PAGE_SHEET,
        dismissButtonStyle: 'done',
      });
      return true;
    } catch {
      // Fallback to OS browser if SFSafariViewController / Custom Tabs cannot present.
      try {
        await Linking.openURL(url);
        return true;
      } catch {
        return false;
      }
    }
  }
  try {
    await Linking.openURL(url);
    return true;
  } catch {
    return false;
  }
}
