/**
 * G20 + G18 — Live Refreshable Home Panels & Sidebar Browser Demo Compiler API client.
 *
 * Kept in its own module (leaving lib/api/digby.ts untouched).
 *
 *   GET    /crossmodel/home-panels              → HomePanel[]
 *   POST   /crossmodel/home-panels              → HomePanel
 *   DELETE /crossmodel/home-panels/:id          → { deleted: true; id: string }
 *   POST   /crossmodel/home-panels/:id/refresh  → HomePanel
 *   POST   /crossmodel/home-panels/compile-demo → CompiledBrowserDemoSkill
 */

import apiClient from '../api-client';

export type HomePanelKind = 'commitments' | 'routines' | 'calendar' | 'plaid' | 'mcp' | 'custom_prompt';

export interface HomePanelItem {
  id: string;
  title: string;
  subtitle?: string | null;
  meta?: string | null;
  status?: string | null;
  chatId?: string | null;
  dueAt?: string | null;
}

export interface HomePanel {
  id: string;
  title: string;
  kind: HomePanelKind;
  prompt?: string;
  mcpServerId?: string;
  refreshIntervalMin: number;
  lastRefreshedAt: string | null;
  cachedSummary?: string;
  items?: HomePanelItem[];
  createdAt: string;
}

export interface PinHomePanelInput {
  kind: HomePanelKind;
  title?: string;
  prompt?: string;
  mcpServerId?: string;
  refreshIntervalMin?: number;
}

export type BrowserDemoStepType = 'navigate' | 'click' | 'fill' | 'select' | 'wait';

export interface BrowserDemoStep {
  type: BrowserDemoStepType;
  url?: string;
  selector?: string;
  label?: string;
  value?: string;
  fieldType?: string;
  isSecret?: boolean;
}

export interface CompileBrowserDemoInput {
  name: string;
  startUrl: string;
  steps: BrowserDemoStep[];
  description?: string;
}

export interface CompiledBrowserDemoSkill {
  slug: string;
  title: string;
  skillMarkdown: string;
  scrubbedFieldsCount: number;
  stopAtConfirmCount: number;
  suggestedPrompt: string;
  domain: string;
}

export const MAX_HOME_PANELS = 6;

export const homePanelsApi = {
  list: async (opts?: { signal?: AbortSignal }): Promise<HomePanel[]> => {
    const res = await apiClient.get('/crossmodel/home-panels', { signal: opts?.signal });
    return Array.isArray(res.data?.data?.panels) ? res.data.data.panels : [];
  },

  pin: async (body: PinHomePanelInput): Promise<HomePanel> => {
    const res = await apiClient.post('/crossmodel/home-panels', body);
    return res.data.data.panel;
  },

  unpin: async (panelId: string): Promise<{ deleted: true; id: string }> => {
    const res = await apiClient.delete(`/crossmodel/home-panels/${encodeURIComponent(panelId)}`);
    return res.data.data;
  },

  refresh: async (panelId: string): Promise<HomePanel> => {
    const res = await apiClient.post(`/crossmodel/home-panels/${encodeURIComponent(panelId)}/refresh`);
    return res.data.data.panel;
  },

  compileDemo: async (body: CompileBrowserDemoInput): Promise<CompiledBrowserDemoSkill> => {
    const res = await apiClient.post('/crossmodel/home-panels/compile-demo', body);
    return res.data.data;
  },
};
