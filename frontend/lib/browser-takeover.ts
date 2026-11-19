/**
 * AGT-4 — pure helpers for the in-app browser takeover (no React).
 *
 * The takeover view shows the remote page's frame in an <img> with
 * object-contain, so the picture can be letterboxed inside its box. Pointer
 * positions are mapped back to the page's own CSS pixels (the frame's natural
 * size is the remote viewport), and keyboard events become the small input
 * vocabulary the backend forwards (browser-service action 'input').
 */

import type { TakeoverInput } from './api/browser-agent';

export interface Box { left: number; top: number; width: number; height: number }
export interface Size { width: number; height: number }

/**
 * Pointer → page coordinates, honouring object-contain letterboxing. Null when
 * the pointer is on the letterbox bars (outside the picture) or sizes are unknown.
 */
export function framePoint(clientX: number, clientY: number, box: Box, natural: Size): { x: number; y: number } | null {
  if (!box.width || !box.height || !natural.width || !natural.height) return null;
  const scale = Math.min(box.width / natural.width, box.height / natural.height);
  const shownW = natural.width * scale;
  const shownH = natural.height * scale;
  const offX = box.left + (box.width - shownW) / 2;
  const offY = box.top + (box.height - shownH) / 2;
  const x = (clientX - offX) / scale;
  const y = (clientY - offY) / scale;
  if (x < 0 || y < 0 || x > natural.width || y > natural.height) return null;
  return { x: Math.round(x), y: Math.round(y) };
}

const NAMED_KEYS = new Set([
  'Enter', 'Tab', 'Backspace', 'Delete', 'Escape', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Insert',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
]);

export interface KeyLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
}

/**
 * A keydown → one takeover input, or null to let the browser handle it (a bare
 * modifier, an IME composition, an unknown key). ⌘ maps to Control: the remote
 * browser runs on Linux, where Control is the shortcut modifier.
 */
export function keyToInput(e: KeyLike): TakeoverInput | null {
  if (e.isComposing || !e.key || e.key === 'Unidentified' || e.key === 'Dead') return null;
  if (e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt' || e.key === 'Meta' || e.key === 'CapsLock') return null;
  const ctrl = !!(e.ctrlKey || e.metaKey);
  const mods = [ctrl ? 'Control' : '', e.altKey ? 'Alt' : '', e.shiftKey && (NAMED_KEYS.has(e.key) || ctrl) ? 'Shift' : ''].filter(Boolean);
  const key = e.key === ' ' ? 'Space' : e.key;
  if (NAMED_KEYS.has(key) || key === 'Space') return { type: 'key', key: [...mods, key].join('+') };
  if ([...key].length === 1) {
    // A printable character: press it (fires real key events, so sites that
    // listen for keydown see it). With Control/Alt it is a chord ("Control+a").
    return { type: 'key', key: mods.length ? [...mods, key.length === 1 && ctrl ? key.toLowerCase() : key].join('+') : key };
  }
  return null;
}

/** Clamp an accumulated wheel delta to one event's range. */
export function wheelInput(dx: number, dy: number, at: { x: number; y: number } | null): TakeoverInput {
  const clamp = (v: number) => Math.max(-3000, Math.min(3000, Math.round(v)));
  return { type: 'wheel', dx: clamp(dx), dy: clamp(dy), ...(at ? { x: at.x, y: at.y } : {}) };
}

/** Pointer travel (px, on the page) beyond which a press becomes a drag. */
export const DRAG_THRESHOLD = 4;
