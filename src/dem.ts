import type { EqualTilesIndex, RawTileReader } from "./archive.js";
import { gridToTile } from "./healpix-crs.js";
import { encodePng } from "./png.js";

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
    const bytes = n >> 3;
    for (let j = 0; j < bytes; j++) {
      const m = b[p + j];
      if (m === 0) continue;
      const base = j << 3;
      if (m === 0xff) {
        valid[base] = 1; valid[base + 1] = 1; valid[base + 2] = 1; valid[base + 3] = 1;
        valid[base + 4] = 1; valid[base + 5] = 1; valid[base + 6] = 1; valid[base + 7] = 1;
        count += 8;
        continue;
      }
      if (m & 1) { valid[base] = 1; count++; }
      if (m & 2) { valid[base + 1] = 1; count++; }
      if (m & 4) { valid[base + 2] = 1; count++; }
      if (m & 8) { valid[base + 3] = 1; count++; }
      if (m & 16) { valid[base + 4] = 1; count++; }
      if (m & 32) { valid[base + 5] = 1; count++; }
      if (m & 64) { valid[base + 6] = 1; count++; }
      if (m & 128) { valid[base + 7] = 1; count++; }
    }
    p += bytes;
  }
  const q = new Int32Array(count), len = b.length;
  for (let k = 0; k < count; k++) {
    if (p >= len) throw new Error("hpxd: truncated");
    let byte = b[p++];
    if (byte < 0x80) {
      q[k] = (byte >>> 1) ^ -(byte & 1); // most differences fit in one byte
      continue;
    }
    if (p >= len) throw new Error("hpxd: truncated");
    let byte2 = b[p++];
    if (byte2 < 0x80) {
      const v = (byte & 0x7f) | (byte2 << 7);
      q[k] = (v >>> 1) ^ -(v & 1);
      continue;
    }
    let v = (byte & 0x7f) | ((byte2 & 0x7f) << 7);
    let shift = 14;
    do {
      if (p >= len) throw new Error("hpxd: truncated");
      byte = b[p++];
      v += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while (byte & 0x80);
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
  const ox = (child & 1) * (W >> 1), oy = (child >> 1) * (W >> 1);
  const W1 = W - 1;
  // Columns are the same in every row: work them out once.
  const C0 = new Int32Array(W), C1 = new Int32Array(W), FX = new Float64Array(W);
  for (let c = 0; c < W; c++) {
    let u = ox + c * 0.5 - 0.25;
    if (u < 0) u = 0; else if (u > W1) u = W1;
    const c0 = Math.floor(u);
    C0[c] = c0; C1[c] = c0 < W1 ? c0 + 1 : W1; FX[c] = u - c0;
  }
  const invStep = step > 0 ? 1 / step : 0;
  for (let r = 0; r < W; r++) {
    let v = oy + r * 0.5 - 0.25;
    if (v < 0) v = 0; else if (v > W1) v = W1;
    const r0 = Math.floor(v), r1 = r0 < W1 ? r0 + 1 : W1, fy = v - r0, fy0 = 1 - fy;
    const row0 = r0 * W, row1 = r1 * W, outRow = r * W;
    if (!valid) {
      if (step === 0) {
        for (let c = 0; c < W; c++) {
          const c0 = C0[c], c1 = C1[c], fx = FX[c], fx0 = 1 - fx;
          const h = (parent[row0 + c0] * fx0 + parent[row0 + c1] * fx) * fy0 + (parent[row1 + c0] * fx0 + parent[row1 + c1] * fx) * fy;
          out[outRow + c] = h === h ? h : 0;
        }
      } else if (step === 1) {
        for (let c = 0; c < W; c++) {
          const c0 = C0[c], c1 = C1[c], fx = FX[c], fx0 = 1 - fx;
          const h = (parent[row0 + c0] * fx0 + parent[row0 + c1] * fx) * fy0 + (parent[row1 + c0] * fx0 + parent[row1 + c1] * fx) * fy;
          out[outRow + c] = h === h ? Math.round(h) : 0;
        }
      } else {
        for (let c = 0; c < W; c++) {
          const c0 = C0[c], c1 = C1[c], fx = FX[c], fx0 = 1 - fx;
          const h = (parent[row0 + c0] * fx0 + parent[row0 + c1] * fx) * fy0 + (parent[row1 + c0] * fx0 + parent[row1 + c1] * fx) * fy;
          out[outRow + c] = h === h ? Math.round(h * invStep) * step : 0;
        }
      }
    } else {
      for (let c = 0; c < W; c++) {
        const c0 = C0[c], c1 = C1[c];
        const i00 = row0 + c0, i01 = row0 + c1, i10 = row1 + c0, i11 = row1 + c1;
        if (!(valid[i00] && valid[i01] && valid[i10] && valid[i11])) { out[outRow + c] = 0; continue; }
        const fx = FX[c], fx0 = 1 - fx;
        const h = (parent[i00] * fx0 + parent[i01] * fx) * fy0 + (parent[i10] * fx0 + parent[i11] * fx) * fy;
        out[outRow + c] = h === h ? (step > 0 ? Math.round(h * invStep) * step : h) : 0;
      }
    }
  }
  return out;
}

/** Cached (C0, C1, FX) tables per (W, ox) for masked decodeChildHeights. */
const childColsCache = new Map<number, { C0: Int32Array; C1: Int32Array; FX: Float64Array }>();
function childCols(W: number, ox: number) {
  const key = (W << 1) | (ox > 0 ? 1 : 0);
  let entry = childColsCache.get(key);
  if (!entry) {
    const W1 = W - 1;
    const C0 = new Int32Array(W), C1 = new Int32Array(W), FX = new Float64Array(W);
    for (let c = 0; c < W; c++) {
      let u = ox + c * 0.5 - 0.25;
      if (u < 0) u = 0; else if (u > W1) u = W1;
      const c0 = u | 0;
      C0[c] = c0; C1[c] = c0 < W1 ? c0 + 1 : W1; FX[c] = u - c0;
    }
    entry = { C0, C1, FX };
    childColsCache.set(key, entry);
  }
  return entry;
}

/**
 * Fused child-tile decoder: computes the 2x parent prediction once per pixel, adds `q * step`
 * for valid pixels (rounded prediction, 0 where parent invalid), and writes smooth unrounded
 * parent values for invalid pixels — eliminating both intermediate prediction buffers.
 * `parent` is always `Grid.fill` (NaN-free).
 */
function decodeChildHeights(t: HpxdTile, parent: Float32Array, parentValid: Uint8Array | null, child: number): Float32Array {
  const W = t.width, W1 = W - 1, halfW = W >> 1;
  const out = new Float32Array(W * W);
  const ox = (child & 1) * halfW, oy = (child >> 1) * halfW;
  const div = t.div, invDiv = 1 / div;
  const qStep = (2 * t.tol + 1) / div;
  const q = t.q, childValid = t.valid;
  let k = 0;

  if (!childValid && !parentValid && (W & 1) === 0 && W >= 4) {
    // Fast unrolled pair path: interior pairs (c, c+1) share the same 4 parent samples with exact
    // 0.75/0.25 and 0.25/0.75 weights (no C0/C1/FX lookup arrays needed).
    const rightHalf = (child & 1) === 1;
    for (let r = 0; r < W; r++) {
      let v = oy + r * 0.5 - 0.25;
      if (v < 0) v = 0; else if (v > W1) v = W1;
      const r0 = v | 0, r1 = r0 < W1 ? r0 + 1 : W1, fy = v - r0, fy0 = 1 - fy;
      const row0 = r0 * W, row1 = r1 * W, outRow = r * W;
      let c = 1, pc = ox;
      if (!rightHalf) {
        const h0 = parent[row0] * fy0 + parent[row1] * fy;
        out[outRow] = (div === 1 ? Math.round(h0) : Math.round(h0 * div) * invDiv) + q[k++] * qStep;
      } else {
        const i0 = halfW - 1;
        const h0 = (parent[row0 + i0] * 0.25 + parent[row0 + halfW] * 0.75) * fy0 + (parent[row1 + i0] * 0.25 + parent[row1 + halfW] * 0.75) * fy;
        out[outRow] = (div === 1 ? Math.round(h0) : Math.round(h0 * div) * invDiv) + q[k++] * qStep;
      }
      const cPairEnd = W - 1;
      if (div === 1) {
        for (; c < cPairEnd; c += 2, pc++) {
          const p00 = parent[row0 + pc], p01 = parent[row0 + pc + 1];
          const p10 = parent[row1 + pc], p11 = parent[row1 + pc + 1];
          const ha = (p00 * 0.75 + p01 * 0.25) * fy0 + (p10 * 0.75 + p11 * 0.25) * fy;
          const hb = (p00 * 0.25 + p01 * 0.75) * fy0 + (p10 * 0.25 + p11 * 0.75) * fy;
          out[outRow + c] = Math.round(ha) + q[k++] * qStep;
          out[outRow + c + 1] = Math.round(hb) + q[k++] * qStep;
        }
      } else {
        for (; c < cPairEnd; c += 2, pc++) {
          const p00 = parent[row0 + pc], p01 = parent[row0 + pc + 1];
          const p10 = parent[row1 + pc], p11 = parent[row1 + pc + 1];
          const ha = (p00 * 0.75 + p01 * 0.25) * fy0 + (p10 * 0.75 + p11 * 0.25) * fy;
          const hb = (p00 * 0.25 + p01 * 0.75) * fy0 + (p10 * 0.25 + p11 * 0.75) * fy;
          out[outRow + c] = Math.round(ha * div) * invDiv + q[k++] * qStep;
          out[outRow + c + 1] = Math.round(hb * div) * invDiv + q[k++] * qStep;
        }
      }
      if (!rightHalf) {
        const p00 = parent[row0 + pc], p01 = parent[row0 + pc + 1];
        const p10 = parent[row1 + pc], p11 = parent[row1 + pc + 1];
        const hl = (p00 * 0.75 + p01 * 0.25) * fy0 + (p10 * 0.75 + p11 * 0.25) * fy;
        out[outRow + W1] = (div === 1 ? Math.round(hl) : Math.round(hl * div) * invDiv) + q[k++] * qStep;
      } else {
        const hl = parent[row0 + W1] * fy0 + parent[row1 + W1] * fy;
        out[outRow + W1] = (div === 1 ? Math.round(hl) : Math.round(hl * div) * invDiv) + q[k++] * qStep;
      }
    }
    return out;
  }

  const { C0, C1, FX } = childCols(W, ox);
  for (let r = 0; r < W; r++) {
    let v = oy + r * 0.5 - 0.25;
    if (v < 0) v = 0; else if (v > W1) v = W1;
    const r0 = v | 0, r1 = r0 < W1 ? r0 + 1 : W1, fy = v - r0, fy0 = 1 - fy;
    const row0 = r0 * W, row1 = r1 * W, outRow = r * W;
    if (childValid && !parentValid) {
      if (div === 1) {
        for (let c = 0; c < W; c++) {
          const idx = outRow + c, c0 = C0[c], c1 = C1[c], fx = FX[c], fx0 = 1 - fx;
          const h = (parent[row0 + c0] * fx0 + parent[row0 + c1] * fx) * fy0 + (parent[row1 + c0] * fx0 + parent[row1 + c1] * fx) * fy;
          out[idx] = childValid[idx] ? Math.round(h) + q[k++] * qStep : h;
        }
      } else {
        for (let c = 0; c < W; c++) {
          const idx = outRow + c, c0 = C0[c], c1 = C1[c], fx = FX[c], fx0 = 1 - fx;
          const h = (parent[row0 + c0] * fx0 + parent[row0 + c1] * fx) * fy0 + (parent[row1 + c0] * fx0 + parent[row1 + c1] * fx) * fy;
          out[idx] = childValid[idx] ? Math.round(h * div) * invDiv + q[k++] * qStep : h;
        }
      }
    } else if (!childValid && parentValid) {
      if (div === 1) {
        for (let c = 0; c < W; c++) {
          const c0 = C0[c], c1 = C1[c];
          const i00 = row0 + c0, i01 = row0 + c1, i10 = row1 + c0, i11 = row1 + c1;
          if (!(parentValid[i00] && parentValid[i01] && parentValid[i10] && parentValid[i11])) {
            out[outRow + c] = q[k++] * qStep;
          } else {
            const fx = FX[c], fx0 = 1 - fx;
            const h = (parent[i00] * fx0 + parent[i01] * fx) * fy0 + (parent[i10] * fx0 + parent[i11] * fx) * fy;
            out[outRow + c] = Math.round(h) + q[k++] * qStep;
          }
        }
      } else {
        for (let c = 0; c < W; c++) {
          const c0 = C0[c], c1 = C1[c];
          const i00 = row0 + c0, i01 = row0 + c1, i10 = row1 + c0, i11 = row1 + c1;
          if (!(parentValid[i00] && parentValid[i01] && parentValid[i10] && parentValid[i11])) {
            out[outRow + c] = q[k++] * qStep;
          } else {
            const fx = FX[c], fx0 = 1 - fx;
            const h = (parent[i00] * fx0 + parent[i01] * fx) * fy0 + (parent[i10] * fx0 + parent[i11] * fx) * fy;
            out[outRow + c] = Math.round(h * div) * invDiv + q[k++] * qStep;
          }
        }
      }
    } else {
      for (let c = 0; c < W; c++) {
        const idx = outRow + c;
        const c0 = C0[c], c1 = C1[c];
        const i00 = row0 + c0, i01 = row0 + c1, i10 = row1 + c0, i11 = row1 + c1;
        if (!childValid![idx]) {
          const fx = FX[c], fx0 = 1 - fx;
          out[idx] = (parent[i00] * fx0 + parent[i01] * fx) * fy0 + (parent[i10] * fx0 + parent[i11] * fx) * fy;
        } else if (!(parentValid![i00] && parentValid![i01] && parentValid![i10] && parentValid![i11])) {
          out[idx] = q[k++] * qStep;
        } else {
          const fx = FX[c], fx0 = 1 - fx;
          const h = (parent[i00] * fx0 + parent[i01] * fx) * fy0 + (parent[i10] * fx0 + parent[i11] * fx) * fy;
          out[idx] = (div === 1 ? Math.round(h) : Math.round(h * div) * invDiv) + q[k++] * qStep;
        }
      }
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
      const h = decodeChildHeights(t, parent!.fill, parent!.valid, child);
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
    const isPow2 = (W & (W - 1)) === 0;
    const wShift = isPow2 ? Math.log2(W) : 0, wMask = W - 1;
    const tileKey = (face: number, tx: number, ty: number) => (face * tilesPerFace + ty) * tilesPerFace + tx;
    // Pass 1: where each pixel falls, in face pixel coordinates at Norder k; which tiles that needs.
    const faces = new Uint8Array(S * S), gxs = new Float64Array(S * S), gys = new Float64Array(S * S);
    const need = new Map<number, [number, number, number]>();
    let lastAdded = -1;
    const add = (face: number, cx: number, cy: number) => {
      const tx = isPow2 ? cx >> wShift : Math.floor(cx / W);
      const ty = isPow2 ? cy >> wShift : Math.floor(cy / W);
      const key = (face * tilesPerFace + ty) * tilesPerFace + tx;
      if (key === lastAdded) return;
      lastAdded = key;
      if (!need.has(key)) need.set(key, [face, tx, ty]);
    };
    // Precompute column tt = ((phi * 2 / pi) mod 4) in [0, 4) once per tile (same for every row).
    const tts = new Float64Array(S);
    const ntts = new Uint8Array(S);
    const tps = new Float64Array(S);
    for (let c = 0; c < S; c++) {
      const mx = (x + (c + 0.5) / S) / n;
      let tt = ((mx - 0.5) * 4) % 4;
      if (tt < 0) tt += 4;
      if (tt >= 4) tt = 0;
      tts[c] = tt;
      const ntt = tt < 3 ? Math.floor(tt) : 3;
      ntts[c] = ntt;
      tps[c] = tt - ntt;
    }
    const maxCoord = 1 - 2 ** -53;
    for (let r = 0; r < S; r++) {
      const my = (y + (r + 0.5) / S) / n, zz = Math.tanh(Math.PI * (1 - 2 * my));
      const za = zz < 0 ? -zz : zz;
      const rowOff = r * S;
      if (za <= 2 / 3) {
        const z75 = 0.75 * zz;
        for (let c = 0; c < S; c++) {
          const tt = tts[c];
          const jP = 0.5 + tt - z75, jM = 0.5 + tt + z75;
          const ifp = jP | 0, ifm = jM | 0;
          const face = ifp === ifm ? (ifp | 4) : ifp < ifm ? ifp : ifm + 8;
          let fx = jM - ifm, fy = 1 - (jP - ifp);
          if (fx < 0) fx = 0; else if (fx >= 1) fx = maxCoord;
          if (fy < 0) fy = 0; else if (fy >= 1) fy = maxCoord;
          const i = rowOff + c, gx = fx * N - 0.5, gy = fy * N - 0.5;
          faces[i] = face; gxs[i] = gx; gys[i] = gy;
          const c0 = gx < 0 ? 0 : gx | 0, r0 = gy < 0 ? 0 : gy | 0;
          const c1 = c0 + 1 < last ? c0 + 1 : last, r1 = r0 + 1 < last ? r0 + 1 : last;
          add(face, c0 < last ? c0 : last, r0 < last ? r0 : last);
          if (isPow2 ? (c1 & wMask) === 0 || (r1 & wMask) === 0 : (c1 % W) === 0 || (r1 % W) === 0) {
            add(face, c1, r0); add(face, c0, r1); add(face, c1, r1);
          }
        }
      } else {
        const tmp = Math.sqrt(3 * (1 - za)), pos = zz > 0;
        for (let c = 0; c < S; c++) {
          const ntt = ntts[c], tp = tps[c];
          const jP = tp * tmp, jM = (1 - tp) * tmp;
          const face = pos ? ntt : ntt + 8;
          let fx = pos ? 1 - jM : jP, fy = pos ? 1 - jP : jM;
          if (fx < 0) fx = 0; else if (fx >= 1) fx = maxCoord;
          if (fy < 0) fy = 0; else if (fy >= 1) fy = maxCoord;
          const i = rowOff + c, gx = fx * N - 0.5, gy = fy * N - 0.5;
          faces[i] = face; gxs[i] = gx; gys[i] = gy;
          const c0 = gx < 0 ? 0 : gx | 0, r0 = gy < 0 ? 0 : gy | 0;
          const c1 = c0 + 1 < last ? c0 + 1 : last, r1 = r0 + 1 < last ? r0 + 1 : last;
          add(face, c0 < last ? c0 : last, r0 < last ? r0 : last);
          if (isPow2 ? (c1 & wMask) === 0 || (r1 & wMask) === 0 : (c1 % W) === 0 || (r1 % W) === 0) {
            add(face, c1, r0); add(face, c0, r1); add(face, c1, r1);
          }
        }
      }
    }
    const grids = new Map<number, Grid | null>();
    await Promise.all([...need].map(async ([key, [face, tx, ty]]) => { grids.set(key, await this.resolve(face, k, tx, ty)); }));
    // Pass 2: bilinear heights.
    const value = (face: number, cx: number, cy: number): number => {
      cx = cx < 0 ? 0 : cx > last ? last : cx;
      cy = cy < 0 ? 0 : cy > last ? last : cy;
      const tx = isPow2 ? cx >> wShift : Math.floor(cx / W);
      const ty = isPow2 ? cy >> wShift : Math.floor(cy / W);
      const g = grids.get(tileKey(face, tx, ty));
      if (!g) return 0;
      const d = k - g.order;
      if (d === 0) return g.fill[(cy - ty * W) * W + (cx - tx * W)];
      // A coarser tile stands in: read it at this pixel's centre.
      const s = 2 ** d, gw = g.width;
      let u = (cx + 0.5) / s - 0.5 - (tx >> d) * gw, v = (cy + 0.5) / s - 0.5 - (ty >> d) * gw;
      u = u < 0 ? 0 : u > gw - 1 ? gw - 1 : u; v = v < 0 ? 0 : v > gw - 1 ? gw - 1 : v;
      const u0 = u | 0, v0 = v | 0, u1 = u0 < gw - 1 ? u0 + 1 : gw - 1, v1 = v0 < gw - 1 ? v0 + 1 : gw - 1, fu = u - u0, fv = v - v0;
      const f = g.fill;
      return (f[v0 * gw + u0] * (1 - fu) + f[v0 * gw + u1] * fu) * (1 - fv) + (f[v1 * gw + u0] * (1 - fu) + f[v1 * gw + u1] * fu) * fv;
    };
    const rgb = new Uint8Array(S * S * 3);
    let lastKey = -1, lastGrid: Grid | null | undefined;
    const total = S * S, W1 = W - 1;
    if (isPow2) {
      for (let i = 0, o = 0; i < total; i++, o += 3) {
        const face = faces[i], gx = gxs[i], gy = gys[i];
        const c0 = gx >= 0 ? gx | 0 : Math.floor(gx);
        const r0 = gy >= 0 ? gy | 0 : Math.floor(gy);
        const fx = gx - c0, fy = gy - r0;
        let h: number;
        if (c0 >= 0 && r0 >= 0) {
          const lc = c0 & wMask, lr = r0 & wMask;
          if (lc < W1 && lr < W1) {
            const key = (face * tilesPerFace + (r0 >> wShift)) * tilesPerFace + (c0 >> wShift);
            if (key !== lastKey) { lastKey = key; lastGrid = grids.get(key); }
            const g = lastGrid;
            if (!g) { rgb[o] = 128; continue; }
            if (g.order === k) {
              const f = g.fill, j = (lr << wShift) + lc, fx0 = 1 - fx;
              h = (f[j] * fx0 + f[j + 1] * fx) * (1 - fy) + (f[j + W] * fx0 + f[j + W + 1] * fx) * fy;
              let tv = h + 32768;
              if (!(tv > 0)) tv = 0; else if (tv > 65535.99) tv = 65535.99;
              const whole = tv | 0;
              rgb[o] = whole >> 8;
              rgb[o + 1] = whole & 255;
              rgb[o + 2] = ((tv - whole) * 256) | 0;
              continue;
            }
          }
        }
        const fx0 = 1 - fx;
        h = (value(face, c0, r0) * fx0 + value(face, c0 + 1, r0) * fx) * (1 - fy)
          + (value(face, c0, r0 + 1) * fx0 + value(face, c0 + 1, r0 + 1) * fx) * fy;
        let tv = h + 32768;
        if (!(tv > 0)) tv = 0; else if (tv > 65535.99) tv = 65535.99;
        const whole = tv | 0;
        rgb[o] = whole >> 8;
        rgb[o + 1] = whole & 255;
        rgb[o + 2] = ((tv - whole) * 256) | 0;
      }
    } else {
      for (let i = 0, o = 0; i < total; i++, o += 3) {
        const face = faces[i], gx = gxs[i], gy = gys[i];
        const c0 = Math.floor(gx), r0 = Math.floor(gy), fx = gx - c0, fy = gy - r0;
        let h: number;
        if (c0 >= 0 && r0 >= 0) {
          const tx = Math.floor(c0 / W), ty = Math.floor(r0 / W);
          const lc = c0 - tx * W, lr = r0 - ty * W;
          if (lc < W1 && lr < W1) {
            const key = (face * tilesPerFace + ty) * tilesPerFace + tx;
            if (key !== lastKey) { lastKey = key; lastGrid = grids.get(key); }
            const g = lastGrid;
            if (!g) { rgb[o] = 128; continue; }
            if (g.order === k) {
              const f = g.fill, j = lr * W + lc, fx0 = 1 - fx;
              h = (f[j] * fx0 + f[j + 1] * fx) * (1 - fy) + (f[j + W] * fx0 + f[j + W + 1] * fx) * fy;
              let tv = h + 32768;
              if (!(tv > 0)) tv = 0; else if (tv > 65535.99) tv = 65535.99;
              const whole = tv | 0;
              rgb[o] = whole >> 8;
              rgb[o + 1] = whole & 255;
              rgb[o + 2] = ((tv - whole) * 256) | 0;
              continue;
            }
          }
        }
        const fx0 = 1 - fx;
        h = (value(face, c0, r0) * fx0 + value(face, c0 + 1, r0) * fx) * (1 - fy)
          + (value(face, c0, r0 + 1) * fx0 + value(face, c0 + 1, r0 + 1) * fx) * fy;
        let tv = h + 32768;
        if (!(tv > 0)) tv = 0; else if (tv > 65535.99) tv = 65535.99;
        const whole = tv | 0;
        rgb[o] = whole >> 8;
        rgb[o + 1] = whole & 255;
        rgb[o + 2] = ((tv - whole) * 256) | 0;
      }
    }
    return encodePng(S, S, rgb);
  }
}
