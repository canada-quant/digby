/**
 * Standalone entry: this connector alone, on its own port. The per-connector
 * image runs this. Self-host runs every connector in ONE process instead:
 * see mcp-connectors/ (docs/MCP_GATEWAY.md).
 */
import express from 'express';

import { router } from './app.js';

const PORT = parseInt(process.env.MCP_SERVER_PORT || '8000', 10);
const app = express();
app.use(router);

app.listen(PORT, () => {
  console.log(`[discord-mcp] listening on :${PORT}`);
});
