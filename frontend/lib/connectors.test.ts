/**
 * AGT-7 — the connector catalogue's pure helpers (lib/connectors.ts): search
 * over names, aliases, categories and descriptions; category + status filters;
 * the search-miss rule (only a real query that matches NOTHING, unfiltered);
 * the pick event / scroll target; which cards connect, request, or carry the
 * computer-control hint.
 */
import { describe, expect, it } from 'vitest';
import type { CatalogEntry } from './api/connectors';
import {
  EMPTY_FILTER, builtinSectionId, canConnect, canRequest, entryMatchesQuery, filterCatalog, isSearchMiss, pickEventFor, showsComputerHint,
} from './connectors';

const e = (over: Partial<CatalogEntry>): CatalogEntry => ({
  id: 'mcp:x', source: 'template', name: 'X', description: '', category: 'productivity', aliases: [], status: 'available', auth: 'bearer',
  network: 'vendor_cloud', downloadsAtRuntime: false, airgap: false, ...over,
});

const ENTRIES: CatalogEntry[] = [
  e({ id: 'builtin:microsoft', source: 'builtin', name: 'Microsoft 365', aliases: ['outlook', 'teams'], status: 'connected' }),
  e({ id: 'mcp:linear', templateId: 'linear', name: 'Linear', description: 'Issues and projects', status: 'available' }),
  e({ id: 'mcp:postgres-readonly', templateId: 'postgres-readonly', name: 'PostgreSQL (read-only role)', category: 'data', status: 'needs_admin' }),
  e({ id: 'bridge:bridge-n8n', source: 'bridge', templateId: 'bridge-n8n', provider: 'n8n', name: 'n8n (self-hosted)', category: 'automation' }),
  e({ id: 'mcp:notion', templateId: 'notion', name: 'Notion', status: 'coming' }),
  e({ id: 'app:figma', source: 'none', name: 'Figma', category: 'design', status: 'no_connector' }),
];

describe('search and filters', () => {
  it('matches name, alias, category and description, case-insensitively', () => {
    expect(entryMatchesQuery(ENTRIES[0], 'OUTLOOK')).toBe(true);
    expect(entryMatchesQuery(ENTRIES[1], 'projects')).toBe(true);
    expect(entryMatchesQuery(ENTRIES[2], 'data')).toBe(true);
    expect(entryMatchesQuery(ENTRIES[1], 'figma')).toBe(false);
  });

  it('filters by query, category and status together', () => {
    expect(filterCatalog(ENTRIES, EMPTY_FILTER)).toHaveLength(ENTRIES.length);
    expect(filterCatalog(ENTRIES, { ...EMPTY_FILTER, query: 'post' }).map((x) => x.id)).toEqual(['mcp:postgres-readonly']);
    expect(filterCatalog(ENTRIES, { ...EMPTY_FILTER, category: 'automation' }).map((x) => x.id)).toEqual(['bridge:bridge-n8n']);
    expect(filterCatalog(ENTRIES, { ...EMPTY_FILTER, status: 'connected' }).map((x) => x.id)).toEqual(['builtin:microsoft']);
    expect(filterCatalog(ENTRIES, { query: 'linear', category: 'data', status: null })).toEqual([]);
  });

  it('a search miss is a real query (2+ chars) that matches nothing in the WHOLE catalogue, with no filter narrowing it', () => {
    expect(isSearchMiss(ENTRIES, { ...EMPTY_FILTER, query: 'Procore' })).toBe(true);
    expect(isSearchMiss(ENTRIES, { ...EMPTY_FILTER, query: 'figma' })).toBe(false); // a no-connector card is a hit
    expect(isSearchMiss(ENTRIES, { ...EMPTY_FILTER, query: 'p' })).toBe(false);
    expect(isSearchMiss(ENTRIES, { query: 'Procore', category: 'data', status: null })).toBe(false);
    expect(isSearchMiss(ENTRIES, { query: 'Procore', category: null, status: 'available' })).toBe(false);
  });
});

describe('actions', () => {
  it('a template or bridge opens its dialog through the pick event; a built-in scrolls to its card', () => {
    expect(pickEventFor(ENTRIES[1])).toEqual({ templateId: 'linear' });
    expect(pickEventFor(ENTRIES[3])).toEqual({ templateId: 'bridge-n8n', provider: 'n8n' });
    expect(pickEventFor(ENTRIES[0])).toBeNull();
    expect(builtinSectionId(ENTRIES[0])).toBe('microsoft');
    expect(builtinSectionId(ENTRIES[1])).toBeNull();
  });

  it('connect only when available; request when there is no connector or it is coming; the computer hint only without a connector', () => {
    expect(ENTRIES.filter(canConnect).map((x) => x.id)).toEqual(['mcp:linear', 'bridge:bridge-n8n']);
    expect(ENTRIES.filter(canRequest).map((x) => x.id)).toEqual(['mcp:notion', 'app:figma']);
    expect(ENTRIES.filter(showsComputerHint).map((x) => x.id)).toEqual(['app:figma']);
  });
});
