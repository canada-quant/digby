/**
 * Live Refreshable Home Panels API client (/api/digby/home-panels).
 *
 * Pure TypeScript (no React, no platform APIs). Matches the server DTOs in
 * home-panels.service.ts:
 *
 *   GET    /api/digby/home-panels              → HomePanel[]
 *   POST   /api/digby/home-panels              → HomePanel
 *   DELETE /api/digby/home-panels/:id          → { deleted: true; id: string }
 *   POST   /api/digby/home-panels/:id/refresh  → HomePanel
 */

import type { ApiEnvelope, DigbyApiClient } from './client';

export const HOME_PANEL_KINDS = [
  'commitments',
  'routines',
  'calendar',
  'plaid',
  'mcp',
  'custom_prompt',
] as const;

export type HomePanelKind = (typeof HOME_PANEL_KINDS)[number];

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

export const MAX_HOME_PANELS = 6;

const VALID_KINDS: ReadonlySet<string> = new Set<string>(HOME_PANEL_KINDS);

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function asOptStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function asNullableStr(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/** Defensively normalize a single HomePanel DTO. Returns null when malformed. Pure. */
export function normalizeHomePanel(raw: unknown): HomePanel | null {
  if (!isRecord(raw)) return null;
  const id = asOptStr(raw.id);
  const kind = asOptStr(raw.kind);
  if (!id || !kind || !VALID_KINDS.has(kind)) return null;

  const items: HomePanelItem[] | undefined = Array.isArray(raw.items)
    ? raw.items
        .filter((it): it is Record<string, unknown> => isRecord(it))
        .slice(0, 8)
        .map((it, idx) => ({
          id: asOptStr(it.id) ?? `item-${idx}`,
          title: asOptStr(it.title) ?? 'Item',
          ...(asOptStr(it.subtitle) ? { subtitle: asOptStr(it.subtitle) } : {}),
          ...(asOptStr(it.meta) ? { meta: asOptStr(it.meta) } : {}),
          ...(asOptStr(it.status) ? { status: asOptStr(it.status) } : {}),
          ...(asOptStr(it.chatId) ? { chatId: asOptStr(it.chatId) } : {}),
          ...(asOptStr(it.dueAt) ? { dueAt: asOptStr(it.dueAt) } : {}),
        }))
    : undefined;

  const refreshIntervalMin =
    typeof raw.refreshIntervalMin === 'number' && Number.isFinite(raw.refreshIntervalMin)
      ? Math.max(5, Math.min(Math.round(raw.refreshIntervalMin), 1440))
      : 30;

  return {
    id,
    title: asOptStr(raw.title) ?? 'Panel',
    kind: kind as HomePanelKind,
    ...(asOptStr(raw.prompt) ? { prompt: asOptStr(raw.prompt) } : {}),
    ...(asOptStr(raw.mcpServerId) ? { mcpServerId: asOptStr(raw.mcpServerId) } : {}),
    refreshIntervalMin,
    lastRefreshedAt: asNullableStr(raw.lastRefreshedAt),
    ...(asOptStr(raw.cachedSummary) ? { cachedSummary: asOptStr(raw.cachedSummary) } : {}),
    ...(items ? { items } : {}),
    createdAt: asOptStr(raw.createdAt) ?? new Date(0).toISOString(),
  };
}

/** Defensively normalize `{ panels: HomePanel[] }` (or a raw panel array) to `HomePanel[]`. Pure. */
export function normalizeHomePanelsResponse(raw: unknown): HomePanel[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.panels)
      ? raw.panels
      : [];
  const out: HomePanel[] = [];
  for (const entry of list) {
    const panel = normalizeHomePanel(entry);
    if (panel) out.push(panel);
    if (out.length >= MAX_HOME_PANELS) break;
  }
  return out;
}

const enc = encodeURIComponent;

export function homePanelsApi(client: DigbyApiClient) {
  return {
    /** GET /api/digby/home-panels — list caller's pinned live panels. */
    async list(): Promise<HomePanel[]> {
      const raw = await client.request<ApiEnvelope<{ panels?: unknown }>>('/api/digby/home-panels');
      return normalizeHomePanelsResponse(raw?.data);
    },

    /** POST /api/digby/home-panels/:id/refresh — refresh one pinned panel snapshot. */
    async refresh(panelId: string): Promise<HomePanel> {
      const raw = await client.request<ApiEnvelope<{ panel?: unknown }>>(
        `/api/digby/home-panels/${enc(panelId)}/refresh`,
        { method: 'POST', body: {} }
      );
      const panel = normalizeHomePanel(raw?.data?.panel);
      if (!panel) throw new Error('Invalid panel payload from refresh');
      return panel;
    },

    /** POST /api/digby/home-panels — pin a live panel (max 6 per user). */
    async pin(body: PinHomePanelInput): Promise<HomePanel> {
      const raw = await client.request<ApiEnvelope<{ panel?: unknown }>>(
        '/api/digby/home-panels',
        { method: 'POST', body }
      );
      const panel = normalizeHomePanel(raw?.data?.panel);
      if (!panel) throw new Error('Invalid panel payload from pin');
      return panel;
    },

    /** DELETE /api/digby/home-panels/:id — unpin a live panel. */
    async unpin(panelId: string): Promise<{ deleted: true; id: string }> {
      const raw = await client.request<ApiEnvelope<{ deleted: true; id: string }>>(
        `/api/digby/home-panels/${enc(panelId)}`,
        { method: 'DELETE' }
      );
      return raw.data;
    },
  };
}

export const fetchHomePanels = homePanelsApi;
