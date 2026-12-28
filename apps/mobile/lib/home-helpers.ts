/**
 * Pure home-screen helpers for Digby Frontier mobile — mirroring:
 *   - frontend/app/digby/page.tsx calendar past/upcoming + now divider
 *   - frontend/lib/weather-icon.ts + hero weather formatting
 */

import type { CalendarEvent, HomeWeather } from '@digby/api';

// ── Calendar helpers ──────────────────────────────────────────────────────────

export function isEventPast(ev: CalendarEvent, nowMs: number = Date.now()): boolean {
  const epoch = ev.endEpoch || ev.startEpoch;
  if (epoch && epoch > 0) return epoch < nowMs;
  const raw = ev.endRaw || ev.startRaw;
  if (!raw) return false;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw.trim())) {
    const todayIso = new Date(nowMs).toISOString().slice(0, 10);
    return raw.trim() < todayIso;
  }
  const cleaned = raw.replace(/\s+[A-Z]{2,5}$/, '').trim();
  const parsed = new Date(cleaned);
  if (!Number.isNaN(parsed.getTime())) return parsed.getTime() < nowMs;
  return false;
}

export interface CalendarSummary {
  pastCount: number;
  upcomingCount: number;
  nowDividerAfterIndex: number;
}

export function summarizeCalendar(events: CalendarEvent[], nowMs: number = Date.now()): CalendarSummary {
  let pastCount = 0;
  let nowDividerAfterIndex = -1;
  events.forEach((ev, idx) => {
    if (isEventPast(ev, nowMs)) {
      pastCount += 1;
      nowDividerAfterIndex = idx;
    }
  });
  return {
    pastCount,
    upcomingCount: events.length - pastCount,
    nowDividerAfterIndex,
  };
}

// ── Weather helpers ───────────────────────────────────────────────────────────

export type WeatherIconKind =
  | 'sun'
  | 'moon'
  | 'cloud-sun'
  | 'cloud-moon'
  | 'cloud'
  | 'fog'
  | 'drizzle'
  | 'rain'
  | 'snow'
  | 'lightning';

export function weatherIconKind(code: number | null | undefined, isDay = true): WeatherIconKind {
  if (code == null || !Number.isFinite(code)) return isDay ? 'cloud-sun' : 'cloud-moon';
  if (code === 0) return isDay ? 'sun' : 'moon';
  if (code === 1 || code === 2) return isDay ? 'cloud-sun' : 'cloud-moon';
  if (code === 3) return 'cloud';
  if (code === 45 || code === 48) return 'fog';
  if (code >= 51 && code <= 57) return 'drizzle';
  if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return 'rain';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  if (code >= 95 && code <= 99) return 'lightning';
  return 'cloud';
}

export interface FormattedWeatherMeta {
  locationLabel: string;
  currentText: string;
  highLowText: string;
  iconKind: WeatherIconKind;
}

export function formatWeatherMeta(w: HomeWeather | null | undefined): FormattedWeatherMeta | null {
  if (!w?.available) return null;
  const useF = w.location?.country === 'United States';
  const locationLabel = w.location
    ? [w.location.name, w.location.region].filter(Boolean).join(', ')
    : '';
  const currentText = w.current
    ? `${useF ? w.current.tempF : w.current.tempC}° ${w.current.description}`.trim()
    : '';
  const highLowText = w.today
    ? `H ${useF ? w.today.maxF : w.today.maxC}° L ${useF ? w.today.minF : w.today.minC}°`
    : '';
  if (!locationLabel && !currentText) return null;
  return {
    locationLabel,
    currentText,
    highLowText,
    iconKind: weatherIconKind(w.current?.code, w.current?.isDay ?? true),
  };
}
