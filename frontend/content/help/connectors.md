# Connectors: what Digby can connect to

**Account → Integrations** opens with the connector catalogue. It is one
searchable list of everything Digby can connect to:

- **Built-in connectors.** Google Workspace, Microsoft 365, Slack, GitHub, X,
  Asana, Xero, Plaid, Discord, Telegram and your paired computer. They sign in
  with OAuth, a token or pairing, and are set up further down the same page.
- **One-click MCP servers.** Vendor MCP servers that are pre-filled and
  vetted, from Linear to PostgreSQL.
- **The automation bridge.** Your own n8n or Node-RED, with each flow as a tool
  ([AUTOMATION_BRIDGE.md](AUTOMATION_BRIDGE.md)).
- **Apps with no connector yet.** For these, Digby can use your computer or the
  browser instead (see below).

## Finding a connector

Type in the search box. It matches names, other names people use (search
"outlook" and you find Microsoft 365) and categories. The category chips
narrow the list, and the status filter shows only one status. Each card has
one of these statuses:

| Status | Meaning |
| --- | --- |
| **Connected** | You already have it. For an MCP server, only when it is actually usable — enabled, healthy enough to offer tools and at least one tool discovered; the card shows the discovered tool count. |
| **Available** | One click or a token away — including an added MCP server that is not usable yet (paused, untested, unhealthy or missing its sign-in token): the card says why and shows the server's own error text. |
| **Needs admin** | An admin must act first. Either the provider is not set up on this instance (its OAuth app is missing in `.env`), or it is a local server, which only admins can add. |
| **Coming** | The vendor only documents OAuth sign-in for its MCP server, and Digby does not support MCP OAuth yet. |
| **No connector** | Nothing in the catalogue covers this app yet. The card offers **Use computer control** and **Request a connector**. |

### Request a connector

If a search finds nothing, or the app you want is "Coming" or has no
connector, press **Request a connector**.

Digby keeps a **local, aggregated** count of requests and of searches that
found nothing. For each app name it stores only:

- the app name you typed, lower-cased (for example `procore`);
- the number of searches and the number of requests;
- the first and last day it was asked for.

It stores no user, no chat and no timestamp finer than a day. Text that does
not look like an app name is dropped: an email address, a URL, a long run of
digits, or a sentence. The same person asking for the same app counts once a
day. **Nothing leaves the instance.** An admin sees the ranked **Most
requested** list at the bottom of the catalogue (`GET
/api/crossmodel/connectors/demand`, admins only). Use it to decide which
connector or bridge flow to add next.

## One-click MCP servers

Every template was checked against the vendor's own documentation on the date
shown on its card. Each one declares:

- how it signs in and the scopes it needs;
- what it can read and what it can change;
- whether it needs internet egress, and whether it works in air-gap mode.

Remote servers are preferred whenever the vendor runs one. Local servers use
the vendor's official package, pinned to an exact version.

| Connector | Kind | Sign-in | Network | Air-gap |
| --- | --- | --- | --- | --- |
| GitHub | Remote | Personal access token | Vendor cloud | No |
| Linear | Remote | API key (read-only keys work) | Vendor cloud | No |
| Atlassian (Jira and Confluence) | Remote | OAuth (an API token only where the org admin allows it) | Vendor cloud | No |
| Notion | Remote | OAuth (coming) | Vendor cloud | No |
| Notion (integration token) | Local `@notionhq/notion-mcp-server@2.6.1` | Integration secret | Vendor cloud | No |
| Todoist | Local `@todoist/mcp@17.0.0` | API token | Vendor cloud | No |
| Trello | Remote | OAuth (coming) | Vendor cloud | No |
| monday.com (read-only) | Local `@mondaydotcomorg/monday-api-mcp@3.3.1 --read-only` | API token | Vendor cloud | No |
| Asana | Remote | OAuth (coming; the built-in Asana connector works today) | Vendor cloud | No |
| HubSpot | Remote | OAuth (coming) | Vendor cloud | No |
| Stripe | Remote | Agent API key (read-only with Read permissions only) | Vendor cloud | No |
| PayPal, Square | Remote | Token / OAuth (coming) | Vendor cloud | No |
| Airtable | Remote | Personal access token (`data.records:read` and `schema.bases:read` for read-only) | Vendor cloud | No |
| Dropbox, Box | Remote | OAuth (coming) | Vendor cloud | No |
| Folder on the Digby host | Local `@modelcontextprotocol/server-filesystem@2.4.0 --read-only <folder>` | None | Digby host | No (downloads at runtime) |
| Zoom | Remote | OAuth (coming) | Vendor cloud | No |
| Calendly | Remote | OAuth (coming) | Vendor cloud | No |
| Shopify Dev (docs and API schema) | Local `@shopify/dev-mcp@1.19.0` | None | Vendor cloud | No |
| PostgreSQL (read-only role) | Local `@toolbox-sdk/server@1.17.0 --prebuilt=postgres` | Password of a SELECT-only role | Your server | No (downloads at runtime) |
| MySQL (read-only user) | Local `@toolbox-sdk/server@1.17.0 --prebuilt=mysql` | Password of a SELECT-only user | Your server | No (downloads at runtime) |
| MongoDB (read-only) | Local `mongodb-mcp-server@3.3.0 --readOnly` (telemetry off) | Connection string | Your server | No (downloads at runtime) |
| GitLab | Remote, your URL (GitLab.com or Self-Managed) | Fine-grained token | Your server | Yes |
| Supabase, Neon, Cloudflare, Sentry | Remote | Token / OAuth (Sentry) | Vendor cloud | No |
| Hugging Face, DeepWiki, Context7, Cloudflare Docs, Exa, Brave Search | Remote / local (Brave) | None, optional, or an API key | Vendor cloud | No |
| Zapier | Remote | Connection token | Vendor cloud | No |
| n8n, Node-RED (automation bridge) | Bridge | Bearer token | Your server | Yes |
| Other MCP server | Remote, your URL | Optional token | Your server | Yes |

The database connectors rely on the database to stay read-only. MCP Toolbox's
`execute_sql` runs whatever SQL the role you give it is allowed to run, so
connect as a role that can only `SELECT`. Toolbox ships binaries for Linux x64
hosts only.

### Local servers

A local server runs a program on the machine Digby runs on. So:

- **Only an instance admin can add one, or change its command line.**
  Everyone else sees local templates as "Needs admin".
- **The command line is fixed by the template.** It is `npx` with the exact
  package version shown above. You only fill in the template's fields (for
  example the folder) and its settings. A field value cannot start with `-`,
  so it cannot add flags.
- **The program does not see Digby's secrets.** It gets a short list of
  process basics (`PATH`, `HOME`, locale, proxy and CA settings) plus its own
  settings and its own secret. Before this change a local server inherited
  the backend's whole environment, including `JWT_SECRET`, the database URL
  and every vendor key. Loader variables such as `LD_PRELOAD` and
  `NODE_OPTIONS` are refused.
- Its secret (a password, token or connection string) is stored encrypted and
  handed to the program as an environment variable. The API never returns it.
- **`npx` downloads the package from the npm registry the first time the
  server starts.** That needs egress. These templates are marked "downloads at
  runtime" and are off in air-gap mode.
- In Docker, a folder must be mounted into the backend container before the
  folder connector can read it.

### Proposed (not added)

These were left out because the vendor's endpoint or package could not be
confirmed, or because the only option was deprecated or not official:

- **Shopify store admin (orders, products).** Shopify's official MCP servers
  are for developers (Dev MCP). The Storefront MCP catalogue and cart tools
  were removed.
- **Salesforce, Figma, Canva, QuickBooks, Zendesk, ClickUp, Miro, Mailchimp,
  Intercom, Webflow and Pipedrive.** Not yet verified against vendor
  documentation. They appear in the catalogue as "No connector".
- **Vercel.** The remote server (`mcp.vercel.com`) is OAuth-only. It was
  verified but held back.
- **Activepieces bridge.** Designed. It turns on with MCP OAuth (see
  [AUTOMATION_BRIDGE.md](AUTOMATION_BRIDGE.md)).
- **Not used on purpose:**
  - `@modelcontextprotocol/server-postgres`: archived and deprecated, with a
    known read-only bypass.
  - `@stripe/mcp`: the local proxy is deprecated, so the remote server is
    used instead.
  - `@hubspot/mcp-server`: for HubSpot app developers, not CRM data.
  - Todoist's hosted server: OAuth only, so the official package with an API
    token is used instead.

## Air-gap mode

Set `DIGBY_AIRGAP=1` when the instance has no internet. The air-gapped
bundle's installer sets it for you. Then:

- the catalogue hides every connector that calls a vendor's cloud or downloads
  a package at runtime, and says how many it hid;
- saving one is refused with the reason, including a custom local server
  started with `npx`, `uvx`, `pnpm dlx` and the like. Install the server on
  the host and run its program directly instead;
- the automation bridge, GitLab Self-Managed, any MCP server on your own
  network and your paired computer keep working.

## Apps without a connector: computer control

When you ask Digby to do something in an app none of its tools covers, it does
not just give up. It can offer to do it on your paired computer (Mac or
Windows, through the Digby desktop app) or in the browser instead. You choose
how in **Account → Integrations → Apps without a connector**:

| Setting | What Digby does |
| --- | --- |
| **Off** | Says there is no connector, and points you to the catalogue and **Request a connector**. If you then ask it outright to use your computer, it does. |
| **Ask** (default) | Offers to do it on your computer or in the browser, and waits for your yes. |
| **Allow** | Does it on your computer or in the browser straight away, and says so in its answer. |

Rules that always apply, whatever the setting:

- **A connected app always uses its connector.** The fallback is only for apps
  with no connector, and no MCP tool, on the run.
- **Your computer must allow control.** It needs the Digby desktop app paired
  and online, and (on a Mac) Accessibility and Screen Recording granted. If
  they are missing, Digby does not try your computer. It uses the browser if
  that can act, or tells you what to turn on. The computer agent's own safety
  rules still apply. For example, a scheduled run that finds you using the
  computer can only look.
- **Your approval rules still apply.** Approval cards cannot see clicks, so
  before Digby sends, posts, pays or buys, deletes, shares or changes access
  in an app through computer control, it asks you to confirm in chat. It
  names the categories you set to Ask or Hand off. Payments, deleting data,
  public sharing and access changes always ask.
- **Scheduled and automatic runs never act this way.** They put the proposed
  action in their report instead.

The catalogue shows a **Use computer control** hint on apps with no connector,
and on a search that finds nothing.

## For developers

| Piece | Where |
| --- | --- |
| Catalogue (built-ins, templates, bridges, no-connector apps, status) | `backend/src/modules/crossmodel/connectors/connector-catalog.ts` |
| Demand log | `connectors/connector-demand.ts` (context-store namespace `connector-demand`) |
| Fallback setting | `connectors/connector-prefs.ts` (context-store namespace `connector-prefs`) |
| Routing note and decision | `connectors/connector-fallback.ts`, wired in `chat-agent/chat-context.ts` next to the integration status block |
| Air-gap flag | `connectors/airgap.ts` |
| Templates | `user-mcp/user-mcp-templates.ts` |
| UI | `frontend/app/crossmodel/account/ConnectorCatalogSection.tsx`, i18n namespace `connectors` |

API, all scoped to the signed-in user and refused for child accounts:

- `GET /api/crossmodel/connectors/catalog`
- `POST /api/crossmodel/connectors/demand` with `{ kind: 'search_miss' | 'request', app }`
- `GET /api/crossmodel/connectors/demand` (admins only)
- `GET` and `PUT /api/crossmodel/connectors/preferences` with `{ fallback: 'off' | 'ask' | 'allow' }`

`GET /api/crossmodel/mcp-servers/templates` serves the templates for this
instance, filtered in air-gap mode, plus the automation-bridge providers.

Tests: `connectors/*.agt7.test.ts` and `user-mcp/user-mcp-templates.test.ts`.
The template test checks that every template declares sign-in, scopes, tools,
egress and air-gap fitness, that local templates pin exact versions, and that
air-gap mode hides exactly the templates that need egress.
