/**
 * Account-Level Ambient Watch API client (/api/digby/ambient-watch).
 *
 * Pure TypeScript (no React, no platform APIs). Mirrors
 * backend/src/modules/digby/proactive/account-watch.service.ts:
 *
 *   GET  /api/digby/ambient-watch/status   → account-wide watch & personal context state
 *   PUT  /api/digby/ambient-watch/settings → toggle watch, sources, cadence, or personal context
 *   POST /api/digby/ambient-watch/run      → trigger an immediate bounded scan pass
 */

import type { ApiEnvelope, DigbyApiClient } from './client';

export type AmbientWatchSource = 'mail' | 'calendar' | 'documents';
export type AmbientWatchProvider = 'google' | 'microsoft';

export interface AmbientWatchSettings {
  sources: Record<AmbientWatchSource, boolean>;
  cadenceHours: 2 | 4 | 8;
  morningPass: boolean;
  workStartHour: number;
  workEndHour: number;
  weekdaysOnly: boolean;
  quietStartHour: number;
  quietEndHour: number;
}

export interface AmbientWatchStatus {
  enabled: boolean;
  optedOut: boolean;
  autoEnabled: boolean;
  personalContextEnabled: boolean;
  connected: boolean;
  available: Record<AmbientWatchSource, AmbientWatchProvider[]>;
  settings: AmbientWatchSettings;
  timezone: string;
  timezoneKnown: boolean;
  running: boolean;
  lastPass: { at: string | null; status: string | null; stats: unknown } | null;
  openFindingsCount: number;
  switchedOff: boolean;
  limits: {
    cadenceHours: readonly number[];
    newPerPassMax: number;
    draftsPerPassMax: number;
    waitingThresholdDays: number;
  };
}

export interface AmbientWatchSettingsPatch {
  enabled?: boolean;
  personalContextEnabled?: boolean;
  sources?: Partial<Record<AmbientWatchSource, boolean>>;
  cadenceHours?: 2 | 4 | 8;
  morningPass?: boolean;
  workStartHour?: number;
  workEndHour?: number;
  weekdaysOnly?: boolean;
  quietStartHour?: number;
  quietEndHour?: number;
}

export function ambientWatchApi(client: DigbyApiClient) {
  return {
    /** GET /api/digby/ambient-watch/status */
    async getStatus(): Promise<AmbientWatchStatus> {
      const raw = await client.request<ApiEnvelope<AmbientWatchStatus>>('/api/digby/ambient-watch/status');
      return raw.data;
    },

    /** PUT /api/digby/ambient-watch/settings */
    async updateSettings(patch: AmbientWatchSettingsPatch): Promise<AmbientWatchStatus> {
      const raw = await client.request<ApiEnvelope<AmbientWatchStatus>>('/api/digby/ambient-watch/settings', {
        method: 'PUT',
        body: patch,
      });
      return raw.data;
    },

    /** POST /api/digby/ambient-watch/run */
    async runNow(): Promise<{ started: boolean; reason?: string }> {
      const raw = await client.request<ApiEnvelope<{ started: boolean; reason?: string }>>(
        '/api/digby/ambient-watch/run',
        { method: 'POST', body: {} }
      );
      return raw.data;
    },
  };
}

export const fetchAmbientWatch = ambientWatchApi;
