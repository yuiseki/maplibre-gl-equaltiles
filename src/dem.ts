import type { EqualTilesIndex, RawTileReader } from "./archive.js";
import { gridToTile } from "./healpix-crs.js";
import { encodePng } from "./png.js";
import { locToXYF, type HpxXYF } from "./vendor/healpix.js";

/**
 * EqualTiles elevation (`hpxd`): each tile from Norder 3 down keeps only its difference from the
 * parent, stretched 2x. Format as described on the KenjiYoshida/equaltiles-dem data set card.
 *
 * Inflated bytes: "HD", version, flags (bit 0: a mask follows), tol (u8), width (u16 LE),
 * [version 2: div (u8)], [mask: width²/8 bytes, row-major, low bit first, 1 = valid],
 * then one zigzag varint per valid pixel.
 */

export interface HpxdTile {
  version: number;
  tol: number;
  width: number;
  /** Version 2 (fine orders): heights are in 1/div metres. 1 for version 1. */
  div: number;
  /** One byte per pixel, 1 = valid; null when every pixel is valid. */
  valid: Uint8Array | null;
  /** One value per valid pixel, in pixel order. */
  q: Int32Array;
}

/** Inflates raw DEFLATE (no zlib header). */
export async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Parses an inflated hpxd tile. Throws if the bytes do not add up exactly. */
export function parseHpxd(b: Uint8Array): HpxdTile {
  if (b[0] !== 0x48 || b[1] !== 0x44) throw new Error("hpxd: bad magic");
  const version = b[2], flags = b[3], tol = b[4], width = b[5] | (b[6] << 8);
  if (version !== 1 && version !== 2) throw new Error(`hpxd: unknown version ${version}`);
  let p = 7, div = 1;
  if (version === 2) div = b[p++];
  const n = width * width;
  let valid: Uint8Array | null = null, count = n;
  if (flags & 1) {
    valid = new Uint8Array(n);
    count = 0;
    for (let j = 0; j < n >> 3; j++) {
      const m = b[p + j];
      if (m === 0) continue;
      for (let bit = 0; bit < 8; bit++) if ((m >> bit) & 1) { valid[(j << 3) | bit] = 1; count++; }
    }
    p += n >> 3;
  }
  const q = new Int32Array(count), len = b.length;
  for (let k = 0; k < count; k++) {
    if (p >= len) throw new Error("hpxd: truncated");
    let byte = b[p++];
    let v: number;
    if (byte < 0x80) v = byte; // most differences fit in one byte
    else {
      v = byte & 0x7f;
      let shift = 7;
      do {
        if (p >= len) throw new Error("hpxd: truncated");
        byte = b[p++];
        v += (byte & 0x7f) * 2 ** shift;
        shift += 7;
      } while (byte & 0x80);
    }
    q[k] = v < 0x80000000 ? (v >>> 1) ^ -(v & 1) : v % 2 === 1 ? -(v + 1) / 2 : v / 2;
  }
  if (p !== b.length) throw new Error(`hpxd: ${b.length - p} bytes left over`);
  return { version, tol, width, div, valid, q };
}

/**
 * Prediction for child `child` (column child & 1, row child >> 1) of a parent W x W grid: its
 * quadrant stretched 2x bilinearly (pixel centres aligned), rounded to `step` (0: not rounded).
 * A parent pixel with no value (NaN, or 0 in `valid`) makes the prediction 0.
 */
export function predictChild(parent: Float32Array, W: number, child: number, step = 1, valid: Uint8Array | null = null): Float32Array {
  const out = new Float32Array(W * W);
  const ox = (child & 1) * (W / 2), oy = (child >> 1) * (W / 2);
  // Columns are the same in every row: work them out once.
  const C0 = new Int32Array(W), C1 = new Int32Array(W), FX = new Float64Array(W);
  for (let c = 0; c < W; c++) {
    let u = ox + c / 2 - 0.25;
    if (u < 0) u = 0; else if (u > W - 1) u = W - 1;
    C0[c] = Math.floor(u); C1[c] = Math.min(W - 1, C0[c] + 1); FX[c] = u - C0[c];
  }
  for (let r = 0; r < W; r++) {
    let v = oy + r / 2 - 0.25;
    if (v < 0) v = 0; else if (v > W - 1) v = W - 1;
    const r0 = Math.floor(v), r1 = Math.min(W - 1, r0 + 1), fy = v - r0;
    for (let c = 0; c < W; c++) {
      const c0 = C0[c], c1 = C1[c], fx = FX[c];
      const i00 = r0 * W + c0, i01 = r0 * W + c1, i10 = r1 * W + c0, i11 = r1 * W + c1;
      if (valid && !(valid[i00] && valid[i01] && valid[i10] && valid[i11])) { out[r * W + c] = 0; continue; }
      const h = (parent[i00] * (1 - fx) + parent[i01] * fx) * (1 - fy) + (parent[i10] * (1 - fx) + parent[i11] * fx) * fy;
      out[r * W + c] = Number.isNaN(h) ? 0 : step > 0 ? Math.round(h / step) * step : h;
    }
  }
  return out;
}

/**
 * Heights of a tile (metres, NaN where not valid) from its parsed form and its prediction (null
 * for a root tile, whose values are the heights themselves).
 */
export function heightsOf(t: HpxdTile, prediction: Float32Array | null): Float32Array {
  const n = t.width * t.width, out = new Float32Array(n);
  const step = (2 * t.tol + 1) / t.div;
  let k = 0;
  for (let i = 0; i < n; i++) {
    if (t.valid && !t.valid[i]) { out[i] = NaN; continue; }
    out[i] = (prediction ? prediction[i] : 0) + t.q[k++] * step;
  }
  return out;
}

/** Writes height h (metres) as a Terrarium pixel: red * 256 + green + blue / 256 - 32768. */
export function terrariumOf(h: number, out: Uint8Array, i: number): void {
  let v = h + 32768;
  if (!(v > 0)) v = 0; else if (v > 65535.99) v = 65535.99;
  const whole = Math.floor(v);
  out[i] = whole >> 8;
  out[i + 1] = whole & 255;
  out[i + 2] = Math.floor((v - whole) * 256);
}

/**
 * The Norder whose pixels are about as fine as the pixels of Mercator tile z/x/y drawn `tileSize`
 * wide (at the tile's middle latitude), for DEM tiles `width` pixels wide. `offset` shifts it
 * before rounding up: -1 takes the coarser neighbour, pixels up to twice as wide as the screen's.
 */
export function demOrderFor(z: number, y: number, tileSize: number, width: number, maxOrder: number, offset = 0): number {
  const n = 2 ** z;
  const lat = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / n)));
  // Norder 0 pixel edge over the Mercator pixel: sqrt(pi / 3) R / width over 2 pi R cos(lat) / (tileSize n).
  const ratio = (Math.sqrt(Math.PI / 3) * tileSize * n) / (width * 2 * Math.PI * Math.cos(lat));
  return Math.max(0, Math.min(maxOrder, Math.ceil(Math.log2(ratio) + offset - 1e-9)));
}

export type DemIndex = EqualTilesIndex;

export interface DemOptions {
  /** Width of the Mercator tiles made, in pixels (the raster-dem source's tileSize). Default 512. */
  tileSize?: number;
  /** Decoded DEM tiles kept in memory (about 1.3 MB each). Default 64. */
  cacheTiles?: number;
  /** Finished Mercator tiles kept (about 0.8 MB each at 512 px). Default 32. */
  cacheOutput?: number;
  /**
   * Shift of the order used for each Mercator tile. Default -1: the finest order whose pixels are
   * wider than the Mercator pixels (up to twice). 0 takes the coarsest one whose pixels are no
   * wider, about 4x the tiles.
   */
  orderOffset?: number;
}

/** A decoded DEM tile: heights to draw (where not valid: stretched from the parent) and the validity. */
interface Grid {
  order: number;
  width: number;
  fill: Float32Array;
  valid: Uint8Array | null;
}

/** Turns an EqualTiles elevation bundle into Web Mercator Terrarium PNG tiles. */
export class DemArchive {
  private readonly tileSize: number;
  private readonly orderOffset: number;
  private readonly cacheTiles: number;
  private readonly cacheOutput: number;
  private readonly grids = new Map<string, Promise<Grid | null>>();
  private readonly built = new Map<string, Uint8Array>();
  private readonly building = new Map<string, Promise<Uint8Array>>();

  constructor(private readonly read: RawTileReader, private readonly index: Promise<DemIndex>, options: DemOptions = {}) {
    this.tileSize = options.tileSize ?? 512;
    this.orderOffset = options.orderOffset ?? -1;
    this.cacheTiles = options.cacheTiles ?? 64;
    this.cacheOutput = options.cacheOutput ?? 32;
  }

  /**
   * Decoded tile, or null where the bundle has nothing at this order. Its own bytes and those of
   * all its ancestors are asked for at once; decoding then goes from the root down.
   */
  grid(face: number, order: number, ix: number, iy: number): Promise<Grid | null> {
    const key = `${face}/${order}/${ix}/${iy}`;
    const hit = this.grids.get(key);
    if (hit) { this.grids.delete(key); this.grids.set(key, hit); return hit; }
    const p = (async (): Promise<Grid | null> => {
      const idx = await this.index;
      const root = idx.rootOrder ?? 2;
      const rawP = this.read(face, order, ix, iy);
      const parentP = order > root ? this.grid(face, order - 1, ix >> 1, iy >> 1) : Promise.resolve(null);
      const [raw, parent] = await Promise.all([rawP, parentP]);
      if (!raw || (order > root && !parent)) return null;
      const t = parseHpxd(await inflateRaw(raw));
      const W = t.width;
      if (order <= root) {
        const h = heightsOf(t, null);
        for (let i = 0; i < h.length; i++) if (Number.isNaN(h[i])) h[i] = 0;
        return { order, width: W, fill: h, valid: t.valid };
      }
      const child = (ix & 1) | ((iy & 1) << 1);
      const h = heightsOf(t, predictChild(parent!.fill, W, child, 1 / t.div, parent!.valid));
      if (t.valid) {
        // No value here (sea at fine orders): draw the parent stretched instead.
        const smooth = predictChild(parent!.fill, W, child, 0);
        for (let i = 0; i < h.length; i++) if (!t.valid[i]) h[i] = smooth[i];
      }
      return { order, width: W, fill: h, valid: t.valid };
    })();
    this.grids.set(key, p);
    p.catch(() => this.grids.delete(key));
    while (this.grids.size > this.cacheTiles) this.grids.delete(this.grids.keys().next().value!);
    return p;
  }

  /** The finest decoded tile at or above `order` that holds face pixel tile (ix, iy). */
  private async resolve(face: number, order: number, ix: number, iy: number): Promise<Grid | null> {
    for (let o = order; o >= 0; o--) {
      const g = await this.grid(face, o, ix >> (order - o), iy >> (order - o));
      if (g) return g;
    }
    return null;
  }

  hasMercatorTile(z: number, x: number, y: number): boolean {
    return this.built.has(`${z}/${x}/${y}`);
  }

  /** Mercator tile z/x/y as a Terrarium PNG. */
  mercatorTile(z: number, x: number, y: number, signal?: AbortSignal): Promise<Uint8Array> {
    const key = `${z}/${x}/${y}`;
    const done = this.built.get(key);
    if (done) { this.built.delete(key); this.built.set(key, done); return Promise.resolve(done); }
    let p = this.building.get(key);
    if (!p) {
      p = this.buildMercatorTile(z, x, y).then((png) => {
        this.built.set(key, png);
        while (this.built.size > this.cacheOutput) this.built.delete(this.built.keys().next().value!);
        return png;
      }).finally(() => this.building.delete(key));
      this.building.set(key, p);
    }
    if (!signal) return p;
    return new Promise((resolve, reject) => {
      const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      if (signal.aborted) { abort(); return; }
      signal.addEventListener("abort", abort, { once: true });
      p!.then(resolve, reject);
    });
  }

  /**
   * Grid tile z/x/y of the HEALPix CRS (see healpix-crs.ts) as a Terrarium PNG of the bundle's tile
   * width: the EqualTiles tile behind it, turned upside down (image rows run down, face rows up).
   * Past the bundle's orders, the finest tile there is is stretched (bilinear, pixel centres).
   * Outside the 12 faces: flat ground.
   */
  healpixTile(z: number, x: number, y: number): Promise<Uint8Array> {
    const key = `healpix/${z}/${x}/${y}`;
    const done = this.built.get(key);
    if (done) { this.built.delete(key); this.built.set(key, done); return Promise.resolve(done); }
    let p = this.building.get(key);
    if (!p) {
      p = this.buildHealpixTile(z, x, y).then((png) => {
        this.built.set(key, png);
        while (this.built.size > this.cacheOutput) this.built.delete(this.built.keys().next().value!);
        return png;
      }).finally(() => this.building.delete(key));
      this.building.set(key, p);
    }
    return p;
  }

  private async buildHealpixTile(z: number, x: number, y: number): Promise<Uint8Array> {
    const idx = await this.index;
    const W = idx.width ?? 512;
    const t = gridToTile(z, x, y);
    const g = t ? await this.resolve(t.face, Math.min(t.order, idx.maxOrder), t.ix >> Math.max(0, t.order - idx.maxOrder), t.iy >> Math.max(0, t.order - idx.maxOrder)) : null;
    const rgb = new Uint8Array(W * W * 3);
    if (!t || !g) {
      for (let i = 0; i < W * W; i++) terrariumOf(0, rgb, i * 3);
      return encodePng(W, W, rgb);
    }
    const d = t.order - g.order, s = 2 ** d, gw = g.width, f = g.fill;
    // Where this tile sits inside the stand-in tile, in units of this tile's width.
    const ox = t.ix - ((t.ix >> d) << d), oy = t.iy - ((t.iy >> d) << d);
    for (let r = 0; r < W; r++) {
      let v = ((oy + 1 - (r + 0.5) / W) / s) * gw - 0.5;
      v = v < 0 ? 0 : v > gw - 1 ? gw - 1 : v;
      const v0 = Math.floor(v), v1 = Math.min(gw - 1, v0 + 1), fv = v - v0;
      for (let c = 0; c < W; c++) {
        let u = ((ox + (c + 0.5) / W) / s) * gw - 0.5;
        u = u < 0 ? 0 : u > gw - 1 ? gw - 1 : u;
        const u0 = Math.floor(u), u1 = Math.min(gw - 1, u0 + 1), fu = u - u0;
        const h = fu === 0 && fv === 0 ? f[v0 * gw + u0]
          : (f[v0 * gw + u0] * (1 - fu) + f[v0 * gw + u1] * fu) * (1 - fv) + (f[v1 * gw + u0] * (1 - fu) + f[v1 * gw + u1] * fu) * fv;
        terrariumOf(h, rgb, (r * W + c) * 3);
      }
    }
    return encodePng(W, W, rgb);
  }

  private async buildMercatorTile(z: number, x: number, y: number): Promise<Uint8Array> {
    const idx = await this.index;
    const W = idx.width ?? 512, S = this.tileSize, n = 2 ** z;
    const k = demOrderFor(z, y, S, W, idx.maxOrder, this.orderOffset);
    const tilesPerFace = 2 ** k, N = tilesPerFace * W, last = N - 1;
    const tileKey = (face: number, tx: number, ty: number) => (face * tilesPerFace + ty) * tilesPerFace + tx;
    // Pass 1: where each pixel falls, in face pixel coordinates at Norder k; which tiles that needs.
    const faces = new Uint8Array(S * S), gxs = new Float64Array(S * S), gys = new Float64Array(S * S);
    const need = new Map<number, [number, number, number]>();
    const xyf: HpxXYF = { face: 0, x: 0, y: 0 };
    let lastAdded = -1;
    const add = (face: number, cx: number, cy: number) => {
      const tx = Math.floor(cx / W), ty = Math.floor(cy / W), key = tileKey(face, tx, ty);
      if (key === lastAdded) return;
      lastAdded = key;
      if (!need.has(key)) need.set(key, [face, tx, ty]);
    };
    for (let r = 0; r < S; r++) {
      const my = (y + (r + 0.5) / S) / n, zz = Math.tanh(Math.PI * (1 - 2 * my));
      for (let c = 0; c < S; c++) {
        const mx = (x + (c + 0.5) / S) / n;
        locToXYF(zz, (mx - 0.5) * 2 * Math.PI, xyf);
        const i = r * S + c, gx = xyf.x * N - 0.5, gy = xyf.y * N - 0.5;
        faces[i] = xyf.face; gxs[i] = gx; gys[i] = gy;
        const c0 = Math.max(0, Math.floor(gx)), r0 = Math.max(0, Math.floor(gy));
        const c1 = Math.min(last, c0 + 1), r1 = Math.min(last, r0 + 1);
        add(xyf.face, Math.min(last, c0), Math.min(last, r0));
        if ((c1 % W) === 0 || (r1 % W) === 0) { add(xyf.face, c1, r0); add(xyf.face, c0, r1); add(xyf.face, c1, r1); }
      }
    }
    const grids = new Map<number, Grid | null>();
    await Promise.all([...need].map(async ([key, [face, tx, ty]]) => { grids.set(key, await this.resolve(face, k, tx, ty)); }));
    // Pass 2: bilinear heights.
    const value = (face: number, cx: number, cy: number): number => {
      cx = cx < 0 ? 0 : cx > last ? last : cx;
      cy = cy < 0 ? 0 : cy > last ? last : cy;
      const tx = Math.floor(cx / W), ty = Math.floor(cy / W);
      const g = grids.get(tileKey(face, tx, ty));
      if (!g) return 0;
      const d = k - g.order;
      if (d === 0) return g.fill[(cy - ty * W) * W + (cx - tx * W)];
      // A coarser tile stands in: read it at this pixel's centre.
      const s = 2 ** d, gw = g.width;
      let u = (cx + 0.5) / s - 0.5 - (tx >> d) * gw, v = (cy + 0.5) / s - 0.5 - (ty >> d) * gw;
      u = u < 0 ? 0 : u > gw - 1 ? gw - 1 : u; v = v < 0 ? 0 : v > gw - 1 ? gw - 1 : v;
      const u0 = Math.floor(u), v0 = Math.floor(v), u1 = Math.min(gw - 1, u0 + 1), v1 = Math.min(gw - 1, v0 + 1), fu = u - u0, fv = v - v0;
      const f = g.fill;
      return (f[v0 * gw + u0] * (1 - fu) + f[v0 * gw + u1] * fu) * (1 - fv) + (f[v1 * gw + u0] * (1 - fu) + f[v1 * gw + u1] * fu) * fv;
    };
    const rgb = new Uint8Array(S * S * 3);
    let lastKey = -1, lastGrid: Grid | null | undefined;
    for (let i = 0; i < S * S; i++) {
      const face = faces[i], gx = gxs[i], gy = gys[i];
      const c0 = Math.floor(gx), r0 = Math.floor(gy), fx = gx - c0, fy = gy - r0;
      let h: number;
      const tx = Math.floor(c0 / W), ty = Math.floor(r0 / W), lc = c0 - tx * W, lr = r0 - ty * W;
      if (c0 >= 0 && r0 >= 0 && lc < W - 1 && lr < W - 1) {
        // All four neighbours in one tile: read it directly (same sums as value()).
        const key = tileKey(face, tx, ty);
        if (key !== lastKey) { lastKey = key; lastGrid = grids.get(key); }
        const g = lastGrid;
        if (g && g.order === k) {
          const f = g.fill, j = lr * W + lc;
          h = (f[j] * (1 - fx) + f[j + 1] * fx) * (1 - fy) + (f[j + W] * (1 - fx) + f[j + W + 1] * fx) * fy;
          terrariumOf(h, rgb, i * 3);
          continue;
        }
      }
      h = (value(face, c0, r0) * (1 - fx) + value(face, c0 + 1, r0) * fx) * (1 - fy)
        + (value(face, c0, r0 + 1) * (1 - fx) + value(face, c0 + 1, r0 + 1) * fx) * fy;
      terrariumOf(h, rgb, i * 3);
    }
    return encodePng(S, S, rgb);
  }
}
