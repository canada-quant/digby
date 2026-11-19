/**
 * Pure decision logic for digby-probe.mjs — split out so it has behavioral
 * coverage (scripts/selfhost/digby-probe.test.sh, run in CI beside the sibling
 * selfhost tests). The probe itself drives a live browser and cannot run in
 * CI; everything CI CAN pin lives here.
 *
 * Why this module exists (review r1-major-4): the probe's second commit
 * (3d190c1) fixed a bug where the tripped-flag map was computed AFTER the
 * baseline was written, so every run read back a file with no `flags` field
 * and EVERY regression was classified as a one-off spike — the gate could
 * never fire and "NO REGRESSIONS" was guaranteed. That is exactly the class
 * of bug these unit tests pin.
 */

export const REGRESS_PCT = 0.35; // >35% slower than the windowed baseline
export const ABS_FLOOR_MS = 25; // …AND slower by at least this much (6ms→9ms is scheduler noise)
export const BYTES_FACTOR = 1.5; // payload bloat bar
export const HISTORY_RUNS = 5; // rolling-median window depth

export function nums(xs) {
  return (xs || []).filter((n) => typeof n === 'number' && Number.isFinite(n));
}

/**
 * Min of the finite numbers. On a shared box every sample carries a random
 * contention penalty, so the FASTEST run is the cleanest estimate of what the
 * app costs; the median still let a 3-run window swing 54 -> 253 ms between
 * passes (2026-11-18).
 */
export function min(xs) {
  const v = nums(xs);
  return v.length ? Math.min(...v) : null;
}

/** Upper median of the finite numbers (conservative on even windows). */
export function median(xs) {
  const v = nums(xs).sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : null;
}

/**
 * Aggregate one surface's runs: min for the timings (contention floor), MAX
 * for bytes (a bloat regression must not be averaged away), median for wall
 * clock. A run only counts when the page answered a success status — a 500
 * page is a failure, not a fast sample (r1-minor-6: a consistently-500ing
 * endpoint answering in 40 ms used to report as 40 ms).
 */
export function aggregateSurface(runs) {
  const ok = (runs || []).filter((r) => r && r.status >= 200 && r.status < 400);
  if (!ok.length) {
    return { error: 'no successful run (last status ' + ((runs || [])[0]?.status ?? 'none') + ')' };
  }
  return {
    status: ok[0].status,
    ttfbMs: min(ok.map((r) => r.ttfbMs)),
    loadMs: min(ok.map((r) => r.loadMs)),
    lcpMs: min(ok.map((r) => r.lcpMs)),
    bytes: Math.max(...ok.map((r) => r.bytes || 0)),
    wallMs: median(ok.map((r) => r.wallMs)),
    runs: ok.length,
  };
}

/**
 * Apply the rolling-median window to a previous baseline row before diffing:
 * a single contended minute must not read as the app's cost, while a
 * sustained slowdown still moves the window.
 */
export function windowedOld(old) {
  if (!old || old.error) return old;
  const recent = Array.isArray(old.recent) ? old.recent : [];
  if (!recent.length) return old;
  return { ...old, ttfbMs: median(recent.map((r) => r.ttfbMs)), loadMs: median(recent.map((r) => r.loadMs)) };
}

/**
 * Diff one surface's current aggregate against the windowed previous one.
 * A timing regression must clear BOTH the relative bar and the absolute
 * floor. Returns the regression lines (empty = clean).
 */
export function surfaceRegressions(name, cur, oldRaw) {
  const old = windowedOld(oldRaw);
  if (!old || old.error || !cur || cur.error) return [];
  const out = [];
  for (const k of ['ttfbMs', 'loadMs', 'lcpMs']) {
    if (cur[k] && old[k] && cur[k] > old[k] * (1 + REGRESS_PCT) && cur[k] - old[k] > ABS_FLOOR_MS) {
      out.push(name + '.' + k + ': ' + old[k] + ' -> ' + cur[k] + ' (+' + Math.round((cur[k] / old[k] - 1) * 100) + '%)');
    }
  }
  if (cur.bytes && old.bytes && cur.bytes > old.bytes * BYTES_FACTOR) {
    out.push(name + '.bytes: ' + old.bytes + ' -> ' + cur.bytes + ' (payload bloat)');
  }
  return out;
}

export function flagKey(r) {
  return String(r).split(':')[0];
}

/**
 * SUSTAINED, not one-off: a baseline-diff metric reports only when it ALSO
 * tripped on the previous run, so a single contended minute does not page
 * anyone (a 47 -> 177 ms load spike that cleared next run, 2026-11-18). A
 * HARD CEILING is an absolute limit rather than a noisy sample, so it
 * reports on the FIRST breach.
 *
 * The caller MUST persist `curFlags` into the baseline it writes — computing
 * the flags AFTER the write is exactly how the r1 gate-eating bug happened:
 * prevFlags was always {} and nothing was ever sustained.
 */
export function classifyRegressions(regressions, prevFlags, isCeiling) {
  const prev = prevFlags || {};
  const ceiling = isCeiling || (() => false);
  const curFlags = {};
  for (const r of regressions) curFlags[flagKey(r)] = true;
  const sustained = [];
  const spikes = [];
  for (const r of regressions) {
    if (ceiling(r) || prev[flagKey(r)]) sustained.push(r);
    else spikes.push(r);
  }
  return { curFlags, sustained, spikes };
}

/**
 * Advance the rolling window with this run's numbers. The window ALWAYS
 * advances (a window that only recorded clean runs never adapted — every
 * pass flagged the same loadMs until the box went quiet); the comparison
 * still uses the PREVIOUS window, so a single spike flags once and a
 * sustained shift is absorbed after a few runs.
 */
export function advanceRecent(prevRecent, cur) {
  const prev = Array.isArray(prevRecent) ? prevRecent : [];
  return [...prev, { ttfbMs: cur.ttfbMs, loadMs: cur.loadMs }].slice(-HISTORY_RUNS);
}

/**
 * FATAL conditions report on the FIRST occurrence and bypass the
 * sustained-twice filter: they mean the probe could not MEASURE, not that
 * the app got slower (r1-major-2 — a site that is DOWN, an auth break or a
 * stale selector used to swallow every error into `results` and print "NO
 * REGRESSIONS" with exit 0).
 */
export function fatalConditions(results) {
  const fatal = [];
  const surfaces = (results && results.surfaces) || {};
  const names = Object.keys(surfaces);
  if (names.length && names.every((n) => surfaces[n] && surfaces[n].error)) {
    fatal.push('probe: every surface failed to measure — the app is unreachable or the selectors broke (' + names.map((n) => n + '=' + String(surfaces[n].error).slice(0, 60)).join('; ') + ')');
  }
  const api = (results && results.api) || {};
  if (api.chats && api.chats.error) fatal.push('api.chats: ' + api.chats.error);
  else if (api.chats && typeof api.chats.status === 'number' && api.chats.status >= 400) fatal.push('api.chats: HTTP ' + api.chats.status);
  if (api.chatFirstTurn && api.chatFirstTurn.error) fatal.push('chatFirstTurn: ' + api.chatFirstTurn.error);
  else if (api.chatFirstTurn && typeof api.chatFirstTurn.firstTextMs !== 'number') fatal.push('chatFirstTurn: no first assistant text observed (firstTextMs missing)');
  return fatal;
}

/**
 * Which rows may the probe DELETE? Only chats titled EXACTLY like the
 * dedicated probe chat (r1-major-1: the old /probe/i sweep hard-deleted any
 * owner conversation whose auto-generated title merely mentioned "probe" —
 * DNS probe, space probe… — via the permanent cascade delete, hourly,
 * unattended). Case/whitespace-tolerant exact match only.
 */
export function sweepableRows(rows, targetId, exactTitle) {
  const norm = (t) => String(t || '').trim().toLowerCase();
  const want = norm(exactTitle);
  return (rows || []).filter((c) => c && c.id !== targetId && norm(c.title) === want);
}

/**
 * Which row IS the probe chat? The id recorded in the previous baseline
 * first (the backend regenerates a chat's title from its first message, so
 * the title is rewritten after every turn), else an exact-title match.
 */
export function pickProbeChat(rows, prevId, exactTitle) {
  const norm = (t) => String(t || '').trim().toLowerCase();
  const want = norm(exactTitle);
  const list = rows || [];
  return list.find((c) => c && c.id === prevId) || list.find((c) => c && norm(c.title) === want) || null;
}
