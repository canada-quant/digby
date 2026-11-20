/**
 * AGT-6 — set-of-marks: the element ids drawn onto the frame the model reads,
 * with jpeg-js (an existing backend dependency — no new one).
 */

import { drawMarksOnJpeg, paintMarks, labelOrigin, labelSize } from "./set-of-marks";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const jpeg = require("jpeg-js");

function solidJpeg(width: number, height: number, rgb: [number, number, number]): string {
  const data = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = rgb[0];
    data[i * 4 + 1] = rgb[1];
    data[i * 4 + 2] = rgb[2];
    data[i * 4 + 3] = 255;
  }
  return Buffer.from(jpeg.encode({ data, width, height }, 90).data).toString("base64");
}

function pixel(b64: string, x: number, y: number): [number, number, number] {
  const d = jpeg.decode(Buffer.from(b64, "base64"), { useTArray: true, formatAsRGBA: true });
  const i = (y * d.width + x) * 4;
  return [d.data[i], d.data[i + 1], d.data[i + 2]];
}

const near = (a: [number, number, number], b: [number, number, number], tol = 40) =>
  Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol;

describe("set-of-marks", () => {
  it("draws a box outline and an id tag onto a JPEG, same dimensions, valid JPEG out", () => {
    const src = solidJpeg(320, 200, [240, 240, 240]);
    const out = drawMarksOnJpeg(src, [{ label: "12", box: { x: 100, y: 80, w: 120, h: 60 } }]);
    expect(typeof out).toBe("string");
    const d = jpeg.decode(Buffer.from(out!, "base64"), { useTArray: true, formatAsRGBA: true });
    expect([d.width, d.height]).toEqual([320, 200]);
    // The outline (first palette colour, red) is on the box edge…
    expect(near(pixel(out!, 160, 80), [230, 25, 75])).toBe(true);
    // …the box interior is untouched…
    expect(near(pixel(out!, 160, 110), [240, 240, 240])).toBe(true);
    // …and the source frame itself was not modified (the watchdog baseline).
    expect(near(pixel(src, 160, 80), [240, 240, 240])).toBe(true);
  });

  it("the tag sits above the box when there is room, inside it at the top edge, clamped to the image", () => {
    const { h } = labelSize("7");
    expect(labelOrigin({ x: 50, y: 100, w: 40, h: 20 }, "7", 300, 300)).toEqual({ x: 50, y: 100 - h });
    expect(labelOrigin({ x: 50, y: 2, w: 40, h: 20 }, "7", 300, 300)).toEqual({ x: 50, y: 2 });
    const right = labelOrigin({ x: 299, y: 100, w: 1, h: 20 }, "123", 300, 300);
    expect(right.x + labelSize("123").w).toBeLessThanOrEqual(300);
  });

  it("paints white digits on the coloured tag", () => {
    const img = { data: new Uint8Array(100 * 60 * 4).fill(0), width: 100, height: 60 };
    paintMarks(img, [{ label: "8", box: { x: 10, y: 30, w: 50, h: 20 } }]);
    // "8" has ink on its top-left glyph cell: (x+PAD, y+PAD) of the tag.
    const o = labelOrigin({ x: 10, y: 30, w: 50, h: 20 }, "8", 100, 60);
    const i = ((o.y + 3) * 100 + (o.x + 3)) * 4;
    expect([img.data[i], img.data[i + 1], img.data[i + 2]]).toEqual([255, 255, 255]);
  });

  it("fails OPEN: no marks, no frame or a non-JPEG payload → null (send the original)", () => {
    expect(drawMarksOnJpeg(solidJpeg(10, 10, [0, 0, 0]), [])).toBeNull();
    expect(drawMarksOnJpeg(undefined, [{ label: "1", box: { x: 0, y: 0, w: 5, h: 5 } }])).toBeNull();
    expect(drawMarksOnJpeg("RnJhbWUx".repeat(10), [{ label: "1", box: { x: 0, y: 0, w: 5, h: 5 } }])).toBeNull();
  });
});
