import { describe, expect, it } from "vitest";
import { deflateRawSync, inflateSync, crc32 } from "node:zlib";
import { heightsOf, parseHpxd, predictChild, inflateRaw, DemArchive, terrariumOf, demOrderFor } from "../src/dem.js";
import { encodePng } from "../src/png.js";
import { lonLatToXYF } from "../src/vendor/healpix.js";

/** Writes an hpxd tile (inflated form). */
function hpxd(opts: { version?: number; tol?: number; width: number; div?: number; valid?: Uint8Array; q: number[] }): Uint8Array {
  const { version = 1, tol = 1, width, div = 4, valid, q } = opts;
  const out: number[] = [0x48, 0x44, version, valid ? 1 : 0, tol, width & 255, width >> 8];
  if (version === 2) out.push(div);
  if (valid) {
    const mask = new Uint8Array((width * width) >> 3);
    valid.forEach((v, i) => { if (v) mask[i >> 3] |= 1 << (i & 7); });
    out.push(...mask);
  }
  for (const v of q) {
    let z = v < 0 ? -2 * v - 1 : 2 * v;
    while (z >= 0x80) { out.push((z & 0x7f) | 0x80); z = Math.floor(z / 128); }
    out.push(z);
  }
  return new Uint8Array(out);
}

describe("hpxd parsing", () => {
  it("reads header, mask and zigzag varints", () => {
    const valid = new Uint8Array(64); valid[3] = valid[10] = valid[63] = 1;
    const t = parseHpxd(hpxd({ width: 8, valid, q: [-1, 300, 0] }));
    expect(t).toMatchObject({ version: 1, tol: 1, width: 8, div: 1 });
    expect([...t.q]).toEqual([-1, 300, 0]);
    expect(t.valid![3] + t.valid![10] + t.valid![63]).toBe(3);
    expect(t.valid!.reduce((a, b) => a + b, 0)).toBe(3);
  });

  it("reads version 2, whose header carries the divisor", () => {
    const t = parseHpxd(hpxd({ version: 2, tol: 0, width: 2, q: [1, 2, 3, -4] }));
    expect(t).toMatchObject({ version: 2, tol: 0, div: 4 });
    expect([...t.q]).toEqual([1, 2, 3, -4]);
  });

  it("refuses bytes that do not add up", () => {
    const b = hpxd({ width: 2, q: [1, 2, 3, 4] });
    expect(() => parseHpxd(b.slice(0, -1))).toThrow(/truncated/);
    expect(() => parseHpxd(new Uint8Array([...b, 0]))).toThrow(/left over/);
  });

  it("inflates raw DEFLATE", async () => {
    const b = hpxd({ width: 2, q: [5, 6, 7, 8] });
    expect([...(await inflateRaw(new Uint8Array(deflateRawSync(b))))]).toEqual([...b]);
  });
});

describe("prediction from the parent", () => {
  it("stretches with pixel centres aligned", () => {
    // Parent value = 10 x column: the child's pixel c of quadrant 1 sits at parent column W/2 + c/2 - 0.25.
    const W = 8, parent = new Float32Array(W * W);
    for (let r = 0; r < W; r++) for (let c = 0; c < W; c++) parent[r * W + c] = 10 * c;
    const p = predictChild(parent, W, 1);
    // (the last column would read past the parent's edge and is clamped there)
    for (let c = 0; c < W - 1; c++) expect(p[3 * W + c]).toBe(Math.round(10 * (W / 2 + c / 2 - 0.25)));
    expect(p[0]).toBe(38); // 10 x 3.75 = 37.5, rounded up
  });

  it("takes rows from child >> 1 and rounds to the step", () => {
    const W = 4, parent = new Float32Array(W * W);
    for (let r = 0; r < W; r++) parent.fill(r, r * W, r * W + W);
    const p = predictChild(parent, W, 2, 0.25);
    expect(p[W]).toBe(2.25); // row 1 of child 2 sits at parent row 2 + 0.5 - 0.25
  });

  it("predicts 0 where the parent has no value", () => {
    const W = 4, parent = new Float32Array(W * W).fill(50);
    parent[0] = NaN;
    const p = predictChild(parent, W, 0);
    expect(p[0]).toBe(0);
    expect(p[W * W - 1]).toBe(50);
  });

  it("adds q steps of 2 tol + 1 metres, or 1/div metres in version 2", () => {
    const pred = new Float32Array([100, 100, 100, 100]);
    expect([...heightsOf(parseHpxd(hpxd({ width: 2, q: [0, 1, -1, 2] })), pred)]).toEqual([100, 103, 97, 106]);
    expect([...heightsOf(parseHpxd(hpxd({ version: 2, tol: 0, width: 2, q: [0, 1, -1, 2] })), pred)]).toEqual([100, 100.25, 99.75, 100.5]);
    const valid = new Uint8Array(16); valid[0] = valid[15] = 1;
    const h = heightsOf(parseHpxd(hpxd({ width: 4, valid, q: [1, 2] })), null);
    expect([h[0], h[15]]).toEqual([3, 6]);
    expect(h.filter(Number.isNaN).length).toBe(14);
  });

  it("matches exact reference bilinear interpolation for all 4 quadrants, steps, and validity masks", () => {
    const W = 16;
    const parent = new Float32Array(W * W);
    const valid = new Uint8Array(W * W).fill(1);
    for (let r = 0; r < W; r++) {
      for (let c = 0; c < W; c++) {
        parent[r * W + c] = Math.sin(r * 0.7 + c * 0.3) * 500 + r * 11 - c * 7;
        if ((r * 5 + c * 3) % 19 === 0) valid[r * W + c] = 0;
      }
    }
    const refPredict = (child: number, step: number, mask: Uint8Array | null) => {
      const out = new Float32Array(W * W);
      const ox = (child & 1) * (W / 2), oy = (child >> 1) * (W / 2);
      for (let r = 0; r < W; r++) {
        const v = Math.max(0, Math.min(W - 1, oy + r / 2 - 0.25));
        const r0 = Math.floor(v), r1 = Math.min(W - 1, r0 + 1), fy = v - r0;
        for (let c = 0; c < W; c++) {
          const u = Math.max(0, Math.min(W - 1, ox + c / 2 - 0.25));
          const c0 = Math.floor(u), c1 = Math.min(W - 1, c0 + 1), fx = u - c0;
          const i00 = r0 * W + c0, i01 = r0 * W + c1, i10 = r1 * W + c0, i11 = r1 * W + c1;
          if (mask && !(mask[i00] && mask[i01] && mask[i10] && mask[i11])) { out[r * W + c] = 0; continue; }
          const h = (parent[i00] * (1 - fx) + parent[i01] * fx) * (1 - fy) + (parent[i10] * (1 - fx) + parent[i11] * fx) * fy;
          out[r * W + c] = Number.isNaN(h) ? 0 : step > 0 ? Math.round(h / step) * step : h;
        }
      }
      return out;
    };
    for (const child of [0, 1, 2, 3]) {
      for (const step of [0, 1, 0.25]) {
        for (const mask of [null, valid]) {
          expect(predictChild(parent, W, child, step, mask)).toEqual(refPredict(child, step, mask));
        }
      }
    }
  });
});

describe("PNG", () => {
  it("writes an RGB image whose chunks check out", () => {
    const rgb = new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 1, 2, 3]);
    const png = encodePng(2, 2, rgb);
    expect([...png.slice(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    const dv = new DataView(png.buffer, png.byteOffset);
    let p = 8;
    const chunks: Record<string, Uint8Array> = {};
    while (p < png.length) {
      const len = dv.getUint32(p), type = new TextDecoder().decode(png.slice(p + 4, p + 8));
      const data = png.slice(p + 8, p + 8 + len);
      expect(dv.getUint32(p + 8 + len)).toBe(crc32(png.slice(p + 4, p + 8 + len)));
      chunks[type] = data;
      p += 12 + len;
    }
    expect(Object.keys(chunks)).toEqual(["IHDR", "IDAT", "IEND"]);
    expect([...chunks.IHDR]).toEqual([0, 0, 0, 2, 0, 0, 0, 2, 8, 2, 0, 0, 0]);
    expect([...inflateSync(chunks.IDAT)]).toEqual([0, 255, 0, 0, 0, 255, 0, 0, 0, 0, 255, 1, 2, 3]);
  });
});

describe("terrarium", () => {
  it("encodes heights as red * 256 + green + blue / 256 - 32768", () => {
    const px = (h: number) => { const o = new Uint8Array(3); terrariumOf(h, o, 0); return o[0] * 256 + o[1] + o[2] / 256 - 32768; };
    for (const h of [0, 3776, -10911, 12.25, -0.5]) expect(px(h)).toBe(h);
  });
});

/** Decodes the PNG this module writes (stored or not) back to heights. */
function heightsFromPng(png: Uint8Array): { w: number; h: Float32Array } {
  const dv = new DataView(png.buffer, png.byteOffset);
  const w = dv.getUint32(16), idat: Uint8Array[] = [];
  for (let p = 8; p < png.length;) {
    const len = dv.getUint32(p), type = new TextDecoder().decode(png.slice(p + 4, p + 8));
    if (type === "IDAT") idat.push(png.slice(p + 8, p + 8 + len));
    p += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat)), out = new Float32Array(w * w);
  for (let r = 0; r < w; r++) for (let c = 0; c < w; c++) {
    const i = r * (3 * w + 1) + 1 + 3 * c;
    out[r * w + c] = raw[i] * 256 + raw[i + 1] + raw[i + 2] / 256 - 32768;
  }
  return { w, h: out };
}

describe("demOrderFor", () => {
  const yOf = (z: number, lat: number) => { const s = Math.sin(lat * Math.PI / 180); return Math.floor((0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 2 ** z); };
  it("picks the order whose pixels are at least as fine as the Mercator pixels", () => {
    // Mt Fuji: a 512 px z12 tile has 15.6 m pixels; Norder 9 (24.9 m) is coarser, Norder 10 (12.4 m) is not.
    expect(demOrderFor(12, yOf(12, 35.36), 512, 512, 12)).toBe(10);
    expect(demOrderFor(11, yOf(11, 35.36), 512, 512, 12)).toBe(9);
    expect(demOrderFor(14, yOf(14, 35.36), 512, 512, 10)).toBe(10);
    expect(demOrderFor(0, 0, 512, 512, 10)).toBe(0);
  });
  it("shifts the order by offset before rounding up, never below 0", () => {
    // -1 picks the coarser neighbour: Norder 9 (24.9 m) for 15.6 m pixels, like the HEALPix page.
    expect(demOrderFor(12, yOf(12, 35.36), 512, 512, 12, -1)).toBe(9);
    expect(demOrderFor(12, yOf(12, 35.36), 512, 512, 12, 1)).toBe(11);
    expect(demOrderFor(0, 0, 512, 512, 10, -3)).toBe(0);
  });
});

describe("DemArchive", () => {
  const W = 8;
  const index = { minOrder: 0, maxOrder: 4, rootOrder: 2, width: W, kind: "raster-dem", faces: Array.from({ length: 12 }, (_, face) => ({ face, file: "", tiles: 1, bytes: 1 })) };
  /** Root tiles hold 100 x face metres; finer tiles add 3 m (q = 1) everywhere, Norder 4 is missing. */
  const reader = (reads: string[]) => async (face: number, order: number, ix: number, iy: number) => {
    reads.push(`${face}/${order}/${ix}/${iy}`);
    if (order > 3) return undefined;
    const root = order <= 2;
    return new Uint8Array(deflateRawSync(hpxd({ width: W, tol: root ? 0 : 1, q: new Array(W * W).fill(root ? 100 * face : 1) })));
  };

  it("draws the height of the face under each pixel, from the finest tile there is", async () => {
    const reads: string[] = [];
    const dem = new DemArchive(reader(reads), Promise.resolve(index), { tileSize: 16, orderOffset: 0 });
    // Tile 5/16/12 (lon 0..11.25, lat 34..41) at 16 px wants Norder 4 for 8-px DEM tiles.
    const png = await dem.mercatorTile(5, 16, 12);
    const { w, h } = heightsFromPng(png);
    expect(w).toBe(16);
    for (const [col, row] of [[5, 7], [0, 0], [15, 15], [12, 2]]) {
      const lon = ((16 + (col + 0.5) / w) / 32) * 360 - 180;
      const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (12 + (row + 0.5) / w)) / 32))) * 180) / Math.PI;
      // Root height plus 3 m from Norder 3; Norder 4 is missing so the Norder 3 heights stand.
      expect(h[row * w + col]).toBe(100 * lonLatToXYF(lon, lat).face + 3);
    }
    expect(reads.some((r) => r.split("/")[1] === "4")).toBe(true);
  });

  it("reads the coarser neighbour order by default (orderOffset -1)", async () => {
    const reads: string[] = [];
    await new DemArchive(reader(reads), Promise.resolve(index), { tileSize: 16 }).mercatorTile(5, 16, 12);
    const orders = new Set(reads.map((r) => Number(r.split("/")[1])));
    expect(Math.max(...orders)).toBe(3);
  });

  it("reads all the ancestors of a tile at once, and each tile once", async () => {
    const reads: string[] = [];
    let inFlight = 0, most = 0;
    const r = reader(reads);
    const slow = async (f: number, o: number, x: number, y: number) => { inFlight++; most = Math.max(most, inFlight); await new Promise((res) => setTimeout(res, 5)); inFlight--; return r(f, o, x, y); };
    const dem = new DemArchive(slow, Promise.resolve(index), { tileSize: 16 });
    await Promise.all([dem.mercatorTile(6, 33, 25), dem.mercatorTile(6, 33, 25)]);
    expect(new Set(reads).size).toBe(reads.length);
    expect(most).toBeGreaterThanOrEqual(3);
  });

  it("fills invalid child pixels with smooth unrounded parent values and decodes v2 (div=4) deltas", async () => {
    const w = 8;
    const idx = { ...index, width: w, maxOrder: 3 };
    // Root tile has a linear ramp: height = 10 * row + col (all valid).
    const rootQ = Array.from({ length: w * w }, (_, i) => 10 * Math.floor(i / w) + (i % w));
    // Child tile (v2, div=4, tol=0) marks only the even pixels valid with delta q = 2 (+0.5 m).
    const childValid = new Uint8Array(w * w);
    const childQ: number[] = [];
    for (let i = 0; i < w * w; i++) {
      if (i % 2 === 0) { childValid[i] = 1; childQ.push(2); }
    }
    const dem = new DemArchive(async (_f, order) => {
      if (order === 2) return new Uint8Array(deflateRawSync(hpxd({ width: w, tol: 0, q: rootQ })));
      if (order === 3) return new Uint8Array(deflateRawSync(hpxd({ version: 2, div: 4, width: w, tol: 0, valid: childValid, q: childQ })));
      return undefined;
    }, Promise.resolve(idx));
    const parent = (await dem.grid(4, 2, 0, 0))!;
    const child = (await dem.grid(4, 3, 1, 0))!;
    const predRounded = predictChild(parent.fill, w, 1, 0.25, parent.valid);
    const predSmooth = predictChild(parent.fill, w, 1, 0);
    for (let i = 0; i < w * w; i++) {
      if (childValid[i]) expect(child.fill[i]).toBeCloseTo(predRounded[i] + 0.5, 5);
      else expect(child.fill[i]).toBeCloseTo(predSmooth[i], 5);
    }
  });

  it("samples sloped terrain accurately across equatorial, polar-cap, and antimeridian Mercator tiles", async () => {
    const w = 8;
    const idx = { ...index, width: w, maxOrder: 3 };
    // Continuous height field per face: 200 * face + 100 * y + 50 * x.
    const slopedReader = async (face: number, order: number, ix: number, iy: number) => {
      if (order > 2) return undefined; // force coarser-order sampling (d > 0) at fine zooms too
      const n = 2 ** order;
      const q = Array.from({ length: w * w }, (_, i) => {
        const r = Math.floor(i / w), c = i % w;
        const fx = (ix + (c + 0.5) / w) / n, fy = (iy + (r + 0.5) / w) / n;
        return Math.round(200 * face + 100 * fy + 50 * fx);
      });
      return new Uint8Array(deflateRawSync(hpxd({ width: w, tol: 0, q })));
    };
    const dem = new DemArchive(slopedReader, Promise.resolve(idx), { tileSize: 16, orderOffset: 0 });
    // Test equatorial tile, high-latitude polar-cap tile (|z| > 2/3), and antimeridian edge tiles (x=0, x=2^z-1).
    for (const [z, x, y] of [[4, 8, 8], [4, 5, 1], [4, 0, 7], [4, 15, 7]] as [number, number, number][]) {
      const { w: tw, h } = heightsFromPng(await dem.mercatorTile(z, x, y));
      expect(tw).toBe(16);
      const n = 2 ** z;
      for (const [col, row] of [[3, 3], [8, 8], [12, 12]]) {
        const lon = ((x + (col + 0.5) / tw) / n) * 360 - 180;
        const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + (row + 0.5) / tw)) / n))) * 180) / Math.PI;
        const xyf = lonLatToXYF(lon, lat);
        const expected = 200 * xyf.face + 100 * xyf.y + 50 * xyf.x;
        // Within 1.5 m (rounding of integer root + bilinear edge clamp).
        expect(Math.abs(h[row * tw + col] - expected)).toBeLessThan(1.5);
      }
    }
  });

  it("rejects with AbortError when signal is aborted and respects cacheOutput", async () => {
    const dem = new DemArchive(reader([]), Promise.resolve(index), { tileSize: 8, cacheOutput: 2 });
    const ac = new AbortController();
    ac.abort();
    await expect(dem.mercatorTile(4, 8, 8, ac.signal)).rejects.toMatchObject({ name: "AbortError" });
    await dem.mercatorTile(4, 8, 8);
    await dem.mercatorTile(4, 8, 9);
    await dem.mercatorTile(4, 8, 10);
    expect(dem.hasMercatorTile(4, 8, 8)).toBe(false);
    expect(dem.hasMercatorTile(4, 8, 9)).toBe(true);
    expect(dem.hasMercatorTile(4, 8, 10)).toBe(true);
  });
});

describe("DemArchive in the HEALPix CRS", () => {
  const W = 4;
  const index = { minOrder: 0, maxOrder: 3, rootOrder: 2, width: W, kind: "raster-dem", faces: Array.from({ length: 12 }, (_, face) => ({ face, file: "", tiles: 1, bytes: 1 })) };
  /** Root tiles: height = 10 * face-pixel row + column (rows counted with y up), so every pixel differs. */
  const rootQ = Array.from({ length: W * W }, (_, i) => 10 * Math.floor(i / W) + (i % W));
  const reader = (reads: string[] = []) => async (face: number, order: number, ix: number, iy: number) => {
    reads.push(`${face}/${order}/${ix}/${iy}`);
    if (order > 2) return undefined;
    return new Uint8Array(deflateRawSync(hpxd({ width: W, tol: 0, q: order === 2 ? rootQ : new Array(W * W).fill(0) })));
  };

  it("draws the EqualTiles tile behind a grid tile pixel for pixel, turned upside down", async () => {
    const dem = new DemArchive(reader(), Promise.resolve(index));
    // Grid zoom 5 = Norder 2. Grid tile 5/0/3 is face 4 (E0), tile ix 0, iy 0 (see healpix-crs.ts).
    const { w, h } = heightsFromPng(await dem.healpixTile(5, 0, 3));
    expect(w).toBe(W);
    // Image row 0 is the top of the tile: face row W - 1.
    for (let r = 0; r < W; r++) for (let c = 0; c < W; c++) expect(h[r * W + c]).toBe(10 * (W - 1 - r) + c);
  });

  it("stretches the finest tile there is past the bundle's orders", async () => {
    const reads: string[] = [];
    const dem = new DemArchive(reader(reads), Promise.resolve(index));
    // Grid zoom 7 = Norder 4 (> maxOrder 3, and Norder 3 is missing): the lower-left quarter of
    // a quarter of root tile 5/0/3, read from Norder 2.
    const { w, h } = heightsFromPng(await dem.healpixTile(7, 0, 15));
    expect(w).toBe(W);
    expect(reads.some((r) => r.split("/")[1] === "4")).toBe(false);
    // 1/16 of the root tile's width per output tile: every value lies within the root's corner pixel (0, 0)
    // and its neighbours, clamped at the edge: bilinear between 0, 1, 10 and 11.
    for (const v of h) { expect(v).toBeGreaterThanOrEqual(0); expect(v).toBeLessThanOrEqual(11); }
    expect(h[(W - 1) * W]).toBe(0); // bottom-left pixel sits on the root's corner pixel
  });

  it("answers flat ground outside the 12 faces", async () => {
    const dem = new DemArchive(reader(), Promise.resolve(index));
    // Grid tile 3/7/0 is the top-right corner of the plane, away from the face strip.
    const { h } = heightsFromPng(await dem.healpixTile(3, 7, 0));
    expect(h.every((v) => v === 0)).toBe(true);
  });
});

describe("Protocol with an elevation bundle", () => {
  const W = 8;
  const demIndex = { minOrder: 0, maxOrder: 9, rootOrder: 2, width: W, kind: "raster-dem", attribution: "dem test", faces: Array.from({ length: 12 }, (_, face) => ({ face, file: "" })) };
  const make = async () => {
    const { Protocol } = await import("../src/protocol.js");
    const { EqualTilesArchive } = await import("../src/archive.js");
    const p = new Protocol({ workers: 0, prefetch: false, dem: { tileSize: 16 } });
    p.add(new EqualTilesArchive("https://example.test/dem", {
      index: demIndex,
      readTile: async (_f, order) => order <= 2 ? new Uint8Array(deflateRawSync(hpxd({ width: W, tol: 0, q: new Array(W * W).fill(1234) }))) : undefined,
    }));
    return p;
  };

  it("answers raster TileJSON for a raster-dem bundle", async () => {
    const tj = (await (await make()).tile({ url: "equaltiles://https://example.test/dem" })).data as Record<string, unknown>;
    expect(tj).toMatchObject({ tiles: ["equaltiles://https://example.test/dem/{z}/{x}/{y}"], minzoom: 0, maxzoom: 11, attribution: "dem test", encoding: "terrarium" });
    expect(tj.vector_layers).toBeUndefined();
  });

  it("answers Terrarium PNG tiles", async () => {
    const { data } = await (await make()).tile({ url: "equaltiles://https://example.test/dem/7/113/50" });
    const { w, h } = heightsFromPng(new Uint8Array(data as ArrayBuffer));
    expect(w).toBe(16);
    expect(h.every((v) => v === 1234)).toBe(true);
  });
});
