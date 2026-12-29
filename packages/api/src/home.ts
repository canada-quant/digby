/**
 * Home screen API (/api/digby/{suggested-questions,calendar-events,weather})
 * — mirrors frontend/lib/api/digby.ts suggestionsApi, calendarApi, weatherApi.
 */

import type { DigbyApiClient, ApiEnvelope } from './client';

export interface SuggestedQuestionsResponse {
  questions: string[];
  pending: boolean;
  unconfigured?: boolean;
}

export interface CalendarEvent {
  title: string;
  startTime: string;
  endTime: string;
  startRaw: string;
  endRaw: string;
  startEpoch: number;
  endEpoch: number;
  location?: string;
  description?: string;
  account?: string;
  aiPrompts: string[];
  aiPrompt?: string;
  source?: 'google' | 'apple';
  eventId?: string;
  allDay?: boolean;
}

export interface CalendarAppleHalf {
  state:
    | 'ok'
    | 'no-calendar-account'
    | 'calendar-denied'
    | 'calendar-never-requested'
    | 'calendar-unreachable'
    | 'unsupported'
    | 'no-agent';
  device: string | null;
  via?: 'targeted' | 'default' | 'fallback' | 'none';
  error?: string;
  consent?: {
    state: 'dialog-open' | 'dispatched' | 'granted' | 'denied' | 'bridge-failed' | 'request-failed' | 'app-missing';
    at: string;
    observedTier: number | null;
    idiom: string;
    requestExit: 'ok' | 'timeout' | 'error' | 'staging-failed' | 'app-missing';
    version: string;
  };
  skippedSignedOut?: string[];
}

export interface CalendarEventsResponse {
  connected: boolean;
  events: CalendarEvent[];
  error?: 'unavailable' | 'reconnect';
  apple?: CalendarAppleHalf;
}

export interface HomeWeather {
  available: boolean;
  location?: {
    name: string;
    region?: string;
    country?: string;
  };
  current?: {
    tempC: number;
    tempF: number;
    apparentC: number;
    code: number;
    description: string;
    icon: string;
    windKph: number;
    humidity: number;
    isDay: boolean;
  };
  today?: {
    maxC: number;
    minC: number;
    maxF: number;
    minF: number;
  };
  updatedAt?: string;
  source?: 'device' | 'connection' | 'saved';
}

interface SuggestionsWireEnvelope extends ApiEnvelope<string[]> {
  pending?: boolean;
  unconfigured?: boolean;
}

export function fetchHome(client: DigbyApiClient) {
  return {
    getSuggestedQuestions: async (): Promise<SuggestedQuestionsResponse> => {
      const raw = await client.request<SuggestionsWireEnvelope>('/api/digby/suggested-questions');
      return {
        questions: Array.isArray(raw?.data) ? raw.data : [],
        pending: !!raw?.pending,
        unconfigured: !!raw?.unconfigured,
      };
    },

    getCalendarEvents: async (): Promise<CalendarEventsResponse> => {
      const raw = await client.request<ApiEnvelope<CalendarEventsResponse>>('/api/digby/calendar-events');
      const data = raw?.data;
      if (!data) return { connected: false, events: [] };
      return {
        connected: !!data.connected,
        events: Array.isArray(data.events) ? data.events : [],
        error: data.error,
        apple: data.apple,
      };
    },

    getWeather: async (): Promise<HomeWeather> => {
      const raw = await client.request<ApiEnvelope<HomeWeather>>('/api/digby/weather');
      return raw?.data ?? { available: false };
    },
  };
}
