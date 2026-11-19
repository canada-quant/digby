#!/usr/bin/env bash
# digby-probe.test.sh — behavioral coverage for the latency probe's decision
# logic (scripts/selfhost/digby-probe-logic.mjs), run in CI beside the sibling
# selfhost tests (.github/workflows/ci.yml "Self-host shell tests").
#
# WHY (review r1-major-4): the probe's own second commit (3d190c1) fixed a bug
# where the tripped-flag map was computed AFTER the baseline write, so every
# run read back a file with no `flags` field and EVERY regression was
# classified as a one-off spike — the gate could never fire while printing
# "NO REGRESSIONS". These cases pin the pure logic so that class of bug is a
# red test, not a silent miss. The live-browser part of the probe cannot run
# in CI; everything CI can decide lives in the logic module.
#
# Cases 1-6 are written FAIL-FIRST against the original head (3d190c1):
# the old /probe/i sweep, the fail-open error swallowing, the missing
# sweep safety and the untestable inline logic all make them fail there.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
LOGIC="$HERE/digby-probe-logic.mjs"
FAIL=0
say() { printf '%s\n' "$*"; }
check() { # check <desc> <expected> <actual>
  if [ "$2" = "$3" ]; then say "PASS: $1"; else say "FAIL: $1 (expected $2, got $3)"; FAIL=1; fi
}

node - "$LOGIC" <<'NODE'
const { aggregateSurface, surfaceRegressions, classifyRegressions, advanceRecent, fatalConditions, sweepableRows, pickProbeChat } = await import(process.argv[2]);
const { readFileSync: rf } = await import('node:fs');
const failures = [];
const eq = (desc, expected, actual) => { if (JSON.stringify(expected) !== JSON.stringify(actual)) { failures.push(`${desc}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`); } };
const ok = (desc, cond) => { if (!cond) failures.push(desc); };

// 1. aggregate: a 500 page is a failure, not a fast sample (r1-minor-6).
{
  const agg = aggregateSurface([{ status: 500, ttfbMs: 5, loadMs: 10, lcpMs: 20, bytes: 100, wallMs: 30 }]);
  ok('1a: all-500 runs aggregate to an error', !!agg.error);
  const mixed = aggregateSurface([
    { status: 500, ttfbMs: 5, loadMs: 5, lcpMs: 5, bytes: 5, wallMs: 5 },
    { status: 200, ttfbMs: 40, loadMs: 100, lcpMs: 200, bytes: 600000, wallMs: 900 },
    { status: 200, ttfbMs: 30, loadMs: 80, lcpMs: 180, bytes: 500000, wallMs: 700 },
  ]);
  eq('1b: 500 excluded from the min', 30, mixed.ttfbMs);
  eq('1c: bytes takes the max', 600000, mixed.bytes);
  eq('1d: wall takes the upper median on even windows', 900, mixed.wallMs);
}

// 2. regression diff: both the % bar AND the absolute floor must clear.
{
  const oldRow = { ttfbMs: 100, loadMs: 100, lcpMs: 100, bytes: 1000 };
  eq('2a: 6ms->9ms noise is not a regression', [], surfaceRegressions('login', { ttfbMs: 9, loadMs: 9, lcpMs: 9, bytes: 1000 }, oldRow));
  ok('2b: 100->200ms IS a regression', surfaceRegressions('login', { ttfbMs: 200, loadMs: 100, lcpMs: 100, bytes: 1000 }, oldRow).length === 1);
  ok('2c: payload bloat 1.5x+ IS a regression', surfaceRegressions('login', { ttfbMs: 100, loadMs: 100, lcpMs: 100, bytes: 1600 }, oldRow)[0].includes('bytes'));
  eq('2d: error rows never diff', [], surfaceRegressions('login', { ttfbMs: 200 }, { error: 'x' }));
  eq('2e: no previous row never diffs', [], surfaceRegressions('login', { ttfbMs: 200 }, undefined));
}

// 3. rolling window applies to the comparison, and always advances.
{
  const winOld = { ttfbMs: 999, loadMs: 999, recent: [{ ttfbMs: 100, loadMs: 100 }, { ttfbMs: 120, loadMs: 120 }] };
  eq('3a: windowed median replaces raw old values', [], surfaceRegressions('home', { ttfbMs: 130, loadMs: 130 }, winOld));
  const recent = advanceRecent([{ ttfbMs: 1, loadMs: 1 }], { ttfbMs: 2, loadMs: 2 });
  eq('3b: window advances', [{ ttfbMs: 1, loadMs: 1 }, { ttfbMs: 2, loadMs: 2 }], recent);
  const capped = advanceRecent([1, 2, 3, 4, 5].map(n => ({ ttfbMs: n, loadMs: n })), { ttfbMs: 6, loadMs: 6 });
  eq('3c: window capped at HISTORY_RUNS', 5, capped.length);
}

// 4. sustained-twice: first trip is a spike, second is reported — and the
//    ceiling bypasses the filter (this is the exact 3d190c1 bug class).
{
  const r = ['home.loadMs: 100 -> 300 (+200%)'];
  const first = classifyRegressions(r, {}, (x) => false);
  eq('4a: first trip classified as a spike', [], first.sustained);
  eq('4b: spike recorded in curFlags for the next run', { 'home.loadMs': true }, first.curFlags);
  const second = classifyRegressions(r, { 'home.loadMs': true }, (x) => false);
  eq('4c: second consecutive trip reported', r, second.sustained);
  const ceilingNow = classifyRegressions(['chatFirstTurn.firstTextMs: 50000 > ceiling 45000'], {}, (x) => x.startsWith('chatFirstTurn'));
  eq('4d: hard ceiling reports on the FIRST breach', 1, ceilingNow.sustained.length);
  const none = classifyRegressions([], {}, (x) => false);
  eq('4e: clean run has no flags', {}, none.curFlags);
}

// 5. FAIL-CLOSED (r1-major-2): a probe that measured nothing exits nonzero —
//    a down site must never read "NO REGRESSIONS".
{
  const down = fatalConditions({ surfaces: { login: { error: 'net::ERR' }, home: { error: 'net::ERR' }, account: { error: 'net::ERR' } }, api: {} });
  ok('5a: every surface error is FATAL', down.length > 0 && down[0].includes('every surface failed'));
  eq('5b: chats API error is FATAL', 1, fatalConditions({ surfaces: { login: { ttfbMs: 1 } }, api: { chats: { error: 'auth' } } }).length);
  eq('5c: chats HTTP 500 is FATAL', 1, fatalConditions({ surfaces: { login: { ttfbMs: 1 } }, api: { chats: { status: 500, ms: 40 } } }).length);
  eq('5d: missing first-turn observation is FATAL', 1, fatalConditions({ surfaces: { login: { ttfbMs: 1 } }, api: { chats: { status: 200, ms: 10 }, chatFirstTurn: { error: 'no probe chat' } } }).length);
  eq('5e: a healthy probe is NOT fatal', [], fatalConditions({ surfaces: { login: { ttfbMs: 1 }, home: { ttfbMs: 1 } }, api: { chats: { status: 200, ms: 10 }, chatFirstTurn: { firstTextMs: 9000, statusMs: 100, totalMs: 12000 } } }));
}

// 6. SAFE SWEEP (r1-major-1): only EXACT probe titles are deleted — an owner
//    chat whose auto-generated title merely mentions "probe" survives.
{
  const rows = [
    { id: 'probe-own', title: 'digby-probe' },
    { id: 'owner-dns', title: 'DNS probe failing' },
    { id: 'owner-space', title: 'Space probe launch' },
    { id: 'owner-upper', title: 'Digby-Probe' },
    { id: 'owner-substr1', title: 'digby-probe notes' },
    { id: 'owner-substr2', title: 'notes on the digby-probe results' },
    { id: 'owner-other', title: 'Recipe ideas' },
  ];
  // 'owner-substr1/2' pin the substring-mutation net gap (review r2 M2):
  // a sweep that matches CONTAINING titles silently deletes those owner
  // chats, so they must appear in sweepableRows ONLY under exact matching.
  eq('6a: only the probe-owned strays are sweepable (exact match, no substrings)', ['owner-upper'], sweepableRows(rows, 'probe-own', 'digby-probe').map(r => r.id));
  eq('6a2: a substring-titled owner chat is NEVER sweepable', false, sweepableRows(rows, 'probe-own', 'digby-probe').some(r => r.id.startsWith('owner-substr')));
  eq('6b: pickProbeChat prefers the recorded id even after the title rewrite', 'probe-own', pickProbeChat(rows, 'probe-own', 'digby-probe').id);
  eq('6c: pickProbeChat falls back to exact title', 'probe-own', pickProbeChat(rows, null, 'digby-probe').id);
  eq('6d: no match -> null (create path)', null, pickProbeChat([{ id: 'x', title: 'other' }], null, 'digby-probe'));
}

// 7. the probe script itself: fail-closed on missing env, before any browser.
{
  const src = rf(process.argv[2].replace('-logic.mjs', '.mjs'), 'utf8');
  ok('7a: probe requires DIGBY_BASE_URL from env', /requireEnv\('DIGBY_BASE_URL'\)/.test(src));
  ok('7b: probe imports the shared logic module', /digby-probe-logic\.mjs/.test(src));
  // GENERIC shapes, not owner literals (r2-major-2): this file is also in
  // the publicly served scripts/selfhost dir, so naming the real URL/email/
  // path here would re-embed exactly what the probe was scrubbed of.
  ok('7c: probe hardcodes no absolute URL (env only)', !/https?:\/\/\.?[a-z0-9.-]+\.[a-z]{2,}/i.test(src.replace(/process\.env|DIGBY_BASE_URL/g, '')));
  ok('7d: probe hardcodes no email address', !/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(src));
  ok('7e: probe hardcodes no home-directory paths', !/\/home\//.test(src));
}

if (failures.length) {
  console.error(failures.map(f => 'FAIL: ' + f).join('\n'));
  process.exit(1);
}
console.log('probe logic: all assertions passed');
NODE
rc=$?
[ $rc -eq 0 ] && say "PASS: digby-probe logic suite" || { say "FAIL: digby-probe logic suite"; FAIL=1; }

exit $FAIL
