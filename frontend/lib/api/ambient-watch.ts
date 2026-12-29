/**
 * Phase 2 — Account-Level Ambient Watch API client.
 *
 *   GET  /digby/ambient-watch/status   → AccountWatchStatus
 *   PUT  /digby/ambient-watch/settings → AccountWatchStatus
 *   POST /digby/ambient-watch/run      → { started: boolean; reason?: string }
 */

import apiClient from '../api-client';

export type AmbientWatchSource = 'mail' | 'calendar' | 'documents';
export type AmbientWatchCadence = 2 | 4 | 8;

export interface AmbientWatchSettings {
  sources: Record<AmbientWatchSource, boolean>;
  cadenceHours: AmbientWatchCadence;
  morningPass: boolean;
  workStartHour: number;
  workEndHour: number;
  weekdaysOnly: boolean;
  quietStartHour: number;
  quietEndHour: number;
  autoDraftFollowUps?: boolean;
}

export interface AmbientWatchStatus {
  enabled: boolean;
  optedOut: boolean;
  autoEnabled: boolean;
  personalContextEnabled: boolean;
  connected: boolean;
  available: Record<AmbientWatchSource, string[]>;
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

export interface AmbientWatchPatch {
  enabled?: boolean;
  personalContextEnabled?: boolean;
  sources?: Partial<Record<AmbientWatchSource, boolean>>;
  cadenceHours?: AmbientWatchCadence;
  morningPass?: boolean;
  weekdaysOnly?: boolean;
  workStartHour?: number;
  workEndHour?: number;
  quietStartHour?: number;
  quietEndHour?: number;
  autoDraftFollowUps?: boolean;
}

export const ambientWatchApi = {
  status: async (): Promise<AmbientWatchStatus> => {
    const res = await apiClient.get('/digby/ambient-watch/status');
    return res.data.data;
  },

  update: async (patch: AmbientWatchPatch): Promise<AmbientWatchStatus> => {
    const res = await apiClient.put('/digby/ambient-watch/settings', patch);
    return res.data.data;
  },

  runNow: async (): Promise<{ started: boolean; reason?: string }> => {
    const res = await apiClient.post('/digby/ambient-watch/run');
    return res.data.data;
  },
};
