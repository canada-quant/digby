/**
 * Standalone entry: this connector alone, on its own port. The per-connector
 * image runs this. Self-host runs every connector in ONE process instead:
 * see mcp-connectors/ (docs/MCP_GATEWAY.md).
 */
import express from 'express';

import { router } from './app.js';

const PORT = parseInt(process.env.MCP_SERVER_PORT || '8001', 10);
const app = express();
app.use(router);

app.listen(PORT, () => {
  console.log(`[google-mcp] MCP server listening on :${PORT}`);
  console.log(`[google-mcp] Tools: Gmail (5), Calendar (2), Drive (2), Docs (1), Sheets (1)`);
});
