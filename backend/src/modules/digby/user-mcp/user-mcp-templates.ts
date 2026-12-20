/**
 * User-added MCP servers (ticket e294f9a4; grown by roadmap AGT-7) — the
 * ONE-CLICK CONNECTOR TEMPLATES behind Account → Integrations.
 *
 * Every entry was confirmed on the vendor's OWN documentation (`docsUrl`) on
 * `verifiedAt`; a vendor whose endpoint or package could not be confirmed is
 * NOT here — it is listed as "proposed" in docs/CONNECTORS.md. Three kinds:
 *
 *   remote — the vendor's hosted MCP server (HTTPS). Preferred whenever the
 *            vendor runs one.
 *   local  — an official stdio package, started on the Digby host with `npx`
 *            and an EXACT pinned version (never `@latest`). The command line is
 *            fixed by the template; the user only fills the placeholders and
 *            the environment fields it declares. Local servers run a program on
 *            the Digby host, so only an instance admin can add one.
 *   bridge — the self-hosted automation bridge (automation-bridge.ts): n8n,
 *            Node-RED, … that the operator already runs.
 *
 * Every template DECLARES (pinned by user-mcp-templates.test.ts):
 *   auth      — how it signs in (none / optional_bearer / bearer / header /
 *               env for a local server's secret / oauth = vendor documents
 *               OAuth only; Digby has no MCP OAuth flow yet, so the card says
 *               "OAuth sign-in — coming next");
 *   scopes    — the scopes / permissions the credential needs;
 *   tools     — what it can READ and what it can CHANGE (capability lines; the
 *               live tool list comes from the server at Test time);
 *   network   — where calls go: vendor_cloud (needs internet egress),
 *               your_server (a server you run — fine on a closed network),
 *               local_only (the Digby host itself);
 *   downloadsAtRuntime — npx fetches the package from the npm registry on the
 *               first start (needs egress to the registry);
 *   airgap    — works with DIGBY_AIRGAP=1. Exactly: not vendor_cloud and no
 *               runtime download. Air-gap mode hides the rest from the
 *               catalogue and refuses them on save.
 *
 * Pure data; GET /mcp-servers/templates and GET /connectors/catalog serve it.
 */

import type { AutomationProviderId } from './automation-bridge';

export type McpTemplateKind = 'remote' | 'local' | 'bridge';
export type McpTemplateAuthKind = 'none' | 'optional_bearer' | 'bearer' | 'header' | 'oauth' | 'env';
export type McpTemplateNetwork = 'vendor_cloud' | 'your_server' | 'local_only';
export type McpTemplateCategory =
  | 'productivity' | 'dev' | 'docs' | 'files' | 'data' | 'crm' | 'payments' | 'commerce'
  | 'communication' | 'automation' | 'search' | 'custom';

export interface McpLocalEnvField {
  name: string;
  label: string;
  /** Pre-filled value (editable unless `fixed`). */
  default?: string;
  required?: boolean;
  /** Set by the template; the user cannot change it (e.g. telemetry off). */
  fixed?: boolean;
}

export interface McpLocalSpec {
  command: 'npx';
  /** The npm package and its EXACT version — the args carry `<package>@<version>`. */
  package: string;
  version: string;
  /** The full argument list; `{key}` marks a placeholder the user fills. */
  args: string[];
  placeholders?: Array<{ key: string; label: string; hint?: string }>;
  env?: McpLocalEnvField[];
}

export interface McpServerTemplate {
  id: string;
  name: string;
  description: string;
  kind: McpTemplateKind;
  /** Confirmed public remote URL; null ⇒ the user must supply it (or it is local / a bridge). */
  url: string | null;
  urlRequired: boolean;
  /** Placeholder / hint for the URL field (e.g. optional query params). */
  urlHint?: string;
  transport: 'auto' | 'streamable_http' | 'sse' | 'stdio';
  local?: McpLocalSpec;
  bridge?: { provider: AutomationProviderId };
  auth: {
    kind: McpTemplateAuthKind;
    /** Header the token goes in (bearer kinds: Authorization). */
    headerName?: string;
    /** kind 'env': the environment variable a local server reads its secret from. */
    envName?: string;
    /** What to paste ("GitHub personal access token"). */
    tokenLabel?: string;
    /** Where to create one. */
    tokenHelpUrl?: string;
    /** One honest line about the auth situation. */
    note?: string;
    /** Scopes / permissions the credential needs ([] = none, or the vendor's sign-in decides). */
    scopes: string[];
  };
  tools: { read: string[]; write: string[] };
  network: McpTemplateNetwork;
  downloadsAtRuntime: boolean;
  airgap: boolean;
  /** Only an instance admin may add it (local servers run on the Digby host). */
  adminOnly: boolean;
  docsUrl: string;
  verifiedAt: string;
  category: McpTemplateCategory;
}

const VERIFIED = '2026-10-06';
const AGT7 = '2026-11-20';

/** Remote vendor-cloud defaults (most templates). */
const CLOUD = { kind: 'remote' as const, network: 'vendor_cloud' as const, downloadsAtRuntime: false, airgap: false, adminOnly: false };
/** Local npx packages: downloaded at first run, admin-only. */
const NPX = { kind: 'local' as const, transport: 'stdio' as const, url: null, urlRequired: false, downloadsAtRuntime: true, airgap: false, adminOnly: true };

export const MCP_SERVER_TEMPLATES: readonly McpServerTemplate[] = Object.freeze([
  // ── Remote: the vendors' own hosted MCP servers ────────────────────────────
  {
    ...CLOUD, id: 'github', name: 'GitHub', category: 'dev',
    description: 'Repos, issues, pull requests, Actions and code search via GitHub\'s hosted MCP server.',
    url: 'https://api.githubcopilot.com/mcp/', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'bearer', headerName: 'Authorization', tokenLabel: 'GitHub personal access token', tokenHelpUrl: 'https://github.com/settings/personal-access-tokens', note: 'OAuth is GitHub\'s default; a PAT in Authorization: Bearer is officially supported.', scopes: ['Fine-grained token: repository access for the repos you use, with Contents, Issues and Pull requests (read, or read and write)'] },
    tools: { read: ['Repositories, files and code search', 'Issues, pull requests and Actions runs'], write: ['Create issues, comments and pull requests', 'Push file changes'] },
    docsUrl: 'https://github.com/github/github-mcp-server', verifiedAt: VERIFIED,
  },
  {
    ...CLOUD, id: 'linear', name: 'Linear', category: 'productivity',
    description: 'Issues, projects, cycles and comments in Linear.',
    url: 'https://mcp.linear.app/mcp', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'bearer', headerName: 'Authorization', tokenLabel: 'Linear API key', tokenHelpUrl: 'https://linear.app/settings/account/security', note: 'Linear accepts an API key (read-only restricted keys work too) in Authorization: Bearer.', scopes: ['Personal API key — a read-only restricted key keeps Digby to reading'] },
    tools: { read: ['Issues, projects, cycles, teams and comments'], write: ['Create and update issues', 'Add comments'] },
    docsUrl: 'https://linear.app/docs/mcp', verifiedAt: VERIFIED,
  },
  {
    ...CLOUD, id: 'supabase', name: 'Supabase', category: 'data',
    description: 'Projects, tables, SQL, migrations, edge functions and logs.',
    url: 'https://mcp.supabase.com/mcp', urlRequired: false, transport: 'streamable_http',
    urlHint: 'Optional: append ?project_ref=<ref>&read_only=true to scope it to one project, read-only.',
    auth: { kind: 'bearer', headerName: 'Authorization', tokenLabel: 'Supabase personal access token', tokenHelpUrl: 'https://supabase.com/dashboard/account/tokens', scopes: ['Personal access token (it carries your account\'s access — add read_only=true to the URL to keep Digby to reading)'] },
    tools: { read: ['Tables, SQL (read-only mode), logs and docs'], write: ['Migrations, SQL, edge functions and project settings (unless read_only=true)'] },
    docsUrl: 'https://supabase.com/docs/guides/getting-started/mcp', verifiedAt: VERIFIED,
  },
  {
    ...CLOUD, id: 'stripe', name: 'Stripe', category: 'payments',
    description: 'Customers, payments, invoices, subscriptions and the Stripe docs — read-only with a read-only agent key.',
    url: 'https://mcp.stripe.com', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'bearer', headerName: 'Authorization', tokenLabel: 'Stripe agent API key (restricted, Read permissions only)', tokenHelpUrl: 'https://dashboard.stripe.com/apikeys', note: 'Stripe MCP accepts only restricted keys tagged as agent keys. Give the key Read permissions only and Digby can look, never charge or refund.', scopes: ['Restricted key tagged "Giving an AI agent access", with Read permissions on the resources you want (Customers, Charges, Invoices, Subscriptions)'] },
    tools: { read: ['Customers, payments, invoices, subscriptions, balances', 'Stripe documentation search'], write: ['Only what the key\'s permissions allow (none with a read-only key)'] },
    docsUrl: 'https://docs.stripe.com/mcp', verifiedAt: AGT7,
  },
  {
    ...CLOUD, id: 'cloudflare', name: 'Cloudflare API', category: 'dev',
    description: 'Cloudflare\'s unified API server (Workers, DNS, R2, KV, …).',
    url: 'https://mcp.cloudflare.com/mcp', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'bearer', headerName: 'Authorization', tokenLabel: 'Cloudflare API token', tokenHelpUrl: 'https://dash.cloudflare.com/profile/api-tokens', scopes: ['API token with the permissions you want Digby to have (read-only templates exist)'] },
    tools: { read: ['Zones, DNS, Workers, R2, KV and analytics'], write: ['Whatever the token permits (DNS records, Workers deploys, …)'] },
    docsUrl: 'https://developers.cloudflare.com/agents/model-context-protocol/mcp-servers-for-cloudflare/', verifiedAt: VERIFIED,
  },
  {
    ...CLOUD, id: 'cloudflare-docs', name: 'Cloudflare Docs', category: 'docs',
    description: 'Search the Cloudflare developer documentation. Public — no token needed.',
    url: 'https://docs.mcp.cloudflare.com/mcp', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'none', scopes: [] },
    tools: { read: ['Cloudflare documentation search'], write: [] },
    docsUrl: 'https://github.com/cloudflare/mcp-server-cloudflare', verifiedAt: VERIFIED,
  },
  {
    ...CLOUD, id: 'neon', name: 'Neon', category: 'data',
    description: 'Neon Postgres projects, branches, SQL and migrations.',
    url: 'https://mcp.neon.tech/mcp', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'bearer', headerName: 'Authorization', tokenLabel: 'Neon API key', tokenHelpUrl: 'https://console.neon.tech/app/settings/api-keys', scopes: ['Neon API key (account-wide)'] },
    tools: { read: ['Projects, branches, schemas and SQL queries'], write: ['Create branches, run migrations and SQL'] },
    docsUrl: 'https://neon.com/docs/ai/neon-mcp-server', verifiedAt: VERIFIED,
  },
  {
    ...CLOUD, id: 'zapier', name: 'Zapier', category: 'automation',
    description: 'Run the actions you enabled in Zapier MCP across 8,000+ apps.',
    url: 'https://mcp.zapier.com/api/v1/connect', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'bearer', headerName: 'Authorization', tokenLabel: 'Zapier MCP connection token', tokenHelpUrl: 'https://mcp.zapier.com', note: 'Generate a connection token in Zapier MCP and paste it here. Self-hosting? See the automation bridge (n8n, Node-RED) below.', scopes: ['Only the actions you enable in Zapier MCP'] },
    tools: { read: ['The read actions you enabled in Zapier'], write: ['The write actions you enabled in Zapier'] },
    docsUrl: 'https://docs.zapier.com/mcp/overview/how-connections-work', verifiedAt: VERIFIED,
  },
  {
    ...CLOUD, id: 'huggingface', name: 'Hugging Face', category: 'data',
    description: 'Search models, datasets, Spaces and papers on the Hub.',
    url: 'https://huggingface.co/mcp', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'optional_bearer', headerName: 'Authorization', tokenLabel: 'Hugging Face access token (optional)', tokenHelpUrl: 'https://huggingface.co/settings/tokens', note: 'Works anonymously with fewer tools; a token unlocks the rest.', scopes: ['Optional read token'] },
    tools: { read: ['Models, datasets, Spaces, papers and docs'], write: [] },
    docsUrl: 'https://huggingface.co/docs/hub/hf-mcp-server', verifiedAt: VERIFIED,
  },
  {
    ...CLOUD, id: 'deepwiki', name: 'DeepWiki', category: 'docs',
    description: 'Ask questions about any public GitHub repository\'s documentation. Public — no token needed.',
    url: 'https://mcp.deepwiki.com/mcp', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'none', scopes: [] },
    tools: { read: ['Public repository documentation and Q&A'], write: [] },
    docsUrl: 'https://docs.devin.ai/work-with-devin/deepwiki-mcp', verifiedAt: VERIFIED,
  },
  {
    ...CLOUD, id: 'context7', name: 'Context7', category: 'docs',
    description: 'Up-to-date library and framework documentation for coding.',
    url: 'https://mcp.context7.com/mcp', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'optional_bearer', headerName: 'Authorization', tokenLabel: 'Context7 API key (optional)', tokenHelpUrl: 'https://context7.com/dashboard', note: 'Works without a key at a lower rate limit.', scopes: [] },
    tools: { read: ['Library and framework documentation'], write: [] },
    docsUrl: 'https://github.com/upstash/context7', verifiedAt: VERIFIED,
  },
  {
    ...CLOUD, id: 'exa', name: 'Exa', category: 'search',
    description: 'Neural web search, code search and company research.',
    url: 'https://mcp.exa.ai/mcp', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'header', headerName: 'x-api-key', tokenLabel: 'Exa API key (optional)', tokenHelpUrl: 'https://dashboard.exa.ai/api-keys', note: 'Keyless use works at a free rate limit; the key goes in the x-api-key header.', scopes: [] },
    tools: { read: ['Web, code and company search'], write: [] },
    docsUrl: 'https://exa.ai/docs/reference/exa-mcp', verifiedAt: VERIFIED,
  },
  {
    ...CLOUD, id: 'paypal', name: 'PayPal', category: 'payments',
    description: 'Invoices, orders, disputes, subscriptions and transactions.',
    url: 'https://mcp.paypal.com/http', urlRequired: false, transport: 'streamable_http',
    urlHint: 'Sandbox: https://mcp.sandbox.paypal.com/http',
    auth: { kind: 'bearer', headerName: 'Authorization', tokenLabel: 'PayPal access token', tokenHelpUrl: 'https://developer.paypal.com/dashboard/applications', note: 'PayPal documents a Bearer credential built from your app\'s client id + secret; OAuth login is the other option.', scopes: ['The features enabled on your PayPal REST app'] },
    tools: { read: ['Transactions, invoices, orders, disputes, subscriptions'], write: ['Create and send invoices, manage orders and subscriptions'] },
    docsUrl: 'https://developer.paypal.com/tools/mcp-server/', verifiedAt: VERIFIED,
  },
  {
    ...CLOUD, id: 'atlassian', name: 'Atlassian (Jira & Confluence)', category: 'productivity',
    description: 'Jira issues and Confluence pages via the Rovo MCP server.',
    url: 'https://mcp.atlassian.com/v2/mcp', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'oauth', headerName: 'Authorization', tokenLabel: 'Basic <base64(email:api_token)> — only if your org admin enabled API-token access', tokenHelpUrl: 'https://id.atlassian.com/manage-profile/security/api-tokens', note: 'OAuth by default. An API token works ONLY when an org admin enabled it: put "Basic <base64(email:token)>" in a custom Authorization header.', scopes: ['Your Jira and Confluence permissions'] },
    tools: { read: ['Jira issues, Confluence pages and search'], write: ['Create and update issues and pages'] },
    docsUrl: 'https://support.atlassian.com/atlassian-rovo-mcp-server/docs/getting-started-with-the-atlassian-remote-mcp-server/', verifiedAt: VERIFIED,
  },
  {
    ...CLOUD, id: 'notion', name: 'Notion', category: 'productivity',
    description: 'Search, read and write Notion pages and databases (Notion\'s hosted server).',
    url: 'https://mcp.notion.com/mcp', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'oauth', note: 'Notion\'s hosted server requires OAuth sign-in (no token option) — coming next in Digby. An admin can add "Notion (integration token)" today.', scopes: ['The pages you pick on Notion\'s consent screen'] },
    tools: { read: ['Search, pages and databases'], write: ['Create and edit pages and database rows'] },
    docsUrl: 'https://developers.notion.com/docs/get-started-with-mcp', verifiedAt: VERIFIED,
  },
  {
    ...CLOUD, id: 'sentry', name: 'Sentry', category: 'dev',
    description: 'Issues, events, releases and performance data.',
    url: 'https://mcp.sentry.dev/mcp', urlRequired: false, transport: 'streamable_http',
    urlHint: 'Optional scoping: /mcp/<org-slug> or /mcp/<org-slug>/<project-slug>',
    auth: { kind: 'oauth', note: 'Sentry\'s hosted server uses OAuth only — coming next in Digby.', scopes: ['Your Sentry organisation access'] },
    tools: { read: ['Issues, events, releases and traces'], write: ['Resolve and assign issues'] },
    docsUrl: 'https://mcp.sentry.dev', verifiedAt: VERIFIED,
  },
  {
    ...CLOUD, id: 'asana', name: 'Asana', category: 'productivity',
    description: 'Tasks, projects and goals (Digby also has a built-in Asana connector above).',
    url: 'https://mcp.asana.com/v2/mcp', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'oauth', note: 'Asana\'s MCP server needs a pre-registered OAuth app — not supported yet. The built-in Asana connection above already gives Digby your tasks.', scopes: ['Your Asana workspace access'] },
    tools: { read: ['Tasks, projects and goals'], write: ['Create and update tasks'] },
    docsUrl: 'https://developers.asana.com/docs/using-asanas-mcp-server', verifiedAt: VERIFIED,
  },
  {
    ...CLOUD, id: 'square', name: 'Square', category: 'payments',
    description: 'Payments, orders, catalog and customers.',
    url: 'https://mcp.squareup.com/mcp', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'oauth', note: 'Square\'s remote server uses OAuth only — coming next in Digby.', scopes: ['The permissions you grant on Square\'s consent screen'] },
    tools: { read: ['Payments, orders, catalog and customers'], write: ['Orders, catalog and customer changes'] },
    docsUrl: 'https://developer.squareup.com/docs/mcp', verifiedAt: VERIFIED,
  },
  // AGT-7 additions (remote)
  {
    ...CLOUD, id: 'airtable', name: 'Airtable', category: 'data',
    description: 'Bases, tables and records in Airtable.',
    url: 'https://mcp.airtable.com/mcp', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'bearer', headerName: 'Authorization', tokenLabel: 'Airtable personal access token', tokenHelpUrl: 'https://airtable.com/create/tokens', note: 'Airtable documents a personal access token as the alternative to OAuth. For read-only, give it only data.records:read and schema.bases:read.', scopes: ['data.records:read', 'schema.bases:read', 'data.records:write (only to let Digby change records)'] },
    tools: { read: ['Bases, table schemas and records'], write: ['Create, update and delete records (needs data.records:write)'] },
    docsUrl: 'https://support.airtable.com/articles/9897799762-using-the-airtable-mcp-server', verifiedAt: AGT7,
  },
  {
    ...CLOUD, id: 'gitlab', name: 'GitLab', category: 'dev',
    description: 'Projects, issues, merge requests and pipelines — GitLab.com or your own GitLab Self-Managed.',
    url: null, urlRequired: true, transport: 'auto', network: 'your_server', airgap: true,
    urlHint: 'https://gitlab.example.com/api/v4/mcp (or https://gitlab.com/api/v4/mcp)',
    auth: { kind: 'bearer', headerName: 'Authorization', tokenLabel: 'GitLab fine-grained personal access token', tokenHelpUrl: 'https://docs.gitlab.com/user/model_context_protocol/mcp_server/', note: 'Use a FINE-GRAINED token with the MCP tool resource and the Execute permission — GitLab rejects legacy, project and group tokens. On Self-Managed an administrator must allow MCP access first.', scopes: ['Fine-grained token: MCP tool resource, Execute permission'] },
    tools: { read: ['Projects, issues, merge requests, pipelines and search'], write: ['Create issues and merge requests, comment'] },
    docsUrl: 'https://docs.gitlab.com/user/model_context_protocol/mcp_server/', verifiedAt: AGT7,
  },
  {
    ...CLOUD, id: 'hubspot', name: 'HubSpot', category: 'crm',
    description: 'CRM contacts, companies, deals and tickets.',
    url: 'https://mcp.hubspot.com/', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'oauth', note: 'HubSpot\'s remote MCP server signs in with the OAuth credentials of a user-level app — coming next in Digby.', scopes: ['Read scopes for the CRM objects you want (contacts, companies, deals, tickets)'] },
    tools: { read: ['Contacts, companies, deals, tickets and engagements'], write: [] },
    docsUrl: 'https://developers.hubspot.com/docs/apps/developer-platform/build-apps/integrate-with-the-remote-hubspot-mcp-server', verifiedAt: AGT7,
  },
  {
    ...CLOUD, id: 'box', name: 'Box', category: 'files',
    description: 'Search, read and organise files in Box.',
    url: 'https://mcp.box.com', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'oauth', note: 'Box\'s hosted MCP endpoint uses Box OAuth — coming next in Digby.', scopes: ['The Box content your account can see'] },
    tools: { read: ['Search, file content and metadata, Box AI questions'], write: ['Upload, move and organise files'] },
    docsUrl: 'https://developer.box.com/guides/box-mcp/setup', verifiedAt: AGT7,
  },
  {
    ...CLOUD, id: 'dropbox', name: 'Dropbox', category: 'files',
    description: 'Search and read files in Dropbox.',
    url: 'https://mcp.dropbox.com/mcp', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'oauth', note: 'Dropbox MCP uses Dropbox OAuth — coming next in Digby.', scopes: ['The Dropbox files your account can see'] },
    tools: { read: ['Search, file content and metadata'], write: ['File and folder changes Dropbox MCP offers'] },
    docsUrl: 'https://help.dropbox.com/integrations/connect-dropbox-mcp-server', verifiedAt: AGT7,
  },
  {
    ...CLOUD, id: 'zoom', name: 'Zoom', category: 'communication',
    description: 'Meetings, recordings and Zoom data.',
    url: 'https://mcp.zoom.us/mcp/zoom/streamable', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'oauth', note: 'Zoom\'s MCP server needs an OAuth 2.1 (PKCE) access token from a Zoom General app — coming next in Digby.', scopes: ['The scopes of the tools you need, on a Zoom General app'] },
    tools: { read: ['Meetings, recordings and transcripts'], write: ['Schedule and update meetings'] },
    docsUrl: 'https://developers.zoom.us/docs/mcp/', verifiedAt: AGT7,
  },
  {
    ...CLOUD, id: 'calendly', name: 'Calendly', category: 'productivity',
    description: 'Event types, scheduled events and invitees.',
    url: 'https://mcp.calendly.com', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'oauth', note: 'Calendly\'s MCP server accepts OAuth only (personal access tokens are refused) — coming next in Digby.', scopes: ['Your Calendly account on the consent screen'] },
    tools: { read: ['Event types, scheduled events and invitees'], write: ['Scheduling actions Calendly MCP offers'] },
    docsUrl: 'https://developer.calendly.com/docs/mcp/calendly-mcp-server', verifiedAt: AGT7,
  },
  {
    ...CLOUD, id: 'trello', name: 'Trello', category: 'productivity',
    description: 'Boards, lists and cards in the workspace you authorise.',
    url: 'https://mcp.trello.com/v1', urlRequired: false, transport: 'streamable_http',
    auth: { kind: 'oauth', note: 'Trello MCP uses OAuth 2.0 only (no API-token sign-in) — coming next in Digby.', scopes: ['The workspace you authorise on the consent screen'] },
    tools: { read: ['Boards, lists and cards'], write: ['Create and move cards'] },
    docsUrl: 'https://support.atlassian.com/trello/docs/connect-trello-to-ai-assistants-with-trello-mcp/', verifiedAt: AGT7,
  },

  // ── Local: official stdio packages, pinned exactly (admin only) ────────────
  {
    ...NPX, id: 'filesystem', name: 'Folder on the Digby host', category: 'files', network: 'local_only',
    description: 'Read the files in ONE folder on the machine Digby runs on. Read-only: the server starts with --read-only.',
    local: {
      command: 'npx', package: '@modelcontextprotocol/server-filesystem', version: '2.4.0',
      args: ['-y', '@modelcontextprotocol/server-filesystem@2.4.0', '--read-only', '{folder}'],
      placeholders: [{ key: 'folder', label: 'Folder (absolute path on the Digby host)', hint: '/srv/shared/documents' }],
    },
    auth: { kind: 'none', note: 'Self-hosted in Docker: the folder must be mounted into the backend container.', scopes: [] },
    tools: { read: ['List, search and read files in that folder'], write: [] },
    docsUrl: 'https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem', verifiedAt: AGT7,
  },
  {
    ...NPX, id: 'postgres-readonly', name: 'PostgreSQL (read-only role)', category: 'data', network: 'your_server',
    description: 'Query a PostgreSQL database through Google\'s MCP Toolbox for Databases, as a read-only role.',
    local: {
      command: 'npx', package: '@toolbox-sdk/server', version: '1.17.0',
      args: ['-y', '@toolbox-sdk/server@1.17.0', '--prebuilt=postgres', '--stdio'],
      env: [
        { name: 'POSTGRES_HOST', label: 'Host', required: true },
        { name: 'POSTGRES_PORT', label: 'Port', default: '5432' },
        { name: 'POSTGRES_DATABASE', label: 'Database', required: true },
        { name: 'POSTGRES_USER', label: 'User (a read-only role)', required: true },
      ],
    },
    auth: { kind: 'env', envName: 'POSTGRES_PASSWORD', tokenLabel: 'Password of the read-only role', note: 'Read-only is enforced by the DATABASE: connect as a role that can only SELECT. The toolbox\'s execute_sql runs whatever SQL that role is allowed. Linux x64 hosts only.', scopes: ['A role with CONNECT on the database and SELECT on the tables (GRANT SELECT ON ALL TABLES IN SCHEMA public TO digby_ro)'] },
    tools: { read: ['List tables and schemas', 'Run SELECT queries', 'Inspect active queries, locks and stats'], write: ['Only what the role allows — none for a SELECT-only role'] },
    docsUrl: 'https://mcp-toolbox.dev/documentation/configuration/prebuilt-configs/', verifiedAt: AGT7,
  },
  {
    ...NPX, id: 'mysql-readonly', name: 'MySQL (read-only user)', category: 'data', network: 'your_server',
    description: 'Query a MySQL database through Google\'s MCP Toolbox for Databases, as a read-only user.',
    local: {
      command: 'npx', package: '@toolbox-sdk/server', version: '1.17.0',
      args: ['-y', '@toolbox-sdk/server@1.17.0', '--prebuilt=mysql', '--stdio'],
      env: [
        { name: 'MYSQL_HOST', label: 'Host', required: true },
        { name: 'MYSQL_PORT', label: 'Port', default: '3306' },
        { name: 'MYSQL_DATABASE', label: 'Database', required: true },
        { name: 'MYSQL_USER', label: 'User (read-only)', required: true },
      ],
    },
    auth: { kind: 'env', envName: 'MYSQL_PASSWORD', tokenLabel: 'Password of the read-only user', note: 'Read-only is enforced by the DATABASE: connect as a user with SELECT only. Linux x64 hosts only.', scopes: ['A user granted SELECT only (GRANT SELECT ON db.* TO \'digby_ro\'@\'%\')'] },
    tools: { read: ['List tables and table stats', 'Run SELECT queries', 'Query plans and active queries'], write: ['Only what the user allows — none for a SELECT-only user'] },
    docsUrl: 'https://mcp-toolbox.dev/documentation/configuration/prebuilt-configs/', verifiedAt: AGT7,
  },
  {
    ...NPX, id: 'mongodb-readonly', name: 'MongoDB (read-only)', category: 'data', network: 'your_server',
    description: 'Query MongoDB with MongoDB\'s official MCP server in read-only mode, telemetry off.',
    local: {
      command: 'npx', package: 'mongodb-mcp-server', version: '3.3.0',
      args: ['-y', 'mongodb-mcp-server@3.3.0', '--readOnly'],
      env: [{ name: 'MDB_MCP_TELEMETRY', label: 'Telemetry', default: 'disabled', fixed: true }],
    },
    auth: { kind: 'env', envName: 'MDB_MCP_CONNECTION_STRING', tokenLabel: 'MongoDB connection string', note: 'Started with --readOnly: create, update and delete tools are not registered.', scopes: ['A database user with the read role'] },
    tools: { read: ['Databases, collections, schemas', 'find, aggregate and count'], write: [] },
    docsUrl: 'https://github.com/mongodb-js/mongodb-mcp-server', verifiedAt: AGT7,
  },
  {
    ...NPX, id: 'notion-local', name: 'Notion (integration token)', category: 'productivity', network: 'vendor_cloud',
    description: 'Notion\'s official local MCP server with an internal integration token — works today, no OAuth needed.',
    local: { command: 'npx', package: '@notionhq/notion-mcp-server', version: '2.6.1', args: ['-y', '@notionhq/notion-mcp-server@2.6.1'] },
    auth: { kind: 'env', envName: 'NOTION_TOKEN', tokenLabel: 'Notion internal integration secret (ntn_…)', tokenHelpUrl: 'https://www.notion.so/profile/integrations', note: 'Share each page or database with the integration in Notion first. Notion now recommends its hosted server, which needs OAuth.', scopes: ['Integration capabilities: Read content (add Update and Insert content to let Digby write)'] },
    tools: { read: ['Search, pages, blocks and databases'], write: ['Create and update pages and database rows (if the integration may)'] },
    docsUrl: 'https://github.com/makenotion/notion-mcp-server', verifiedAt: AGT7,
  },
  {
    ...NPX, id: 'todoist', name: 'Todoist', category: 'productivity', network: 'vendor_cloud',
    description: 'Tasks, projects and sections with Todoist\'s official MCP server and your API token.',
    local: { command: 'npx', package: '@todoist/mcp', version: '17.0.0', args: ['-y', '-p', '@todoist/mcp@17.0.0', 'todoist-mcp'] },
    auth: { kind: 'env', envName: 'TODOIST_API_KEY', tokenLabel: 'Todoist API token', tokenHelpUrl: 'https://app.todoist.com/app/settings/integrations/developer', note: 'Todoist\'s hosted server (ai.todoist.net/mcp) needs OAuth; the official package with an API token works today.', scopes: ['Your Todoist API token (full account access)'] },
    tools: { read: ['Tasks, projects, sections and comments'], write: ['Add, update and complete tasks'] },
    docsUrl: 'https://github.com/todoist/todoist-mcp', verifiedAt: AGT7,
  },
  {
    ...NPX, id: 'monday', name: 'monday.com (read-only)', category: 'productivity', network: 'vendor_cloud',
    description: 'Boards, items and updates with monday.com\'s official MCP server in read-only mode.',
    local: { command: 'npx', package: '@mondaydotcomorg/monday-api-mcp', version: '3.3.1', args: ['-y', '@mondaydotcomorg/monday-api-mcp@3.3.1', '--read-only'] },
    auth: { kind: 'env', envName: 'monday_token', tokenLabel: 'monday.com API token', tokenHelpUrl: 'https://developer.monday.com/api-reference/docs/authentication', note: 'Started with --read-only.', scopes: ['Your monday.com API token'] },
    tools: { read: ['Boards, items, columns and updates'], write: [] },
    docsUrl: 'https://developer.monday.com/apps/docs/mondaycom-mcp-integration', verifiedAt: AGT7,
  },
  {
    ...NPX, id: 'shopify-dev', name: 'Shopify Dev (docs and API schema)', category: 'commerce', network: 'vendor_cloud',
    description: 'Shopify\'s official Dev MCP: developer docs and the Admin GraphQL schema for building on Shopify. It does not read your store\'s orders or products.',
    local: { command: 'npx', package: '@shopify/dev-mcp', version: '1.19.0', args: ['-y', '@shopify/dev-mcp@1.19.0'] },
    auth: { kind: 'none', scopes: [] },
    tools: { read: ['shopify.dev documentation search', 'Admin GraphQL schema introspection'], write: [] },
    docsUrl: 'https://shopify.dev/docs/api/ai-toolkit', verifiedAt: AGT7,
  },
  {
    ...NPX, id: 'brave-search', name: 'Brave Search', category: 'search', network: 'vendor_cloud',
    description: 'Web, news, image and local search with Brave\'s official MCP server.',
    local: { command: 'npx', package: '@brave/brave-search-mcp-server', version: '2.2.0', args: ['-y', '@brave/brave-search-mcp-server@2.2.0', '--transport', 'stdio'] },
    auth: { kind: 'env', envName: 'BRAVE_API_KEY', tokenLabel: 'Brave Search API key', tokenHelpUrl: 'https://api-dashboard.search.brave.com/', scopes: ['A Brave Search API subscription key'] },
    tools: { read: ['Web, news, image, video and local search'], write: [] },
    docsUrl: 'https://github.com/brave/brave-search-mcp-server', verifiedAt: AGT7,
  },

  // ── Bridge: the automation tool you already self-host ──────────────────────
  {
    id: 'bridge-n8n', name: 'n8n (self-hosted)', category: 'automation', kind: 'bridge', bridge: { provider: 'n8n' },
    description: 'Your own n8n: each workflow you expose through an MCP Server Trigger becomes a Digby tool.',
    url: null, urlRequired: true, transport: 'auto', urlHint: 'https://n8n.example.com',
    auth: { kind: 'bearer', headerName: 'Authorization', tokenLabel: 'Bearer token set on the MCP Server Trigger', tokenHelpUrl: 'https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-langchain.mcptrigger/', note: 'A workflow is read-only only when its tool description says [read-only]; everything else counts as a change.', scopes: ['Only the workflows attached to the trigger'] },
    tools: { read: ['Workflows you tag [read-only]'], write: ['Every other workflow you expose'] },
    network: 'your_server', downloadsAtRuntime: false, airgap: true, adminOnly: false,
    docsUrl: 'https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-langchain.mcptrigger/', verifiedAt: AGT7,
  },
  {
    id: 'bridge-node-red', name: 'Node-RED (self-hosted)', category: 'automation', kind: 'bridge', bridge: { provider: 'node_red' },
    description: 'Your own Node-RED: each HTTP In flow under /digby/ becomes a Digby tool.',
    url: null, urlRequired: true, transport: 'auto', urlHint: 'https://nodered.example.com:1880',
    auth: { kind: 'bearer', headerName: 'Authorization', tokenLabel: 'Node-RED admin API token', tokenHelpUrl: 'https://nodered.org/docs/user-guide/runtime/securing-node-red', note: 'A flow is read-only only when its HTTP In node description says [read-only].', scopes: ['Read access to the admin API (GET /flows, GET /settings)'] },
    tools: { read: ['Flows you tag [read-only]'], write: ['Every other flow under the prefix'] },
    network: 'your_server', downloadsAtRuntime: false, airgap: true, adminOnly: false,
    docsUrl: 'https://nodered.org/docs/api/admin/methods/get/flows/', verifiedAt: AGT7,
  },
  {
    id: 'bridge-activepieces', name: 'Activepieces (self-hosted)', category: 'automation', kind: 'bridge', bridge: { provider: 'activepieces' },
    description: 'Your own Activepieces: flows that start with the MCP Tool trigger. Needs MCP OAuth sign-in, coming next.',
    url: null, urlRequired: true, transport: 'auto', urlHint: 'https://activepieces.example.com/mcp',
    auth: { kind: 'oauth', note: 'Activepieces MCP signs clients in with OAuth only — this bridge turns on with Digby\'s MCP OAuth support.', scopes: ['The project you pick on the sign-in page'] },
    tools: { read: ['MCP Tool flows marked read-only'], write: ['Every other MCP Tool flow'] },
    network: 'your_server', downloadsAtRuntime: false, airgap: true, adminOnly: false,
    docsUrl: 'https://www.activepieces.com/docs/mcp/overview', verifiedAt: AGT7,
  },

  // ── Your own ───────────────────────────────────────────────────────────────
  {
    id: 'custom', name: 'Other MCP server', category: 'custom', kind: 'remote',
    description: 'Any remote MCP server that speaks Streamable HTTP or SSE.',
    url: null, urlRequired: true, transport: 'auto',
    urlHint: 'https://… the server\'s MCP endpoint (usually ends in /mcp, or /sse for older servers)',
    auth: { kind: 'optional_bearer', headerName: 'Authorization', tokenLabel: 'Token (if the server needs one)', scopes: [] },
    tools: { read: ['Whatever the server offers'], write: ['Whatever the server offers'] },
    network: 'your_server', downloadsAtRuntime: false, airgap: true, adminOnly: false,
    docsUrl: 'https://modelcontextprotocol.io/docs/learn/architecture', verifiedAt: VERIFIED,
  },
]);

export function templateById(id: string | null | undefined): McpServerTemplate | null {
  if (!id) return null;
  return MCP_SERVER_TEMPLATES.find((t) => t.id === id) ?? null;
}

/** The templates this instance offers: air-gap mode drops every one that needs egress. */
export function templatesForInstance(opts: { airgap: boolean }): McpServerTemplate[] {
  return MCP_SERVER_TEMPLATES.filter((t) => !opts.airgap || t.airgap);
}

/** A placeholder in a local template's args: `{key}`. */
export const LOCAL_PLACEHOLDER_RE = /^\{([a-z][a-z0-9_]*)\}$/;

/**
 * The args a local template runs with, the placeholders filled. Throws a
 * user-facing Error on a missing or unsafe value (multi-line, an option-looking
 * leading "-", over-long) — the template's pinned command line never changes.
 */
export function materializeLocalArgs(t: McpServerTemplate, values: Record<string, string>): string[] {
  if (!t.local) throw new Error(`${t.name} is not a local server template.`);
  return t.local.args.map((a) => {
    const m = a.match(LOCAL_PLACEHOLDER_RE);
    if (!m) return a;
    const label = t.local!.placeholders?.find((p) => p.key === m[1])?.label ?? m[1];
    const v = String(values[m[1]] ?? '').trim();
    if (!v) throw new Error(`Fill in "${label}".`);
    if (/[\r\n\0]/.test(v)) throw new Error(`"${label}" must be a single line.`);
    if (v.startsWith('-')) throw new Error(`"${label}" must not start with "-".`);
    if (v.length > 512) throw new Error(`"${label}" is too long.`);
    return v;
  });
}
