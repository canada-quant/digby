/**
 * Training data (roadmap ENG-17) — API client.
 *
 * Admin: the instance switch, the default for people who have not chosen, PII
 * redaction, exports (written to the instance's own disk, downloaded from
 * there), the dry-run preview. Everyone: their own opt-in / opt-out.
 * Backend: crossmodel/training/training-data.routes.ts; format and privacy
 * rules: docs/TRAINING_TRAJECTORIES.md (/help/training-trajectories).
 */
import apiClient from '../api-client';
import { filenameFromDisposition, saveBlob } from './chat-transfer';

export const TRAINING_DATA_HELP = '/help/training-trajectories';

export type UserDefault = 'auto' | 'include' | 'exclude';
export type RunKind = 'coding' | 'chat' | 'browser' | 'computer';
export const RUN_KINDS: RunKind[] = ['coding', 'chat', 'browser', 'computer'];
export const LABEL_SOURCES = ['outcome', 'check', 'guard', 'feedback', 'approval', 'budget', 'eval'] as const;
export type LabelSource = (typeof LABEL_SOURCES)[number];

export interface TrainingDataConfig {
  enabled: boolean;
  userDefault: UserDefault;
  piiRedaction: boolean;
  includeSystemPrompt: boolean;
  toolResultMaxChars: number;
  textMaxChars: number;
  argsMaxChars: number;
  historyTurns: number;
  capture: { enabled: boolean; retentionDays: number; maxMb: number };
  updatedAt?: string;
  updatedBy?: string;
}

export interface ExportStats {
  candidates: number;
  exported: number;
  byKind: Record<string, number>;
  excluded: Record<string, number>;
  labelCoverage: Record<LabelSource, number>;
  labelCounts: Record<LabelSource, number>;
  rewardMean: number | null;
  rewardBuckets: { neg: number; lowNeg: number; lowPos: number; pos: number; none: number };
  steps: number;
  bytes: number;
  redaction: { secrets: number; pii: number; truncated: number };
}

export interface ExportRecord {
  id: string;
  status: 'running' | 'done' | 'failed';
  filters: { since: string; until: string; kinds: RunKind[]; minReward: number | null; hasChecks: boolean; model: string | null; role: string | null; limit: number | null };
  stats: ExportStats | null;
  fileBytes: number | null;
  host: string;
  createdAt: string;
  finishedAt: string | null;
  error: string | null;
}

export interface CaptureState {
  cursors: Partial<Record<'coding' | 'chat', string>>;
  lastRunAt: string | null;
  lastLines: number;
  totalLines: number;
  files: number;
  bytes: number;
  host: string | null;
  lastError: string | null;
}

export interface TrainingDataOverview {
  config: TrainingDataConfig;
  consent: { adultUsers: number; multiUser: boolean; defaultIncluded: boolean; optedIn: number; optedOut: number };
  capture: CaptureState;
  storage: { host: string; dir: string };
  exports: ExportRecord[];
}

export interface ExportRequest {
  since: string;
  until?: string;
  kinds?: RunKind[];
  minReward?: number | null;
  hasChecks?: boolean;
  model?: string | null;
  role?: string | null;
  limit?: number;
}

export interface MyTrainingData {
  choice: 'in' | 'out' | null;
  included: boolean;
  reason?: string;
  instanceEnabled: boolean;
  defaultIncluded: boolean;
  piiRedaction: boolean;
}

export type ConfigPatch = Partial<Omit<TrainingDataConfig, 'capture' | 'updatedAt' | 'updatedBy'>> & { capture?: Partial<TrainingDataConfig['capture']> };

function apiBase(): string {
  return process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000/api';
}

function authHeaders(): Record<string, string> {
  let token: string | null = null;
  try {
    token = typeof window !== 'undefined' ? window.localStorage.getItem('accessToken') : null;
  } catch {
    token = null;
  }
  return token ? { Authorization: `Bearer ${token}` } : {};
}

export const trainingDataApi = {
  async overview(): Promise<TrainingDataOverview> {
    const res = await apiClient.get('/crossmodel/admin/training-data');
    return res.data.data as TrainingDataOverview;
  },
  async saveConfig(patch: ConfigPatch): Promise<TrainingDataConfig> {
    const res = await apiClient.put('/crossmodel/admin/training-data/config', patch);
    return res.data.data as TrainingDataConfig;
  },
  async startExport(req: ExportRequest): Promise<ExportRecord> {
    const res = await apiClient.post('/crossmodel/admin/training-data/exports', req);
    return res.data.data as ExportRecord;
  },
  async listExports(): Promise<ExportRecord[]> {
    const res = await apiClient.get('/crossmodel/admin/training-data/exports');
    return res.data.data as ExportRecord[];
  },
  async deleteExport(id: string): Promise<void> {
    await apiClient.delete(`/crossmodel/admin/training-data/exports/${encodeURIComponent(id)}`);
  },
  async preview(req: ExportRequest): Promise<{ stats: ExportStats; limit: number }> {
    const res = await apiClient.post('/crossmodel/admin/training-data/stats', req);
    return res.data.data as { stats: ExportStats; limit: number };
  },
  /** Download one finished export (raw fetch: the bytes are a Blob, like the chat export). */
  async download(id: string, fetchImpl: typeof fetch = fetch): Promise<void> {
    const res = await fetchImpl(`${apiBase()}/crossmodel/admin/training-data/exports/${encodeURIComponent(id)}/download`, { headers: authHeaders() });
    if (!res.ok) {
      let message = 'Download failed.';
      try { const body = await res.json(); if (typeof body?.error === 'string') message = body.error; } catch { /* non-JSON */ }
      throw new Error(message);
    }
    const blob = await res.blob();
    saveBlob(blob, filenameFromDisposition(res.headers.get('content-disposition')) ?? `digby-trajectories-${id}.jsonl.gz`);
  },
  async mine(): Promise<MyTrainingData> {
    const res = await apiClient.get('/crossmodel/training-data/me');
    return res.data.data as MyTrainingData;
  },
  async setMine(choice: 'in' | 'out' | null): Promise<MyTrainingData> {
    const res = await apiClient.put('/crossmodel/training-data/me', { choice });
    return res.data.data as MyTrainingData;
  },
};

// ── Pure helpers (rendered by the cards, pinned by the tests) ────────────────

export const EXCLUSION_LABELS: Record<string, string> = {
  instance_off: 'export is off',
  not_opted_in: 'not opted in',
  opted_out: 'opted out',
  kid: 'Digby Kids',
  deleted: 'deleted account',
  deactivated: 'deactivated account',
  ghost: 'ghost chat',
  author_excluded: 'written into by an excluded person',
  team_agent: 'team agent conversation',
  benchmark_canary: 'benchmark data',
  no_steps: 'nothing produced',
  filtered: 'did not match the filters',
  missing: 'run row gone',
  error: 'could not be read',
};

/** Exclusions, largest first, with readable labels. */
export function exclusionRows(stats: ExportStats | null | undefined): Array<{ reason: string; label: string; count: number }> {
  if (!stats) return [];
  return Object.entries(stats.excluded)
    .filter(([, n]) => n > 0)
    .map(([reason, count]) => ({ reason, label: EXCLUSION_LABELS[reason] ?? reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

/** Share of exported runs carrying ≥ 1 label of each source (0–100, whole percent). */
export function coverageRows(stats: ExportStats | null | undefined): Array<{ source: LabelSource; runs: number; percent: number }> {
  if (!stats) return [];
  return LABEL_SOURCES.map((source) => {
    const runs = stats.labelCoverage?.[source] ?? 0;
    return { source, runs, percent: stats.exported ? Math.round((runs / stats.exported) * 100) : 0 };
  });
}

export function formatBytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** What the per-person default means on this instance, in one sentence. */
export function defaultLine(cfg: Pick<TrainingDataConfig, 'userDefault'>, consent: Pick<TrainingDataOverview['consent'], 'multiUser' | 'defaultIncluded'>): string {
  if (cfg.userDefault === 'include') return 'Everyone is included unless they opt out.';
  if (cfg.userDefault === 'exclude') return 'Only people who opt in are included.';
  return consent.multiUser
    ? 'Automatic: this instance has several people, so only those who opt in are included.'
    : 'Automatic: this instance has one person, so their runs are included while export is on.';
}

/** Why a person's runs are (not) included — for their own card. */
/** The catalog key (account namespace) for the person's current status — the UI renders it through useT. */
export type TrainingStatusKey = 'trainingStatusOff' | 'trainingStatusInOptedIn' | 'trainingStatusInDefault' | 'trainingStatusOptedOut' | 'trainingStatusNotOptedIn' | 'trainingStatusNone';
export function myStatusKey(me: MyTrainingData): TrainingStatusKey {
  if (!me.instanceEnabled) return 'trainingStatusOff';
  if (me.included) return me.choice === 'in' ? 'trainingStatusInOptedIn' : 'trainingStatusInDefault';
  if (me.reason === 'opted_out') return 'trainingStatusOptedOut';
  if (me.reason === 'not_opted_in') return 'trainingStatusNotOptedIn';
  return 'trainingStatusNone';
}

export function myStatusLine(me: MyTrainingData): string {
  if (!me.instanceEnabled) return 'Training data export is off on this instance, so nothing of yours is exported.';
  if (me.included) return me.choice === 'in' ? 'Your runs are included (you opted in).' : 'Your runs are included (the instance default).';
  if (me.reason === 'opted_out') return 'Your runs are left out (you opted out).';
  if (me.reason === 'not_opted_in') return 'Your runs are left out until you opt in.';
  return 'Your runs are not exported.';
}
