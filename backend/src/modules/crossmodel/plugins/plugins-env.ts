/**
 * ENG-9 — where instance plugins live (pure leaf; imported statically by the
 * agent loop, so it must stay free of I/O and heavy imports).
 *
 * DIGBY_PLUGINS_DIR is an absolute path on the server (in the self-host stack:
 * /app/plugins, the read-only mount of ./plugins next to the compose file).
 * Unset or empty ⇒ plugins are OFF: the agent loop never imports the plugin
 * loader, reads no directory and no store row — a run is byte-for-byte what it
 * was before ENG-9.
 */

import path from 'path';

export function pluginsDir(): string | null {
  const raw = String(process.env.DIGBY_PLUGINS_DIR ?? '').trim();
  if (!raw || !path.isAbsolute(raw)) return null;
  return path.resolve(raw);
}

export function pluginsConfigured(): boolean {
  return pluginsDir() !== null;
}
