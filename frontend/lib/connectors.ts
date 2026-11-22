/**
 * AGT-7 — pure helpers behind the connector catalogue (Account →
 * Integrations): search + filters, the search-miss rule, the event that opens
 * the MCP-server or bridge dialog, the scroll target of a built-in card. No
 * React, no network — pinned by connectors.test.ts.
 */

import type { CatalogEntry, CatalogStatus } from './api/connectors';

export interface CatalogFilter {
  query: string;
  category: string | null;
  status: CatalogStatus | null;
}

export const EMPTY_FILTER: CatalogFilter = { query: '', category: null, status: null };

export function entryMatchesQuery(e: Pick<CatalogEntry, 'name' | 'aliases' | 'description' | 'category'>, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [e.name, ...e.aliases, e.category, e.description].some((s) => String(s ?? '').toLowerCase().includes(q));
}

export function filterCatalog(entries: readonly CatalogEntry[], f: CatalogFilter): CatalogEntry[] {
  return entries.filter((e) => entryMatchesQuery(e, f.query)
    && (f.category === null || e.category === f.category)
    && (f.status === null || e.status === f.status));
}

/**
 * Record a search miss? Only a real query (2+ characters, no category or
 * status filter narrowing it) that matched NOTHING in the whole catalogue.
 */
export function isSearchMiss(entries: readonly CatalogEntry[], f: CatalogFilter): boolean {
  const q = f.query.trim();
  if (q.length < 2 || f.category !== null || f.status !== null) return false;
  return !entries.some((e) => entryMatchesQuery(e, q));
}

/** Debounce for search-miss recording (the user stopped typing). */
export const SEARCH_MISS_DEBOUNCE_MS = 1_200;

/** The window event the catalogue fires to open the MCP-server dialog (template) or the bridge dialog. */
export const CONNECTOR_PICK_EVENT = 'digby:connector-pick';
export interface ConnectorPickDetail { templateId: string; provider?: string }

export function pickEventFor(e: CatalogEntry): ConnectorPickDetail | null {
  if ((e.source === 'template' || e.source === 'bridge') && e.templateId) return { templateId: e.templateId, ...(e.provider ? { provider: e.provider } : {}) };
  return null;
}

/** The built-in card a catalogue entry scrolls to (data-connector-section on IntegrationsTab). */
export function builtinSectionId(e: Pick<CatalogEntry, 'id' | 'source'>): string | null {
  if (e.source !== 'builtin') return null;
  return e.id.replace(/^builtin:/, '');
}

/** Can the user act on this entry right now (Connect / Set up)? */
export function canConnect(e: Pick<CatalogEntry, 'status'>): boolean {
  return e.status === 'available';
}

/** Show the "Use computer control" hint: only for an app without a connector. */
export function showsComputerHint(e: Pick<CatalogEntry, 'status'>): boolean {
  return e.status === 'no_connector';
}

/** Offer "Request a connector": apps without one, and connectors that cannot be added yet. */
export function canRequest(e: Pick<CatalogEntry, 'status'>): boolean {
  return e.status === 'no_connector' || e.status === 'coming';
}
