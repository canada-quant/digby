/**
 * Screen-recording status-poll non-requesting invariant (ticket 30787bc4,
 * tightened in agent 0.9.47 — 2026-12-22).
 *
 * HISTORY:
 *   - Pre-0.9.8: permissions.ts preflightMacPermissions() called
 *     probeScreenRecording() on every 15 s status TTL while denied, popping the
 *     native "would like to record this computer's screen and audio" modal ~60×/h
 *     on any Mac whose Screen Recording grant was missing or TCC-orphaned.
 *   - 0.9.8 (30787bc4): throttled the status-poll probe behind a 5 min → 20 min
 *     → 80 min → 6 h backoff ladder — which STILL popped the native modal every
 *     6 hours forever (~4×/day) on any Mac where Screen Recording stayed denied.
 *   - 0.9.47 (permanent fix): on macOS, TCC binds kTCCServiceScreenCapture per
 *     running process (toggling Screen Recording ON in System Settings NEVER
 *     heals an already-running process until it is quit & relaunched). A passive
 *     status-poll re-probe inside a denied process can therefore NEVER observe a
 *     new grant and only spams the user forever.
 *
 * INVARIANT:
 *   - The status poll (permissions.ts preflightMacPermissions) MUST NEVER invoke
 *     probeScreenRecording() or screencapture — not every 15 s and not every 6 h.
 *   - It resolves sr purely from resolveScreenRecordingStatus(lastCaptureTruth(),
 *     p.screen): true stays true, false stays false (never optimistic), and null
 *     (fresh / relaunched process) uses the non-requesting CGPreflight query.
 *   - Only firstLaunchOnboarding (once per binary + version, index.ts) and
 *     explicit computer_use screenshot commands remain prompt-armed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..');
const SRC = (rel) => readFileSync(join(pkgRoot, rel), 'utf8');
const stripComments = (src) =>
  src.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');

const permissionsSrc = SRC('src/permissions.ts');
const indexSrc = SRC('src/index.ts');

const { resolveScreenRecordingStatus } = await import(join(pkgRoot, 'dist', 'permissions.js'));
const { noteCaptureResult, lastCaptureTruth } = await import(join(pkgRoot, 'dist', 'computer.js'));

// ── 1. Pure status resolution (compiled dist) ────────────────────────────────

test('v0.9.47 / 30787bc4: resolveScreenRecordingStatus honors capture ground truth without re-probing', () => {
  // Latched denial beats a fail-open macOS 26 preflight (never optimistic).
  assert.equal(resolveScreenRecordingStatus(false, true), false);
  assert.equal(resolveScreenRecordingStatus(false, false), false);
  // Latched grant beats preflight.
  assert.equal(resolveScreenRecordingStatus(true, false), true);
  assert.equal(resolveScreenRecordingStatus(true, true), true);
  // Fresh / relaunched process (null truth) falls back to non-requesting preflight.
  assert.equal(resolveScreenRecordingStatus(null, true), true);
  assert.equal(resolveScreenRecordingStatus(null, false), false);
});

test('v0.9.47 / 30787bc4: real capture-truth latch transitions flow through resolveScreenRecordingStatus', () => {
  noteCaptureResult(false);
  assert.equal(lastCaptureTruth(), false);
  assert.equal(resolveScreenRecordingStatus(lastCaptureTruth(), true), false);

  noteCaptureResult(true);
  assert.equal(lastCaptureTruth(), true);
  assert.equal(resolveScreenRecordingStatus(lastCaptureTruth(), false), true);
});

// ── 2. Source-byte pins: zero passive status-poll Screen Recording probes ────

test('v0.9.47 / 30787bc4 pin: permissions.ts NEVER imports or invokes probeScreenRecording or screencapture', () => {
  const code = stripComments(permissionsSrc);
  assert.doesNotMatch(code, /\bprobeScreenRecording\b/, 'permissions.ts must never reference probeScreenRecording');
  assert.doesNotMatch(code, /\bshouldProbeScreenRecording\b/, 'no recurring backoff probe gate in permissions.ts');
  assert.doesNotMatch(code, /screencapture/, 'permissions.ts must never run screencapture');
});

test('v0.9.47 / 30787bc4 pin: preflightMacPermissions resolves sr strictly via resolveScreenRecordingStatus(lastCaptureTruth(), p.screen)', () => {
  const fn = permissionsSrc.split('export async function preflightMacPermissions(')[1].split('\n}\n')[0];
  assert.ok(fn, 'preflightMacPermissions exists');
  assert.match(fn, /resolveScreenRecordingStatus\(lastCaptureTruth\(\),\s*p\.screen\)/, 'pure non-requesting resolution');
  assert.doesNotMatch(stripComments(fn), /probeScreenRecording/, 'no requesting probe in preflightMacPermissions');
});

test('v0.9.47 / 30787bc4 pin: STATUS_TTL_MS comment documents the non-requesting Screen Recording invariant', () => {
  assert.match(permissionsSrc, /strictly NON-REQUESTING \(v0\.9\.47 \/ 30787bc4\)/);
});

test('v0.9.47 / 30787bc4 pin: probeScreenRecording is ONLY called inside firstLaunchOnboarding across all of src/', () => {
  const srcDir = join(pkgRoot, 'src');
  const callers = [];
  for (const name of readdirSync(srcDir)) {
    if (!name.endsWith('.ts')) continue;
    const code = stripComments(readFileSync(join(srcDir, name), 'utf8'));
    // Strip the function declaration itself in computer.ts.
    const withoutDecl = code.replace(/export async function probeScreenRecording\s*\(/g, '');
    if (/\bprobeScreenRecording\s*\(/.test(withoutDecl)) {
      callers.push(name);
    }
  }
  assert.deepEqual(callers, ['index.ts'], 'only index.ts (firstLaunchOnboarding) may invoke probeScreenRecording()');

  const fn = indexSrc.split('async function firstLaunchOnboarding(')[1];
  assert.ok(fn, 'firstLaunchOnboarding exists');
  const body = fn.split('async function runLoop(')[0];
  assert.match(body, /await computer\.probeScreenRecording\(\)/, 'onboarding still fires the one-time native prompt capture');
  // Ensure no OTHER call site exists in index.ts outside firstLaunchOnboarding.
  const outsideOnboarding = stripComments(indexSrc.replace(body, ''));
  assert.doesNotMatch(outsideOnboarding, /\bprobeScreenRecording\s*\(/, 'no call site outside firstLaunchOnboarding in index.ts');
});
