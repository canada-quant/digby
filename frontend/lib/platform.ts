export type DesktopPlatform = 'mac' | 'windows' | null;

/** Detect desktop macOS (excluding iPadOS desktop-UA) or Windows from UA + touch points. */
export function detectPlatform(ua: string, maxTouchPoints = 0): DesktopPlatform {
  if (/Windows NT/i.test(ua)) return 'windows';
  if (/Macintosh|Mac OS X/i.test(ua) && !/iPhone|iPad|iPod/i.test(ua) && maxTouchPoints <= 1) return 'mac';
  return null;
}
