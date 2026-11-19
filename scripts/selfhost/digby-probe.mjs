#!/usr/bin/env node
/**
 * Digby latency probe — measures the REAL user-visible performance of the
 * live self-host UI every maintenance pass, so regressions are caught by
 * DIFFING against the previous baseline instead of by eyeballing logs.
 *
 * Usage:  node digby-probe.mjs <baseline.json>   (writes the new baseline to the
 *         same path and prints a human-readable diff; exit 1 on regression)
 *
 * FAIL-CLOSED (review r1-major-2): if every surface fails to measure, or the
 * authenticated API probe or the first-turn observation errors, the probe
 * exits 1 — a site that is DOWN must never report "NO REGRESSIONS". The
 * decision logic (aggregation, regression diff, sustained-twice filter,
 * sweep safety) lives in ./digby-probe-logic.mjs so CI pins it.
 *
 * All instance specifics come from ENV (r1-major-3): this directory is
 * served publicly from main (install-smoke.yml curls
 * .../main/scripts/selfhost/install.sh), so no URLs, emails, box paths or
 * other owner deployment details are hardcoded here. The maintenance runner
 * (digby-maintenance.sh) sets the env from its own (gitignored) instance
 * config before invoking the probe.
 *
 * Measures, per surface:
 *   - TTFB (server response start) and full load of the page
 *   - Largest Contentful Paint (the "it feels slow" number)
 *   - total decoded bytes (payload bloat detector)
 * plus API probes: the chat list (the most-hit authenticated call) and the
 * first-turn chat latency, in ONE dedicated chat titled exactly "digby-probe".
 */
import { readFileSync, writeFileSync } from 'node:fs';
import {
  aggregateSurface, surfaceRegressions, classifyRegressions, advanceRecent,
  fatalConditions, sweepableRows, pickProbeChat,
} from './digby-probe-logic.mjs';

const PROBE_TITLE = 'digby-probe';

function requireEnv(name) {
  const v = process.env[name];
  if (!v) {
    console.error('missing required env ' + name + ' — see digby-maintenance.sh for the instance config this probe expects');
    process.exit(2);
  }
  return v;
}
const PLAYWRIGHT = process.env.DIGBY_PLAYWRIGHT || 'playwright';
const { chromium } = await import(PLAYWRIGHT).catch(() => import('playwright'));
const BASE = requireEnv('DIGBY_BASE_URL');
const EMAIL = requireEnv('DIGBY_ADMIN_EMAIL');
// Never a literal: the admin password comes from env or a box-local file,
// never from this (publicly served) script.
const PW = process.env.DIGBY_ADMIN_PW
  || (() => { try { return readFileSync(process.env.DIGBY_ADMIN_PW_FILE || 'ADMIN-PASSWORD.txt', 'utf8').trim(); } catch { return ''; } })();
if (!PW) {
  console.error('missing admin password: set DIGBY_ADMIN_PW or DIGBY_ADMIN_PW_FILE');
  process.exit(2);
}
const OUT = process.argv[2] || process.env.DIGBY_PROBE_BASELINE || 'probe-baseline.json';

const surfaces = [
  { name: 'login', path: '/login' },
  { name: 'home', path: '/' },
  { name: 'account', path: '/account' },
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

async function measure(p, path) {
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

const RUNS = 3;
const PROBE_MSG = 'Probe: reply with one short sentence.';
const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 1440, height: 900 }, ignoreHTTPSErrors: true });
const p = await ctx.newPage();
await installLcpObserver(p);
const results = { when: new Date().toISOString(), surfaces: {}, api: {} };
let regressions = [];

for (const s of surfaces) {
  try {
    const runs = [];
    for (let i = 0; i < RUNS; i++) runs.push(await measure(p, s.path));
    results.surfaces[s.name] = aggregateSurface(runs);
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
  // Status GATES the number (r1-minor-6): a 500 answered in 40 ms is a
  // failure, not a fast sample.
  const okApi = samples.filter(s => s.status >= 200 && s.status < 400);
  if (!okApi.length) {
    results.api['chats'] = { error: 'HTTP ' + samples[0].status };
  } else {
    const minOf = (xs) => { const v = xs.filter(n => typeof n === 'number' && Number.isFinite(n)); return v.length ? Math.min(...v) : null; };
    results.api['chats'] = { status: okApi[0].status, ms: minOf(okApi.map(s => s.ms)), runs: okApi.length };
  }
} catch (e) { results.api['chats'] = { error: String(e).slice(0, 120) }; }

// First-turn chat latency (upstream issues #63/#67) in ONE dedicated chat,
// identified by the id the previous baseline recorded (the backend rewrites
// the title from the first message after every turn, so the title is NOT a
// stable key) with an exact-title match as the first-run fallback.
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
  // The probe chat is PARKED IN THE ARCHIVED VIEW between runs (archive step
  // at the end of this block): archived rows are excluded from the default
  // sidebar list, so the owner never sees the chat accumulating probe turns
  // (owner ask 2026-11-18).
  const live = await listChats(false);
  const parked = await listChats(true);
  const rows = [...live, ...parked];
  let prevProbeId = null;
  try { prevProbeId = JSON.parse(readFileSync(OUT, 'utf8')).api?.probeChat?.id ?? null; } catch { /* first run */ }
  // SAFE SWEEP (r1-major-1): only chats titled EXACTLY "digby-probe" (trimmed,
  // case-insensitive) are ever deleted — the old /probe/i sweep destroyed any
  // owner conversation whose auto-generated title merely mentioned "probe"
  // (DNS probe, space probe…). The probe's own title rewrite always lands on
  // the exact form, so exact matching still cleans up strays this loop left.
  const target = pickProbeChat(rows, prevProbeId, PROBE_TITLE);
  for (const c of sweepableRows(rows, target?.id, PROBE_TITLE)) {
    await api(`/api/crossmodel/chats/${c.id}`, { method: 'DELETE' });
  }
  if (target && String(target.title || '').trim() !== PROBE_TITLE) {
    await api(`/api/crossmodel/chats/${target.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: PROBE_TITLE }),
    });
  }
  if (!target) {
    const created = await api('/api/crossmodel/chats', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: PROBE_TITLE }),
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
    const row = p.getByText(PROBE_TITLE, { exact: true }).first();
    let openedFromSidebar = false;
    if (await row.count()) { await row.click(); await p.waitForTimeout(2000); openedFromSidebar = true; }
    // If the probe chat cannot be opened, ABORT the send: sending into the
    // chatless composer would create a stray VISIBLE chat (the exact symptom
    // this design exists to prevent, r1-minor-7).
    if (openedFromSidebar) {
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
    } else {
      results.api['chatFirstTurn'] = { error: 'probe chat not found in the sidebar' };
    }
    // Keep the dedicated chat findable: title generation rewrites it from the
    // message text on every first turn.
    await p.waitForTimeout(1500);
    await api(`/api/crossmodel/chats/${target.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: PROBE_TITLE }),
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

// diff against baseline (the rolling window and the sustained-twice filter
// live in digby-probe-logic.mjs). The comparison uses the PREVIOUS window,
// so a single spike flags once and a sustained shift is absorbed after a few
// runs; the first run of a shift is what gets reported.
let prevFile = null;
try { prevFile = JSON.parse(readFileSync(OUT, 'utf8')); } catch { /* first run */ }
if (prevFile) {
  for (const [name, cur] of Object.entries(results.surfaces)) {
    regressions.push(...surfaceRegressions(name, cur, prevFile.surfaces?.[name]));
  }
}

// Record this run in the rolling window (only for surfaces that measured OK).
if (prevFile) {
  for (const [name, cur] of Object.entries(results.surfaces)) {
    if (cur.error) continue;
    const prevRecent = Array.isArray(prevFile.surfaces?.[name]?.recent) ? prevFile.surfaces[name].recent : [];
    cur.recent = advanceRecent(prevRecent, cur);
  }
}

// SUSTAINED, not one-off, and FAIL-CLOSED. The flags are computed and
// attached to `results` BEFORE the baseline is written — the write used to
// happen first, so every run read back a file with no `flags` field and
// EVERY regression was classified as a one-off spike (fixed in 3d190c1;
// pinned by digby-probe.test.sh).
const isCeiling = (r) => r.startsWith('chatFirstTurn.firstTextMs:');
const prevFlags = prevFile?.flags || {};
const { curFlags, sustained, spikes } = classifyRegressions(regressions, prevFlags, isCeiling);
results.flags = curFlags;
if (spikes.length) console.error('SPIKES (not reported — single run):\n' + spikes.join('\n'));

// FATAL conditions bypass the sustained filter entirely: they mean the probe
// could not measure, and an unreachable app must not exit 0.
const fatal = fatalConditions(results);
if (fatal.length) {
  for (const f of fatal) console.error('FATAL: ' + f);
  writeFileSync(OUT, JSON.stringify(results, null, 1));
  console.log(JSON.stringify(results, null, 1));
  process.exit(1);
}

writeFileSync(OUT, JSON.stringify(results, null, 1));
if (sustained.length) {
  console.error('REGRESSIONS:\n' + sustained.join('\n'));
  console.log(JSON.stringify(results, null, 1));
  process.exit(1);
}
console.log(JSON.stringify(results, null, 1));
console.log('NO REGRESSIONS vs baseline');
