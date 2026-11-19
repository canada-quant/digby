/**
 * Account → Admin → Jobs → "Observability" — API client (roadmap SEC-6).
 * Admin-only, read-only: the web process's telemetry export status (backend
 * crossmodel/observability/observability.routes.ts). The backend never sends
 * an endpoint URL, header value or key — the endpoint HOST only.
 */
import apiClient from '../api-client';

export interface ObservabilitySignalStatus {
  queued: number;
  dropped: number;
  exported: number;
  lastOkAt: string | null;
  lastErrorAt: string | null;
  lastError: string | null;
}

export interface ObservabilityStatus {
  serviceName: string;
  modelProfile: 'sovereign' | 'hosted';
  otlp: {
    configured: boolean;
    enabled: boolean;
    endpointHost: string | null;
    refusedReason: string | null;
    signals: { traces: boolean; metrics: boolean; logs: boolean };
    sampleRatio: number;
    exportUserIds: boolean;
    lastExportOkAt: string | null;
    lastExportErrorAt: string | null;
    lastError: string | null;
    queueDepth: number;
    dropped: number;
    perSignal: { traces: ObservabilitySignalStatus | null; metrics: ObservabilitySignalStatus | null; logs: ObservabilitySignalStatus | null };
  };
  langfuse: {
    configured: boolean;
    enabled: boolean;
    host: string | null;
    refusedReason: string | null;
    captureContent: boolean;
    lastExportOkAt: string | null;
    lastExportErrorAt: string | null;
    lastError: string | null;
    queueDepth: number;
    dropped: number;
  };
}

export const observabilityApi = {
  async status(): Promise<ObservabilityStatus> {
    const res = await apiClient.get('/crossmodel/admin/observability/status');
    return res.data as ObservabilityStatus;
  },
};

export type ExporterState = 'off' | 'refused' | 'running' | 'failing';

/** Pure: one exporter's headline state. 'failing' = the most recent export attempt failed. */
export function exporterState(e: { configured: boolean; enabled: boolean; refusedReason: string | null; lastExportOkAt: string | null; lastExportErrorAt: string | null }): ExporterState {
  if (!e.configured) return 'off';
  if (!e.enabled) return e.refusedReason ? 'refused' : 'off';
  if (e.lastExportErrorAt && (!e.lastExportOkAt || e.lastExportErrorAt > e.lastExportOkAt)) return 'failing';
  return 'running';
}

/** Pure: the signals line ("traces · metrics · logs", "traces · metrics", or "no signals"). */
export function signalsLine(s: { traces: boolean; metrics: boolean; logs: boolean }): string {
  const on = (['traces', 'metrics', 'logs'] as const).filter((k) => s[k]);
  return on.length ? on.join(' · ') : 'no signals';
}
