/**
 * Jobs API client (G04 / Phase 1A `/api/crossmodel/jobs`).
 *
 * Thin wrapper around Digby's first-class recurring/clock-time job endpoints
 * backed by the schedules service.
 */

import apiClient from '../api-client';

export interface CreateJobInput {
  chatId: string;
  prompt: string;
  kind?: 'once' | 'recurring';
  intervalSec?: number;
  maxRuns?: number;
  name?: string | null;
  cronExpr?: string | null;
  timezone?: string | null;
}

export interface JobRecord {
  id: string;
  sessionId?: string;
  chatId?: string;
  name?: string | null;
  prompt: string;
  kind: 'once' | 'recurring';
  cronExpr?: string | null;
  timezone?: string | null;
  enabled: boolean;
  nextRunAt?: string | null;
}

export const jobsApi = {
  async list(): Promise<JobRecord[]> {
    const response = await apiClient.get('/crossmodel/jobs');
    return response.data?.data?.jobs ?? response.data?.data ?? [];
  },

  async create(input: CreateJobInput): Promise<JobRecord> {
    const response = await apiClient.post('/crossmodel/jobs', input);
    return response.data?.data?.job ?? response.data?.data?.schedule ?? response.data?.data;
  },

  async runNow(id: string): Promise<void> {
    await apiClient.post(`/crossmodel/jobs/${encodeURIComponent(id)}/run`);
  },
};
