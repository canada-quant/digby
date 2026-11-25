#!/usr/bin/env node
'use strict';
/**
 * Time-zone data check for the files in this directory.
 *
 * WHY THESE FILES EXIST. Node carries its own copy of the time-zone database
 * and the copy is fixed on the day a Node release is cut. Node 20 stopped at
 * 2025c. In 2026 British Columbia, Alberta, Manitoba and the western Northwest
 * Territories stopped changing their clocks (2026e), so from 2026-11-01 a
 * server on Node 20 was ONE HOUR BEHIND for every user there — in the chat's
 * date block, scheduled "8 am" runs, the home calendar and the location block.
 * Measured on production 2026-11-25 01:41Z: a visitor in Victoria was told
 * 5:41 pm when their own devices said 6:41 pm.
 *
 * HOW THE OVERRIDE WORKS. The time-zone library inside Node (ICU) reads the
 * environment variable ICU_TIMEZONE_FILES_DIR and loads the four `.res` files
 * it finds there in place of its built-in copy. The Dockerfile sets that
 * variable to this directory. A missing or unreadable file makes ICU fall back
 * to the built-in copy — stale again, silently — which is why this check runs
 * at image-build time and FAILS THE BUILD when the files do not take effect.
 * It is deterministic (no network): it can only fail when someone changes the
 * base image or these files, which is the moment a person is looking.
 *
 * THE OVERRIDE RETIRES ITSELF. The files win over the built-in copy even when
 * the built-in copy is NEWER. So when the base image moves to a Node that
 * already ships this version or a later one, `--prune` deletes the `.res`
 * files and ICU uses Node's own data. Nobody has to remember to remove them.
 *
 * Usage:
 *   node verify.cjs           report only (exit 1 when the override is needed
 *                             and does not work)
 *   node verify.cjs --prune   the same, and delete the files when this Node's
 *                             own data is as new or newer (image build)
 *
 * To refresh for a new time-zone release: see README.md in this directory.
 */
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DIR = __dirname;
const PRUNE = process.argv.includes('--prune');

/** Runs in a child so the environment variable is read at process start. */
const PROBE = `
const expect = JSON.parse(process.argv[1]);
const offsetMinutes = (zone, iso) => {
  const d = new Date(iso);
  const p = {};
  for (const x of new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(d)) p[x.type] = x.value;
  return Math.round((Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - d.getTime()) / 60000);
};
process.stdout.write(JSON.stringify({ tz: process.versions.tz, got: expect.map(e => offsetMinutes(e.zone, e.at)) }));
`;

function fail(message) {
  console.error(`[icu-tz] FAILED: ${message}`);
  process.exit(1);
}

function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(DIR, 'manifest.json'), 'utf8'));
  const files = Object.keys(manifest.sha256);

  // What this Node ships on its own, with the override switched off.
  const bare = { ...process.env };
  delete bare.ICU_TIMEZONE_FILES_DIR;
  const bundled = execFileSync(process.execPath, ['-p', 'process.versions.tz'], { env: bare, encoding: 'utf8' }).trim();

  // Versions are a year and a letter ("2025c" < "2026e"): plain string order.
  if (bundled >= manifest.tzdata) {
    if (PRUNE) for (const f of files) fs.rmSync(path.join(DIR, f), { force: true });
    console.log(`[icu-tz] this Node ships time-zone data ${bundled}, as new as the override (${manifest.tzdata}) — override ${PRUNE ? 'removed' : 'not needed'}; Node's own data is used.`);
    return;
  }

  for (const f of files) {
    const file = path.join(DIR, f);
    if (!fs.existsSync(file)) fail(`${f} is missing from ${DIR}`);
    const sum = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (sum !== manifest.sha256[f]) fail(`${f} does not match its recorded checksum (got ${sum})`);
  }

  const withOverride = { ...process.env, ICU_TIMEZONE_FILES_DIR: DIR };
  const out = JSON.parse(execFileSync(process.execPath, ['-e', PROBE, JSON.stringify(manifest.expect)], { env: withOverride, encoding: 'utf8' }));
  if (out.tz !== manifest.tzdata) {
    fail(`the override did not take effect — this Node reports time-zone data ${out.tz}, expected ${manifest.tzdata} (built-in: ${bundled}). Users in zones that changed since ${bundled} would get the wrong local time.`);
  }
  manifest.expect.forEach((e, i) => {
    if (out.got[i] !== e.offsetMinutes) fail(`${e.zone} at ${e.at} is UTC${out.got[i] >= 0 ? '+' : ''}${out.got[i] / 60}h, expected UTC${e.offsetMinutes >= 0 ? '+' : ''}${e.offsetMinutes / 60}h`);
  });
  console.log(`[icu-tz] time-zone data ${manifest.tzdata} is in effect (this Node's own copy is ${bundled}); ${manifest.expect.length} zone checks passed.`);
}

main();
