/**
 * AGT-7 — the connector catalogue (connector-catalog.ts buildCatalog, pure):
 * one list of built-ins, one-click MCP templates, automation bridges and the
 * no-connector apps, with a status per viewer (connected / available / needs
 * admin / coming / no connector) and air-gap hiding.
 */

import { BUILTIN_CONNECTORS, NO_CONNECTOR_APPS, buildCatalog, catalogMatches, type CatalogInput } from './connector-catalog';
import { MCP_SERVER_TEMPLATES } from '../user-mcp/user-mcp-templates';

const base = (over: Partial<CatalogInput> = {}): CatalogInput => ({
  airgap: false,
  admin: false,
  connectedBuiltins: new Set(),
  missingOnInstance: new Set(),
  userTemplateIds: new Set(),
  fallback: { mode: 'ask', computer: 'none', browser: 'read' },
  ...over,
});

const byId = (input: CatalogInput) => Object.fromEntries(buildCatalog(input).entries.map((e) => [e.id, e]));

describe('buildCatalog', () => {
  it('lists every built-in, every template but the bare "custom" one, and every no-connector app', () => {
    const view = buildCatalog(base());
    expect(view.entries.length).toBe(BUILTIN_CONNECTORS.length + MCP_SERVER_TEMPLATES.length - 1 + NO_CONNECTOR_APPS.length);
    expect(view.entries.filter((e) => e.source === 'builtin').length).toBe(BUILTIN_CONNECTORS.length);
    expect(view.entries.some((e) => e.id === 'mcp:custom')).toBe(false);
    expect(view.hiddenForAirgap).toBe(0);
    expect(view.categories).toEqual([...view.categories].sort());
  });

  it('status per viewer: connected, available, needs admin (instance setup / local server), coming (OAuth, unwired bridge, hosted-only), no connector', () => {
    const e = byId(base({ connectedBuiltins: new Set(['google']), missingOnInstance: new Set(['slack']), userTemplateIds: new Set(['linear', 'bridge-n8n']) }));
    expect(e['builtin:google'].status).toBe('connected');
    expect(e['builtin:slack']).toMatchObject({ status: 'needs_admin', statusReason: 'instance_setup' });
    expect(e['builtin:github'].status).toBe('available');
    expect(e['builtin:whatsapp']).toMatchObject({ status: 'coming', statusReason: 'hosted_only' });
    expect(e['mcp:linear'].status).toBe('connected');
    expect(e['bridge:bridge-n8n']).toMatchObject({ status: 'connected', source: 'bridge', provider: 'n8n' });
    expect(e['bridge:bridge-node-red'].status).toBe('available');
    expect(e['bridge:bridge-activepieces']).toMatchObject({ status: 'coming', statusReason: 'bridge_coming' });
    expect(e['mcp:notion']).toMatchObject({ status: 'coming', statusReason: 'oauth_coming' });
    expect(e['mcp:filesystem']).toMatchObject({ status: 'needs_admin', statusReason: 'admin_only' });
    expect(e['mcp:airtable'].status).toBe('available');
    expect(e['app:figma']).toMatchObject({ status: 'no_connector', source: 'none' });
  });

  it('a custom MCP server named after a no-connector app connects that card', () => {
    expect(byId(base({ userServerNames: new Set(['figma']) }))['app:figma'].status).toBe('connected');
    expect(byId(base())['app:figma'].status).toBe('no_connector');
  });

  it('an admin sees local servers as available', () => {
    expect(byId(base({ admin: true }))['mcp:postgres-readonly'].status).toBe('available');
  });

  it('entries carry what a template declares (auth, scopes, read / write tools, egress, air-gap)', () => {
    const pg = byId(base())['mcp:postgres-readonly'];
    expect(pg).toMatchObject({ auth: 'env', network: 'your_server', downloadsAtRuntime: true, airgap: false });
    expect(pg.scopes!.length).toBeGreaterThan(0);
    expect(pg.tools!.read.length).toBeGreaterThan(0);
  });

  it('sorts connected first, then available … no connector last', () => {
    const order = buildCatalog(base({ connectedBuiltins: new Set(['github']) })).entries.map((e) => e.status);
    const rank = { connected: 0, available: 1, needs_admin: 2, coming: 3, no_connector: 4 } as const;
    for (let i = 1; i < order.length; i++) expect(rank[order[i]]).toBeGreaterThanOrEqual(rank[order[i - 1]]);
    expect(order[0]).toBe('connected');
  });

  it('AIR-GAP: hides every entry that needs egress and says how many; the bridge, your computer and desktop apps stay', () => {
    const view = buildCatalog(base({ airgap: true }));
    expect(view.airgap).toBe(true);
    expect(view.hiddenForAirgap).toBeGreaterThan(0);
    for (const e of view.entries) expect(e.airgap).toBe(true);
    const ids = view.entries.map((e) => e.id);
    expect(ids).toEqual(expect.arrayContaining(['bridge:bridge-n8n', 'bridge:bridge-node-red', 'builtin:mac', 'mcp:gitlab', 'app:apple-notes']));
    for (const gone of ['builtin:google', 'mcp:github', 'mcp:filesystem', 'mcp:notion-local', 'app:figma']) expect(ids).not.toContain(gone);
    expect(view.entries.length + view.hiddenForAirgap).toBe(buildCatalog(base()).entries.length);
  });
});

describe('catalogMatches', () => {
  it('matches name, aliases, category and description, case-insensitively', () => {
    const ms = BUILTIN_CONNECTORS.find((b) => b.id === 'microsoft')!;
    expect(catalogMatches({ ...ms, description: ms.description }, 'outlook')).toBe(true);
    expect(catalogMatches({ ...ms, description: ms.description }, 'TEAMS')).toBe(true);
    expect(catalogMatches({ ...ms, description: ms.description }, 'figma')).toBe(false);
    expect(catalogMatches({ ...ms, description: ms.description }, '')).toBe(true);
  });
});
