/**
 * MULTI-ROUND LOOKUP PROGRESS (ticket fefa1ca4).
 *
 * WHAT WAS MEASURED: the owner timed a sourced fact-check answer at 1 min 15 s and called it
 * "not very user friendly". The turn ran several lookup ROUNDS (search → scrape → another
 * search …) and each round's status line looked like the one before it, so the wait read as a
 * hang. The foreground budget (chat-agent/foreground-budget.ts) already bounds the rounds; this
 * is the VISIBLE half: from the second lookup round on, the status line the adapter sends says
 * which round it is on, so a multi-round verification visibly advances.
 *
 * SCOPE: per-source scrape counting ("Reading 2 of 5 sources…") lives in
 * web-pipe.ts / status-voice.ts — this module only stamps the ROUND on
 * the status line the adapter already sends, so the two surfaces never collide.
 */

/** The WEB-source lookups a fact-check answer runs (the only calls that carry a lookup round). */
const WEB_LOOKUP_NAME = /^(?:web_pipe|youtube_pipe|browser_task)$/i;
const WEB_SEARCH_NAME = /search/i;
/** Local / own-store / connector reads whose NAME contains "search" but that are NOT web sources. */
const NON_LOOKUP_SEARCH = /^(?:search_memory|search_code_semantic|search_work_files|github_|drive_|onedrive_|sharepoint_|slack_|gmail_|asana_|xero_|plaid_|discord_|imessage_|teams_|outlook_|x_)/i;

/** True when the call is a web-source lookup (never a local read, a connector read or a memory hit). */
export function isLookupToolName(name: unknown): boolean {
  const n = String(name ?? '').trim();
  if (!n) return false;
  if (WEB_LOOKUP_NAME.test(n) || /^scrape/i.test(n)) return true;
  return WEB_SEARCH_NAME.test(n) && !NON_LOOKUP_SEARCH.test(n);
}

/**
 * True when the call OPENS a new lookup round. A scrape of a URL found by THIS round's
 * search stays in the same round (that is why it is excluded): "lookup 2" means the model
 * came back for a SECOND look, not that it opened the second search result.
 */
export function startsLookupRound(name: unknown): boolean {
  const n = String(name ?? '').trim();
  // A scrape reads a URL THIS round's search already found — it never opens a new round.
  if (!n || /^scrape/i.test(n)) return false;
  return isLookupToolName(n);
}

/**
 * Stamp the lookup round on a tool's own status line: "Digby is searching the web for “x”…" →
 * "Digby is searching the web for “x” — lookup 2…". Round 1 (and any non-positive / junk
 * round) returns the line unchanged — the first lookup needs no round noise.
 */
export function lookupRoundLine(line: string, round: number): string {
  const base = String(line ?? '').trim();
  if (!base || !Number.isFinite(round) || round < 2) return base;
  return `${base.replace(/…+$/, '')} — lookup ${Math.floor(round)}…`;
}
