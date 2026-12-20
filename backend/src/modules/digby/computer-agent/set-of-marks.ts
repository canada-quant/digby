/**
 * AGT-6 — set-of-marks: draw each labelled element's box and its short id onto
 * the screenshot the vision model reads, so "[12] button Save" in the element
 * list and a "12" tag on the image are the same thing.
 *
 * No new dependency: jpeg-js (pure JS) is already a backend dependency
 * (frame-readability.ts decodes with it). Decode → paint RGBA → re-encode.
 * Cost ≈ 50 ms decode + 100–200 ms encode for a 1568-px frame, only on frames
 * that carry an element list.
 *
 * ONLY the copy sent to the model is marked. The raw frame stays the
 * watchdog's byte-identity baseline, the readability input and the user's
 * live panel view — marking those would turn every frame into "changed".
 *
 * Fail-open: anything that goes wrong (not a JPEG, decode limit, no marks)
 * returns null and the caller sends the unmarked frame.
 */

import type { UiBox } from './elements';

/** 3×5 bitmap digits ('0'–'9'), row-major, 1 = ink. */
const DIGITS: Record<string, number[]> = {
  '0': [1, 1, 1, 1, 0, 1, 1, 0, 1, 1, 0, 1, 1, 1, 1],
  '1': [0, 1, 0, 1, 1, 0, 0, 1, 0, 0, 1, 0, 1, 1, 1],
  '2': [1, 1, 1, 0, 0, 1, 1, 1, 1, 1, 0, 0, 1, 1, 1],
  '3': [1, 1, 1, 0, 0, 1, 1, 1, 1, 0, 0, 1, 1, 1, 1],
  '4': [1, 0, 1, 1, 0, 1, 1, 1, 1, 0, 0, 1, 0, 0, 1],
  '5': [1, 1, 1, 1, 0, 0, 1, 1, 1, 0, 0, 1, 1, 1, 1],
  '6': [1, 1, 1, 1, 0, 0, 1, 1, 1, 1, 0, 1, 1, 1, 1],
  '7': [1, 1, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1],
  '8': [1, 1, 1, 1, 0, 1, 1, 1, 1, 1, 0, 1, 1, 1, 1],
  '9': [1, 1, 1, 1, 0, 1, 1, 1, 1, 0, 0, 1, 1, 1, 1],
};

/** High-contrast palette, cycled per mark so neighbours differ. */
const PALETTE: Array<[number, number, number]> = [
  [230, 25, 75],
  [0, 110, 210],
  [235, 110, 0],
  [145, 30, 180],
  [20, 150, 60],
  [210, 30, 200],
];

const SCALE = 2;
const GLYPH_W = 3 * SCALE;
const GLYPH_H = 5 * SCALE;
const GLYPH_GAP = SCALE;
const PAD = 3;
const OUTLINE = 2;
const JPEG_QUALITY = 80;
/** Decode ceiling (a 1568×1013 RGBA frame is ~6 MB). */
const MAX_DECODE_MB = 64;

export interface Mark {
  label: string;
  box: UiBox;
}

interface Rgba {
  data: Uint8Array;
  width: number;
  height: number;
}

function put(img: Rgba, x: number, y: number, c: [number, number, number]): void {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const i = (y * img.width + x) * 4;
  img.data[i] = c[0];
  img.data[i + 1] = c[1];
  img.data[i + 2] = c[2];
  img.data[i + 3] = 255;
}

function fillRect(img: Rgba, x: number, y: number, w: number, h: number, c: [number, number, number]): void {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(img.width, Math.floor(x + w));
  const y1 = Math.min(img.height, Math.floor(y + h));
  for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) put(img, xx, yy, c);
}

function strokeRect(img: Rgba, b: UiBox, c: [number, number, number]): void {
  fillRect(img, b.x, b.y, b.w, OUTLINE, c);
  fillRect(img, b.x, b.y + b.h - OUTLINE, b.w, OUTLINE, c);
  fillRect(img, b.x, b.y, OUTLINE, b.h, c);
  fillRect(img, b.x + b.w - OUTLINE, b.y, OUTLINE, b.h, c);
}

/** Pixel size of a label tag (exported for tests). */
export function labelSize(label: string): { w: number; h: number } {
  const n = label.length;
  return { w: n * GLYPH_W + Math.max(0, n - 1) * GLYPH_GAP + PAD * 2, h: GLYPH_H + PAD * 2 };
}

function drawLabel(img: Rgba, label: string, x: number, y: number, bg: [number, number, number]): void {
  const { w, h } = labelSize(label);
  fillRect(img, x, y, w, h, bg);
  let gx = x + PAD;
  for (const ch of label) {
    const glyph = DIGITS[ch];
    if (glyph) {
      for (let r = 0; r < 5; r++) {
        for (let col = 0; col < 3; col++) {
          if (glyph[r * 3 + col]) fillRect(img, gx + col * SCALE, y + PAD + r * SCALE, SCALE, SCALE, [255, 255, 255]);
        }
      }
    }
    gx += GLYPH_W + GLYPH_GAP;
  }
}

/** Where the tag goes: just above the box's top-left corner when there is
 *  room (keeps the element itself readable), else inside it. Clamped to the
 *  image. Exported for tests. */
export function labelOrigin(box: UiBox, label: string, width: number, height: number): { x: number; y: number } {
  const { w, h } = labelSize(label);
  let x = Math.round(box.x);
  let y = Math.round(box.y) - h;
  if (y < 0) y = Math.round(box.y);
  x = Math.min(Math.max(0, x), Math.max(0, width - w));
  y = Math.min(Math.max(0, y), Math.max(0, height - h));
  return { x, y };
}

/** Paint marks onto an RGBA buffer in place (pure; exported for tests). */
export function paintMarks(img: Rgba, marks: Mark[]): void {
  marks.forEach((m, i) => {
    const c = PALETTE[i % PALETTE.length];
    strokeRect(img, m.box, c);
  });
  // Tags after every outline so no outline crosses a tag.
  marks.forEach((m, i) => {
    const c = PALETTE[i % PALETTE.length];
    const label = m.label.replace(/[^0-9]/g, '').slice(0, 4);
    if (!label) return;
    const o = labelOrigin(m.box, label, img.width, img.height);
    drawLabel(img, label, o.x, o.y, c);
  });
}

function loadJpeg(): any | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('jpeg-js');
  } catch {
    return null;
  }
}

/**
 * Draw the marks onto a base64 JPEG; returns the marked JPEG as base64, or
 * null (send the original) when there is nothing to draw or anything fails.
 */
export function drawMarksOnJpeg(base64: string | undefined, marks: Mark[]): string | null {
  if (!base64 || marks.length === 0) return null;
  const jpeg = loadJpeg();
  if (!jpeg) return null;
  try {
    const decoded = jpeg.decode(Buffer.from(base64, 'base64'), {
      useTArray: true,
      formatAsRGBA: true,
      maxMemoryUsageInMB: MAX_DECODE_MB,
    });
    if (!decoded || !decoded.width || !decoded.height || !decoded.data) return null;
    const img: Rgba = { data: decoded.data, width: decoded.width, height: decoded.height };
    paintMarks(img, marks);
    const encoded = jpeg.encode({ data: img.data, width: img.width, height: img.height }, JPEG_QUALITY);
    return Buffer.from(encoded.data).toString('base64');
  } catch {
    return null;
  }
}
