/**
 * AGT-6 — macOS accessibility (AX) elements for computer use.
 *
 * Before this module, Mac computer control was screenshot-only: the vision
 * model read pixels and clicked coordinates. Now every `computer_screenshot`
 * also carries the frontmost app's labelled UI elements, read from the macOS
 * accessibility tree by the `digby-ax` Swift helper (macos-app/Sources/DigbyAX,
 * built and signed by macos-app/build-app.sh into the bundled agent at
 * bin/digby-ax), and the backend can act on an element by id through
 * `computer_ax_action` (AXPress / set value / focus / a real click at the
 * element's fresh centre).
 *
 * Graceful degradation is the contract: when the helper is missing (a
 * tarball install, an older DMG), the Accessibility grant is missing, the
 * helper fails or times out, or DIGBY_AX_ELEMENTS=off, the screenshot is
 * EXACTLY what it was before this module — plus one `axStatus` line saying
 * why there are no elements. Nothing here can fail a screenshot.
 *
 * Privacy: the helper never reads a secure text field's value; this module
 * drops any value on a secure field again (defence in depth) and the backend
 * does the same a third time.
 *
 * Everything below `runAxHelper` is pure and unit-tested on Linux
 * (test/computer-ax.agt6.test.mjs) — the Swift helper itself cannot run off a
 * Mac.
 */

import { execFile } from 'child_process';
import { accessSync, constants as fsConstants } from 'fs';
import { dirname, join } from 'path';

// ── Limits ───────────────────────────────────────────────────────────────────

export interface AxLimits {
  maxDepth: number;
  maxElements: number;
  maxVisited: number;
  timeoutMs: number;
  maxText: number;
}

/** Defaults: deep enough for web content (Safari/Chrome nest links ~20 deep),
 *  small enough that one walk stays well under a second on a busy window. */
export const AX_DEFAULT_LIMITS: AxLimits = { maxDepth: 30, maxElements: 300, maxVisited: 2500, timeoutMs: 1500, maxText: 120 };
/** Hard caps — mirrored in the Swift helper's Limits.clampAll(). */
export const AX_HARD_LIMITS: AxLimits = { maxDepth: 64, maxElements: 800, maxVisited: 6000, timeoutMs: 5000, maxText: 500 };
const AX_MIN_LIMITS: AxLimits = { maxDepth: 1, maxElements: 1, maxVisited: 1, timeoutMs: 100, maxText: 8 };

function clampInt(v: unknown, lo: number, hi: number, dflt: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n)) return dflt;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

/** Limits from env (DIGBY_AX_MAX_ELEMENTS / _MAX_DEPTH / _MAX_VISITED /
 *  _TIMEOUT_MS / _MAX_TEXT), each clamped to the hard caps. */
export function axLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): AxLimits {
  const pick = (k: keyof AxLimits, name: string) =>
    clampInt(env[name], AX_MIN_LIMITS[k], AX_HARD_LIMITS[k], AX_DEFAULT_LIMITS[k]);
  return {
    maxDepth: pick('maxDepth', 'DIGBY_AX_MAX_DEPTH'),
    maxElements: pick('maxElements', 'DIGBY_AX_MAX_ELEMENTS'),
    maxVisited: pick('maxVisited', 'DIGBY_AX_MAX_VISITED'),
    timeoutMs: pick('timeoutMs', 'DIGBY_AX_TIMEOUT_MS'),
    maxText: pick('maxText', 'DIGBY_AX_MAX_TEXT'),
  };
}

/** Kill switch: DIGBY_AX_ELEMENTS=off|0|false|no → screenshots only. */
export function axElementsEnabled(raw: string | undefined = process.env.DIGBY_AX_ELEMENTS): boolean {
  const v = String(raw ?? '').trim().toLowerCase();
  return !(v === 'off' || v === '0' || v === 'false' || v === 'no');
}

/** Opt-in: DIGBY_AX_CHROMIUM=on asks Chromium/Electron apps to build their
 *  web accessibility tree (AXManualAccessibility) — costs the app some CPU. */
export function axChromiumEnabled(raw: string | undefined = process.env.DIGBY_AX_CHROMIUM): boolean {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === 'on' || v === '1' || v === 'true' || v === 'yes';
}

// ── Locating the helper ──────────────────────────────────────────────────────

export const AX_HELPER_NAME = 'digby-ax';

/**
 * Where the helper may live, in order:
 *   1. DIGBY_AX_HELPER (an explicit path — development / a manual install);
 *   2. <agent root>/bin/digby-ax — the DMG's bundled agent (build-app.sh);
 *   3. the installed Digby.app's bundled agent (/Applications, ~/Applications)
 *      — so a tarball/self-update install (DigbyAgent) on a Mac that also has
 *      the desktop app reuses its signed helper.
 * `distDir` is this module's directory (…/imessage-agent/dist).
 */
export function axHelperCandidates(env: NodeJS.ProcessEnv, distDir: string, home: string | undefined = env.HOME): string[] {
  const out: string[] = [];
  const explicit = String(env.DIGBY_AX_HELPER ?? '').trim();
  if (explicit) out.push(explicit);
  out.push(join(dirname(distDir), 'bin', AX_HELPER_NAME));
  out.push(`/Applications/Digby.app/Contents/Resources/imessage-agent/bin/${AX_HELPER_NAME}`);
  if (home) out.push(join(home, 'Applications', 'Digby.app', 'Contents', 'Resources', 'imessage-agent', 'bin', AX_HELPER_NAME));
  return [...new Set(out)];
}

function isExecutableFile(p: string): boolean {
  try {
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The first executable candidate, or null (→ screenshots only). */
export function locateAxHelper(candidates: string[], isExecutable: (p: string) => boolean = isExecutableFile): string | null {
  for (const c of candidates) if (isExecutable(c)) return c;
  return null;
}

// ── Wire shapes ──────────────────────────────────────────────────────────────

export interface AxFrame {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One element as it leaves the agent (backend: elements.ts normalizeAxElements). */
export interface AxElement {
  /** `ax:<pid>:<path>` — re-resolvable by computer_ax_action. */
  ref: string;
  role: string;
  subrole?: string;
  title?: string;
  description?: string;
  /** Truncated. NEVER present when `secure`. */
  value?: string;
  secure?: true;
  enabled?: boolean;
  focused?: true;
  actions: string[];
  /** Global Core Graphics points (top-left origin of the main display). */
  frame: AxFrame;
  /** Image pixels of THIS screenshot; absent = not on the captured display. */
  box?: AxFrame;
}

export type AxTreeParse =
  | {
      ok: true;
      pid: number;
      app?: string;
      bundleId?: string;
      windowTitle?: string;
      elements: AxElement[];
      truncated: boolean;
      truncatedReason?: string;
      visited: number;
      elapsedMs: number;
    }
  | { ok: false; code: string; error: string };

const PATH_RE = /^[wm](?:\.\d{1,5}){0,64}$/;
const AX_NAME_RE = /^AX[A-Za-z]{1,40}$/;

/** Collapse whitespace, strip control characters, cap at `max` characters. */
export function sanitizeAxText(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string' && typeof v !== 'number') return undefined;
  const s = String(v)
    .split('')
    .map((ch) => {
      const c = ch.charCodeAt(0);
      return c < 0x20 || c === 0x7f || c === 0x2028 || c === 0x2029 ? ' ' : ch;
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return undefined;
  return s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`;
}

/** A secure text field: role or subrole AXSecureTextField (or anything "Secure"). */
export function isSecureAxRole(role: unknown, subrole?: unknown): boolean {
  return /secure/i.test(String(role ?? '')) || /secure/i.test(String(subrole ?? ''));
}

function finite(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

function parseFrame(v: unknown): AxFrame | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const x = finite(o.x);
  const y = finite(o.y);
  const w = finite(o.w);
  const h = finite(o.h);
  if (x === null || y === null || w === null || h === null || !(w > 0) || !(h > 0)) return null;
  if (Math.abs(x) > 1e6 || Math.abs(y) > 1e6 || w > 1e6 || h > 1e6) return null;
  return { x, y, w, h };
}

export function axRef(pid: number, path: string): string {
  return `ax:${pid}:${path}`;
}

export function parseAxRef(ref: unknown): { pid: number; path: string } | null {
  if (typeof ref !== 'string') return null;
  const m = /^ax:(\d{1,10}):([wm](?:\.\d{1,5}){0,64})$/.exec(ref);
  if (!m) return null;
  const pid = Number(m[1]);
  return pid > 0 ? { pid, path: m[2] } : null;
}

/**
 * Parse and BOUND the helper's `tree` output. Whatever the helper printed,
 * the result holds at most `limits.maxElements` well-formed elements, every
 * text field capped at `limits.maxText`, at most 12 standard AX action names
 * per element, and no value on a secure field.
 */
export function parseAxTreeOutput(raw: string, limits: AxLimits = AX_DEFAULT_LIMITS): AxTreeParse {
  let j: any;
  try {
    const line = String(raw || '').trim().split('\n').filter(Boolean).pop() || '';
    j = JSON.parse(line);
  } catch {
    return { ok: false, code: 'AX_BAD_OUTPUT', error: 'the accessibility helper printed no JSON' };
  }
  if (!j || typeof j !== 'object') return { ok: false, code: 'AX_BAD_OUTPUT', error: 'the accessibility helper printed no JSON object' };
  if (j.ok !== true) {
    return {
      ok: false,
      code: typeof j.code === 'string' ? j.code.slice(0, 40) : 'AX_FAILED',
      error: sanitizeAxText(j.error, 300) || 'the accessibility helper failed',
    };
  }
  const pid = finite(j.pid);
  if (pid === null || pid <= 0) return { ok: false, code: 'AX_BAD_OUTPUT', error: 'the accessibility helper reported no app pid' };
  const elements: AxElement[] = [];
  const list = Array.isArray(j.elements) ? j.elements : [];
  let dropped = 0;
  for (const e of list) {
    if (elements.length >= limits.maxElements) { dropped++; continue; }
    if (!e || typeof e !== 'object') continue;
    const path = typeof e.path === 'string' ? e.path : '';
    if (!PATH_RE.test(path)) continue;
    const role = sanitizeAxText(e.role, 64);
    if (!role) continue;
    const frame = parseFrame(e.frame);
    if (!frame) continue;
    const subrole = sanitizeAxText(e.subrole, 64);
    const secure = e.secure === true || isSecureAxRole(role, subrole);
    const title = sanitizeAxText(e.title, limits.maxText);
    const description = sanitizeAxText(e.description, limits.maxText);
    const value = secure ? undefined : sanitizeAxText(e.value, limits.maxText);
    const actions = Array.isArray(e.actions)
      ? [...new Set<string>(e.actions.filter((a: unknown): a is string => typeof a === 'string' && AX_NAME_RE.test(a)))].slice(0, 12)
      : [];
    elements.push({
      ref: axRef(pid, path),
      role,
      ...(subrole ? { subrole } : {}),
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(value !== undefined ? { value } : {}),
      ...(secure ? { secure: true as const } : {}),
      ...(typeof e.enabled === 'boolean' ? { enabled: e.enabled } : {}),
      ...(e.focused === true ? { focused: true as const } : {}),
      actions,
      frame,
    });
  }
  const reason = typeof j.truncatedReason === 'string' ? j.truncatedReason.slice(0, 40) : undefined;
  return {
    ok: true,
    pid,
    ...(sanitizeAxText(j.app, 80) ? { app: sanitizeAxText(j.app, 80) } : {}),
    ...(sanitizeAxText(j.bundleId, 120) ? { bundleId: sanitizeAxText(j.bundleId, 120) } : {}),
    ...(sanitizeAxText(j.windowTitle, limits.maxText) ? { windowTitle: sanitizeAxText(j.windowTitle, limits.maxText) } : {}),
    elements,
    truncated: j.truncated === true || dropped > 0,
    ...(reason || dropped > 0 ? { truncatedReason: reason || 'max_elements' } : {}),
    visited: finite(j.visited) ?? elements.length,
    elapsedMs: finite(j.elapsedMs) ?? 0,
  };
}

// ── Coordinates ──────────────────────────────────────────────────────────────

/** The geometry of the screenshot an element list rides with. All screen
 *  values in Core Graphics POINTS; image values in the returned image's px. */
export interface ShotGeometry {
  /** CG-global origin of the captured display (0,0 for the main display;
   *  negative for a display left of / above the main one). */
  originX?: number;
  originY?: number;
  /** Captured display size in points. */
  screenWidth: number;
  screenHeight: number;
  /** Returned (downscaled) image size in pixels. */
  imageWidth: number;
  imageHeight: number;
}

/**
 * Global-point frame → image-pixel box, clipped to the captured display; null
 * when the element is not on it. Retina is irrelevant here by construction:
 * the backing-pixel PNG is downscaled to imageWidth before anyone sees it, so
 * image px per point is imageWidth / screenWidth whatever the backing scale.
 */
export function projectFrameToImage(frame: AxFrame, g: ShotGeometry): AxFrame | null {
  if (!(g.screenWidth > 0 && g.screenHeight > 0 && g.imageWidth > 0 && g.imageHeight > 0)) return null;
  const sx = g.imageWidth / g.screenWidth;
  const sy = g.imageHeight / g.screenHeight;
  const ox = g.originX || 0;
  const oy = g.originY || 0;
  const x0 = Math.max(0, (frame.x - ox) * sx);
  const y0 = Math.max(0, (frame.y - oy) * sy);
  const x1 = Math.min(g.imageWidth, (frame.x + frame.w - ox) * sx);
  const y1 = Math.min(g.imageHeight, (frame.y + frame.h - oy) * sy);
  if (x1 - x0 < 1 || y1 - y0 < 1) return null;
  return { x: Math.round(x0), y: Math.round(y0), w: Math.max(1, Math.round(x1 - x0)), h: Math.max(1, Math.round(y1 - y0)) };
}

/** The global-point centre of a frame — where a fallback click lands. */
export function frameCentre(frame: AxFrame): { x: number; y: number } {
  return { x: Math.round(frame.x + frame.w / 2), y: Math.round(frame.y + frame.h / 2) };
}

/** Attach image boxes to every element that lands on the captured display. */
export function withImageBoxes(elements: AxElement[], g: ShotGeometry | null): AxElement[] {
  if (!g) return elements;
  return elements.map((e) => {
    const box = projectFrameToImage(e.frame, g);
    return box ? { ...e, box } : e;
  });
}

// ── Status + observation fields ──────────────────────────────────────────────

export type AxReadResult =
  | { kind: 'elements'; elements: AxElement[]; app?: string; truncated: boolean; truncatedReason?: string; elapsedMs: number }
  | { kind: 'unavailable'; reason: 'disabled' | 'helper_missing' | 'not_trusted' | 'failed' | 'geometry'; detail?: string };

/** The one-line status that rides every screenshot (and the agent log). */
export function axStatusLine(r: AxReadResult, binaryName = 'DigbyHelper'): string {
  if (r.kind === 'elements') {
    const onFrame = r.elements.filter((e) => e.box).length;
    return `accessibility tree: ${r.elements.length} element${r.elements.length === 1 ? '' : 's'}${r.app ? ` from ${r.app}` : ''} (${onFrame} on the captured display${r.truncated ? `; truncated at ${r.truncatedReason || 'a limit'}` : ''}, ${Math.round(r.elapsedMs)} ms)`;
  }
  switch (r.reason) {
    case 'disabled':
      return 'accessibility elements off (DIGBY_AX_ELEMENTS=off) — screenshots only';
    case 'helper_missing':
      return 'accessibility elements unavailable: the digby-ax helper is not installed with this agent (it ships in the Digby desktop app) — screenshots only';
    case 'not_trusted':
      return `accessibility elements unavailable: the Accessibility permission is not granted to "${binaryName}" (System Settings → Privacy & Security → Accessibility) — screenshots only`;
    case 'geometry':
      return `accessibility elements unavailable for this frame: ${r.detail || 'screen geometry unknown'} — screenshots only`;
    default:
      return `accessibility elements unavailable: ${r.detail || 'the helper failed'} — screenshots only`;
  }
}

/**
 * The fields a screenshot observation gains. With elements: the list, its
 * source and the status line. Without: ONLY the status line — the observation
 * is otherwise exactly what it was before AX elements existed.
 */
export function axObservationFields(r: AxReadResult, binaryName?: string): { elements?: AxElement[]; elementSource?: 'ax'; axApp?: string; axStatus: string } {
  const axStatus = axStatusLine(r, binaryName);
  if (r.kind !== 'elements') return { axStatus };
  return { elements: r.elements, elementSource: 'ax', ...(r.app ? { axApp: r.app } : {}), axStatus };
}

// ── Running the helper ───────────────────────────────────────────────────────

export interface AxDeps {
  env?: NodeJS.ProcessEnv;
  distDir?: string;
  locate?: (candidates: string[]) => string | null;
  run?: (bin: string, args: string[], timeoutMs: number) => Promise<string>;
}

/** Spawn the helper; resolves its stdout (also on a non-zero exit, which
 *  still prints one JSON line), rejects only when nothing usable came back. */
export function runAxHelper(bin: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, killSignal: 'SIGKILL' }, (err, stdout, stderr) => {
      const out = String(stdout || '').trim();
      if (out) return resolve(out);
      if (err) return reject(new Error(`${err.message}${stderr ? ` — ${String(stderr).slice(-200)}` : ''}`));
      resolve('');
    });
  });
}

/** Build the `tree` argv for the given limits. */
export function axTreeArgs(limits: AxLimits, chromium = false): string[] {
  return [
    'tree',
    '--max-depth', String(limits.maxDepth),
    '--max-elements', String(limits.maxElements),
    '--max-visited', String(limits.maxVisited),
    '--timeout-ms', String(limits.timeoutMs),
    '--max-text', String(limits.maxText),
    ...(chromium ? ['--enable-manual-ax'] : []),
  ];
}

/**
 * Read the frontmost app's elements for the screenshot whose geometry is `g`
 * (null = geometry unknown/unreliable: the list is still read — element
 * actions do not need image coordinates — but no element gets a box).
 * Never throws.
 */
export async function readAxElements(g: ShotGeometry | null, deps: AxDeps = {}): Promise<AxReadResult> {
  const env = deps.env ?? process.env;
  if (!axElementsEnabled(env.DIGBY_AX_ELEMENTS)) return { kind: 'unavailable', reason: 'disabled' };
  const candidates = axHelperCandidates(env, deps.distDir ?? __dirname);
  const bin = (deps.locate ?? ((c: string[]) => locateAxHelper(c)))(candidates);
  if (!bin) return { kind: 'unavailable', reason: 'helper_missing' };
  const limits = axLimitsFromEnv(env);
  let raw: string;
  try {
    // The helper bounds itself; the kill timer is a backstop with margin.
    raw = await (deps.run ?? runAxHelper)(bin, axTreeArgs(limits, axChromiumEnabled(env.DIGBY_AX_CHROMIUM)), limits.timeoutMs + 1500);
  } catch (e: any) {
    return { kind: 'unavailable', reason: 'failed', detail: String(e?.message || e).slice(0, 200) };
  }
  const parsed = parseAxTreeOutput(raw, limits);
  if (!parsed.ok) {
    if (parsed.code === 'AX_NOT_TRUSTED') return { kind: 'unavailable', reason: 'not_trusted' };
    return { kind: 'unavailable', reason: 'failed', detail: `${parsed.code}: ${parsed.error}` };
  }
  return {
    kind: 'elements',
    elements: withImageBoxes(parsed.elements, g),
    ...(parsed.app ? { app: parsed.app } : {}),
    truncated: parsed.truncated,
    ...(parsed.truncatedReason ? { truncatedReason: parsed.truncatedReason } : {}),
    elapsedMs: parsed.elapsedMs,
  };
}

// ── Element actions ──────────────────────────────────────────────────────────

/** Named AX actions the backend may request (plus the three ops below). */
export const AX_ACTIONS = new Set(['AXPress', 'AXShowMenu', 'AXIncrement', 'AXDecrement', 'AXConfirm', 'AXCancel', 'AXRaise', 'AXPick', 'AXOpen']);
export const AX_OPS = new Set(['set_value', 'focus', 'click']);

export interface AxActionRequest {
  ref: string;
  /** An AX action name, or 'set_value' | 'focus' | 'click'. */
  action: string;
  value?: string;
  expect?: { role?: string; subrole?: string; title?: string };
  button?: 'left' | 'right';
  clicks?: 1 | 2;
}

/** Validate a computer_ax_action request from the wire (pure). */
export function parseAxActionRequest(params: Record<string, unknown>): { ok: true; req: AxActionRequest } | { ok: false; error: string } {
  const ref = parseAxRef(params.ref);
  if (!ref) return { ok: false, error: 'computer_ax_action needs ref — an "ax:<pid>:<path>" element reference from the latest element list' };
  const action = String(params.action ?? '');
  if (!AX_ACTIONS.has(action) && !AX_OPS.has(action)) {
    return { ok: false, error: `unsupported element action "${action.slice(0, 40)}" (allowed: ${[...AX_ACTIONS, ...AX_OPS].join(', ')})` };
  }
  if (action === 'set_value' && typeof params.value !== 'string') return { ok: false, error: 'set_value needs value (a string)' };
  const exp = params.expect && typeof params.expect === 'object' ? (params.expect as Record<string, unknown>) : {};
  const expect = {
    ...(sanitizeAxText(exp.role, 64) ? { role: sanitizeAxText(exp.role, 64) } : {}),
    ...(sanitizeAxText(exp.subrole, 64) ? { subrole: sanitizeAxText(exp.subrole, 64) } : {}),
    ...(sanitizeAxText(exp.title, 120) ? { title: sanitizeAxText(exp.title, 120) } : {}),
  };
  return {
    ok: true,
    req: {
      ref: String(params.ref),
      action,
      ...(action === 'set_value' ? { value: String(params.value).slice(0, 10_000) } : {}),
      expect,
      button: params.button === 'right' ? 'right' : 'left',
      clicks: Number(params.clicks) === 2 ? 2 : 1,
    },
  };
}

/** The helper argv for an action. A 'click' only LOCATES the element (fresh
 *  frame); the agent then posts a real click at its centre. */
export function axActArgs(req: AxActionRequest, timeoutMs = 2000): string[] {
  const ref = parseAxRef(req.ref)!;
  const helperAction = req.action === 'click' ? 'locate' : req.action;
  return [
    'act',
    '--pid', String(ref.pid),
    '--path', ref.path,
    '--action', helperAction,
    ...(req.action === 'set_value' ? ['--value', req.value ?? ''] : []),
    ...(req.expect?.role ? ['--expect-role', req.expect.role] : []),
    ...(req.expect?.subrole ? ['--expect-subrole', req.expect.subrole] : []),
    ...(req.expect?.title ? ['--expect-title', req.expect.title] : []),
    '--timeout-ms', String(timeoutMs),
  ];
}

export type AxActParse =
  | { ok: true; performed: string; frame?: AxFrame; role?: string; actions: string[] }
  | { ok: false; code: string; error: string; frame?: AxFrame };

/** Parse the helper's `act` reply (pure). */
export function parseAxActOutput(raw: string): AxActParse {
  let j: any;
  try {
    j = JSON.parse(String(raw || '').trim().split('\n').filter(Boolean).pop() || '');
  } catch {
    return { ok: false, code: 'AX_BAD_OUTPUT', error: 'the accessibility helper printed no JSON' };
  }
  const frame = parseFrame(j?.frame) ?? undefined;
  if (!j || j.ok !== true) {
    return {
      ok: false,
      code: typeof j?.code === 'string' ? j.code.slice(0, 40) : 'AX_FAILED',
      error: sanitizeAxText(j?.error, 300) || 'the element action failed',
      ...(frame ? { frame } : {}),
    };
  }
  return {
    ok: true,
    performed: sanitizeAxText(j.performed, 40) || 'action',
    ...(frame ? { frame } : {}),
    ...(sanitizeAxText(j.role, 64) ? { role: sanitizeAxText(j.role, 64) } : {}),
    actions: Array.isArray(j.actions) ? j.actions.filter((a: unknown): a is string => typeof a === 'string' && AX_NAME_RE.test(a)).slice(0, 12) : [],
  };
}

/** Run one element action through the helper (no pointer involved — the
 *  caller posts the click for 'click'). Never throws. */
export async function runAxAct(req: AxActionRequest, deps: AxDeps = {}): Promise<AxActParse> {
  const env = deps.env ?? process.env;
  const bin = (deps.locate ?? ((c: string[]) => locateAxHelper(c)))(axHelperCandidates(env, deps.distDir ?? __dirname));
  if (!bin) return { ok: false, code: 'AX_HELPER_MISSING', error: 'the digby-ax helper is not installed with this agent' };
  try {
    return parseAxActOutput(await (deps.run ?? runAxHelper)(bin, axActArgs(req), 4000));
  } catch (e: any) {
    return { ok: false, code: 'AX_FAILED', error: String(e?.message || e).slice(0, 200) };
  }
}
