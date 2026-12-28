/**
 * User-defined custom tools API — `/api/digby/custom-tools/*`.
 * Every route is scoped to the authenticated caller's own tools (`ctool_<slug>`).
 * Auth tokens and secret headers are write-only; responses carry previews only.
 */

import apiClient from '../api-client';

export type CustomToolKind = 'http' | 'python' | 'javascript';
export type CustomHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface CustomToolHttpView {
  method: CustomHttpMethod;
  baseUrl: string;
  pathTemplate: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  authHeader: string;
  hasAuth: boolean;
  authPreview: string | null;
  authCredentialRef: { envKey: string; label?: string } | null;
  secretHeaders: Array<{ name: string; preview: string | null }>;
  bodyTemplate: string | null;
  responsePath: string | null;
  timeoutMs: number;
}

export interface CustomTool {
  id: string;
  name: string;
  slug: string;
  exposedName: string;
  description: string;
  kind: CustomToolKind;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  machineWrites: boolean;
  enabled: boolean;
  revision: number;
  http?: CustomToolHttpView | null;
  python?: { code: string; timeoutSec: number } | null;
  javascript?: { code: string; timeoutMs: number } | null;
  lastTestOk: boolean | null;
  lastTestAt: string | null;
  lastTestError: string | null;
  callsOk: number;
  callsFailed: number;
  lastCallAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CustomToolTestResult {
  ok: boolean;
  output: string;
  status?: number;
  latencyMs: number;
  error?: string;
}

export interface CustomToolHttpInput {
  method?: CustomHttpMethod;
  baseUrl?: string;
  pathTemplate?: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  authHeader?: string;
  authValue?: string;
  authCredentialRef?: { envKey: string; label?: string } | null;
  secretHeaders?: Record<string, string>;
  bodyTemplate?: string | null;
  responsePath?: string | null;
  timeoutMs?: number;
}

export interface CustomToolInput {
  name?: string;
  description?: string;
  kind?: CustomToolKind;
  inputSchema?: Record<string, unknown>;
  readOnly?: boolean;
  machineWrites?: boolean;
  enabled?: boolean;
  http?: CustomToolHttpInput;
  python?: { code: string; timeoutSec?: number };
  javascript?: { code: string; timeoutMs?: number };
  testArgs?: Record<string, unknown>;
  requireTestPass?: boolean;
}

export const customToolsApi = {
  list: async (): Promise<CustomTool[]> =>
    (await apiClient.get('/digby/custom-tools')).data.data.tools,
  create: async (input: CustomToolInput): Promise<{ tool: CustomTool; testResult: CustomToolTestResult | null; saved: boolean }> =>
    (await apiClient.post('/digby/custom-tools', input)).data.data,
  update: async (id: string, patch: CustomToolInput): Promise<{ tool: CustomTool; testResult: CustomToolTestResult | null; saved: boolean }> =>
    (await apiClient.patch(`/digby/custom-tools/${id}`, patch)).data.data,
  test: async (id: string, testArgs?: Record<string, unknown>): Promise<{ tool: CustomTool; testResult: CustomToolTestResult }> =>
    (await apiClient.post(`/digby/custom-tools/${id}/test`, { ...(testArgs ? { testArgs } : {}) })).data.data,
  testDraft: async (input: CustomToolInput): Promise<CustomToolTestResult> =>
    (await apiClient.post('/digby/custom-tools/test', input)).data.data.testResult,
  remove: async (id: string): Promise<void> => {
    await apiClient.delete(`/digby/custom-tools/${id}`);
  },
};
