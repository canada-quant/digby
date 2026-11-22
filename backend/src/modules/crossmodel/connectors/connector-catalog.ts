/**
 * AGT-7 — THE CONNECTOR CATALOGUE (Account → Integrations, docs/CONNECTORS.md).
 *
 * One searchable list of everything Digby can connect to, with a status per
 * viewer:
 *
 *   connected    — this user already has it;
 *   available    — one click (or a token) away;
 *   needs_admin  — an admin must act first (the provider is not set up on this
 *                  instance, or it is a LOCAL server: only admins add those);
 *   coming       — documented by the vendor as OAuth-only (Digby has no MCP
 *                  OAuth yet) or a bridge not wired yet;
 *   no_connector — a commonly asked-for app with no connector here yet: the
 *                  card offers "Use computer control" (the paired computer or
 *                  the browser) and "Request a connector".
 *
 * Sources: the BUILT-IN connectors (OAuth / token / pairing, below), the
 * one-click MCP templates (user-mcp-templates.ts), the automation bridges, and
 * the no-connector apps. Air-gap mode (DIGBY_AIRGAP=1) drops every entry that
 * needs internet egress and says how many it hid.
 *
 * buildCatalog() is PURE (pinned by connector-catalog.agt7.test.ts);
 * catalogForUser() gathers the viewer's state.
 */

import { MCP_SERVER_TEMPLATES, type McpServerTemplate, type McpTemplateCategory, type McpTemplateNetwork } from '../user-mcp/user-mcp-templates';
import { automationProvider } from '../user-mcp/automation-bridge';
import type { FallbackMode } from './connector-prefs';

export type CatalogStatus = 'connected' | 'available' | 'needs_admin' | 'coming' | 'no_connector';
export type CatalogSource = 'builtin' | 'template' | 'bridge' | 'none';
export type CatalogNetwork = McpTemplateNetwork | 'your_device';
export type CatalogCategory = McpTemplateCategory | 'finance' | 'device' | 'design' | 'support';

export type BuiltinId = 'google' | 'microsoft' | 'slack' | 'github' | 'x' | 'asana' | 'xero' | 'plaid' | 'discord' | 'telegram' | 'mac' | 'whatsapp';

export interface BuiltinConnector {
  id: BuiltinId;
  name: string;
  category: CatalogCategory;
  description: string;
  /** Other names people search for ("gmail", "outlook", "teams" …). */
  aliases: string[];
  auth: 'oauth' | 'token' | 'pairing' | 'bot';
  network: CatalogNetwork;
  airgap: boolean;
  /** instance-setup.ts INTEGRATION key — "needs admin" when the instance lacks it. */
  setupKey: string | null;
  /** Hosted-only, not offered yet. */
  comingSoon?: boolean;
}

export const BUILTIN_CONNECTORS: readonly BuiltinConnector[] = Object.freeze([
  { id: 'google', name: 'Google Workspace', category: 'productivity', description: 'Gmail, Google Calendar and Drive (Docs, Sheets, Slides).', aliases: ['gmail', 'google calendar', 'google drive', 'google docs', 'google sheets', 'google slides', 'gcal'], auth: 'oauth', network: 'vendor_cloud', airgap: false, setupKey: 'google' },
  { id: 'microsoft', name: 'Microsoft 365', category: 'productivity', description: 'Outlook mail and calendar, Teams, OneDrive and SharePoint.', aliases: ['outlook', 'teams', 'onedrive', 'sharepoint', 'office 365', 'o365', 'exchange'], auth: 'oauth', network: 'vendor_cloud', airgap: false, setupKey: 'microsoft' },
  { id: 'slack', name: 'Slack', category: 'communication', description: 'Channels, messages, search and users; post when you ask.', aliases: [], auth: 'oauth', network: 'vendor_cloud', airgap: false, setupKey: 'slack' },
  { id: 'github', name: 'GitHub', category: 'dev', description: 'Repositories, issues, pull requests and code search (OAuth or a token).', aliases: ['git'], auth: 'oauth', network: 'vendor_cloud', airgap: false, setupKey: 'github' },
  { id: 'x', name: 'X (Twitter)', category: 'communication', description: 'Profiles, posts, search and trends; post when you ask.', aliases: ['twitter'], auth: 'oauth', network: 'vendor_cloud', airgap: false, setupKey: 'x' },
  { id: 'asana', name: 'Asana', category: 'productivity', description: 'Workspaces, projects and your tasks.', aliases: [], auth: 'oauth', network: 'vendor_cloud', airgap: false, setupKey: 'asana' },
  { id: 'xero', name: 'Xero', category: 'finance', description: 'Accounting: invoices, contacts, reports.', aliases: ['accounting'], auth: 'oauth', network: 'vendor_cloud', airgap: false, setupKey: 'xero' },
  { id: 'plaid', name: 'Plaid (banking)', category: 'finance', description: 'Bank balances, transactions and recurring payments.', aliases: ['bank', 'banking'], auth: 'oauth', network: 'vendor_cloud', airgap: false, setupKey: 'plaid' },
  { id: 'discord', name: 'Discord', category: 'communication', description: 'Servers and channels through the instance\'s Discord bot.', aliases: [], auth: 'bot', network: 'vendor_cloud', airgap: false, setupKey: 'discord' },
  { id: 'telegram', name: 'Telegram', category: 'communication', description: 'Chat with Digby from Telegram and get notifications there.', aliases: [], auth: 'token', network: 'vendor_cloud', airgap: false, setupKey: 'telegram' },
  { id: 'mac', name: 'Your computer (Mac or Windows)', category: 'device', description: 'The paired desktop app: iMessage, Digby\'s own browser, and computer control of your apps.', aliases: ['imessage', 'messages', 'mac', 'windows', 'pc', 'computer use', 'desktop'], auth: 'pairing', network: 'your_device', airgap: true, setupKey: null },
  { id: 'whatsapp', name: 'WhatsApp', category: 'communication', description: 'Planned hosted integration.', aliases: [], auth: 'oauth', network: 'vendor_cloud', airgap: false, setupKey: null, comingSoon: true },
]);

/**
 * Commonly asked-for apps with NO connector in this catalogue yet. Their card
 * offers computer control and the request button. Desktop-first apps run on
 * the user's device (they work on a closed network too); the rest are web apps.
 */
export const NO_CONNECTOR_APPS: ReadonlyArray<{ id: string; name: string; category: CatalogCategory; aliases: string[]; network: CatalogNetwork }> = Object.freeze([
  { id: 'figma', name: 'Figma', category: 'design', aliases: ['figjam'], network: 'vendor_cloud' },
  { id: 'canva', name: 'Canva', category: 'design', aliases: [], network: 'vendor_cloud' },
  { id: 'quickbooks', name: 'QuickBooks', category: 'finance', aliases: ['intuit', 'qbo'], network: 'vendor_cloud' },
  { id: 'salesforce', name: 'Salesforce', category: 'crm', aliases: ['sfdc'], network: 'vendor_cloud' },
  { id: 'mailchimp', name: 'Mailchimp', category: 'communication', aliases: [], network: 'vendor_cloud' },
  { id: 'zendesk', name: 'Zendesk', category: 'support', aliases: [], network: 'vendor_cloud' },
  { id: 'clickup', name: 'ClickUp', category: 'productivity', aliases: [], network: 'vendor_cloud' },
  { id: 'miro', name: 'Miro', category: 'design', aliases: [], network: 'vendor_cloud' },
  { id: 'shopify-admin', name: 'Shopify store admin', category: 'commerce', aliases: ['shopify orders', 'shopify products'], network: 'vendor_cloud' },
  { id: 'apple-notes', name: 'Apple Notes', category: 'productivity', aliases: ['notes'], network: 'your_device' },
  { id: 'excel-desktop', name: 'Microsoft Excel (desktop)', category: 'productivity', aliases: ['excel'], network: 'your_device' },
]);

export interface CatalogEntry {
  id: string;
  source: CatalogSource;
  name: string;
  description: string;
  category: CatalogCategory;
  aliases: string[];
  status: CatalogStatus;
  /** Why needs_admin / coming (a stable code the UI translates). */
  statusReason?: 'instance_setup' | 'admin_only' | 'oauth_coming' | 'bridge_coming' | 'hosted_only';
  auth: string;
  network: CatalogNetwork;
  downloadsAtRuntime: boolean;
  airgap: boolean;
  templateId?: string;
  provider?: string;
  docsUrl?: string;
  scopes?: string[];
  tools?: { read: string[]; write: string[] };
}

export type ComputerState = 'ready' | 'no_consent' | 'offline' | 'none';
export type BrowserState = 'act' | 'read';

export interface CatalogInput {
  airgap: boolean;
  admin: boolean;
  /** Built-ins this user has connected. */
  connectedBuiltins: ReadonlySet<BuiltinId>;
  /** instance-setup keys the instance has NOT configured (non-production only). */
  missingOnInstance: ReadonlySet<string>;
  /** templateIds of the user's MCP servers / bridges. */
  userTemplateIds: ReadonlySet<string>;
  /** Lower-cased names of the user's MCP servers (a custom server named "Figma" connects the Figma card). */
  userServerNames?: ReadonlySet<string>;
  /** Computer-control fallback context for the hint. */
  fallback: { mode: FallbackMode; computer: ComputerState; browser: BrowserState };
}

export interface CatalogView {
  airgap: boolean;
  hiddenForAirgap: number;
  admin: boolean;
  fallback: CatalogInput['fallback'];
  categories: CatalogCategory[];
  entries: CatalogEntry[];
}

function templateEntry(t: McpServerTemplate, input: CatalogInput): CatalogEntry {
  let status: CatalogStatus = 'available';
  let statusReason: CatalogEntry['statusReason'];
  if (input.userTemplateIds.has(t.id)) status = 'connected';
  else if (t.kind === 'bridge' && t.bridge && !automationProvider(t.bridge.provider)?.supported) { status = 'coming'; statusReason = 'bridge_coming'; }
  else if (t.auth.kind === 'oauth') { status = 'coming'; statusReason = 'oauth_coming'; }
  else if (t.adminOnly && !input.admin) { status = 'needs_admin'; statusReason = 'admin_only'; }
  return {
    id: `${t.kind === 'bridge' ? 'bridge' : 'mcp'}:${t.id}`,
    source: t.kind === 'bridge' ? 'bridge' : 'template',
    name: t.name, description: t.description, category: t.category, aliases: [],
    status, ...(statusReason ? { statusReason } : {}),
    auth: t.auth.kind, network: t.network, downloadsAtRuntime: t.downloadsAtRuntime, airgap: t.airgap,
    templateId: t.id, ...(t.bridge ? { provider: t.bridge.provider } : {}),
    docsUrl: t.docsUrl, scopes: t.auth.scopes, tools: t.tools,
  };
}

function builtinEntry(b: BuiltinConnector, input: CatalogInput): CatalogEntry {
  let status: CatalogStatus = 'available';
  let statusReason: CatalogEntry['statusReason'];
  if (b.comingSoon) { status = 'coming'; statusReason = 'hosted_only'; }
  else if (input.connectedBuiltins.has(b.id)) status = 'connected';
  else if (b.setupKey && input.missingOnInstance.has(b.setupKey)) { status = 'needs_admin'; statusReason = 'instance_setup'; }
  return {
    id: `builtin:${b.id}`, source: 'builtin', name: b.name, description: b.description, category: b.category, aliases: b.aliases,
    status, ...(statusReason ? { statusReason } : {}),
    auth: b.auth, network: b.network, downloadsAtRuntime: false, airgap: b.airgap,
  };
}

const STATUS_ORDER: Record<CatalogStatus, number> = { connected: 0, available: 1, needs_admin: 2, coming: 3, no_connector: 4 };

/** The viewer's catalogue. Pure. */
export function buildCatalog(input: CatalogInput): CatalogView {
  const all: CatalogEntry[] = [
    ...BUILTIN_CONNECTORS.map((b) => builtinEntry(b, input)),
    ...MCP_SERVER_TEMPLATES.filter((t) => t.id !== 'custom').map((t) => templateEntry(t, input)),
    ...NO_CONNECTOR_APPS.map((a): CatalogEntry => ({
      id: `app:${a.id}`, source: 'none', name: a.name, description: '', category: a.category, aliases: a.aliases,
      status: input.userServerNames?.has(a.name.toLowerCase()) ? 'connected' : 'no_connector',
      auth: 'none', network: a.network, downloadsAtRuntime: false, airgap: a.network !== 'vendor_cloud',
    })),
  ];
  const entries = input.airgap ? all.filter((e) => e.airgap) : all;
  entries.sort((a, b) => (STATUS_ORDER[a.status] - STATUS_ORDER[b.status]) || a.name.localeCompare(b.name));
  const categories = [...new Set(entries.map((e) => e.category))].sort();
  return { airgap: input.airgap, hiddenForAirgap: all.length - entries.length, admin: input.admin, fallback: input.fallback, categories, entries };
}

/** Does the entry match a search? (name, aliases, category, description words.) Mirrors the frontend filter. */
export function catalogMatches(e: Pick<CatalogEntry, 'name' | 'aliases' | 'description' | 'category'>, query: string): boolean {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return true;
  return [e.name, ...e.aliases, e.category, e.description].some((s) => String(s).toLowerCase().includes(q));
}

// ── The viewer's state (I/O) ────────────────────────────────────────────────

/** Built-in connectors this user has connected — one parallel batch, every read optional. */
export async function connectedBuiltinsFor(userId: string): Promise<Set<BuiltinId>> {
  const { default: prisma } = await import('../../../config/database');
  const p = prisma as any;
  const count = (model: string) => (p[model]?.count ? p[model].count({ where: { userId } }).catch(() => 0) : Promise.resolve(0));
  const [google, ms, slack, github, x, asana, xero, plaid, telegram, mac] = await Promise.all([
    count('googleOAuthToken'), count('microsoftOAuthToken'), count('slackOAuthToken'), count('gitHubOAuthToken'), count('xOAuthToken'),
    count('asanaOAuthToken'), count('xeroOAuthToken'), count('plaidAccessToken'), count('telegramLink'), count('iMessageAgent'),
  ]);
  const out = new Set<BuiltinId>();
  const pairs: Array<[BuiltinId, number]> = [['google', google], ['microsoft', ms], ['slack', slack], ['github', github], ['x', x], ['asana', asana], ['xero', xero], ['plaid', plaid], ['telegram', telegram], ['mac', mac]];
  for (const [id, n] of pairs) if (Number(n) > 0) out.add(id);
  return out;
}

export async function catalogForUser(userId: string, viewer: { admin: boolean }): Promise<CatalogView> {
  const { airgapMode } = await import('./airgap');
  const { getConnectorPrefs } = await import('./connector-prefs');
  const { fallbackDevices } = await import('./connector-fallback');
  const [connectedBuiltins, missing, servers, prefs, devices] = await Promise.all([
    connectedBuiltinsFor(userId).catch(() => new Set<BuiltinId>()),
    import('../platform/instance-setup').then((m) => m.integrationsMissingOnInstance()).catch(() => new Set<string>()),
    import('../user-mcp/user-mcp.store').then((m) => m.listUserServers(userId)).catch(() => []),
    getConnectorPrefs(userId),
    fallbackDevices(userId),
  ]);
  return buildCatalog({
    airgap: airgapMode(),
    admin: viewer.admin,
    connectedBuiltins,
    missingOnInstance: missing,
    userTemplateIds: new Set(servers.map((s) => s.templateId).filter((t): t is string => !!t)),
    userServerNames: new Set(servers.map((s) => s.name.toLowerCase())),
    fallback: { mode: prefs.fallback, computer: devices.computer, browser: devices.browser },
  });
}
