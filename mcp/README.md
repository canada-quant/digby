# Digby MCP Services (`mcp/`)

All Model Context Protocol (MCP) services in Digby live under `mcp/`:

| Directory | Image / Compose Service | Purpose |
|---|---|---|
| [`mcp/connectors/`](connectors/README.md) | `digby-mcp-connectors` (`--profile mcp`) | Single-process host that mounts all enabled provider connectors under `/<name>/mcp` (and preserves legacy `<name>-mcp` container hostname aliases). |
| `mcp/servers/` | Built into `digby-mcp-connectors` | Internal provider connector packages: `asana`, `discord`, `github`, `google`, `slack`, and `x`. |
| `mcp/gateway/` | `digby-mcp-gateway` (`brightdata-mcp`, `--profile mcp`) | Authenticated HTTP gateway fronting Bright Data web search/scrape (`MCP_DIGBY_TOKEN` fail-closed gate). |
| `mcp/digby/` | `digby-digby-mcp` (`--profile mcp-platform`) | Digby platform REST API exposed as MCP tools (loopback-only, per-user Bearer pass-through, dual caller + peer rate limiting). |

## Architecture & Configuration

- Full gateway & connector architecture: [`docs/MCP_GATEWAY.md`](../docs/MCP_GATEWAY.md)
- Platform MCP server (`mcp/digby/`) guide & client setup: [`docs/DIGBY_MCP.md`](../docs/DIGBY_MCP.md)
- Self-hosted Bright Data operator guide: [`docs/SELFHOST_BRIGHTDATA_OPERATOR_GUIDE.md`](../docs/SELFHOST_BRIGHTDATA_OPERATOR_GUIDE.md)

## Local Build & Test

```bash
# Build all six provider connectors + the unified connector host
for d in mcp/servers/github mcp/servers/google mcp/servers/slack mcp/servers/asana mcp/servers/discord mcp/servers/x mcp/connectors; do
  (cd "$d" && npm ci && npm run build)
done

# Run connector host & X connector tests
(cd mcp/servers/x && npm test)
(cd mcp/connectors && npm test)

# Build and smoke-test the unified container image (from repository root)
docker build -f mcp/connectors/Dockerfile -t digby-mcp-connectors .
mcp/connectors/smoke.sh digby-mcp-connectors

# Build the Digby platform MCP server
(cd mcp/digby && npm ci && npm run build)
```
