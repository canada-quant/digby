/**
 * AGT-6 — macOS accessibility elements for computer use (computer-ax.ts).
 *
 * The digby-ax Swift helper (macos-app/Sources/DigbyAX) only runs on a Mac;
 * everything that decides what leaves the agent is pure TypeScript and is
 * pinned here on Linux:
 *   (a) parse + BOUND the helper's output (element cap, text cap, action
 *       whitelist, malformed entries dropped, truncation reported);
 *   (b) PRIVACY: a secure text field never carries a value, whatever the
 *       helper printed;
 *   (c) the no-permission / no-helper / kill-switch fallback adds ONLY the
 *       axStatus line — the screenshot is otherwise unchanged;
 *   (d) element refs and computer_ax_action request validation (id → action
 *       mapping on the agent side, incl. 'click' → locate + a real click);
 *   (e) Retina + multi-display coordinate projection (global points → the
 *       downscaled image's pixels) and the fresh-centre click point;
 *   (f) structural pins: the built screenshot path attaches the AX fields,
 *       the agent dispatches computer_ax_action, and build-app.sh compiles
 *       and signs the helper into the bundled agent.
 *
 * Run: `npm test` in imessage-agent/ (builds dist/ first).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..');
const ax = await import(join(pkgRoot, 'dist', 'computer-ax.js'));
const {
  AX_DEFAULT_LIMITS,
  AX_HARD_LIMITS,
  axLimitsFromEnv,
  axElementsEnabled,
  axChromiumEnabled,
  axHelperCandidates,
  locateAxHelper,
  parseAxTreeOutput,
  sanitizeAxText,
  isSecureAxRole,
  axRef,
  parseAxRef,
  projectFrameToImage,
  frameCentre,
  withImageBoxes,
  axStatusLine,
  axObservationFields,
  readAxElements,
  axTreeArgs,
  parseAxActionRequest,
  axActArgs,
  parseAxActOutput,
  runAxAct,
} = ax;

const helperJson = (over = {}) =>
  JSON.stringify({
    ok: true,
    schema: 1,
    pid: 4242,
    app: 'Safari',
    bundleId: 'com.apple.Safari',
    windowTitle: 'Inbox',
    visited: 120,
    truncated: false,
    elapsedMs: 87,
    elements: [
      { path: 'w.0.3', depth: 2, role: 'AXButton', title: 'Send', frame: { x: 100, y: 200, w: 80, h: 30 }, enabled: true, actions: ['AXPress', 'AXShowMenu'] },
      { path: 'w.0.4', depth: 2, role: 'AXTextField', title: 'To', value: 'pat@example.com', frame: { x: 100, y: 250, w: 300, h: 24 }, enabled: true, focused: true, actions: ['AXConfirm'] },
    ],
    ...over,
  });

// ── (a) parse + bound ────────────────────────────────────────────────────────

test('parses a well-formed tree: refs, roles, frames, actions, app', () => {
  const r = parseAxTreeOutput(helperJson());
  assert.equal(r.ok, true);
  assert.equal(r.pid, 4242);
  assert.equal(r.app, 'Safari');
  assert.equal(r.elements.length, 2);
  assert.deepEqual(r.elements[0], {
    ref: 'ax:4242:w.0.3', role: 'AXButton', title: 'Send', enabled: true, actions: ['AXPress', 'AXShowMenu'],
    frame: { x: 100, y: 200, w: 80, h: 30 },
  });
  assert.equal(r.elements[1].value, 'pat@example.com');
  assert.equal(r.elements[1].focused, true);
  assert.equal(r.truncated, false);
});

test('bounds the element count to limits.maxElements and reports the truncation', () => {
  const many = Array.from({ length: 50 }, (_, i) => ({ path: `w.${i}`, role: 'AXButton', title: `b${i}`, frame: { x: i, y: 0, w: 10, h: 10 }, actions: ['AXPress'] }));
  const r = parseAxTreeOutput(helperJson({ elements: many }), { ...AX_DEFAULT_LIMITS, maxElements: 7 });
  assert.equal(r.elements.length, 7);
  assert.equal(r.truncated, true);
  assert.equal(r.truncatedReason, 'max_elements');
});

test('caps every text field at limits.maxText and strips control characters', () => {
  const long = 'x'.repeat(500);
  const r = parseAxTreeOutput(
    helperJson({ elements: [{ path: 'w.1', role: 'AXStaticText', title: `a\u0000b\nc\t${long}`, value: long, frame: { x: 0, y: 0, w: 5, h: 5 }, actions: [] }] }),
    { ...AX_DEFAULT_LIMITS, maxText: 20 },
  );
  const el = r.elements[0];
  assert.ok(el.title.length <= 20, el.title);
  assert.ok(el.title.startsWith('a b c '), el.title);
  assert.ok(el.title.endsWith('…'));
  assert.ok(el.value.length <= 20);
  assert.equal(sanitizeAxText('   ', 10), undefined);
});

test('drops malformed entries: bad path, no role, zero/absent frame, non-AX actions', () => {
  const r = parseAxTreeOutput(helperJson({
    elements: [
      { path: '../etc', role: 'AXButton', frame: { x: 0, y: 0, w: 5, h: 5 } },
      { path: 'w.1', role: '', frame: { x: 0, y: 0, w: 5, h: 5 } },
      { path: 'w.2', role: 'AXButton', frame: { x: 0, y: 0, w: 0, h: 5 } },
      { path: 'w.3', role: 'AXButton' },
      { path: 'w.4', role: 'AXButton', frame: { x: 0, y: 0, w: 5, h: 5 }, actions: ['AXPress', 'Name:Copy\nTarget:0x0', 42, 'rm -rf', 'AXPress'] },
      null,
      'junk',
    ],
  }));
  assert.equal(r.elements.length, 1);
  assert.equal(r.elements[0].ref, 'ax:4242:w.4');
  assert.deepEqual(r.elements[0].actions, ['AXPress']);
});

test('helper failures and garbage become typed refusals, never throws', () => {
  assert.deepEqual(parseAxTreeOutput('not json'), { ok: false, code: 'AX_BAD_OUTPUT', error: 'the accessibility helper printed no JSON' });
  const nt = parseAxTreeOutput(JSON.stringify({ ok: false, code: 'AX_NOT_TRUSTED', error: 'Accessibility permission is not granted' }));
  assert.equal(nt.ok, false);
  assert.equal(nt.code, 'AX_NOT_TRUSTED');
  assert.equal(parseAxTreeOutput(JSON.stringify({ ok: true, elements: [] })).ok, false); // no pid
});

test('limits come from env, clamped to the hard caps', () => {
  assert.deepEqual(axLimitsFromEnv({}), AX_DEFAULT_LIMITS);
  const l = axLimitsFromEnv({ DIGBY_AX_MAX_ELEMENTS: '99999', DIGBY_AX_TIMEOUT_MS: '5', DIGBY_AX_MAX_DEPTH: 'nope' });
  assert.equal(l.maxElements, AX_HARD_LIMITS.maxElements);
  assert.equal(l.timeoutMs, 100);
  assert.equal(l.maxDepth, AX_DEFAULT_LIMITS.maxDepth);
  assert.deepEqual(axTreeArgs(AX_DEFAULT_LIMITS), ['tree', '--max-depth', '30', '--max-elements', '300', '--max-visited', '2500', '--timeout-ms', '1500', '--max-text', '120']);
  assert.ok(axTreeArgs(AX_DEFAULT_LIMITS, true).includes('--enable-manual-ax'));
  assert.equal(axChromiumEnabled(undefined), false);
  assert.equal(axChromiumEnabled('on'), true);
});

// ── (b) privacy ──────────────────────────────────────────────────────────────

test('PRIVACY: a secure text field never carries a value, even if the helper sent one', () => {
  const r = parseAxTreeOutput(helperJson({
    elements: [
      { path: 'w.1', role: 'AXTextField', subrole: 'AXSecureTextField', title: 'Password', value: 'hunter2', frame: { x: 0, y: 0, w: 50, h: 20 }, actions: [] },
      { path: 'w.2', role: 'AXSecureTextField', value: 'hunter2', frame: { x: 0, y: 30, w: 50, h: 20 }, actions: [] },
      { path: 'w.3', role: 'AXTextField', secure: true, value: 'hunter2', frame: { x: 0, y: 60, w: 50, h: 20 }, actions: [] },
    ],
  }));
  assert.equal(r.elements.length, 3);
  for (const e of r.elements) {
    assert.equal(e.secure, true);
    assert.equal('value' in e, false, `value leaked on ${e.ref}`);
  }
  assert.equal(JSON.stringify(r).includes('hunter2'), false);
  assert.equal(isSecureAxRole('AXTextField', 'AXSecureTextField'), true);
  assert.equal(isSecureAxRole('AXTextField', undefined), false);
});

test('PRIVACY (structural): the Swift helper never reads AXValue of a secure field and refuses set_value on one', () => {
  const swift = readFileSync(join(pkgRoot, '..', '..', 'apps', 'macos', 'Sources', 'DigbyAX', 'main.swift'), 'utf8');
  assert.match(swift, /if !secure && VALUE_ROLES\.contains\(b\.role\)/);
  assert.match(swift, /AX_SECURE_REFUSED/);
  assert.match(swift, /func isSecure\(role: String, subrole: String\?\) -> Bool/);
  // Bounded: depth / element / visited / time / text limits with hard caps.
  assert.match(swift, /maxDepth = min\(max\(maxDepth, 1\), 64\)/);
  assert.match(swift, /maxElements = min\(max\(maxElements, 1\), 800\)/);
  assert.match(swift, /timeoutMs = min\(max\(timeoutMs, 100\), 5000\)/);
  assert.match(swift, /AXUIElementSetMessagingTimeout\(AXUIElementCreateSystemWide\(\), 0\.25\)/);
  assert.match(swift, /AXUIElementCopyMultipleAttributeValues/);
});

// ── (c) graceful degradation ─────────────────────────────────────────────────

const G = { originX: 0, originY: 0, screenWidth: 1512, screenHeight: 982, imageWidth: 1568, imageHeight: 1018 };

test('helper missing → screenshots only, with a clear status line and NO elements', async () => {
  const r = await readAxElements(G, { env: {}, distDir: '/x/dist', locate: () => null });
  assert.deepEqual(r, { kind: 'unavailable', reason: 'helper_missing' });
  const fields = axObservationFields(r);
  assert.deepEqual(Object.keys(fields), ['axStatus']);
  assert.match(fields.axStatus, /digby-ax helper is not installed.*screenshots only/);
});

test('no Accessibility permission → screenshots only; the status names the binary to grant', async () => {
  const run = async () => JSON.stringify({ ok: false, code: 'AX_NOT_TRUSTED', error: 'not trusted' });
  const r = await readAxElements(G, { env: {}, distDir: '/x/dist', locate: () => '/x/bin/digby-ax', run });
  assert.deepEqual(r, { kind: 'unavailable', reason: 'not_trusted' });
  const fields = axObservationFields(r, 'DigbyAgent');
  assert.deepEqual(Object.keys(fields), ['axStatus']);
  assert.match(fields.axStatus, /Accessibility permission is not granted to "DigbyAgent".*screenshots only/);
});

test('no-permission fallback is IDENTICAL to today: the screenshot observation only gains axStatus', () => {
  const today = { ok: true, screenshotBase64: 'QUJD', imageWidth: 1568, imageHeight: 1018, screenWidth: 1512, screenHeight: 982, frontmostApp: 'Safari' };
  for (const r of [
    { kind: 'unavailable', reason: 'not_trusted' },
    { kind: 'unavailable', reason: 'helper_missing' },
    { kind: 'unavailable', reason: 'disabled' },
    { kind: 'unavailable', reason: 'failed', detail: 'timeout' },
  ]) {
    const obs = { ...today, ...axObservationFields(r) };
    const { axStatus, ...rest } = obs;
    assert.deepEqual(rest, today);
    assert.equal(typeof axStatus, 'string');
    assert.ok(axStatus.endsWith('screenshots only'), axStatus);
  }
});

test('kill switch DIGBY_AX_ELEMENTS=off never spawns the helper', async () => {
  let spawned = false;
  const r = await readAxElements(G, { env: { DIGBY_AX_ELEMENTS: 'off' }, locate: () => '/x', run: async () => { spawned = true; return ''; } });
  assert.equal(r.kind, 'unavailable');
  assert.equal(r.reason, 'disabled');
  assert.equal(spawned, false);
  assert.equal(axElementsEnabled(undefined), true);
  assert.equal(axElementsEnabled('0'), false);
});

test('a crashing / hanging helper becomes a status line, never a thrown screenshot', async () => {
  const r = await readAxElements(G, { env: {}, locate: () => '/x/bin/digby-ax', run: async () => { throw new Error('killed: SIGKILL (timeout)'); } });
  assert.equal(r.kind, 'unavailable');
  assert.equal(r.reason, 'failed');
  assert.match(axStatusLine(r), /SIGKILL.*screenshots only/);
});

test('a working helper → elements with image boxes and an "accessibility tree" status', async () => {
  let args = null;
  const r = await readAxElements(G, { env: {}, locate: () => '/x/bin/digby-ax', run: async (_b, a, timeout) => { args = { a, timeout }; return helperJson(); } });
  assert.equal(r.kind, 'elements');
  assert.equal(r.elements.length, 2);
  assert.ok(r.elements.every((e) => e.box));
  assert.equal(args.a[0], 'tree');
  assert.equal(args.timeout, AX_DEFAULT_LIMITS.timeoutMs + 1500); // helper bounds itself; the kill is a backstop
  const f = axObservationFields(r);
  assert.equal(f.elementSource, 'ax');
  assert.equal(f.axApp, 'Safari');
  assert.match(f.axStatus, /^accessibility tree: 2 elements from Safari \(2 on the captured display, 87 ms\)$/);
});

test('helper location: explicit env, the bundled agent, then the installed Digby.app', () => {
  const c = axHelperCandidates({ DIGBY_AX_HELPER: '/opt/digby-ax', HOME: '/Users/pat' }, '/Applications/Digby.app/Contents/Resources/imessage-agent/dist');
  assert.equal(c[0], '/opt/digby-ax');
  assert.equal(c[1], '/Applications/Digby.app/Contents/Resources/imessage-agent/bin/digby-ax');
  assert.ok(c.includes('/Users/pat/Applications/Digby.app/Contents/Resources/imessage-agent/bin/digby-ax'));
  assert.equal(new Set(c).size, c.length);
  assert.equal(locateAxHelper(['/a', '/b'], (p) => p === '/b'), '/b');
  assert.equal(locateAxHelper(['/a'], () => false), null);
});

// ── (d) refs + id → action mapping ──────────────────────────────────────────

test('element refs round-trip and reject anything else', () => {
  assert.equal(axRef(12, 'w.0.3'), 'ax:12:w.0.3');
  assert.deepEqual(parseAxRef('ax:12:w.0.3'), { pid: 12, path: 'w.0.3' });
  assert.deepEqual(parseAxRef('ax:7:m'), { pid: 7, path: 'm' });
  for (const bad of ['ax:0:w', 'ax:12:x.1', 'ax:12:w.0;rm', 'ax:-1:w', 'w.0', 42, null]) assert.equal(parseAxRef(bad), null, String(bad));
});

test('computer_ax_action requests are validated: ref, action whitelist, set_value needs a value', () => {
  assert.equal(parseAxActionRequest({ ref: 'nope', action: 'AXPress' }).ok, false);
  assert.equal(parseAxActionRequest({ ref: 'ax:1:w.2', action: 'AXDelete' }).ok, false);
  assert.equal(parseAxActionRequest({ ref: 'ax:1:w.2', action: 'set_value' }).ok, false);
  const p = parseAxActionRequest({ ref: 'ax:1:w.2', action: 'AXPress', expect: { role: 'AXButton', title: 'Send' } });
  assert.equal(p.ok, true);
  assert.deepEqual(axActArgs(p.req), ['act', '--pid', '1', '--path', 'w.2', '--action', 'AXPress', '--expect-role', 'AXButton', '--expect-title', 'Send', '--timeout-ms', '2000']);
  const s = parseAxActionRequest({ ref: 'ax:1:w.2', action: 'set_value', value: 'hello' });
  assert.deepEqual(axActArgs(s.req), ['act', '--pid', '1', '--path', 'w.2', '--action', 'set_value', '--value', 'hello', '--timeout-ms', '2000']);
});

test("'click' asks the helper only to LOCATE the element (the agent posts the real click at its fresh centre)", () => {
  const c = parseAxActionRequest({ ref: 'ax:9:w.1', action: 'click', button: 'right', clicks: 2 });
  assert.equal(c.ok, true);
  assert.equal(c.req.button, 'right');
  assert.equal(c.req.clicks, 2);
  assert.equal(axActArgs(c.req)[6], 'locate');
});

test('act replies parse into ok / typed refusals, keeping the fresh frame for a fallback click', () => {
  const ok = parseAxActOutput(JSON.stringify({ ok: true, performed: 'AXPress', role: 'AXButton', frame: { x: 10, y: 20, w: 30, h: 40 }, actions: ['AXPress'] }));
  assert.deepEqual(ok, { ok: true, performed: 'AXPress', frame: { x: 10, y: 20, w: 30, h: 40 }, role: 'AXButton', actions: ['AXPress'] });
  const stale = parseAxActOutput(JSON.stringify({ ok: false, code: 'AX_STALE', error: 'the screen changed', frame: { x: 1, y: 2, w: 3, h: 4 } }));
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'AX_STALE');
  assert.deepEqual(stale.frame, { x: 1, y: 2, w: 3, h: 4 });
  assert.equal(parseAxActOutput('').code, 'AX_BAD_OUTPUT');
});

test('runAxAct without a helper is a typed refusal (the backend then clicks the last-seen box)', async () => {
  const r = await runAxAct({ ref: 'ax:1:w.0', action: 'AXPress' }, { env: {}, locate: () => null });
  assert.deepEqual(r, { ok: false, code: 'AX_HELPER_MISSING', error: 'the digby-ax helper is not installed with this agent' });
});

// ── (e) Retina + multi-display coordinates ──────────────────────────────────

test('Retina: a 1512×982-pt display captured at 3024×1964 px and downscaled to 1568×1018 maps points → image px', () => {
  // The backing scale never enters: image px per point = 1568 / 1512.
  const box = projectFrameToImage({ x: 756, y: 491, w: 100, h: 50 }, G);
  assert.deepEqual(box, { x: 784, y: 509, w: 104, h: 52 });
  assert.deepEqual(projectFrameToImage({ x: 0, y: 0, w: 1512, h: 982 }, G), { x: 0, y: 0, w: 1568, h: 1018 });
});

test('multi-display: a display LEFT of main (negative origin) and one to the RIGHT', () => {
  const left = { originX: -1920, originY: -120, screenWidth: 1920, screenHeight: 1080, imageWidth: 1568, imageHeight: 882 };
  // An element at the left display's top-left corner region.
  assert.deepEqual(projectFrameToImage({ x: -1920, y: -120, w: 192, h: 108 }, left), { x: 0, y: 0, w: 157, h: 88 });
  // An element on the MAIN display is not on the left display's frame.
  assert.equal(projectFrameToImage({ x: 100, y: 100, w: 50, h: 50 }, left), null);
  const right = { originX: 1512, originY: 0, screenWidth: 2560, screenHeight: 1440, imageWidth: 1568, imageHeight: 882 };
  assert.deepEqual(projectFrameToImage({ x: 1512 + 1280, y: 720, w: 100, h: 100 }, right), { x: 784, y: 441, w: 61, h: 61 });
});

test('an element straddling the display edge is clipped; one fully off it gets no box', () => {
  const b = projectFrameToImage({ x: 1500, y: 970, w: 100, h: 100 }, G);
  assert.ok(b && b.x + b.w <= 1568 && b.y + b.h <= 1018, JSON.stringify(b));
  assert.equal(projectFrameToImage({ x: 2000, y: 0, w: 10, h: 10 }, G), null);
  const els = withImageBoxes([{ ref: 'ax:1:w.0', role: 'AXButton', actions: [], frame: { x: 2000, y: 0, w: 10, h: 10 } }], G);
  assert.equal(els[0].box, undefined);
  assert.equal(withImageBoxes(els, null), els); // geometry unknown → list kept, no boxes
});

test('the fallback click point is the frame centre in global points (multi-display safe)', () => {
  assert.deepEqual(frameCentre({ x: -1920, y: 100, w: 200, h: 40 }), { x: -1820, y: 120 });
  assert.deepEqual(frameCentre({ x: 10.4, y: 10.4, w: 1, h: 1 }), { x: 11, y: 11 });
});

// ── (f) structural pins on the shipped code ──────────────────────────────────

test('the built screenshot path attaches the AX fields; the agent dispatches computer_ax_action', () => {
  const comp = readFileSync(join(pkgRoot, 'dist', 'computer.js'), 'utf8');
  assert.match(comp, /readAxElements\)\(axGeometry\)|readAxElements\(axGeometry\)/);
  assert.match(comp, /\.\.\.axFields/);
  assert.match(comp, /async function axAction\(/);
  const idx = readFileSync(join(pkgRoot, 'src', 'index.ts'), 'utf8');
  assert.match(idx, /case 'computer_ax_action':\s*\n\s*return computer\.axAction\(params\);/);
});

test('build-app.sh compiles digby-ax into the bundled agent and signs it with the hardened runtime', () => {
  const sh = readFileSync(join(pkgRoot, '..', '..', 'apps', 'macos', 'build-app.sh'), 'utf8');
  assert.match(sh, /Sources\/DigbyAX\/main\.swift/);
  assert.match(sh, /\$AGENT_DEST\/bin\/digby-ax/);
  assert.match(sh, /codesign --force --options runtime --timestamp --sign "\$APP_HASH" "\$AGENT_DEST\/bin\/digby-ax"/);
});
