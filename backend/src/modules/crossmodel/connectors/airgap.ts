/**
 * AGT-7 — AIR-GAP MODE, the one runtime flag.
 *
 * `DIGBY_AIRGAP=1` tells Digby the instance has no route to the internet (the
 * air-gapped bundle, docs/AIRGAP_GATE_FINDINGS_2026-11-07.md, or any box whose
 * egress the operator has cut). Digby then turns OFF everything that would
 * reach out at runtime instead of letting it hang behind a firewall:
 *
 *   - connector templates that call a vendor's cloud are hidden from the
 *     catalogue and refused on save;
 *   - local MCP servers that download a package at first run (npx, uvx, …)
 *     are hidden and refused;
 *   - the automation bridge (a tool the operator runs on the same network) and
 *     servers on the operator's own network keep working.
 *
 * The name carries no _DISABLED / _ENABLED suffix on purpose: it describes the
 * deployment, it is not a feature switch (backend/scripts/switch-scan.ts).
 *
 * PURE LEAF — no imports, so the user-mcp service, the catalogue and the tests
 * can all read it without pulling config/env.
 */

export function airgapMode(env: Record<string, string | undefined> = process.env): boolean {
  const v = String(env.DIGBY_AIRGAP ?? '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

/**
 * Commands that fetch the program they run from a package registry on first
 * use. A local MCP server started with one of these needs egress (the npm or
 * PyPI registry), so it is marked "downloads at runtime" and refused in
 * air-gap mode. Matched on the command's basename.
 */
const RUNTIME_DOWNLOADERS = new Set(['npx', 'npx.cmd', 'uvx', 'uvx.exe', 'bunx', 'pnpx', 'pipx', 'pipx.exe']);
/** Package managers whose `dlx` / `run` sub-command downloads too. */
const DLX_MANAGERS = new Set(['pnpm', 'yarn', 'bun', 'npm']);

export function downloadsAtRuntime(command: string | null | undefined, args: readonly string[] = []): boolean {
  const raw = String(command ?? '').trim();
  if (!raw) return false;
  const first = raw.split(/\s+/)[0];
  const base = first.split(/[\\/]/).pop()!.toLowerCase();
  if (RUNTIME_DOWNLOADERS.has(base)) return true;
  // "pnpm dlx pkg", "yarn dlx pkg", "npm exec pkg", "bun x pkg" — the sub-command may be in the command or the first arg.
  const rest = [...raw.split(/\s+/).slice(1), ...args].map((a) => String(a).toLowerCase());
  if (DLX_MANAGERS.has(base) && (rest[0] === 'dlx' || rest[0] === 'exec' || rest[0] === 'x')) return true;
  return false;
}
