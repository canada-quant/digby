#!/usr/bin/env node
/**
 * Digby latency probe — measures the REAL user-visible performance of the live
 * self-host UI every maintenance pass, so regressions are caught by DIFFING
 * against the previous baseline instead of by eyeballing logs.
 *
 * Usage:  node digby-probe.mjs <baseline.json>   (writes the new baseline to the
 *         same path and prints a human-readable diff; exit 1 on regression)
 *
 * The first-turn chat test uses ONE chat titled "digby-probe" and PARKS IT IN
 * THE ARCHIVED VIEW between runs, so the owner's sidebar never shows a chat
 * accumulating probe turns (owner ask 2026-11-18: "i still see this ... i
 * thought you said you stopped this"). Reusing one chat was not enough — it
 * stayed visible and grew a turn every hourly pass.
 *
 * Measures, per surface:
 *   - TTFB (server response start) and full load of the page
 *   - Largest Contentful Paint (the "it feels slow" number)
 *   - total transferred bytes (payload bloat detector)
 * plus API probes: health, and the chat list (the most-hit authenticated call).
 */
const PLAYWRIGHT = process.env.DIGBY_PLAYWRIGHT || '/home/paul/.npm-global/lib/node_modules/playwright/index.mjs';
const { chromium } = await import(PLAYWRIGHT).catch(() => import('playwright'));
import { readFileSync, writeFileSync } from 'node:fs';

const BASE = process.env.DIGBY_BASE_URL || 'https://digby.cql.ca';
const EMAIL = process.env.DIGBY_ADMIN_EMAIL || 'paul@cql.ca';
// Never a literal: this file is versioned, and a hardcoded admin password in a
// script that may be ported upstream is a leak waiting to happen. The box keeps
// it in ADMIN-PASSWORD.txt (the maintenance prompt points there too).
const PW = process.env.DIGBY_ADMIN_PW
  || (() => { try { return readFileSync(process.env.DIGBY_ADMIN_PW_FILE || '/home/paul/digby/ADMIN-PASSWORD.txt', 'utf8').trim(); } catch { return ''; } })();
const OUT = process.argv[2] || '/home/paul/digby/probe-baseline.json';
const REGRESS_PCT = 0.35; // >35% slower than baseline = regression
// Absolute floor: a 6ms→9ms TTFB is scheduler noise, not a regression. Only
// call a timing regression when the delta clears BOTH the % and this floor.
const ABS_FLOOR_MS = 25;

const surfaces = [
  { name: 'login', path: '/login', auth: false },
  { name: 'home', path: '/', auth: true },
  { name: 'account', path: '/account', auth: true },
];

// LCP was always null: performance.getEntriesByType('largest-contentful-paint')
// is empty unless an observer collected the entries, and they are dropped once
// the page is hidden. Install the observer before every navigation.
async function installLcpObserver(p) {
  await p.addInitScript(() => {
    try {
      window.__lcp = 0;
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) window.__lcp = e.startTime;
      }).observe({ type: 'largest-contentful-paint', buffered: true });
    } catch { /* older engine */ }
  });
}

async function measure(p, path, auth) {
  const t0 = Date.now();
  const resp = await p.goto(BASE + path, { waitUntil: 'load', timeout: 45000 });
  // LCP entries can land AFTER the load event; give the observer a beat so the
  // number is real instead of the 0 it read at load. Navigation timings
  // (ttfb/load) are already fixed by then, so this does not skew them.
  await p.waitForTimeout(800);
  const perf = await p.evaluate(() => {
    const nav = performance.getEntriesByType('navigation')[0];
    const lcp = performance.getEntriesByType('largest-contentful-paint').pop();
    return {
      ttfbMs: nav ? Math.round(nav.responseStart) : null,
      loadMs: nav ? Math.round(nav.loadEventEnd - nav.startTime) : null,
      lcpMs: lcp ? Math.round(lcp.startTime) : (window.__lcp ? Math.round(window.__lcp) : null),
      // decodedBodySize, NOT transferSize: a repeat run serves resources from
      // the HTTP cache, where transferSize is 0 — the payload column read 667
      // bytes for a 600 KB page and the bloat check was effectively blind.
      bytes: performance.getEntriesByType('resource')
        .reduce((a, r) => a + (r.decodedBodySize || r.transferSize || 0), 0),
    };
  });
  return { status: resp ? resp.status() : 0, wallMs: Date.now() - t0, ...perf };
}

// Median of N runs: this box shares the CPU with other workloads (load avg
// 10-13 is normal), and a single unlucky run reported load 613 ms / chats
// 752 ms against a 100 ms baseline. The median reports the app, not the host.
const RUNS = 3;
const PROBE_MSG = 'Probe: reply with one short sentence.';
function min(xs) {
  const v = xs.filter(n => typeof n === 'number' && Number.isFinite(n));
  return v.length ? Math.min(...v) : null;
}
function median(xs) {
  const v = xs.filter(n => typeof n === 'number' && Number.isFinite(n)).sort((a, b) => a - b);
  if (!v.length) return null;
  return v[Math.floor(v.length / 2)];
}

const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, ignoreHTTPSErrors: true });
const p = await ctx.newPage();
await installLcpObserver(p);
const results = { when: new Date().toISOString(), surfaces: {}, api: {} };
let regressions = [];

for (const s of surfaces) {
  try {
    const runs = [];
    for (let i = 0; i < RUNS; i++) runs.push(await measure(p, s.path, s.auth));
    const ok = runs.filter(r => !r.error);
    if (!ok.length) { results.surfaces[s.name] = runs[0]; continue; }
    results.surfaces[s.name] = {
      status: ok[0].status,
      // MIN, not median (2026-11-18): on a shared box every sample carries a
      // random contention penalty, so the FASTEST run is the cleanest estimate
      // of what the app costs. Median still let a 3-run window swing 54 -> 253
      // ms between passes; min tracks the floor instead.
      ttfbMs: min(ok.map(r => r.ttfbMs)),
      loadMs: min(ok.map(r => r.loadMs)),
      lcpMs: min(ok.map(r => r.lcpMs)),
      // Largest payload across runs: a bloat regression must not be averaged away.
      bytes: Math.max(...ok.map(r => r.bytes || 0)),
      wallMs: median(ok.map(r => r.wallMs)),
      runs: ok.length,
    };
  } catch (e) { results.surfaces[s.name] = { error: String(e).slice(0, 120) }; }
}

// authenticated probes (reuse the login page's session)
try {
  await p.goto(BASE + '/login', { waitUntil: 'domcontentloaded' });
  await p.fill('input[type=email]', EMAIL);
  await p.fill('input[type=password]', PW);
  await p.click('button[type=submit]');
  await p.waitForURL(u => !u.pathname.startsWith('/login'), { timeout: 60000 });
  const samples = [];
  for (let i = 0; i < RUNS; i++) {
    const r = await p.evaluate(async () => {
      const t0 = performance.now();
      const res = await fetch('/api/crossmodel/chats?limit=20', { credentials: 'same-origin' });
      await res.text();
      return { status: res.status, ms: Math.round(performance.now() - t0) };
    });
    samples.push(r);
  }
  results.api['chats'] = {
    status: samples[0].status,
    ms: min(samples.map(r => r.ms)),
    runs: samples.length,
  };
} catch (e) { results.api['chats'] = { error: String(e).slice(0, 120) }; }

// First-turn chat latency (upstream issues #63/#67) in ONE dedicated chat.
//
// The loop used to click "New chat" on every run, so each pass left 3+ chats
// behind (sidebar pollution + a title-generation call each). Now: find the chat
// titled exactly "digby-probe" through the API, create it only when missing,
// send the turn there, and delete any OTHER chat whose title matches /probe/i
// that earlier runs created.
try {
  const t0 = Date.now();
  const api = async (path, init) => {
    const r = await p.evaluate(async ({ path, init }) => {
      const res = await fetch(path, { credentials: 'same-origin', ...(init || {}) });
      const text = await res.text();
      return { status: res.status, body: text };
    }, { path, init });
    let json = null;
    try { json = JSON.parse(r.body); } catch { /* not json */ }
    return { status: r.status, json };
  };

  const listChats = async (archivedView) => {
    const list = await api(`/api/crossmodel/chats?limit=100${archivedView ? '&archived=true' : ''}`);
    // The list endpoint answers { data: { chats: [...] } } (not a bare array).
    return Array.isArray(list.json?.data)
      ? list.json.data
      : (Array.isArray(list.json?.data?.chats) ? list.json.data.chats : []);
  };
  // The probe chat is PARKED IN THE ARCHIVED VIEW between runs (archive step at
  // the end of this block). Reusing one chat was not enough: the chat stayed in
  // the owner's sidebar and grew a new probe turn every hour, which read as the
  // loop never having stopped. Archived rows are excluded from the default
  // sidebar list, so the probe looks in both views.
  const live = await listChats(false);
  const parked = await listChats(true);
  const rows = [...live, ...parked];
  // The backend regenerates a chat's title from its first message, so the
  // "digby-probe" title is rewritten after every turn (a post-turn rename
  // races that generator and lost). Selection therefore tolerates the
  // rewritten shape: exact title first, else the MOST RECENTLY UPDATED
  // /probe/i chat — which is this loop's own chat, since it is the one that
  // just ran — and the title is restored before use.
  const probeish = rows.filter(c => /probe/i.test(String(c.title || '')));
  let target =
    rows.find(c => String(c.title || '').trim() === 'digby-probe') ||
    probeish.slice().sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))[0];
  for (const c of rows) {
    if (c.id !== target?.id && /probe/i.test(String(c.title || ''))) {
      await api(`/api/crossmodel/chats/${c.id}`, { method: 'DELETE' });
    }
  }
  if (target && String(target.title || '').trim() !== 'digby-probe') {
    await api(`/api/crossmodel/chats/${target.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'digby-probe' }),
    });
  }
  if (!target) {
    const created = await api('/api/crossmodel/chats', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'digby-probe' }),
    });
    target = created.json?.data?.chat ?? created.json?.data ?? null;
  }
  // The sidebar click below only sees live chats, so a parked probe chat is
  // restored for the duration of the run and archived again at the end.
  const wasParked = !!(target?.id && parked.some(c => c.id === target.id));
  if (wasParked) {
    const restored = await api(`/api/crossmodel/chats/${target.id}/restore`, { method: 'POST' });
    results.api['probeChatRestore'] = { status: restored.status };
  }
  results.api['probeChat'] = {
    found: !!target?.id,
    id: target?.id ?? null,
    reused: !!(target && rows.some(c => c.id === target.id)),
    wasParked,
  };

  if (target?.id) {
    // The chat page has no ?chat= deep link (selection is client state), so
    // OPEN the dedicated chat from the sidebar — a URL param would leave the
    // page on a blank chat and the send would create yet another one.
    await p.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(2500);
    const row = p.getByText('digby-probe', { exact: true }).first();
    if (await row.count()) { await row.click(); await p.waitForTimeout(2000); }
    else { results.api['probeChat'] = { ...(results.api['probeChat'] || {}), openedFromSidebar: false }; }
    const composer = p.locator('textarea, [contenteditable="true"]').first();
    await composer.click();
    await composer.type(PROBE_MSG);
    // Reusing the chat means the transcript ALREADY holds assistant rows: the
    // first measurement after reuse reported 205 ms because a stale row
    // matched. Snapshot the existing message ids and wait for a NEW one.
    const seen = await p.evaluate(() =>
      Array.from(document.querySelectorAll('[data-row-role="assistant"][data-msg-id]'))
        .map(e => e.getAttribute('data-msg-id')));
    const sent = Date.now();
    await p.keyboard.press('Enter');
    let statusMs = null;
    for (let i = 0; i < 25; i++) {
      const t = await p.evaluate(() => document.body.innerText);
      // Only the text AFTER the echoed user message counts — the older turns
      // also contain "working"/"thinking" words.
      const tail = t.slice(Math.max(0, t.lastIndexOf('Probe: reply with one short sentence')));
      if (/digging|thinking|checking|researching|working/i.test(tail)) { statusMs = Date.now() - sent; break; }
      await p.waitForTimeout(200);
    }
    await p.waitForFunction((seenIds) => {
      for (const r of document.querySelectorAll('[data-row-role="assistant"][data-msg-id]')) {
        const id = r.getAttribute('data-msg-id');
        if (!seenIds.includes(id) && (r.textContent || '').trim().length >= 20) return true;
      }
      return false;
    }, seen, { timeout: 60000 }).catch(() => null);
    results.api['chatFirstTurn'] = { statusMs, firstTextMs: Date.now() - sent, totalMs: Date.now() - t0 };
    // Keep the dedicated chat findable: title generation rewrites it from the
    // message text on every first turn.
    await p.waitForTimeout(1500);
    await api(`/api/crossmodel/chats/${target.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'digby-probe' }),
    });
    // PARK IT: leave the probe chat in the Archived view so the owner's
    // sidebar stays clean between hourly passes. archiveChat refuses with 409
    // while a run is still active, and the first turn may still be streaming
    // when the row first appears — retry with a short backoff instead of
    // failing the probe (an unarchived chat is cosmetic, not a regression).
    let archivedAfter = false;
    for (let attempt = 0; attempt < 12; attempt++) {
      const r = await api(`/api/crossmodel/chats/${target.id}/archive`, { method: 'POST' });
      if (r.status >= 200 && r.status < 300) { archivedAfter = true; break; }
      if (r.status !== 409) break;
      await p.waitForTimeout(1500);
    }
    results.api['probeChat'] = { ...(results.api['probeChat'] || {}), archivedAfter };
    if (!archivedAfter) console.error('WARN: probe chat could not be archived (run still active?)');
  } else {
    results.api['chatFirstTurn'] = { error: 'no probe chat' };
  }
} catch (e) { results.api['chatFirstTurn'] = { error: String(e).slice(0, 120) }; }

// Hard ceiling for the first turn (issue #63). The number above is what we
// MEASURE; this is what we REFUSE to let slide: ~26 s is the current cost, so
// 45 s means something new is wrong (seat resolution, council fan-out, a
// stalled stream). Tracked separately from the baseline diff so a slow creep
// cannot hide behind a moving median.
const CHAT_FIRST_TEXT_MAX_MS = 45000;
if (results.api['chatFirstTurn']?.firstTextMs > CHAT_FIRST_TEXT_MAX_MS) {
  regressions.push(
    `chatFirstTurn.firstTextMs: ${results.api['chatFirstTurn'].firstTextMs} > ceiling ${CHAT_FIRST_TEXT_MAX_MS}`
  );
}

await b.close();

// diff against baseline.
// The baseline is a ROLLING median of the last HISTORY_RUNS medians, not the
// last run: this box shares its CPU (load avg 10-13 is normal here), and a
// single contended minute swung TTFB 7 -> 35 ms and load 53 -> 195 ms between
// consecutive passes. Comparing against the recent median keeps a one-minute
// burst from reading as a regression, while a sustained slowdown still moves
// the window.
const HISTORY_RUNS = 5;
try {
  const prev = JSON.parse(readFileSync(OUT, 'utf8'));
  for (const [name, cur] of Object.entries(results.surfaces)) {
    const old = prev.surfaces?.[name];
    if (!old || cur.error || old.error) continue;
    const recent = Array.isArray(old.recent) ? old.recent : [];
    if (recent.length) {
      old.ttfbMs = median(recent.map(r => r.ttfbMs));
      old.loadMs = median(recent.map(r => r.loadMs));
    }
    for (const k of ['ttfbMs', 'loadMs', 'lcpMs']) {
      if (
        cur[k] && old[k] &&
        cur[k] > old[k] * (1 + REGRESS_PCT) &&
        cur[k] - old[k] > ABS_FLOOR_MS
      ) {
        regressions.push(`${name}.${k}: ${old[k]} -> ${cur[k]} (+${Math.round((cur[k] / old[k] - 1) * 100)}%)`);
      }
    }
    if (cur.bytes && old.bytes && cur.bytes > old.bytes * 1.5) {
      regressions.push(`${name}.bytes: ${old.bytes} -> ${cur.bytes} (payload bloat)`);
    }
  }
} catch { /* first run: no baseline yet */ }

// Record this run in the rolling window (only for surfaces that measured OK).
try {
  const prev = JSON.parse(readFileSync(OUT, 'utf8'));
  for (const [name, cur] of Object.entries(results.surfaces)) {
    if (cur.error) continue;
    const prevRecent = Array.isArray(prev.surfaces?.[name]?.recent) ? prev.surfaces[name].recent : [];
    cur.recent = [...prevRecent, { ttfbMs: cur.ttfbMs, loadMs: cur.loadMs }].slice(-HISTORY_RUNS);
  }
} catch { /* first run */ }

// The rolling window ALWAYS advances (2026-11-18): this box runs other
// workloads at load ~10-12 for hours, and a window that only recorded clean
// runs never adapted — every pass flagged the same loadMs until the box went
// quiet. The comparison still uses the PREVIOUS window (recent, without this
// run), so a single spike flags once and a sustained shift is absorbed after a
// few runs; the first run of a shift is what gets reported.
// SUSTAINED, not one-off (2026-11-18): a single contended minute on this
// shared box still produced a 47 -> 177 ms load spike that cleared on the next
// run. A metric is reported only when it ALSO tripped on the previous run;
// the current flags are stored so the next pass can tell a spike from a slide.
//
// ORDER MATTERS (fixed 2026-11-18): the flags must be computed and attached to
// `results` BEFORE the baseline is written. The write used to happen first, so
// every run read back a file with no `flags` field, prevFlags was always {},
// and EVERY regression was classified as a one-off spike and suppressed — the
// gate could never fire, and "NO REGRESSIONS" was guaranteed.
try {
  const prevFile = JSON.parse(readFileSync(OUT, 'utf8'));
  const prevFlags = prevFile.flags || {};
  const curFlags = {};
  for (const r of regressions) curFlags[r.split(':')[0]] = true;
  // A HARD CEILING is not a noisy timing sample: it is an absolute limit, so
  // it reports on the FIRST breach. Only the baseline-diff metrics get the
  // sustained-twice treatment.
  const isCeiling = (r) => r.startsWith('chatFirstTurn.firstTextMs:');
  const sustained = regressions.filter(r => isCeiling(r) || prevFlags[r.split(':')[0]]);
  const spikes = regressions.filter(r => !isCeiling(r) && !prevFlags[r.split(':')[0]]);
  results.flags = curFlags;
  if (spikes.length) console.error('SPIKES (not reported — single run):\n' + spikes.join('\n'));
  regressions = sustained;
} catch { /* first run: nothing to compare */ }
writeFileSync(OUT, JSON.stringify(results, null, 1));

if (regressions.length) {
  console.error('REGRESSIONS:\n' + regressions.join('\n'));
  console.log(JSON.stringify(results, null, 1));
  process.exit(1);
}
console.log(JSON.stringify(results, null, 1));
console.log('NO REGRESSIONS vs baseline');
