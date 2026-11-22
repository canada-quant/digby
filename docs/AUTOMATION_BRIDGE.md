# Automation bridge: your own n8n or Node-RED as Digby tools

Digby has a handful of built-in connectors and a catalogue of one-click MCP
servers ([CONNECTORS.md](CONNECTORS.md)). For everything else, a hosted service
like Zapier is one route. The sovereign route is the automation tool you
already run on your own network. The automation bridge connects Digby to it:

- Digby lists the flows you expose and offers each one to the model as a tool,
  with the name and description you gave it in the automation tool.
- Before a call, Digby checks the arguments against the flow's input schema. A
  call that does not match goes back to the model with the reason, and nothing
  reaches your automation tool.
- Every call goes through the same gates as any MCP tool: your approval rules,
  the session's permission mode and the rule for unattended runs.

Digby does not ship or run a container for any of these tools. It talks to the
one you already run.

| Tool | How Digby talks to it | Status |
| --- | --- | --- |
| **n8n** | n8n's own MCP server: an **MCP Server Trigger** workflow (one tool per attached workflow), or the **instance-level MCP server** | Supported |
| **Node-RED** | The Node-RED admin API (`GET /flows`) to list the flows, then each flow's **HTTP In** endpoint to run it | Supported |
| **Activepieces** | Activepieces' MCP server (flows that start with the MCP Tool trigger) | Planned. Activepieces signs MCP clients in with OAuth only, and Digby does not support MCP OAuth yet |

## Set it up

You set up a bridge in **Account → Integrations**. Search the catalogue for
"n8n" or "Node-RED", or press **Add automation bridge** under MCP servers.
Enter the tool's address and a token. Digby tests the connection at once and
lists the flows it found.

The token is encrypted at rest (AES-256-GCM, with a key derived from
`JWT_SECRET`). It is never shown again and never returned by the API. The card
shows only its last four characters.

### n8n

**Recommended: an MCP Server Trigger.** Each workflow you attach becomes one
Digby tool.

1. In n8n, create a workflow that starts with the **MCP Server Trigger** node.
2. Under **Authentication**, choose **Bearer Auth** and create a credential
   with a long random token.
3. Attach one **Call n8n Workflow Tool** node for each workflow you want Digby
   to run. Its name and description are what Digby's model sees. Define the
   workflow's inputs there: they become the tool's arguments and are
   validated.
4. Publish the workflow. Copy the path of the trigger's **Production URL**
   (the part after `/mcp/`).
5. In Digby, choose **n8n**. Enter the base URL (`https://n8n.example.com`), the
   MCP path and the bearer token.

**Alternative: the instance-level MCP server.** Leave the MCP path empty and
Digby connects to `<base>/mcp-server/http`. In n8n, turn it on under
**Settings → Instance-level MCP**, enable **Available in MCP** on each workflow,
and generate the API key there. This exposes n8n's generic tools, such as
searching and running workflows, rather than one tool per workflow.

You can also paste the full MCP URL as the base URL. Digby uses it unchanged.

If your n8n runs several webhook replicas, route every `/mcp*` request to one
replica and turn off proxy buffering for it. n8n documents both.

### Node-RED

1. Secure the editor with `adminAuth` in `settings.js` (Node-RED's own
   "Securing Node-RED" guide). Get a token for the admin API: either
   `POST /auth/token`, or a static token returned by `adminAuth.tokens`.
2. For each flow Digby should run, start it with an **HTTP In** node whose URL
   begins with `/digby/` (for example `/digby/add-lead`). Give the node a name:
   that is the tool's name. Write what the flow does in the node's
   **Description**. That text is the tool's description.
3. To declare the flow's arguments, put a JSON schema in a fenced ` ```json `
   block in the same description:

   ````
   Adds a lead to the CRM.

   ```json
   {"type": "object", "properties": {"email": {"type": "string"}, "name": {"type": "string"}},
    "required": ["email"], "additionalProperties": false}
   ```
   ````

   Without a schema, the flow accepts any JSON object.
4. End the flow with an **HTTP Response** node. Its body is what Digby gets
   back.
5. In Digby, choose **Node-RED**. Enter the admin URL
   (`http://192.168.1.10:1880`), the token and, if you want, a path prefix
   other than `/digby/`.

POST, PUT and PATCH flows receive the arguments as a JSON body. GET flows
receive them as query parameters. Flows with route parameters (`/digby/:id`),
disabled nodes and nodes in disabled tabs are not exposed.

The HTTP In endpoints are served under Node-RED's `httpNodeRoot`, not behind
`adminAuth`. Digby sends the same bearer token with each call. If the
endpoints should not be open on your network, have `httpNodeMiddleware` check
that token.

## Read-only flows

A plain MCP tool counts as read-only when its server says so, or when its name
starts with a read verb such as `get_` or `list_`. **A bridged flow never
counts as read-only by name.** It runs whatever automation you built, so it is
read-only only when it says so:

- **n8n:** put `[read-only]` in the tool's description, or send the MCP
  `readOnlyHint` annotation.
- **Node-RED:** put `[read-only]` in the HTTP In node's description.

Every other flow counts as a change. Its calls are categorized
**Your MCP servers** (`mcp_write`) in Account → Approvals: the session's
permission mode applies (Auto runs it, Ask asks you, Plan blocks it) and your
approval rules can make it ask or hand off. A flow whose name says pay, delete
or share falls under Payments, Deleting data or Access instead, as for any MCP
tool. Scheduled and other unattended runs see only the read-only flows, unless
you switch on **Allow changes on scheduled runs** for that bridge.

## Network rules

The bridge uses the same URL guard as every user-added MCP server:

- `https` only, unless `USER_MCP_ALLOW_HTTP=1`.
- **Private addresses are refused** unless the operator sets
  `USER_MCP_ALLOW_PRIVATE_HOSTS=1`. A bridge to a tool on your LAN needs it.
  Set both in `.env` and recreate the stack.
- **Cloud metadata addresses are always refused**, even with private hosts
  allowed: `169.254.0.0/16` (`169.254.169.254`, `169.254.170.2`),
  `fd00:ec2::254`, `100.100.100.200`, `metadata.google.internal` and similar
  names. The guard checks the address a name resolves to when it connects, so
  DNS rebinding cannot get around it.
- Redirects are never followed. Use the final URL.

The bridge needs no internet egress, so it keeps working in air-gap mode
(`DIGBY_AIRGAP=1`).

## Health

Digby tests a bridge when you save it, then every 30 minutes. A bridge that
keeps failing stops offering its flows, and comes back by itself when it
answers again. The card shows the last error. The flow list re-syncs on every
successful check, so flows you add or remove in n8n or Node-RED appear or
disappear in Digby on their own.

## For developers

| Piece | Where |
| --- | --- |
| Providers, endpoint resolution, read-only by declaration, the Node-RED adapter | `backend/src/modules/crossmodel/user-mcp/automation-bridge.ts` |
| Argument validation (a small JSON Schema subset) | `backend/src/modules/crossmodel/user-mcp/json-schema-lite.ts` |
| Guarded HTTP for REST adapters (URL guard, DNS re-check, no redirects) | `guardedHttpRequest` in `user-mcp/mcp-client.ts` |
| Storage, the probe, the run executor | `user-mcp/user-mcp.service.ts`, `user-mcp/user-mcp.store.ts` |
| Setup dialog | `frontend/app/crossmodel/account/AutomationBridgeDialog.tsx` |

A bridge is a user-MCP server with a `bridge` field. The API is the MCP-server
API: `POST /api/crossmodel/mcp-servers` with
`{ name, bridge: { provider, baseUrl, path?, prefix? }, authValue }`. Its flows
are exposed as `mcp_<server>_<flow>`.

**Adding another tool.** Add an entry to `AUTOMATION_PROVIDERS`:

- If the tool serves MCP, give it the `mcp` strategy and teach
  `resolveBridgeEndpoint` its URL shape. Nothing else changes.
- If it has a REST API, give it the `rest` strategy and write a
  `connectXxx(target)` that returns an `McpConnection`: `listTools()` turns its
  flows into tool definitions and `callTool()` runs one. The probe, the health
  sweep and the run executor then work unchanged.

Then add a `bridge-<tool>` template in `user-mcp-templates.ts`.

Tests: `user-mcp/automation-bridge.agt7.test.ts` (endpoints, read-only, flows →
tools, a fake Node-RED over HTTP, the URL guard),
`user-mcp/user-mcp.bridge.agt7.test.ts` (n8n over mocked MCP, argument
validation, the SUP-1 category, credentials never returned) and
`user-mcp/json-schema-lite.agt7.test.ts`.
