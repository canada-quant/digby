/**
 * CANARY USER IDS — the ONE parser for the act-path canary lists (audit 2026-11-10).
 *
 * Three act paths ship in shadow / canary mode and act only for a configured list of user ids:
 * lane depth (`LANE_CANARY_USER_IDS`), the chat context-clearing fast path
 * (`CONTEXT_GAUGE_CANARY_USER_IDS`) and the tool diet (`TOOL_DIET_CANARY_USER_IDS`). The
 * default is EMPTY: a fresh install names no account, so the feature records what it would do
 * and acts for nobody until the operator configures one (a comma-separated env list, or the
 * feature's store row — which wins over the env). `warnCanaryEmptyOnce` is how that silent
 * no-op becomes visible: ONE line per process, from the resolution seam, never per turn.
 *
 * LEAF-SAFE BY CONTRACT (PR #20 review B1). This module is imported by pure accounting seams
 * (`context-gauge.ts`, `tool-diet.ts`) that unit suites load directly, so importing it must
 * never pull the app's boot graph in. In particular it must NOT import `utils/logger` — that
 * module imports `config/env`, whose `parseEnv()` VALIDATES the environment and calls
 * `process.exit(1)` at module load. Doing that here turned an untouched, green suite
 * (`context-gauge.tier1-act.test.ts`, 17 tests) into a hard exit with 0 tests run, and the
 * `try/catch` inside `warnCanaryEmptyOnce` could never help: the exit happens while the
 * import is being wired up, before any of this module's code runs. An exit is also not an
 * exception, so no `try/catch` anywhere can contain it.
 *
 * So this module has NO imports at all. The warn destination is an injected sink; the default
 * is `console.warn`, which needs no environment and cannot fail. The shipped app wires the real
 * logger in at boot (`app.ts` / `worker.ts`, both of which already import `utils/logger`, so the
 * env is validated before a seam can run) via `installCanaryWarnSink`. That keeps the line in
 * app_error_logs in production while leaving this leaf safe to import anywhere.
 */

/** Where a warn line goes. Installed by the app at boot; injectable by tests. */
export type CanaryWarnSink = (line: string) => void;

let warnSink: CanaryWarnSink | null = null;

/**
 * Route canary warnings to `sink` (the app calls this once at boot with `logger.warn`).
 * Pass null to restore the env-free `console.warn` default.
 */
export function setCanaryWarnSink(sink: CanaryWarnSink | null): void {
  warnSink = sink;
}

/**
 * The app-side installer: `installCanaryWarnSink(logger.warn)` at boot. Separate from
 * `setCanaryWarnSink` so the intent reads clearly at the call site (boot wiring, not a test).
 */
export function installCanaryWarnSink(sink: CanaryWarnSink): void {
  warnSink = sink;
}

/** Trim each entry, drop the empties, de-duplicate (first spelling wins). Pure. */
export function parseCanaryUserIds(raw: string | null | undefined): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  const out = new Set<string>();
  for (const part of raw.split(',')) {
    const id = part.trim();
    if (id) out.add(id);
  }
  return [...out];
}

/**
 * Deliver ONE line. Never throws — a warn must not break a turn, and (the point of this module
 * being leaf-safe) it must not be able to break an import or terminate the process.
 */
function emitWarn(line: string): void {
  if (warnSink) {
    try { warnSink(line); return; } catch { /* an injected sink never breaks the seam */ }
  }
  try { console.warn(line); } catch { /* logging never breaks a turn */ }
}

const warned = new Set<string>();

/** ONE warn per process per `key` (the seams call this on every turn; only the first speaks). */
export function warnCanaryEmptyOnce(key: string, line: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  emitWarn(line);
}

/** Test hook: clear the ONE-per-process memo and any injected sink. */
export function __resetCanaryWarningsForTests(): void {
  warned.clear();
  warnSink = null;
}