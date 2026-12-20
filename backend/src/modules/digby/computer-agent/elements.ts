/**
 * AGT-6 — labelled UI elements for computer use, one shape for both platforms.
 *
 * Before this module the Mac path was screenshot-only: the vision model read
 * pixels and clicked coordinates. Windows already had a UI Automation tree
 * (computer_uia_tree), but only as a TEXT observation the model had to
 * cross-reference by runtime_id.
 *
 * This module is the pure middle of the new path:
 *
 *   Mac agent (digby-ax helper)  ──elements[] with every screenshot──┐
 *                                                                    ├─► normalize → ElementSet
 *   Windows agent (uia_tree)     ──UiaNode tree──────────────────────┘     (short ids "1".."n")
 *
 *   ElementSet ─► renderElementList()  — the compact list the model reads
 *              ─► marksFor()           — the boxes set-of-marks.ts draws on the frame
 *              ─► planElementAction()  — click_element / press / set_value {id}
 *                                        → what the driver dispatches
 *
 * NOTHING from the device is trusted: every field is re-validated and bounded
 * here even though the agent bounds it too (a buggy or old agent must not be
 * able to blow the model's context or smuggle a password value through).
 *
 * Coordinates. `frame` is in the device's SCREEN units (macOS: global
 * Core Graphics points, top-left origin; Windows: physical virtual-screen
 * pixels). `box` is in IMAGE pixels of the screenshot the set was captured
 * with — the same space the model clicks in. The Mac agent projects frames to
 * boxes itself (it knows the captured display's origin and point size); the
 * Windows agent does not send its virtual-screen origin, so UIA elements carry
 * no box unless the observation reports `screenOriginX/Y` (then the backend
 * projects them with projectFrameToBox).
 *
 * Ids are reassigned on every element set (every Mac frame; every Windows
 * uia_tree read): an id is only meaningful against the LATEST list, and the
 * loop clears a Mac set as soon as a new frame arrives without elements.
 */

export type ElementSource = 'ax' | 'uia';

export interface UiBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface UiElement {
  /** Short id, "1".."n" — what the model passes to click_element / press / set_value. */
  id: string;
  source: ElementSource;
  /** macOS: the agent's re-resolvable element reference ("ax:<pid>:<path>"). */
  ref?: string;
  /** Windows: the UIA runtime_id (computer_uia_invoke's key). */
  runtimeId?: number[];
  /** Raw role as the platform names it (AXButton / button). */
  role: string;
  subrole?: string;
  /** Title, else description — '' when the element has neither. */
  name: string;
  description?: string;
  /** Truncated value. NEVER present on a secure (password) field. */
  value?: string;
  /** Secure text field: its value is never read, sent or set by id. */
  secure?: boolean;
  enabled: boolean;
  focused: boolean;
  /** AX action names (AXPress, AXShowMenu, …) or UIA pattern names (invoke, toggle, …). */
  actions: string[];
  /** Screen units (see the module comment). */
  frame?: UiBox;
  /** Image pixels of the frame this set was captured with. */
  box?: UiBox;
}

export interface ElementSet {
  source: ElementSource;
  elements: UiElement[];
  /** Candidates before the list cap (elements.length ≤ total). */
  total: number;
  app?: string;
  /** Frame sequence the boxes belong to (absent for a Windows uia_tree set). */
  frameSeq?: number;
  imageWidth?: number;
  imageHeight?: number;
  /** False when no element could be placed on the frame (boxes absent). */
  positionsAvailable: boolean;
}

// ── Bounds (defence in depth — the agents bound their own output too) ────────

/** Elements accepted from one observation before any filtering. */
export const ELEMENT_INGEST_HARD_CAP = 800;
/** Elements listed to the model (ids assigned) per set. */
export const ELEMENT_LIST_CAP = 150;
/** Characters of the rendered list (the model's context budget for it). */
export const ELEMENT_LIST_MAX_CHARS = 9_000;
/** Per-field text cap. */
export const ELEMENT_TEXT_MAX = 120;
/** AX/UIA action names kept per element. */
const MAX_ACTIONS = 12;
/** Depth bound for the UIA tree flatten (the helper bounds depth at 32). */
const UIA_FLATTEN_MAX_DEPTH = 40;

/** Stable prefix of the list text in the model input — stripOlderElementLists keys on it. */
export const ELEMENT_LIST_MARKER = 'Labelled UI elements';

const AX_REF_RE = /^ax:\d{1,10}:[wm](?:\.\d{1,5}){0,64}$/;
const AX_ACTION_RE = /^AX[A-Za-z]{1,40}$/;
const UIA_PATTERNS = ['invoke', 'toggle', 'expand', 'select', 'focus', 'set_value'] as const;
export type UiaPattern = (typeof UIA_PATTERNS)[number];

/** Collapse whitespace, strip control characters, cap length. undefined when empty. */
export function sanitizeElementText(v: unknown, max = ELEMENT_TEXT_MAX): string | undefined {
  if (typeof v !== 'string' && typeof v !== 'number') return undefined;
  // eslint-disable-next-line no-control-regex
  const s = String(v).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(1, max - 1))}…`;
}

/**
 * Is this a secure (password) text field? macOS: AppKit's NSSecureTextField
 * and WebKit/Chromium password inputs report role AXTextField with subrole
 * AXSecureTextField (a few report the role itself as AXSecureTextField).
 * Windows: UIA's IsPassword is not in the helper's wire shape, so an edit
 * named like a password is treated as one (a false positive only hides a
 * value; a false negative would leak one).
 */
export function isSecureElement(role: string | undefined, subrole?: string, name?: string, source: ElementSource = 'ax'): boolean {
  const r = String(role || '');
  const s = String(subrole || '');
  if (/secure/i.test(r) || /secure/i.test(s)) return true;
  if (source === 'uia' && /^(edit|text ?field|password)$/i.test(r) && /pass(?:word|code|phrase)?\b|\bpwd\b|\bpin\b|kennwort|passwort|mot de passe|contraseña/i.test(String(name || ''))) return true;
  if (source === 'uia' && /^password$/i.test(r)) return true;
  return false;
}

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** A finite, positive-size rectangle from {x,y,w,h} (or {x,y,width,height}). */
export function parseBox(v: unknown): UiBox | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const x = num(o.x);
  const y = num(o.y);
  const w = num(o.w ?? o.width);
  const h = num(o.h ?? o.height);
  if (x === null || y === null || w === null || h === null) return null;
  if (!(w > 0) || !(h > 0)) return null;
  if (Math.abs(x) > 1e6 || Math.abs(y) > 1e6 || w > 1e6 || h > 1e6) return null;
  return { x, y, w, h };
}

/** Clip a box to the image; null when nothing of it is left (< 1 px). */
export function clipBoxToImage(b: UiBox, imageWidth: number, imageHeight: number): UiBox | null {
  if (!(imageWidth > 0) || !(imageHeight > 0)) return null;
  const x0 = Math.max(0, b.x);
  const y0 = Math.max(0, b.y);
  const x1 = Math.min(imageWidth, b.x + b.w);
  const y1 = Math.min(imageHeight, b.y + b.h);
  if (x1 - x0 < 1 || y1 - y0 < 1) return null;
  return { x: Math.round(x0), y: Math.round(y0), w: Math.max(1, Math.round(x1 - x0)), h: Math.max(1, Math.round(y1 - y0)) };
}

/** Screen-unit frame → image-pixel box of a screenshot whose captured region
 *  starts at (originX, originY) and spans screenWidth × screenHeight screen
 *  units, downscaled to imageWidth × imageHeight. null when off the frame. */
export function projectFrameToBox(
  frame: UiBox,
  g: { originX?: number; originY?: number; screenWidth?: number; screenHeight?: number; imageWidth?: number; imageHeight?: number },
): UiBox | null {
  const sw = Number(g.screenWidth) || 0;
  const sh = Number(g.screenHeight) || 0;
  const iw = Number(g.imageWidth) || 0;
  const ih = Number(g.imageHeight) || 0;
  if (!(sw > 0 && sh > 0 && iw > 0 && ih > 0)) return null;
  const sx = iw / sw;
  const sy = ih / sh;
  const ox = Number(g.originX) || 0;
  const oy = Number(g.originY) || 0;
  return clipBoxToImage({ x: (frame.x - ox) * sx, y: (frame.y - oy) * sy, w: frame.w * sx, h: frame.h * sy }, iw, ih);
}

type Candidate = Omit<UiElement, 'id'>;

/**
 * Validate + bound the Mac agent's `elements` array (the digby-ax helper's
 * output after the agent's own projection). Drops anything malformed; a
 * secure field loses its value no matter what the agent sent.
 */
export function normalizeAxElements(raw: unknown, image?: { imageWidth?: number; imageHeight?: number }): Candidate[] {
  if (!Array.isArray(raw)) return [];
  const out: Candidate[] = [];
  const iw = Number(image?.imageWidth) || 0;
  const ih = Number(image?.imageHeight) || 0;
  for (const item of raw.slice(0, ELEMENT_INGEST_HARD_CAP)) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    const ref = typeof o.ref === 'string' ? o.ref : '';
    if (!AX_REF_RE.test(ref)) continue;
    const role = sanitizeElementText(o.role, 64);
    if (!role) continue;
    const subrole = sanitizeElementText(o.subrole, 64);
    const title = sanitizeElementText(o.title);
    const description = sanitizeElementText(o.description);
    const secure = o.secure === true || isSecureElement(role, subrole, title, 'ax');
    const actions = Array.isArray(o.actions)
      ? [...new Set(o.actions.filter((a): a is string => typeof a === 'string' && AX_ACTION_RE.test(a)))].slice(0, MAX_ACTIONS)
      : [];
    const frame = parseBox(o.frame) ?? undefined;
    const rawBox = parseBox(o.box);
    const box = rawBox && iw > 0 && ih > 0 ? clipBoxToImage(rawBox, iw, ih) ?? undefined : rawBox ?? undefined;
    out.push({
      source: 'ax',
      ref,
      role,
      ...(subrole ? { subrole } : {}),
      name: title || description || '',
      ...(description && description !== title ? { description } : {}),
      ...(!secure && sanitizeElementText(o.value) ? { value: sanitizeElementText(o.value) } : {}),
      ...(secure ? { secure: true } : {}),
      enabled: o.enabled !== false,
      focused: o.focused === true,
      actions,
      ...(frame ? { frame } : {}),
      ...(box ? { box } : {}),
    });
  }
  return out;
}

/** UIA role → the patterns an element of that role usually supports (the
 *  helper's wire shape carries no pattern list, so the role is the hint; a
 *  wrong guess comes back as UIA_E_UNSUPPORTED, never a silent mis-act). */
export function uiaPatternsForRole(role: string): UiaPattern[] {
  const r = role.toLowerCase().replace(/[\s_-]+/g, '');
  if (r === 'button' || r === 'splitbutton' || r === 'hyperlink' || r === 'link' || r === 'menuitem' || r === 'image') return ['invoke', 'focus'];
  if (r === 'checkbox' || r === 'togglebutton') return ['toggle', 'focus'];
  if (r === 'radiobutton' || r === 'listitem' || r === 'tabitem' || r === 'dataitem') return ['select', 'focus'];
  if (r === 'combobox' || r === 'treeitem' || r === 'menu' || r === 'menubar' || r === 'menubaritem') return ['expand', 'focus'];
  if (r === 'edit' || r === 'document' || r === 'textfield') return ['set_value', 'focus'];
  if (r === 'slider' || r === 'spinner') return ['set_value', 'focus'];
  return [];
}

/**
 * Flatten the Windows helper's UiaNode tree ({name, role, automation_id,
 * runtime_id, rect:{x,y,w,h}, focused, value?, children}) into candidates.
 * Elision markers and nodes without a usable runtime_id are skipped (they
 * cannot be invoked). Boxes are only computed when `geometry` carries the
 * virtual-screen origin — without it a projection could land on the wrong
 * monitor, and no box is better than a wrong one.
 */
export function flattenUiaTree(
  tree: unknown,
  geometry?: { originX?: number; originY?: number; screenWidth?: number; screenHeight?: number; imageWidth?: number; imageHeight?: number; originKnown?: boolean },
): Candidate[] {
  const out: Candidate[] = [];
  const project = !!geometry?.originKnown;
  const walk = (node: unknown, depth: number) => {
    if (out.length >= ELEMENT_INGEST_HARD_CAP || depth > UIA_FLATTEN_MAX_DEPTH) return;
    if (!node || typeof node !== 'object') return;
    const n = node as Record<string, unknown>;
    const role = sanitizeElementText(n.role, 64) || '';
    const name = sanitizeElementText(n.name) || '';
    const runtimeId = Array.isArray(n.runtime_id)
      ? n.runtime_id.map((v) => num(v)).filter((v): v is number => v !== null).map((v) => Math.round(v))
      : [];
    if (role && role.toLowerCase() !== 'elision' && runtimeId.length > 0 && runtimeId.length === (n.runtime_id as unknown[]).length) {
      const frame = parseBox(n.rect) ?? undefined;
      const secure = isSecureElement(role, undefined, name, 'uia');
      const value = secure ? undefined : sanitizeElementText(n.value);
      const actions = uiaPatternsForRole(role);
      const box = project && frame ? projectFrameToBox(frame, geometry!) ?? undefined : undefined;
      if (actions.length > 0 || name || value) {
        out.push({
          source: 'uia',
          runtimeId: runtimeId.slice(0, 16),
          role,
          name,
          ...(value ? { value } : {}),
          ...(secure ? { secure: true } : {}),
          enabled: n.enabled !== false,
          focused: n.focused === true,
          actions,
          ...(frame ? { frame } : {}),
          ...(box ? { box } : {}),
        });
      }
    }
    if (Array.isArray(n.children)) for (const c of n.children) walk(c, depth + 1);
  };
  walk(tree, 0);
  return out;
}

/** Roles that are interactive even when the element lists no action. */
const INTERACTIVE_ROLE_RE = /^(AX)?(button|checkbox|radiobutton|popupbutton|menubutton|combobox|textfield|textarea|searchfield|link|hyperlink|menuitem|menubaritem|tab|slider|incrementor|disclosuretriangle|switch|edit|splitbutton|togglebutton|listitem|tabitem|treeitem|spinner)$/i;
/** AX actions that do not make an element a click target on their own. */
const PASSIVE_AX_ACTIONS = new Set(['AXShowMenu', 'AXScrollToVisible', 'AXShowDefaultUI', 'AXShowAlternateUI']);

export function isActionableElement(el: Pick<UiElement, 'role' | 'actions' | 'source'>): boolean {
  if (INTERACTIVE_ROLE_RE.test(el.role)) return true;
  if (el.source === 'ax') return el.actions.some((a) => !PASSIVE_AX_ACTIONS.has(a));
  return el.actions.length > 0;
}

/**
 * Build the set the model sees: AX candidates that landed on the frame first
 * (an element the model cannot see in the image is noise) — unless NONE did
 * (geometry unknown), then all of them; at most ELEMENT_LIST_CAP, keeping
 * actionable elements over plain text when the cap bites; tree order kept;
 * ids "1".."n" assigned in that order.
 */
export function buildElementSet(
  candidates: Candidate[],
  meta: { source: ElementSource; app?: string; frameSeq?: number; imageWidth?: number; imageHeight?: number; cap?: number },
): ElementSet | null {
  if (candidates.length === 0) return null;
  const cap = Math.max(1, Math.min(meta.cap ?? ELEMENT_LIST_CAP, ELEMENT_LIST_CAP));
  const placed = candidates.filter((c) => !!c.box);
  const positionsAvailable = placed.length > 0;
  const pool = meta.source === 'ax' && positionsAvailable ? placed : candidates;
  let chosen: Candidate[];
  if (pool.length <= cap) {
    chosen = pool;
  } else {
    const keep = new Set<Candidate>();
    for (const c of pool) {
      if (keep.size >= cap) break;
      if (isActionableElement(c)) keep.add(c);
    }
    for (const c of pool) {
      if (keep.size >= cap) break;
      keep.add(c);
    }
    chosen = pool.filter((c) => keep.has(c));
  }
  const elements: UiElement[] = chosen.map((c, i) => ({ ...c, id: String(i + 1) }));
  return {
    source: meta.source,
    elements,
    total: pool.length,
    ...(meta.app ? { app: sanitizeElementText(meta.app, 80) } : {}),
    ...(typeof meta.frameSeq === 'number' ? { frameSeq: meta.frameSeq } : {}),
    ...(meta.imageWidth ? { imageWidth: meta.imageWidth } : {}),
    ...(meta.imageHeight ? { imageHeight: meta.imageHeight } : {}),
    positionsAvailable: elements.some((e) => !!e.box),
  };
}

/**
 * What the observation means for the element set the model acts against:
 *   undefined → keep the current set;  null → clear it;  a set → replace it.
 * A Mac frame without elements CLEARS the set (its ids described the previous
 * screen); a Windows frame keeps the last uia_tree set (UIA runtime ids stay
 * valid while the element exists, and invoking a vanished one fails loudly
 * with UIA_E_NOT_FOUND).
 */
export function elementSetFromObservation(
  obs: {
    ok: boolean;
    action?: string;
    screenshotBase64?: string;
    imageWidth?: number;
    imageHeight?: number;
    screenWidth?: number;
    screenHeight?: number;
    screenOriginX?: number;
    screenOriginY?: number;
    elements?: unknown;
    elementSource?: string;
    frontmostApp?: string;
    axApp?: string;
    tree?: unknown;
    frame?: { seq?: number };
  },
  platform: 'macos' | 'windows' | null | undefined,
): ElementSet | null | undefined {
  if (!obs || !obs.ok) return undefined;
  if (obs.action === 'uia_tree' && obs.tree) {
    const originKnown = typeof obs.screenOriginX === 'number' && typeof obs.screenOriginY === 'number';
    return buildElementSet(flattenUiaTree(obs.tree, {
      originKnown,
      originX: obs.screenOriginX,
      originY: obs.screenOriginY,
      screenWidth: obs.screenWidth,
      screenHeight: obs.screenHeight,
      imageWidth: obs.imageWidth,
      imageHeight: obs.imageHeight,
    }), { source: 'uia', app: obs.frontmostApp });
  }
  if (!obs.screenshotBase64) return undefined;
  if (Array.isArray(obs.elements)) {
    return buildElementSet(normalizeAxElements(obs.elements, obs), {
      source: 'ax',
      app: obs.axApp || obs.frontmostApp,
      frameSeq: obs.frame?.seq,
      imageWidth: obs.imageWidth,
      imageHeight: obs.imageHeight,
    });
  }
  return platform === 'windows' ? undefined : null;
}

/** "AXButton" → "button", "AXCloseButton" subrole → "close". */
function shortRole(el: Pick<UiElement, 'role' | 'subrole'>): string {
  const r = el.role.replace(/^AX/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  const s = el.subrole ? el.subrole.replace(/^AX/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase() : '';
  return s && s !== r ? `${r} (${s})` : r;
}

/** Friendly verbs for the actions an element supports (the list stays short). */
function verbs(el: UiElement): string[] {
  if (el.source === 'uia') return el.actions;
  const map: Record<string, string> = {
    AXPress: 'press', AXShowMenu: 'show_menu', AXIncrement: 'increment', AXDecrement: 'decrement',
    AXConfirm: 'confirm', AXCancel: 'cancel', AXRaise: 'raise', AXPick: 'pick', AXOpen: 'open',
  };
  return el.actions.filter((a) => a !== 'AXScrollToVisible').map((a) => map[a] || a);
}

/** One list line: `[12] button "Save" @(612,404 88×28) value="…" focused — press, show_menu`. */
export function renderElementLine(el: UiElement): string {
  let s = `[${el.id}] ${shortRole(el)}`;
  if (el.name) s += ` "${el.name}"`;
  if (el.description && el.description !== el.name) s += ` (${el.description})`;
  if (el.box) s += ` @(${el.box.x},${el.box.y} ${el.box.w}×${el.box.h})`;
  if (el.secure) s += ' [secure field — value hidden]';
  else if (el.value !== undefined) s += ` value="${el.value}"`;
  if (el.focused) s += ' focused';
  if (!el.enabled) s += ' disabled';
  const v = verbs(el);
  if (v.length) s += ` — ${v.join(', ')}`;
  return s;
}

/** The compact list the model reads (bounded by ELEMENT_LIST_MAX_CHARS). */
export function renderElementList(set: ElementSet, maxChars = ELEMENT_LIST_MAX_CHARS): string {
  const where = set.source === 'ax'
    ? set.positionsAvailable
      ? 'from the macOS accessibility tree; @(x,y w×h) is the element\'s box in THIS screenshot\'s pixel space, and the numbered marks drawn on the image are the same ids'
      : 'from the macOS accessibility tree (positions unavailable for this frame — act by id, not by coordinates)'
    : 'from the last uia_tree read (Windows UI Automation)';
  const header =
    `${ELEMENT_LIST_MARKER}${set.app ? ` in ${set.app}` : ''} (${set.elements.length}${set.total > set.elements.length ? ` of ${set.total}` : ''}; ${where}). ` +
    'Act on one with click_element {id}, press {id, action} or set_value {id, value}. Ids are only valid for THIS list.';
  const lines: string[] = [header];
  let used = header.length;
  let shown = 0;
  for (const el of set.elements) {
    const line = renderElementLine(el);
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
    shown++;
  }
  if (shown < set.elements.length) lines.push(`[+${set.elements.length - shown} more labelled elements not shown — context budget]`);
  return lines.join('\n');
}

/** Marks to draw on the frame: actionable elements with a box, larger first
 *  (so small labels paint on top), at most `max`, skipping slivers. */
export function marksFor(set: ElementSet | null, max = 80): Array<{ label: string; box: UiBox }> {
  if (!set) return [];
  return set.elements
    .filter((e) => e.box && e.box.w * e.box.h >= 64 && isActionableElement(e))
    .slice(0, max)
    .sort((a, b) => b.box!.w * b.box!.h - a.box!.w * a.box!.h)
    .map((e) => ({ label: e.id, box: e.box! }));
}

/** The model may send the id as "12", 12, "[12]" or "e12". */
export function normalizeElementId(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(Math.round(raw));
  if (typeof raw !== 'string') return null;
  const m = /^\s*\[?\s*[#eE]?(\d{1,5})\s*\]?\s*$/.exec(raw);
  return m ? String(Number(m[1])) : null;
}

// ── id → dispatch plan ──────────────────────────────────────────────────────

export type ElementActionName = 'click_element' | 'press' | 'set_value';

/** What the driver needs to act on an element (never model-supplied). */
export interface ResolvedElement {
  id: string;
  source: ElementSource;
  ref?: string;
  runtimeId?: number[];
  role: string;
  subrole?: string;
  name: string;
  actions: string[];
  /** Image-pixel centre of the box (coordinate fallback), when placed. */
  centre?: { x: number; y: number };
  /** macOS: the AX action / op the agent performs ('AXPress', 'set_value', 'focus', 'click'). */
  axAction?: string;
  /** Windows: the UIA pattern computer_uia_invoke applies. */
  uiaPattern?: UiaPattern;
  /** Coordinate click parameters when the action needs a real pointer (right/double click). */
  button?: 'left' | 'right';
  clicks?: 1 | 2;
  /** May the driver fall back to a coordinate click at `centre` when the
   *  element action itself fails (unsupported / stale / old agent)? */
  coordinateFallback: boolean;
}

export type ElementActionPlan = { ok: true; element: ResolvedElement } | { ok: false; error: string };

const FRIENDLY_TO_AX: Record<string, string> = {
  press: 'AXPress', click: 'AXPress', invoke: 'AXPress', toggle: 'AXPress', activate: 'AXPress',
  show_menu: 'AXShowMenu', menu: 'AXShowMenu', context_menu: 'AXShowMenu',
  increment: 'AXIncrement', decrement: 'AXDecrement', confirm: 'AXConfirm', cancel: 'AXCancel',
  raise: 'AXRaise', pick: 'AXPick', select: 'AXPick', open: 'AXOpen', expand: 'AXPress',
};
const FRIENDLY_TO_UIA: Record<string, UiaPattern> = {
  press: 'invoke', click: 'invoke', invoke: 'invoke', activate: 'invoke', axpress: 'invoke', confirm: 'invoke', open: 'invoke',
  toggle: 'toggle', expand: 'expand', show_menu: 'expand', axshowmenu: 'expand', collapse: 'expand',
  select: 'select', pick: 'select', axpick: 'select', focus: 'focus',
};

function centreOf(box?: UiBox): { x: number; y: number } | undefined {
  return box ? { x: Math.round(box.x + box.w / 2), y: Math.round(box.y + box.h / 2) } : undefined;
}

/**
 * Turn `click_element {id}` / `press {id, action}` / `set_value {id, value}`
 * into what the driver dispatches. Pure — every refusal names the fix.
 */
export function planElementAction(
  set: ElementSet | null,
  req: { name: ElementActionName; id: unknown; action?: string; value?: string; button?: 'left' | 'right'; clicks?: 1 | 2 },
): ElementActionPlan {
  if (!set || set.elements.length === 0) {
    return { ok: false, error: `${req.name} needs a labelled element list, and there is none for the current screen — take a screenshot${set === null ? '' : ' (or uia_tree on Windows)'} and act by coordinates if no list appears.` };
  }
  const id = normalizeElementId(req.id);
  if (!id) return { ok: false, error: `${req.name} requires id — the number in brackets from the latest labelled element list (e.g. id: "12").` };
  const el = set.elements.find((e) => e.id === id);
  if (!el) {
    return { ok: false, error: `No element [${id}] in the latest labelled list (ids 1–${set.elements.length}; ids are reassigned on every frame). Use an id from the most recent list.` };
  }
  const base: ResolvedElement = {
    id: el.id,
    source: el.source,
    ...(el.ref ? { ref: el.ref } : {}),
    ...(el.runtimeId ? { runtimeId: el.runtimeId } : {}),
    role: el.role,
    ...(el.subrole ? { subrole: el.subrole } : {}),
    name: el.name,
    actions: el.actions,
    ...(el.box ? { centre: centreOf(el.box) } : {}),
    coordinateFallback: false,
  };
  const label = `[${el.id}] ${shortRole(el)}${el.name ? ` "${el.name}"` : ''}`;

  if (req.name === 'set_value') {
    if (el.secure) {
      return { ok: false, error: `${label} is a secure (password) field — Digby never reads or sets password fields by element id. Ask the user to enter it themselves (ask_user), or have them confirm before typing it.` };
    }
    if (typeof req.value !== 'string') return { ok: false, error: 'set_value requires value (the text to put in the field).' };
    if (!el.enabled) return { ok: false, error: `${label} is disabled — it cannot take a value right now.` };
    if (el.source === 'ax') return { ok: true, element: { ...base, axAction: 'set_value', coordinateFallback: !!base.centre } };
    return { ok: true, element: { ...base, uiaPattern: 'set_value', coordinateFallback: false } };
  }

  if (req.name === 'press') {
    if (!el.enabled) return { ok: false, error: `${label} is disabled — pressing it would do nothing.` };
    const raw = String(req.action || 'press').trim();
    if (el.source === 'ax') {
      const ax = AX_ACTION_RE.test(raw) ? raw : FRIENDLY_TO_AX[raw.toLowerCase()] || (raw.toLowerCase() === 'focus' ? 'focus' : '');
      if (!ax) return { ok: false, error: `Unknown action "${raw}" for ${label}. It supports: ${verbs(el).join(', ') || 'no named actions — use click_element'}.` };
      if (ax !== 'focus' && el.actions.length > 0 && !el.actions.includes(ax)) {
        return { ok: false, error: `${label} does not support ${ax}. It supports: ${verbs(el).join(', ') || 'no named actions'} — or use click_element.` };
      }
      return { ok: true, element: { ...base, axAction: ax, coordinateFallback: ax === 'AXPress' && !!base.centre } };
    }
    const pattern = FRIENDLY_TO_UIA[raw.toLowerCase()];
    if (!pattern) return { ok: false, error: `Unknown action "${raw}" for ${label}. UI Automation patterns: invoke, toggle, expand, select, focus.` };
    return { ok: true, element: { ...base, uiaPattern: pattern, coordinateFallback: pattern === 'invoke' && !!base.centre } };
  }

  // click_element
  const button = req.button === 'right' ? 'right' : 'left';
  const clicks = req.clicks === 2 ? 2 : 1;
  const plain = button === 'left' && clicks === 1;
  if (el.source === 'ax') {
    // A plain click on a pressable element is AXPress (no pointer, no
    // geometry); everything else is a real click at the element's FRESH
    // centre, which the agent re-reads from the accessibility tree.
    if (plain && el.actions.includes('AXPress')) {
      return { ok: true, element: { ...base, axAction: 'AXPress', coordinateFallback: !!base.centre } };
    }
    return { ok: true, element: { ...base, axAction: 'click', button, clicks, coordinateFallback: !!base.centre } };
  }
  if (plain) {
    // A plain click on a text field means "put the caret there" → focus.
    const first = el.actions[0] as UiaPattern | undefined;
    const pattern = first === 'set_value' ? (el.actions.includes('focus') ? 'focus' : null) : first ?? null;
    if (pattern) return { ok: true, element: { ...base, uiaPattern: pattern, coordinateFallback: !!base.centre } };
  }
  if (base.centre) return { ok: true, element: { ...base, button, clicks, coordinateFallback: true } };
  return {
    ok: false,
    error: `${label} has no UI Automation pattern for a ${plain ? 'click' : `${button}${clicks === 2 ? ' double' : ''}-click`} and its position on the screenshot is unknown — click it by coordinates from the screenshot instead.`,
  };
}
