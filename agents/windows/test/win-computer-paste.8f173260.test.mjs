/**
 * Ticket 8f173260 — `computer_paste` on the Windows agent.
 *
 * THE DEFECT (2026-11-07, dispatch ct_bbdbd81c7f52b776): a ~1500-char JS
 * one-liner was TYPED into a Firefox DevTools console because the vocabulary
 * had no paste verb. One corrupted character later the script was a silent
 * no-op — the console showed no error and the harness saw ~67% pixel change
 * from the Enter that never ran anything. A second attempt staged as 7 short
 * typed commands died on the console's autocomplete popup.
 *
 * THE FIX: `computer_paste` sets the Windows clipboard to the exact string and
 * sends Ctrl+V — one atomic insertion.
 *
 * These pins run on Linux CI (the module is pure orchestration over the seam;
 * the clipboard writer is injected). They assert BEHAVIOUR, not prose:
 *   - the payload reaches the clipboard WRITER unmodified (the whole point);
 *   - the chord is ctrl-down, v-down, v-up, ctrl-up, AFTER clearModifiers —
 *     the same hygiene the `key` handler uses;
 *   - a missing clipboard seam refuses actionably instead of throwing;
 *   - a clipboard failure surfaces as ok:false (never a false success — a
 *     silent success here is exactly the defect class);
 *   - the safety preflight (secure desktop / elevation / anti-cheat) runs
 *     BEFORE the clipboard is touched, and a refusal means NO paste chord;
 *   - the seam's temp-file transport cannot leak the payload onto the command
 *     line (source pin: the path travels in an env var).
 *
 * Run: `npm test` in windows-agent/ (builds dist/ first).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..');

const GEO = { imageWidth: 1568, imageHeight: 980, screenWidth: 2560, screenHeight: 1600 };

/** The defect's payload class: one long, quote-heavy JS line. */
const LONG_JS =
  "(async()=>{const F=await(await fetch('/api/stream?postId=123',{credentials:'include'})).json();" +
  "const N='NQ8X2V4';const A=F.posts||F.data||F;document.documentElement.style.background='#000';" +
  "document.body.style.background='#000';const p=document.createElement('pre');" +
  "p.textContent=N+'\\n'+JSON.stringify(A,null,2);document.body.appendChild(p)})()";

/** A scripted seam that records every call in ORDER (so the pin can assert
 *  the clipboard write happened before the chord, and clearModifiers before
 *  the modifier press). */
function seam(overrides = {}) {
  const calls = [];
  const deps = {
    surface: {
      async monitorSize() { return { width: 2560, height: 1600 }; },
      async captureJpeg() { return { base64: 'aGk=', width: 1568, height: 980 }; },
      async frontmost() { return { app: 'firefox.exe', window: 'Mozilla Firefox' }; },
    },
    input: {
      async cursorPos() { calls.push(['cursorPos']); return { x: 0, y: 0 }; },
      async moveTo() { calls.push(['moveTo']); },
      async mouseDown() { calls.push(['mouseDown']); },
      async mouseUp() { calls.push(['mouseUp']); },
      async scroll() { calls.push(['scroll']); },
      async keyDown(spec) { calls.push(['keyDown', spec.vk]); return undefined; },
      async keyUp(spec) { calls.push(['keyUp', spec.vk]); },
      async unicodeChar() { calls.push(['unicodeChar']); },
      async clearModifiers() { calls.push(['clearModifiers']); },
      async open() { calls.push(['open']); },
    },
    ...overrides,
  };
  return { deps, calls };
}

test('paste: the payload reaches the clipboard writer byte-for-byte (the whole fix)', async () => {
  const { executeComputer } = await import(join(pkgRoot, 'dist', 'commands.js'));
  let written = null;
  const { deps } = seam({
    clipboard: { async setText(t) { written = t; } },
  });

  const out = await executeComputer('computer_paste', { text: LONG_JS }, deps, { ...GEO });

  assert.equal(out.ok, true, `paste must succeed: ${out.error || ''}`);
  assert.equal(out.action, 'paste');
  // The defect class: any mutation of the payload here silently breaks the
  // script downstream, and nothing can detect it. Pin identity, not length.
  assert.equal(written, LONG_JS);
  assert.ok(LONG_JS.length > 300, 'the pin payload is in the broken class');
});

test('paste: the chord is ctrl-down, v-down, v-up, ctrl-up after clearModifiers (the ALREADY-PINNED output still has to be a file, not empty)', async () => {
  const { executeComputer } = await import(join(pkgRoot, 'dist', 'commands.js'));
  const { deps, calls } = seam({ clipboard: { async setText() {} } });

  const out = await executeComputer('computer_paste', { text: 'hi' }, deps, { ...GEO });
  assert.equal(out.ok, true);

  // clearModifiers FIRST (a stale modifier must never turn Ctrl+V into
  // Ctrl+Alt+V), then the four events in order.
  const inputCalls = calls.filter((c) =>
    ['clearModifiers', 'keyDown', 'keyUp'].includes(c[0]),
  );
  assert.deepEqual(inputCalls, [
    ['clearModifiers'],
    ['keyDown', 0x11], // ctrl down
    ['keyDown', 0x56], // v down
    ['keyUp', 0x56],   // v up
    ['keyUp', 0x11],   // ctrl up
  ]);
});

test('paste: the clipboard is set BEFORE any key is pressed (a paste with an empty clipboard types garbage)', async () => {
  const { executeComputer } = await import(join(pkgRoot, 'dist', 'commands.js'));
  const order = [];
  const { deps } = seam({
    clipboard: { async setText() { order.push('clipboard'); } },
  });
  const realKeyDown = deps.input.keyDown;
  deps.input.keyDown = async (spec) => { order.push('keyDown'); return realKeyDown(spec); };

  await executeComputer('computer_paste', { text: LONG_JS }, deps, { ...GEO });
  assert.deepEqual(order, ['clipboard', 'keyDown', 'keyDown']);
});

test('paste: no text → an actionable refusal, and nothing is written or pressed', async () => {
  const { executeComputer } = await import(join(pkgRoot, 'dist', 'commands.js'));
  let wrote = false;
  const { deps, calls } = seam({ clipboard: { async setText() { wrote = true; } } });

  const out = await executeComputer('computer_paste', {}, deps, { ...GEO });
  assert.equal(out.ok, false);
  assert.match(out.error, /text is required/i);
  assert.equal(wrote, false);
  assert.equal(calls.filter((c) => c[0] === 'keyDown').length, 0);
});

test('paste: a missing clipboard seam refuses with a fix path instead of throwing', async () => {
  const { executeComputer } = await import(join(pkgRoot, 'dist', 'commands.js'));
  const { deps } = seam(); // no clipboard (an older agent bundle / test seam)

  const out = await executeComputer('computer_paste', { text: 'x' }, deps, { ...GEO });
  assert.equal(out.ok, false);
  assert.match(out.error, /clipboard unavailable/i);
  // The message must name the fallback — the model needs a next move.
  assert.match(out.error, /type/i);
});

test('paste: a clipboard write FAILURE is reported as ok:false — never a silent success', async () => {
  const { executeComputer } = await import(join(pkgRoot, 'dist', 'commands.js'));
  const { deps, calls } = seam({
    clipboard: { async setText() { throw new Error('Set-Clipboard: access denied'); } },
  });

  const out = await executeComputer('computer_paste', { text: LONG_JS }, deps, { ...GEO });
  // THE defect class this ticket exists to kill: a paste that did not happen
  // must never look like one that did.
  assert.equal(out.ok, false);
  assert.match(out.error, /access denied/);
  assert.equal(calls.filter((c) => c[0] === 'keyDown').length, 0, 'no chord after a failed clipboard write');
});

test('paste: the safety preflight runs BEFORE the clipboard, and a refusal means no chord', async () => {
  const { executeComputer } = await import(join(pkgRoot, 'dist', 'commands.js'));
  let wrote = false;
  const { deps, calls } = seam({
    clipboard: { async setText() { wrote = true; } },
    safety: {
      async secureDesktopRefusal() { return 'SECURE_DESKTOP: the lock screen or a UAC prompt is showing — unlock the PC first'; },
      async antiCheatRefusal() { return null; },
      async elevationRefusal() { return null; },
    },
  });

  const out = await executeComputer('computer_paste', { text: LONG_JS }, deps, { ...GEO });
  assert.equal(out.ok, false);
  assert.match(out.error, /SECURE_DESKTOP/);
  assert.equal(wrote, false, 'the clipboard must not be touched on a blocked desktop');
  assert.equal(calls.filter((c) => c[0] === 'keyDown').length, 0);
});

test('paste: an ELEVATED window refusal (UIPI) is relayed, not swallowed', async () => {
  const { executeComputer } = await import(join(pkgRoot, 'dist', 'commands.js'));
  const { deps } = seam({
    clipboard: { async setText() {} },
    safety: {
      async secureDesktopRefusal() { return null; },
      async antiCheatRefusal() { return null; },
      async elevationRefusal() { return 'ELEVATED_WINDOW: the target runs as administrator — synthetic input cannot reach it'; },
    },
  });

  const out = await executeComputer('computer_paste', { text: 'x' }, deps, { ...GEO });
  assert.equal(out.ok, false);
  assert.match(out.error, /ELEVATED_WINDOW/);
});

test('paste: the wire vocabulary reaches the dispatch table (computer_paste is not an unknown action)', async () => {
  const { executeComputer } = await import(join(pkgRoot, 'dist', 'commands.js'));
  const { deps } = seam({ clipboard: { async setText() {} } });
  const out = await executeComputer('computer_paste', { text: 'x' }, deps, { ...GEO });
  assert.doesNotMatch(String(out.error || ''), /unknown computer action/);
});

test('transport: the payload travels via a FILE PATH in an env var, never on the command line (executed, not grepped)', async () => {
  const { setClipboardText, CLIPBOARD_PS_SCRIPT } = await import(join(pkgRoot, 'dist', 'clipboard.js'));
  const { mkdtemp, readFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'clippin-'));

  let seen = null;
  await setClipboardText(LONG_JS, {
    tempDir: dir,
    run: (file, args, opts, cb) => {
      seen = { file, args, env: opts.env };
      // Emulate PowerShell: the file must exist at the path the env names,
      // and must hold the payload byte-for-byte at that moment.
      readFile(opts.env.DIGBY_CLIP_TEMP_FILE, 'utf8').then(
        (onDisk) => cb(null, onDisk === LONG_JS ? 'ok' : 'MISMATCH', ''),
        (e) => cb(e, '', ''),
      );
    },
  });

  assert.equal(seen.file, 'powershell.exe');
  // The payload is in the script ONLY as a file read; the argv never carries it.
  assert.ok(seen.args.includes('-Command'));
  const command = seen.args[seen.args.indexOf('-Command') + 1];
  assert.equal(command, CLIPBOARD_PS_SCRIPT);
  assert.ok(!command.includes(LONG_JS), 'the payload must never be spliced into the command');
  for (const a of seen.args) assert.ok(!a.includes("fetch('/api/stream"), 'no argv element carries the payload');
  // The path travels in the environment.
  assert.match(seen.env.DIGBY_CLIP_TEMP_FILE, /digby-clip-[0-9a-f]{16}\.txt$/);
  assert.ok(seen.env.DIGBY_CLIP_TEMP_FILE.startsWith(dir));
  // And the temp file is gone afterwards, on the success path.
  const { access } = await import('node:fs/promises');
  let stillThere = true;
  try { await access(seen.env.DIGBY_CLIP_TEMP_FILE); } catch { stillThere = false; }
  assert.equal(stillThere, false, 'the temp file is removed after a successful paste');
});

test('transport: a FAILED clipboard write still removes the temp file (no payload left on disk)', async () => {
  const { setClipboardText } = await import(join(pkgRoot, 'dist', 'clipboard.js'));
  const { mkdtemp, readdir, access } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(join(tmpdir(), 'clipfail-'));

  await assert.rejects(
    setClipboardText(LONG_JS, {
      tempDir: dir,
      run: (_f, _a, opts, cb) => cb(new Error('boom'), '', 'Set-Clipboard: access denied'),
    }),
    /could not set the clipboard: .*access denied/,
  );
  assert.deepEqual(await readdir(dir), [], 'the payload file must not survive a failed write');
});

test('transport: the clipboard write is capped, so a runaway payload fails loudly instead of hanging the agent', async () => {
  const { setClipboardText, MAX_CLIPBOARD_TEXT_CHARS } = await import(join(pkgRoot, 'dist', 'clipboard.js'));
  await assert.rejects(
    setClipboardText('x'.repeat(MAX_CLIPBOARD_TEXT_CHARS + 1), { run: () => { throw new Error('must not run'); } }),
    /limit/,
  );
  await assert.rejects(setClipboardText(''), /empty/);
});

test('version: the agent advertises 0.9.5 (still clears the 0.9.2 paste gate) so the backend OFFERS paste to it (one constant, both halves)', async () => {
  const { AGENT_VERSION } = await import(join(pkgRoot, 'dist', 'advertisement.js'));
  const pkg = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));
  assert.equal(AGENT_VERSION, '0.9.5');
  assert.equal(pkg.version, '0.9.5');
  // The backend's offer gate + dispatch floor for paste is PASTE_DISPATCH_
  // MIN_AGENT_VERSION = '0.9.2' — this agent must clear it.
  const [maj, min, patch] = AGENT_VERSION.split('.').map(Number);
  assert.ok(maj > 0 || min > 9 || (min === 9 && patch >= 2), 'must clear the 0.9.2 paste gate');
});