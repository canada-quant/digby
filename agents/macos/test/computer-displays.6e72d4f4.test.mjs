/**
 * 6e72d4f4 — computer_task must enumerate ALL displays and let the capture
 * target be selected (multi-display Mac).
 *
 * Everything that decides what leaves the agent is pure TypeScript, pinned
 * here on Linux:
 *   (a) parseCaptureTarget: the computer_screenshot `captureDisplay` param —
 *       keywords, 1-based index (number / numeric string), app-or-window NAME,
 *       and the rejects (empty, 0, negative, objects);
 *   (b) frontmostWindowOffTopology: the LIVE incident replay — the topology
 *       listed ONLY the external DELL (displays=1) while the frontmost
 *       window sat on the unlisted built-in → the silent-wallpaper signal
 *       that focusSplit could not fire (frontmostWindowDisplayId resolves
 *       to null when the window is not in the list);
 *   (c) the capture decision with a per-call override: index forces that
 *       display, keywords force their source, and a name resolves to the
 *       display owning the matching window's center;
 *   (d) structural pins: the built screenshot path attaches the FULL display
 *       list + frontmostWindowFrame + captureWarning, the JXA runner ships
 *       the window_display action, index.ts threads the param, and the
 *       agent version is 0.9.32 (the dispatch floor the backend gates on).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..');
const {
  parseCaptureTarget, frontmostWindowOffTopology, chooseCaptureDisplay, displayContaining, normalizeTopology,
} = await import(join(pkgRoot, 'dist', 'computer.js'));

// The LIVE incident topology (ticket 6e72d4f4, mac-host, agent 0.9.29):
// the JXA probe enumerated ONLY the external DELL — displays=1 — while the
// frontmost window (Terminal) lived on the unlisted built-in panel.
const DELL = { id: 2, index: 1, x: 0, y: 0, width: 1920, height: 1080, pixelWidth: 3840, pixelHeight: 2160, name: 'DELL U2723QE' };
const BUILTIN = { id: 1, index: 2, x: 1920, y: 0, width: 1512, height: 982, pixelWidth: 3024, pixelHeight: 1964, name: 'Built-in Retina' };

// ── (a) parseCaptureTarget ────────────────────────────────────────────────────

test('keywords pass through as keyword targets', () => {
  for (const k of ['auto', 'main', 'frontmost', 'pointer', 'MAIN', ' Frontmost ']) {
    const r = parseCaptureTarget(k);
    assert.equal(r?.kind, 'keyword', `${k} → keyword`);
    if (r?.kind === 'keyword') assert.equal(r.mode, k.trim().toLowerCase());
  }
});

test('numbers and numeric strings are 1-based display indexes', () => {
  assert.deepEqual(parseCaptureTarget(2), { kind: 'index', index: 2 });
  assert.deepEqual(parseCaptureTarget('2'), { kind: 'index', index: 2 });
  assert.deepEqual(parseCaptureTarget(' 3 '), { kind: 'index', index: 3 });
});

test('any other non-empty string is an app/window NAME', () => {
  assert.deepEqual(parseCaptureTarget('System Settings'), { kind: 'name', name: 'System Settings' });
  assert.deepEqual(parseCaptureTarget('Privacy & Security'), { kind: 'name', name: 'Privacy & Security' });
});

test('rejects: absent/empty mean NO request; invalid values are LOUD (review M1), not silent', () => {
  // absent/empty → null (the env default applies — the legacy param-less path)
  for (const none of [undefined, null, '', '   ']) {
    assert.equal(parseCaptureTarget(none), null, `${JSON.stringify(none)} → null`);
  }
  // invalid targets → {kind:'invalid'} so the capture WARNS instead of
  // silently serving the default (the incident's own failure class — a model
  // that asked for display 0 must be told, not shown wallpaper).
  for (const bad of [0, -1, '0', '-2', '1.5', 1.5, { window: 'x' }, ['x']]) {
    const r = parseCaptureTarget(bad);
    assert.equal(r?.kind, 'invalid', `${JSON.stringify(bad)} → invalid`);
  }
});

// ── (b) frontmostWindowOffTopology — the live incident's silent-wallpaper ─────

test('incident replay: the ONLY enumerated display is the DELL, the frontmost window is on the unlisted built-in → off-topology', () => {
  // Terminal's window on the built-in, which the topology never listed.
  const onUnlisted = { app: 'Terminal', window: 'zsh', x: 1920, y: 100, w: 800, h: 600 };
  assert.equal(frontmostWindowOffTopology([DELL], onUnlisted), true);
  // The same window IS covered once the built-in is enumerated (post-fix agent).
  assert.equal(frontmostWindowOffTopology([DELL, BUILTIN], onUnlisted), false);
});

test('unknown geometry never convicts: no frame, partial frame, zero-size, empty list', () => {
  assert.equal(frontmostWindowOffTopology([DELL], null), false);
  assert.equal(frontmostWindowOffTopology([DELL], undefined), false);
  assert.equal(frontmostWindowOffTopology([DELL], { app: 'Terminal' }), false);
  assert.equal(frontmostWindowOffTopology([DELL], { x: 1920, y: 100 }), false);
  assert.equal(frontmostWindowOffTopology([DELL], { x: 5000, y: 100, w: 0, h: 600 }), false);
  assert.equal(frontmostWindowOffTopology([], { x: 5, y: 5, w: 10, h: 10 }), false);
});

// ── (c) the capture decision under a per-call override ─────────────────────────

test('index override forces that display even when the frontmost window owns another', () => {
  const topo = { main: 2, displays: [DELL, BUILTIN], pointer: null, frontWindow: { app: 'Terminal', window: 'zsh', x: 2100, y: 100, w: 800, h: 600 }, hidIdleRaw: null };
  const r = chooseCaptureDisplay(topo, 1); // force the DELL
  assert.equal(r.display.id, DELL.id);
  assert.equal(r.reason, 'override');
  // the frontmost facts still ride along for the split notice
  assert.equal(r.frontmostWindowDisplayId, BUILTIN.id);
});

test('frontmost keyword override captures the frontmost window\'s display', () => {
  const topo = { main: 2, displays: [DELL, BUILTIN], pointer: null, frontWindow: { app: 'System Settings', window: 'Privacy & Security', x: 2100, y: 100, w: 800, h: 600 }, hidIdleRaw: null };
  const r = chooseCaptureDisplay(topo, 'frontmost');
  assert.equal(r.display.id, BUILTIN.id);
  assert.equal(r.reason, 'frontmost');
});

test('a NAME target resolves to the display owning the matching window\'s center (the incident\'s ASK)', () => {
  // The caller asks for the display "Privacy & Security" is on; the window
  // frame (from the window_display probe) sits on the built-in.
  const window = { app: 'System Settings', window: 'Privacy & Security', x: 2100, y: 100, w: 800, h: 600 };
  const d = displayContaining([DELL, BUILTIN], window.x + window.w / 2, window.y + window.h / 2);
  assert.ok(d);
  const r = chooseCaptureDisplay({ main: 2, displays: [DELL, BUILTIN], pointer: null, frontWindow: null, hidIdleRaw: null }, d.index);
  assert.equal(r.reason, 'override');
  assert.equal(r.display.id, BUILTIN.id);
});

test('normalizeTopology keeps the full list (both displays, numbers coerced)', () => {
  const topo = normalizeTopology({
    main: '2',
    displays: [
      { id: '2', index: '1', x: '0', y: '0', width: '1920', height: '1080', pixelWidth: '3840', pixelHeight: '2160', name: 'DELL U2723QE' },
      { id: '1', index: '2', x: '1920', y: '0', width: '1512', height: '982', pixelWidth: '3024', pixelHeight: '1964', scale: '2', name: 'Built-in Retina' },
    ],
    pointer: { x: '5', y: '5' },
    frontWindow: { app: 'Terminal', window: 'zsh', x: '1920', y: '100', w: '800', h: '600' },
    hidIdleRaw: '12',
  });
  assert.ok(topo);
  assert.equal(topo.displays.length, 2);
  assert.equal(topo.displays[0].id, 2);
  assert.equal(topo.displays[1].pixelWidth, 3024);
  assert.equal(topo.displays[1].scale, 2);
});

// ── (d) structural pins ───────────────────────────────────────────────────────

const src = (p) => readFileSync(join(pkgRoot, 'src', p), 'utf8');
const computerTs = src('computer.ts');
const indexTs = src('index.ts');
const pkgJson = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));

test('the screenshot observation enumerates EVERY display + the frontmost window frame + the warning', () => {
  // The return payload must carry the full list (not just displayCount) and
  // the off-topology warning, so the backend can surface them.
  assert.match(computerTs, /displays: topo\.displays\.map\(\(d\) => \(\{/);
  assert.match(computerTs, /frontmostWindowFrame: \{ x: probedFront\.x, y: probedFront\.y, w: probedFront\.w, h: probedFront\.h \}/);
  assert.match(computerTs, /captureWarning \? \{ captureWarning \}/);
  assert.match(computerTs, /frontmostWindowOffTopology\(topo\?\.displays \|\| \[\], probedFront\)/);
});

test('screenshot() accepts the per-call captureDisplay option and the JXA ships window_display', () => {
  assert.match(computerTs, /export async function screenshot\(opts\?: \{ captureDisplay\?: unknown \}\): Promise<Observation>/);
  assert.match(computerTs, /parseCaptureTarget\(opts\?\.captureDisplay\)/);
  assert.match(computerTs, /action === 'window_display'/);
  assert.match(computerTs, /findNamedWindow\(targetRequest\.name\)/);
});

test('the agent dispatch threads the captureDisplay param to computer.screenshot', () => {
  assert.match(indexTs, /case 'computer_screenshot':/);
  assert.match(indexTs, /computer\.screenshot\(params\.captureDisplay !== undefined \? \{ captureDisplay: params\.captureDisplay \} : undefined\)/);
});

test('agent version is 0.9.47 — above the backend CAPTURE_TARGET_DISPATCH_MIN_AGENT_VERSION floor (0.9.31), tree current', () => {
  // 2f775bfa (0.9.32): the tree moved past the 0.9.31 dispatch floor — the
  // floor in computer.ts is unchanged; this pin keeps the tree's own version
  // honest so a downgrade below the floor cannot slip in.
  // c3c85c5b (0.9.35, merged onto the 0.9.34 tunnel-producer base): version lockstep — the
  // doctor/control-socket release rides on top of a52f7c08's 0.9.33.
  assert.equal(pkgJson.version, '0.9.47');
});

test('the env default still governs when no per-call target arrives (old backends byte-identical)', () => {
  // parseCaptureTarget(undefined) → null → the env path decides, exactly the
  // pre-0.9.32 behavior for every dispatch without the param.
  assert.equal(parseCaptureTarget(undefined), null);
  const envDefault = chooseCaptureDisplay({ main: 1, displays: [DELL, BUILTIN], pointer: null, frontWindow: null, hidIdleRaw: null }, 'auto');
  assert.equal(envDefault.reason, 'main');
});
