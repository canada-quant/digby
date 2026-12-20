/**
 * Account → Integrations → MCP servers (ticket e294f9a4) — the presentational
 * pieces rendered to static markup (react-dom/server, node-environment vitest —
 * the ModelEndpointsSection.test idiom): the health badge tones, the server
 * card (health line, token preview, tools with read-only / changes-data
 * labels, the machine-writes switch), the probe line and the template grid;
 * plus the mount in IntegrationsTab (source pin — a Radix tree needs a DOM).
 * i18n follow-up: the icon buttons' labels, the section's first (loading)
 * render, and an fr-CA render of the card, the grid and the section. The
 * dialog (a portal) is pinned in a real DOM by McpServersSection.dialog.test.
 */

import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement, type ReactElement } from 'react';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

vi.mock('@/lib/api-client', () => ({ default: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }), useServerInsertedHTML: vi.fn() }));

import McpServersSection, { McpHealthBadge, McpProbeLine, McpServerCard, McpTemplateGrid } from './McpServersSection';
import { LocaleProvider } from '@/lib/i18n/client';
import { localeMessages } from '@/lib/i18n/messages';
import type { McpServer, McpServerTemplate } from '@/lib/api/mcp-servers';

const server = (over: Partial<McpServer> = {}): McpServer => ({
  id: 's1', name: 'Linear', slug: 'linear', url: 'https://mcp.linear.app/mcp', transport: 'auto', authHeader: 'Authorization', hasAuth: true, authPreview: '••••1234',
  authUnreadable: false, enabled: true, machineWrites: false, templateId: 'linear', createdAt: '', updatedAt: '',
  health: {
    status: 'healthy', consecutiveFailures: 0, lastError: null, lastErrorClass: null, lastCheckAt: '2026-10-06T12:00:00Z', lastOkAt: '2026-10-06T12:00:00Z',
    nextCheckAt: '2026-10-06T12:30:00Z', lastLatencyMs: 120, transport: 'streamable_http', serverName: 'linear', serverVersion: '1', protocolVersion: '2025-06-18',
    toolsAt: null, toolsTruncated: false, callsOk: 3, callsFailed: 0, lastCallAt: null,
  },
  tools: [
    { name: 'list_issues', exposedName: 'mcp_linear_list_issues', description: 'List issues', readOnly: true, readOnlySource: 'annotation', destructive: false, enabled: true },
    { name: 'read_page', exposedName: 'mcp_linear_read_page', description: 'Read', readOnly: true, readOnlySource: 'name', destructive: false, enabled: true },
    { name: 'create_issue', exposedName: 'mcp_linear_create_issue', description: 'Create an issue', readOnly: false, destructive: false, enabled: false },
    { name: 'delete_issue', exposedName: 'mcp_linear_delete_issue', description: 'Delete', readOnly: false, destructive: true, enabled: true },
  ],
  ...over,
});
const NOW = Date.parse('2026-10-06T12:04:00Z');
const html = (el: any) => renderToStaticMarkup(el);

describe('McpHealthBadge', () => {
  it.each([['healthy', true, 'ok', 'Healthy'], ['degraded', true, 'warn', 'Flaky'], ['unhealthy', true, 'bad', 'Unhealthy'], ['unknown', true, 'muted', 'Not checked'], ['healthy', false, 'muted', 'Paused']] as const)(
    '%s (enabled %s) → %s', (status, enabled, tone, label) => {
      const out = html(createElement(McpHealthBadge, { status, enabled }));
      expect(out).toContain(`data-mcp-health="${tone}"`);
      expect(out).toContain(label);
    },
  );
});

describe('McpServerCard', () => {
  it('shows the masked URL, the token preview, the health line and the tool count; never the token', () => {
    const out = html(createElement(McpServerCard, { server: server(), now: NOW }));
    expect(out).toContain('data-mcp-server="linear"');
    expect(out).toContain('https://mcp.linear.app/mcp');
    expect(out).toContain('token ••••1234');
    expect(out).toContain('4 tools · checked 4 min ago · 120 ms');
    expect(out).toContain('3 of 4 tools on');
    expect(out).toContain('Allow changes on scheduled runs');
    expect(out).not.toContain('data-mcp-tools'); // collapsed
  });

  it('expanded: every tool with its exposed name and a read-only / changes data / destructive label', () => {
    const out = html(createElement(McpServerCard, { server: server(), expanded: true, now: NOW }));
    expect(out).toContain('data-mcp-tools');
    expect(out).toContain('mcp_linear_list_issues');
    expect(out).toMatch(/mcp_linear_list_issues<\/code><span[^>]*>read-only</);
    expect(out).toMatch(/mcp_linear_read_page<\/code><span[^>]*>read-only \(by name\)/);
    expect(out).toMatch(/mcp_linear_create_issue<\/code><span[^>]*>changes data/);
    expect(out).toMatch(/mcp_linear_delete_issue<\/code><span[^>]*>destructive/);
  });

  it('an unhealthy server shows the honest error in red; an unreadable token says re-enter it', () => {
    const s = server({ authUnreadable: true, health: { ...server().health, status: 'unhealthy', lastError: 'HTTP 401 — the server rejected the credentials', nextCheckAt: '2026-10-06T12:14:00Z' } });
    const out = html(createElement(McpServerCard, { server: s, now: NOW }));
    expect(out).toContain('HTTP 401 — the server rejected the credentials · checked 4 min ago · next check in 10 min');
    expect(out).toMatch(/data-mcp-health-line="[^"]*" class="[^"]*text-destructive/);
    expect(out).toContain('can no longer be read');
  });

  it('AGT-7: a bridge shows its badge, its base URL and declared read-only flows; a local server shows its command line', () => {
    const bridge = server({
      kind: 'bridge', url: 'https://n8n.example.com/mcp/digby', bridge: { provider: 'n8n', baseUrl: 'https://n8n.example.com/', path: 'digby', prefix: null },
      tools: [{ name: 'get_open', exposedName: 'mcp_n8n_get_open', description: '[read-only] open invoices', readOnly: true, readOnlySource: 'declared', destructive: false, enabled: true }],
    });
    const out = html(createElement(McpServerCard, { server: bridge, expanded: true, now: NOW }));
    expect(out).toContain('data-mcp-kind="bridge"');
    expect(out).toContain('https://n8n.example.com/');
    expect(out).toMatch(/mcp_n8n_get_open<\/code><span[^>]*>read-only \(declared\)/);
    const local = html(createElement(McpServerCard, { server: server({ kind: 'local', url: '', command: 'npx', args: ['-y', 'pkg@1.0.0'] }), now: NOW }));
    expect(local).toContain('data-mcp-kind="local"');
    expect(local).toContain('npx -y pkg@1.0.0');
  });

  it('renders the latest probe result', () => {
    const out = html(createElement(McpServerCard, { server: server(), now: NOW, probe: { ok: false, latencyMs: 3, transport: null, serverName: null, serverVersion: null, protocolVersion: null, toolCount: 0, tools: [], truncated: false, error: 'the server did not answer in time', errorClass: 'timeout' } }));
    expect(out).toContain('data-mcp-probe="fail"');
    expect(out).toContain('the server did not answer in time Check the URL and that the server is up.');
  });
});

describe('McpProbeLine + McpTemplateGrid', () => {
  it('probe ok line', () => {
    const out = html(createElement(McpProbeLine, { probe: { ok: true, latencyMs: 80, transport: 'sse', serverName: 'legacy', serverVersion: null, protocolVersion: '2024-11-05', toolCount: 1, tools: [], truncated: false } }));
    expect(out).toContain('data-mcp-probe="ok"');
    expect(out).toContain('Connected to legacy over SSE in 80 ms — 1 tool.');
  });

  it('template grid: one button per template with its auth label', () => {
    const templates: McpServerTemplate[] = [
      { id: 'deepwiki', name: 'DeepWiki', description: 'Docs', url: 'https://mcp.deepwiki.com/mcp', urlRequired: false, transport: 'streamable_http', auth: { kind: 'none' }, docsUrl: 'https://docs.devin.ai', verifiedAt: '2026-10-06', category: 'docs' },
      { id: 'notion', name: 'Notion', description: 'Pages', url: 'https://mcp.notion.com/mcp', urlRequired: false, transport: 'streamable_http', auth: { kind: 'oauth', note: 'OAuth only' }, docsUrl: 'https://developers.notion.com', verifiedAt: '2026-10-06', category: 'productivity' },
    ];
    const out = html(createElement(McpTemplateGrid, { templates, onPick: () => {} }));
    expect(out).toContain('data-mcp-templates');
    expect(out).toContain('DeepWiki');
    expect(out).toContain('No sign-in');
    expect(out).toContain('OAuth — coming soon');
    expect(html(createElement(McpTemplateGrid, { templates: [], onPick: () => {} }))).toBe('');
  });
});

describe('mount', () => {
  it('IntegrationsTab renders the MCP servers section (before WhatsApp)', () => {
    const src = readFileSync(fileURLToPath(new URL('./IntegrationsTab.tsx', import.meta.url)), 'utf8');
    expect(src).toContain("import McpServersSection from './McpServersSection';");
    expect(src.indexOf('<McpServersSection />')).toBeGreaterThan(0);
    expect(src.indexOf('<McpServersSection />')).toBeLessThan(src.indexOf('WhatsApp section'));
  });
});

describe('labels and states (i18n follow-up)', () => {
  it('the icon-only buttons are labelled with the server they act on; the tools toggle says whether it is open', () => {
    const out = html(createElement(McpServerCard, { server: server(), now: NOW }));
    expect(out).toContain('aria-label="Test the connection to Linear"');
    expect(out).toContain('aria-label="Edit Linear"');
    expect(out).toContain('aria-label="Remove Linear"');
    expect(out).toMatch(/aria-expanded="false"[^>]*>.*3 of 4 tools on/);
  });

  it('the section opens on a status line while it loads, with the add button ready', () => {
    const out = html(createElement(McpServersSection));
    expect(out).toContain('data-mcp-section');
    expect(out).toMatch(/role="status"[^>]*>.*Loading your MCP servers…/);
    expect(out).toMatch(/data-mcp-add="true"[^>]*>.*Add server/);
    expect(out).not.toContain('data-mcp-empty');
    expect(out).not.toContain('data-mcp-load-error');
  });
});

describe('fr-CA', () => {
  const fr = (el: ReactElement) => renderToStaticMarkup(createElement(LocaleProvider, { locale: 'fr-CA', messages: localeMessages('fr-CA') }, el));
  const NBSP = ' ';

  it('the server card: health line, tool count, tool labels, switches and button labels in French', () => {
    const out = fr(createElement(McpServerCard, { server: server(), expanded: true, now: NOW }));
    expect(out).toContain('En bon état');
    expect(out).toContain(`4 outils · dernière vérification${NBSP}: il y a 4 min · 120 ms`);
    expect(out).toContain('3 sur 4 outils activés');
    expect(out).toContain('jeton ••••1234');
    expect(out).toMatch(/mcp_linear_list_issues<\/code><span[^>]*>lecture seule</);
    expect(out).toMatch(/mcp_linear_read_page<\/code><span[^>]*>lecture seule \(d’après le nom\)/);
    expect(out).toMatch(/mcp_linear_create_issue<\/code><span[^>]*>modifie des données/);
    expect(out).toMatch(/mcp_linear_delete_issue<\/code><span[^>]*>destructif/);
    expect(out).toContain('Offrir à Digby');
    expect(out).toContain('Autoriser les modifications lors des exécutions planifiées');
    expect(out).toContain('aria-label="Tester la connexion à Linear"');
    expect(out).toContain('aria-label="Retirer Linear"');
    expect(out).not.toMatch(/tools on|Offer to Digby|checked 4 min/);
  });

  it('a failing server, the probe lines and the template grid in French; the server\'s own error text stays as sent', () => {
    const failing = server({ health: { ...server().health, status: 'unhealthy', lastError: 'HTTP 401 — rejected', nextCheckAt: '2026-10-06T12:14:00Z' } });
    const card = fr(createElement(McpServerCard, { server: failing, now: NOW }));
    expect(card).toContain('En panne');
    expect(card).toContain(`HTTP 401 — rejected · dernière vérification${NBSP}: il y a 4 min · prochaine vérification dans 10 min`);
    const probe = fr(createElement(McpProbeLine, { probe: { ok: true, latencyMs: 80, transport: 'sse', serverName: null, serverVersion: null, protocolVersion: null, toolCount: 2, tools: [], truncated: true } }));
    expect(probe).toContain('Connecté à ce serveur par SSE en 80 ms — 2 outils (liste tronquée).');
    const timeout = fr(createElement(McpProbeLine, { probe: { ok: false, latencyMs: 3, transport: null, serverName: null, serverVersion: null, protocolVersion: null, toolCount: 0, tools: [], truncated: false, error: 'the server did not answer in time', errorClass: 'timeout' } }));
    expect(timeout).toContain('the server did not answer in time Vérifiez l’URL et que le serveur est en marche.');
    const templates: McpServerTemplate[] = [
      { id: 'deepwiki', name: 'DeepWiki', description: 'Docs', url: 'https://mcp.deepwiki.com/mcp', urlRequired: false, transport: 'streamable_http', auth: { kind: 'none' }, docsUrl: 'https://docs.devin.ai', verifiedAt: '2026-10-06', category: 'docs' },
      { id: 'notion', name: 'Notion', description: 'Pages', url: 'https://mcp.notion.com/mcp', urlRequired: false, transport: 'streamable_http', auth: { kind: 'oauth', note: 'OAuth only' }, docsUrl: 'https://developers.notion.com', verifiedAt: '2026-10-06', category: 'productivity' },
    ];
    const grid = fr(createElement(McpTemplateGrid, { templates, onPick: () => {} }));
    expect(grid).toContain('Sans connexion');
    expect(grid).toContain('OAuth — bientôt offert');
  });

  it('the section header, intro and loading line in French', () => {
    const out = fr(createElement(McpServersSection));
    expect(out).toContain('Serveurs MCP');
    expect(out).toContain('Ajouter un serveur');
    expect(out).toContain('mcp_&lt;serveur&gt;_&lt;outil&gt;');
    expect(out).toContain('Chargement de vos serveurs MCP…');
    expect(out).not.toMatch(/Add server|MCP servers|Loading/);
  });
});
