# mcp-connectors

Every Digby MCP connector (GitHub, Google, Slack, Asana, Discord, X) in one process, on one port.

- `/<name>/mcp` reaches a connector; `/health` lists the enabled ones.
- Enable connectors with `MCP_CONNECTORS=github,slack` (or `all`). When it's unset, each connector whose `*_MCP_API_KEY` is set runs.
- The old hostnames (`github-mcp`, `github-mcp-prod`, …) still reach their connector at `/mcp`.

Design, auth and the switch-over plan are in [docs/MCP_GATEWAY.md](../../docs/MCP_GATEWAY.md).

```bash
docker build -f mcp/connectors/Dockerfile -t digby-mcp-connectors .   # from the repository root
mcp/connectors/smoke.sh digby-mcp-connectors
```

Local development: build each `mcp/servers/<name>` package (`npm ci && npm run build`), then `npm ci && npm run build && npm test` here.
