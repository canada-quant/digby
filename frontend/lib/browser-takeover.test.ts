/**
 * AGT-4 — takeover input helpers: pointer mapping through object-contain
 * letterboxing, and keyboard → input events.
 */

import { describe, expect, it } from 'vitest';
import { framePoint, keyToInput, wheelInput } from './browser-takeover';

const NATURAL = { width: 1280, height: 900 };

describe('framePoint', () => {
  it('maps an un-letterboxed frame one-to-one at its scale', () => {
    expect(framePoint(320, 225, { left: 0, top: 0, width: 640, height: 450 }, NATURAL)).toEqual({ x: 640, y: 450 });
  });

  it('accounts for letterbox bars (a tall box centres the picture vertically)', () => {
    // 640 wide box, 600 tall: the picture is 640×450, offset 75px from the top.
    const box = { left: 10, top: 20, width: 640, height: 600 };
    expect(framePoint(10, 20 + 75, box, NATURAL)).toEqual({ x: 0, y: 0 });
    expect(framePoint(10 + 640, 20 + 75 + 450, box, NATURAL)).toEqual({ x: 1280, y: 900 });
    expect(framePoint(100, 30, box, NATURAL)).toBeNull(); // on the bar above the picture
  });

  it('returns null while sizes are unknown', () => {
    expect(framePoint(1, 1, { left: 0, top: 0, width: 0, height: 0 }, NATURAL)).toBeNull();
    expect(framePoint(1, 1, { left: 0, top: 0, width: 100, height: 100 }, { width: 0, height: 0 })).toBeNull();
  });
});

describe('keyToInput', () => {
  it('presses printable characters (with real key events)', () => {
    expect(keyToInput({ key: 'a' })).toEqual({ type: 'key', key: 'a' });
    expect(keyToInput({ key: 'A', shiftKey: true })).toEqual({ type: 'key', key: 'A' });
    expect(keyToInput({ key: ' ' })).toEqual({ type: 'key', key: 'Space' });
  });

  it('maps named keys and chords (⌘ becomes Control on the remote Linux browser)', () => {
    expect(keyToInput({ key: 'Enter' })).toEqual({ type: 'key', key: 'Enter' });
    expect(keyToInput({ key: 'Tab', shiftKey: true })).toEqual({ type: 'key', key: 'Shift+Tab' });
    expect(keyToInput({ key: 'a', metaKey: true })).toEqual({ type: 'key', key: 'Control+a' });
    expect(keyToInput({ key: 'Backspace', ctrlKey: true })).toEqual({ type: 'key', key: 'Control+Backspace' });
  });

  it('ignores bare modifiers, composition and unknown keys', () => {
    expect(keyToInput({ key: 'Shift' })).toBeNull();
    expect(keyToInput({ key: 'Meta' })).toBeNull();
    expect(keyToInput({ key: 'a', isComposing: true })).toBeNull();
    expect(keyToInput({ key: 'Unidentified' })).toBeNull();
    expect(keyToInput({ key: 'MediaPlayPause' })).toBeNull();
  });
});

describe('wheelInput', () => {
  it('clamps and rounds the accumulated delta', () => {
    expect(wheelInput(0.4, 99999, { x: 5, y: 6 })).toEqual({ type: 'wheel', dx: 0, dy: 3000, x: 5, y: 6 });
    expect(wheelInput(-20, 0, null)).toEqual({ type: 'wheel', dx: -20, dy: 0 });
  });
});
