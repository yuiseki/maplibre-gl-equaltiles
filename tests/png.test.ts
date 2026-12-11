import { describe, expect, it } from "vitest";
import { crc32, inflateSync } from "node:zlib";
import { encodePng } from "../src/png.js";

/** Verifies PNG signature, all chunk CRCs, IHDR, and returns the inflated raw scanlines. */
function decodePngRaw(png: Uint8Array): { width: number; height: number; raw: Uint8Array } {
  expect([...png.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let p = 8;
  let width = 0, height = 0;
  const idat: Uint8Array[] = [];
  const types: string[] = [];
  while (p < png.length) {
    const len = dv.getUint32(p);
    const type = new TextDecoder().decode(png.slice(p + 4, p + 8));
    types.push(type);
    const data = png.slice(p + 8, p + 8 + len);
    expect(dv.getUint32(p + 8 + len)).toBe(crc32(png.slice(p + 4, p + 8 + len)));
    if (type === "IHDR") {
      width = dv.getUint32(p + 8);
      height = dv.getUint32(p + 12);
    } else if (type === "IDAT") {
      idat.push(data);
    }
    p += 12 + len;
  }
  expect(types).toEqual(["IHDR", "IDAT", "IEND"]);
  return { width, height, raw: new Uint8Array(inflateSync(Buffer.concat(idat))) };
}

describe("encodePng", () => {
  it("handles 1x1 images", () => {
    const rgb = new Uint8Array([42, 128, 255]);
    const { width, height, raw } = decodePngRaw(encodePng(1, 1, rgb));
    expect([width, height]).toEqual([1, 1]);
    expect([...raw]).toEqual([0, 42, 128, 255]);
  });

  it("handles multi-block images (> 65535 raw bytes) and Adler-32 wrap-around", () => {
    // 256 x 256 RGB => rawLen = (3 * 256 + 1) * 256 = 196,864 bytes (4 DEFLATE stored blocks).
    // High byte values force multiple Adler-32 65521 modulo wrap-arounds.
    const w = 256, h = 256;
    const rgb = new Uint8Array(w * h * 3);
    for (let i = 0; i < rgb.length; i++) rgb[i] = (200 + ((i * 37) & 63)) & 255;
    const { width, height, raw } = decodePngRaw(encodePng(w, h, rgb));
    expect([width, height]).toEqual([w, h]);
    expect(raw.length).toBe((3 * w + 1) * h);
    for (let r = 0; r < h; r++) {
      const rowOff = r * (3 * w + 1);
      expect(raw[rowOff]).toBe(0);
      expect(raw.subarray(rowOff + 1, rowOff + 1 + 3 * w)).toEqual(rgb.subarray(r * 3 * w, (r + 1) * 3 * w));
    }
  });

  it("handles non-square dimensions and all-255 worst-case Adler-32 sums", () => {
    // 100 x 250 RGB => rawLen = 75,250 bytes (2 blocks), all 0xff stresses Adler-32 overflow bounds.
    const w = 100, h = 250;
    const rgb = new Uint8Array(w * h * 3).fill(255);
    const { width, height, raw } = decodePngRaw(encodePng(w, h, rgb));
    expect([width, height]).toEqual([w, h]);
    expect(raw[0]).toBe(0);
    expect(raw[1]).toBe(255);
    expect(raw[raw.length - 1]).toBe(255);
  });

  it("handles 512x512 Terrarium-sized tiles cleanly", () => {
    // 512 x 512 RGB => rawLen = 786,944 bytes (13 DEFLATE stored blocks).
    const w = 512, h = 512;
    const rgb = new Uint8Array(w * h * 3);
    for (let i = 0; i < rgb.length; i++) rgb[i] = (i * 13 + (i >> 8)) & 255;
    const { width, height, raw } = decodePngRaw(encodePng(w, h, rgb));
    expect([width, height]).toEqual([w, h]);
    expect(raw.length).toBe((3 * w + 1) * h);
    // Spot-check first, middle, and last rows.
    for (const r of [0, 127, 256, 511]) {
      const rowOff = r * (3 * w + 1);
      expect(raw[rowOff]).toBe(0);
      expect(raw.subarray(rowOff + 1, rowOff + 1 + 3 * w)).toEqual(rgb.subarray(r * 3 * w, (r + 1) * 3 * w));
    }
  });
});
