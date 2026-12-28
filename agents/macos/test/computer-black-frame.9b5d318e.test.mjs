/**
 * 9b5d318e — solid-black frames on an unattended-ready Mac after idle display
 * sleep. The agent must (a) serve the LIT re-capture after the wake nudge
 * instead of the stale black first frame, and (b) never convict a missing
 * Screen Recording grant when macOS says the display is merely asleep.
 *
 * The pure verdicts run here on Linux; the live capture path is pinned on
 * its wiring (it needs a real Mac + screencapture).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import { solidAfterWakeVerdict, parseDisplayAsleep, convictAfterCorroboration, solidFrameAfterWake, asleepQueryDisplayId, displayAsleepQuery, attributeCapturedDisplay } from '../dist/computer.js';

const here = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(here, '..', 'src', 'computer.ts'), 'utf8');

test('9b5d318e replay: a lit re-capture after the wake nudge wins — the stale black frame is replaced', () => {
  assert.equal(solidAfterWakeVerdict(false, true), 'lit');
  assert.equal(solidAfterWakeVerdict(false, null), 'lit');
});

test('9b5d318e: still solid + macOS says the display is asleep ⇒ asleep, NOT a permission conviction', () => {
  assert.equal(solidAfterWakeVerdict(true, true), 'asleep');
  assert.equal(convictAfterCorroboration(true, true), true, 'the old corroboration rule is untouched — the caller decides with the power reading');
});

test('9b5d318e: an unreadable power state keeps the pre-fix behaviour (unknown → the corroborated conviction path)', () => {
  assert.equal(solidAfterWakeVerdict(true, null), 'unknown');
  assert.equal(solidAfterWakeVerdict(null, null), 'unknown');
  assert.equal(solidAfterWakeVerdict(null, true), 'asleep');
});

test('9b5d318e: parseDisplayAsleep accepts ONLY an explicit boolean', () => {
  assert.equal(parseDisplayAsleep('{"asleep":true}'), true);
  assert.equal(parseDisplayAsleep('{"asleep":false}'), false);
  assert.equal(parseDisplayAsleep('{"asleep":null}'), null);
  assert.equal(parseDisplayAsleep(''), null);
  assert.equal(parseDisplayAsleep('not json'), null);
  assert.equal(parseDisplayAsleep('{"asleep":"yes"}'), null);
});

test('9b5d318e wiring: the live screenshot path re-captures after the nudge and asks CGDisplayIsAsleep before a conviction', () => {
  assert.match(src, /const recapture = await recaptureAfterWake\(png, displayIndex\)/);
  assert.match(src, /async function recaptureAfterWake/);
  assert.match(src, /async function displayAsleepNow/);
  assert.match(src, /CGDisplayIsAsleep/);
  // the sr-probe path refuses the same conviction
  assert.match(src, /sr-probe: two solid frames but the display is ASLEEP/);
  // The asleep branch returns the frame with a warning; the conviction stays
  // reachable ONLY after the power reading.
  const asleepIdx = src.indexOf("is ASLEEP (CGDisplayIsAsleep) — serving the frame");
  const convictIdx = src.indexOf("return permissionBlock(['screen'], { solidCapture: true });", src.indexOf('const recapture = await recaptureAfterWake'));
  assert.ok(asleepIdx > 0 && convictIdx > asleepIdx, 'the asleep branch precedes the conviction');
  assert.match(src, /NOT a missing Screen Recording permission/);
});

// ── Multi-display coverage (conductor review on upstream, comment 7660418608) ──
// The asleep reading must be about the display ACTUALLY captured, and must be
// taken whenever the target re-capture is still solid — not only when the
// main-display corroboration frame is solid too.

test('multi-display: the asleep query names the CAPTURED display id, and falls back to main only with no valid id', () => {
  assert.deepEqual(asleepQueryDisplayId({ id: 69675 }), 69675, 'the chosen (captured) display id is the one queried');
  assert.equal(asleepQueryDisplayId(null), null, 'no topology (legacy capture) ⇒ main');
  assert.equal(asleepQueryDisplayId(undefined), null);
  assert.equal(asleepQueryDisplayId({ id: 0 }), null, 'an unknown id is not a display');
  assert.equal(asleepQueryDisplayId({ id: NaN }), null);
  assert.equal(asleepQueryDisplayId({ id: 1.5 }), null);
  assert.match(displayAsleepQuery(69675), /CGDisplayIsAsleep\(69675\)/, 'the JXA queries the given display id');
  assert.ok(!displayAsleepQuery(69675).includes('CGMainDisplayID'), 'a captured display never falls back to the main id');
  assert.match(displayAsleepQuery(null), /CGDisplayIsAsleep\(\$\.CGMainDisplayID\(\)\)/, 'null ⇒ the main display (the pre-fix query)');
});

test('multi-display: target asleep + MAIN display shows content ⇒ asleep warning, not a silent black frame', () => {
  // recapture solid, the captured display asleep, the main-display corroboration frame has content.
  assert.equal(solidFrameAfterWake(true, true, false), 'asleep');
  assert.equal(solidFrameAfterWake(null, true, false), 'asleep', 'an unreadable re-capture + asleep is still not a conviction');
});

test('multi-display: target asleep + MAIN display also solid ⇒ asleep warning, NOT a permission conviction', () => {
  assert.equal(solidFrameAfterWake(true, true, true), 'asleep');
  assert.equal(solidFrameAfterWake(null, true, true), 'asleep');
});

test('multi-display: the captured display is awake ⇒ the pre-fix corroboration rule is untouched', () => {
  assert.equal(solidFrameAfterWake(true, false, true), 'convict', 'both solid and awake ⇒ missing grant');
  assert.equal(solidFrameAfterWake(null, null, true), 'convict', 'unreadable power state keeps the corroborated conviction');
  assert.equal(solidFrameAfterWake(true, false, false), 'serve', 'main has content ⇒ not corroborated, serve the frame');
  assert.equal(solidFrameAfterWake(true, null, null), 'serve');
  assert.equal(solidFrameAfterWake(false, true, true), 'lit', 'a lit re-capture wins over everything');
});

test('multi-display wiring: the screenshot path queries the CHOSEN display and decides on EVERY solid re-capture', () => {
  const start = src.indexOf('const recapture = await recaptureAfterWake(png, displayIndex)');
  const end = src.indexOf("noteCaptureResult(true);\n    // (The pixel-size honesty check ran above", start);
  const block = src.slice(start, end);
  assert.ok(start > 0 && end > start, 'the post-wake block is found');
  assert.match(block, /const asleep = await displayAsleepNow\(asleepQueryDisplayId\(chosen\)\)/, 'the asleep reading is for the display actually captured');
  assert.match(block, /const decision = solidFrameAfterWake\(recapture, asleep, second, live\.live\)/);
  assert.ok(!block.includes('displayAsleepNow()'), 'the screenshot path never asks about the main display');
  // The asleep reading is NOT gated on the corroboration conviction: the query
  // sits at the top of the not-lit branch, ahead of any convict test.
  assert.ok(block.indexOf('displayAsleepNow(') < block.indexOf("decision === 'convict'"), 'the power reading precedes the conviction');
  const braces = block.slice(block.indexOf("if (afterWake === 'lit')"));
  assert.match(braces, /if \(afterWake === 'lit'\) \{[\s\S]*?\n      \} else \{\n[\s\S]*?displayAsleepNow\(/, 'every non-lit re-capture takes the power reading');
  // The main-display query survives only where it belongs: the sr-probe, which captures main.
  assert.match(src, /if \(convictAfterCorroboration\(first, second\)\) \{[\s\S]{0,600}?displayAsleepNow\(\)[\s\S]{0,700}?noteCaptureResult\(false\);\s*\n\s*return false;/);
});

test('multi-display wiring: the query is a JXA boolean read for exactly one display (no interpolation surface)', () => {
  assert.match(displayAsleepQuery(7), /^ObjC\.import\('CoreGraphics'\); ObjC\.import\('AppKit'\); var a = null; try \{ a = !!\$\.CGDisplayIsAsleep\(7\); \} catch \(e\) \{\} JSON\.stringify\(\{ asleep: a \}\);$/, 'imports CoreGraphics AND AppKit (the macOS 26 bridge convention of JXA_RUNNER)');
  assert.equal(displayAsleepQuery(null), "ObjC.import('CoreGraphics'); ObjC.import('AppKit'); var a = null; try { a = !!$.CGDisplayIsAsleep($.CGMainDisplayID()); } catch (e) {} JSON.stringify({ asleep: a });");
});
// Swapped -D ordering (conductor review round 2 on upstream, defect 1): display A
// was requested (awake) but screencapture returned display B (asleep, another
// pixel size). The power reading must be B's.
const A = { id: 69675, index: 1, x: 0, y: 0, width: 2560, height: 1440, pixelWidth: 2560, pixelHeight: 1440, scale: 1, name: 'A' };
const B = { id: 70001, index: 2, x: 2560, y: 0, width: 1920, height: 1080, pixelWidth: 1920, pixelHeight: 1080, scale: 1, name: 'B' };
const frameOfB = { width: 1920, height: 1080 };

test('swapped -D ordering: a frame sized like B is attributed to B, and the asleep query names B — never the requested A', () => {
  const attributed = attributeCapturedDisplay([A, B], A, frameOfB);
  assert.equal(attributed.how, 'reattributed');
  assert.equal(attributed.display.id, B.id);
  assert.equal(asleepQueryDisplayId(attributed.display), B.id, 'the reading is for the display that produced the pixels');
  assert.ok(!displayAsleepQuery(asleepQueryDisplayId(attributed.display)).includes('69675'), 'requested A is not queried');
  // B asleep, A's corroboration frame solid ⇒ previously a permission conviction.
  assert.equal(solidFrameAfterWake(true, true, true), 'asleep');
  // B asleep, A lit ⇒ previously B's black frame served with no warning.
  assert.equal(solidFrameAfterWake(true, true, false), 'asleep');
  // A correctly attributed and awake ⇒ the conviction rule is untouched.
  assert.equal(asleepQueryDisplayId(attributeCapturedDisplay([A, B], A, { width: 2560, height: 1440 }).display), A.id);
  assert.equal(solidFrameAfterWake(true, false, true), 'convict');
});

test('swapped -D ordering wiring: attribution precedes the asleep query, the conviction return and the served frame', () => {
  const call = src.indexOf('    attributeFrame(false);');
  const query = src.indexOf('const asleep = await displayAsleepNow(asleepQueryDisplayId(chosen))');
  const convict = src.indexOf("        } else if (decision === 'convict') {", query);
  const sips = src.indexOf("    await runFile('sips', ['-s', 'format', 'jpeg'");
  const fn = src.indexOf('export async function screenshot(');
  assert.ok(fn > 0 && fn < call && call < query && query < convict && convict < sips, 'attribution → asleep query → convict return → serve, in that order');
  assert.match(src.slice(src.indexOf('const attributeFrame = (recheck: boolean): void => {'), query), /if \(attributed\.how === 'reattributed'\) \{[\s\S]{0,600}?chosen = actual;/, 'the re-attributed display replaces `chosen` before the query reads it');
  assert.equal(src.split('attributeFrame(false);').length - 1, 1, 'exactly one pre-decision attribution');
  assert.equal(src.split(':reattributed`').length - 1, 1, 'the re-attribution lives in one place (no post-decision copy)');
});

test('pre-existing captureWarning: the asleep diagnosis is APPENDED, never dropped', () => {
  const at = src.indexOf('captureWarning = captureWarning ? `${captureWarning}. ALSO: ${asleepNote}` : asleepNote;');
  assert.ok(at > 0, 'the asleep note appends to an existing warning');
  assert.ok(!src.includes("captureWarning = 'the Mac\\'s display is ASLEEP"), 'no gated assignment survives');
  const before = 'capture display 0 is not a valid capture target (use \'auto\', \'main\', \'frontmost\', \'pointer\', a display index of 1 or more, or an app/window name) — capturing the default display instead';
  const asleepNote = 'the Mac\'s display (display 70001) is ASLEEP (idle past its display-sleep timer) — this black frame is a sleeping display, NOT a missing Screen Recording permission. Do NOT send the user to System Settings; the agent already nudged the display awake (caffeinate -u) and will keep doing so on each capture.';
  const merged = before ? `${before}. ALSO: ${asleepNote}` : asleepNote;
  assert.ok(merged.includes('not a valid capture target') && merged.includes('is ASLEEP'), 'both the invalid-target warning and the diagnosis reach the model');
  assert.match(src, /\.\.\.\(captureWarning \? \{ captureWarning \} : \{\}\),/, 'the merged warning is what the result carries');
});

// ── 0.9.45 residual (ticket item 2): a live non-loginwindow AX tree forbids
// the permission conviction. The incident: display awake per CG, frame black,
// Firefox's tree readable ⇒ the 0.9.45 rule still convicted a missing grant.
import { axTreeReadable } from '../dist/computer.js';

test('0.9.45 replay: both frames solid, display awake per CG, live app tree ⇒ unverified, NOT a permission conviction', () => {
  for (const recapture of [true, null]) {
    assert.equal(solidFrameAfterWake(recapture, false, true, true), 'unverified', `recapture=${recapture}`);
  }
  // unreadable power state + live tree ⇒ still no conviction
  assert.equal(solidFrameAfterWake(true, null, true, true), 'unverified');
});

test('0.9.45: the asleep and lit verdicts are unchanged by the AX reading', () => {
  assert.equal(solidFrameAfterWake(false, false, true, true), 'lit');
  assert.equal(solidFrameAfterWake(true, true, true, true), 'asleep');
});

test('0.9.45: no live tree keeps the earlier rule — a genuine grant miss is still convicted', () => {
  assert.equal(solidFrameAfterWake(true, false, true, false), 'convict');
  assert.equal(solidFrameAfterWake(null, null, true, false), 'convict');
  assert.equal(solidFrameAfterWake(true, false, true), 'convict', 'AX not read (null) keeps the pre-0.9.45 rule');
  assert.equal(solidFrameAfterWake(true, false, true, null), 'convict');
  assert.equal(solidFrameAfterWake(true, false, false, true), 'serve', 'not corroborated ⇒ serve, whatever AX says');
});

test('0.9.45: axTreeReadable accepts only a non-empty tree from a non-loginwindow app', () => {
  const tree = (app) => ({ kind: 'elements', elements: [{ role: 'AXButton' }], app });
  assert.equal(axTreeReadable(tree('Firefox')), true);
  assert.equal(axTreeReadable({ kind: 'elements', elements: [{}] }), false, 'no app name is not evidence of a live app');
  assert.equal(axTreeReadable(tree('  ')), false, 'a blank app name');
  assert.equal(axTreeReadable(tree('loginwindow')), false);
  assert.equal(axTreeReadable(tree('Login Window')), false);
  assert.equal(axTreeReadable(tree('Lock Screen')), false);
  assert.equal(axTreeReadable(tree('ScreenSaverEngine'.replace('Engine', ' Saver'))), false);
  assert.equal(axTreeReadable(tree('Firefox'.replace('Firefox', 'loginwindow'))), false);
  assert.equal(axTreeReadable({ kind: 'elements', elements: [], app: 'Firefox' }), false, 'an empty tree is not a live session');
  assert.equal(axTreeReadable({ kind: 'unavailable', reason: 'not_trusted' }), false);
  assert.equal(axTreeReadable(null), false);
  assert.equal(axTreeReadable(undefined), false);
});

test('0.9.45: the unverified warning names an awake display and an undetermined power state differently', () => {
  assert.match(src, /const power = asleep === false \? 'although macOS reports it awake' : 'and its display power state could not be determined';/);
});

test('0.9.45 wiring: the live path reads the tree only before a conviction and serves a warning instead', () => {
  assert.match(src, /async function axTreeLiveNow/);
  assert.match(src, /const live = asleep === true \|\| !convictAfterCorroboration\(true, second\) \? \{ live: false \} : await axTreeLiveNow\(\);\s*\n\s*const decision = solidFrameAfterWake\(recapture, asleep, second, live\.live\);/);
  // the unverified frame neither proves the grant nor a miss: the capture-truth latch is left untouched
  assert.match(src, /servedUnverified = true;\s*\n\s*\} else if \(decision === 'asleep'\)/);
  assert.match(src, /if \(!servedUnverified\) noteCaptureResult\(true\);/);
  assert.match(src, /if \(decision === 'unverified'\) \{[\s\S]{0,2500}?const unverifiedNote = `[\s\S]{0,600}?NOT a diagnosis of a missing Screen Recording permission/);
  assert.match(src, /captureWarning = captureWarning \? `\$\{captureWarning\}\. ALSO: \$\{unverifiedNote\}` : unverifiedNote;/);
  // the unverified branch precedes the conviction, which stays reachable only without a live tree
  const unverifiedIdx = src.indexOf("if (decision === 'unverified')");
  const convictIdx = src.indexOf("return permissionBlock(['screen'], { solidCapture: true });", src.indexOf('const recapture = await recaptureAfterWake'));
  assert.ok(unverifiedIdx > 0 && convictIdx > unverifiedIdx);
  // the sr-probe path is NOT given the AX exemption: a true there would advertise sr:true
  assert.ok(!/sr-probe: two solid frames but the app/.test(src));
});
