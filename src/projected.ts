/**
 * EqualTiles features moved once into Web Mercator, kept compact, then cut into any number of
 * Mercator tiles. One EqualTiles tile feeds several Mercator tiles (and several zooms), so the
 * HEALPix -> lon/lat -> Mercator step runs once per source vertex instead of once per output tile.
 */
import { MAX_MERCATOR_LAT } from "./mercator.js";
import { MVT_LINESTRING, MVT_POINT, MVT_POLYGON, type FlatMvtFeature, type MvtFeature, type PropValue } from "./mvt.js";
import { xyfToLoc, type HpxCell } from "./vendor/healpix.js";
import { toFlat, type FlatLayer } from "./flat.js";
import { Pairs, clipLineFlat, clipRingFlat, dedupeRoundedFlat, ringAreaFlat, simplifyLineFlat, simplifyRingFlat } from "./flatgeom.js";

/** A decoded source feature: integer coordinates in the EqualTiles tile (y up), parts as MLT gives them. */
export interface SourceFeature {
  id?: number | bigint;
  /** 0 point, 1 line, 2 polygon, 3 multipoint, 4 multiline, 5 multipolygon (MLT GEOMETRY_TYPE). */
  type: number;
  parts: { x: number; y: number }[][];
  properties: Record<string, unknown>;
}

export interface SourceLayer {
  name: string;
  extent: number;
  features: SourceFeature[];
}

export interface ProjectedLayer {
  name: string;
  features: { id?: number; type: 1 | 2 | 3; properties: Record<string, PropValue> }[];
  /** Feature i has parts featureStart[i] .. featureStart[i + 1] - 1. Points: one part per point. */
  featureStart: Uint32Array;
  /** Part p has vertices partStart[p] .. partStart[p + 1] - 1. */
  partStart: Uint32Array;
  /** Vertex v at (coords[2v], coords[2v + 1]): in units of 1/2^order of the Mercator world, relative to the tile anchor. */
  coords: Float32Array;
  /** Per part: [minX, minY, maxX, maxY] in the same units. */
  bbox: Float32Array;
  /** Polygons: per part, 1 for an outer ring, 0 for a hole. */
  outer: Uint8Array;
}

/** Vertices of part `p` of a projected layer, as x, y pairs (a view). */
export function projectedPart(l: ProjectedLayer, p: number): Float32Array {
  return l.coords.subarray(2 * l.partStart[p], 2 * l.partStart[p + 1]);
}

export interface ProjectedTile {
  order: number;
  /** Mercator world coordinates (0..1) of the anchor: the tile's centre. */
  ax: number;
  ay: number;
  /** Extent of all parts, relative units. */
  minX: number;
  maxX: number;
  layers: ProjectedLayer[];
  vertices: number;
}

export interface Target {
  z: number;
  x: number;
  y: number;
  /** Output tile extent (MVT units). */
  extent: number;
  /** Clip buffer around the output tile, in output units. */
  buffer: number;
  /** Douglas–Peucker tolerance in output units (0 = off). */
  simplify?: number;
}

/**
 * Merges polygon features of a layer that carry exactly the same properties into one multipolygon
 * feature (ids are dropped). At overview zooms one Mercator tile holds tens of thousands of pieces of
 * the same land polygon, cut at EqualTiles tile edges; one feature per piece mostly costs headers.
 */
export function mergePolygons<F extends MvtFeature | FlatMvtFeature>(features: F[]): F[] {
  const out: F[] = [];
  const groups = new Map<string, F>();
  for (const f of features) {
    if (f.type !== MVT_POLYGON) { out.push(f); continue; }
    const key = JSON.stringify(Object.entries(f.properties).sort(([a], [b]) => (a < b ? -1 : 1)));
    const g = groups.get(key);
    if (g) (g.geometry as unknown[]).push(...f.geometry);
    else { const m = { type: f.type, geometry: [...f.geometry], properties: f.properties } as F; groups.set(key, m); out.push(m); }
  }
  return out;
}

function cleanProps(props: Record<string, unknown>): Record<string, PropValue> {
  const out: Record<string, PropValue> = {};
  for (const k in props) {
    const v = props[k];
    if (typeof v === "string" || typeof v === "boolean") out[k] = v;
    else if (typeof v === "number") { if (Number.isFinite(v)) out[k] = v; }
    else if (typeof v === "bigint") out[k] = Number.isSafeInteger(Number(v)) ? Number(v) : v.toString();
    else if (v !== null && v !== undefined) out[k] = JSON.stringify(v);
  }
  return out;
}

const D2R = Math.PI / 180;
const S_MAX = Math.sin(MAX_MERCATOR_LAT * D2R);
const INV_4PI = 1 / (4 * Math.PI), INV_2PI = 1 / (2 * Math.PI);
const zphi = [0, 0];

/**
 * Face (x, y) straight to Web Mercator (x, y in [0, 1], y down). HEALPix gives z = sin(latitude)
 * directly, which is all Mercator needs, so there is no asin/sin round trip through degrees.
 */
export function faceToMercator(face: number, x: number, y: number, out: [number, number]): [number, number] {
  xyfToLoc(face, x, y, zphi);
  let mx = zphi[1] * INV_2PI + 0.5;
  if (mx >= 1) mx -= 1;
  const z = zphi[0] > S_MAX ? S_MAX : zphi[0] < -S_MAX ? -S_MAX : zphi[0];
  out[0] = mx;
  out[1] = 0.5 - Math.log((1 + z) / (1 - z)) * INV_4PI;
  return out;
}

/**
 * Longest segment, in source units, that is drawn as one straight Mercator segment; longer ones get
 * points along them in face coordinates. Over a whole tile (4096 units) the projection bends a straight
 * face line by about 30 units at order 5 (tens of metres per unit); bends grow with the square of the
 * length, so 256 units keep it near a tenth of a unit.
 */
const MAX_SEGMENT = 256;

/** Moves one EqualTiles tile into Mercator. `keep` filters layers by name. */
export function projectTile(source: SourceLayer[] | FlatLayer[], order: number, cell: HpxCell, keep?: (name: string) => boolean): ProjectedTile {
  const layers = isFlat(source) ? source : toFlat(source);
  const n = 2 ** order;
  const m: [number, number] = [0, 0];
  faceToMercator(cell.face, (cell.ix + 0.5) / n, (cell.iy + 0.5) / n, m);
  const ax = m[0], ay = m[1];
  const face = cell.face, ix = cell.ix, iy = cell.iy, invN = 1 / n;
  let vertices = 0, minX = Infinity, maxX = -Infinity;
  const out: ProjectedLayer[] = [];
  for (const layer of layers) {
    if (keep && !keep(layer.name)) continue;
    const E = layer.extent, invE = 1 / E, src = layer.coords, ps = layer.partStart, fs = layer.featureStart;
    const typeOf = (t: number) => (t === 0 || t === 3 ? MVT_POINT : t === 1 || t === 4 ? MVT_LINESTRING : t === 2 || t === 5 ? MVT_POLYGON : 0);
    /** Vertices of source part p (without a repeated closing point, for rings). */
    const lenOf = (p: number, closed: boolean) => {
      const b = ps[p], len = ps[p + 1] - b;
      return closed && len > 1 && src[2 * b] === src[2 * (b + len - 1)] && src[2 * b + 1] === src[2 * (b + len - 1) + 1] ? len - 1 : len;
    };
    // A long segment also gets points along it, straight in face coordinates: the base bundle cuts
    // polygons at tile edges with straight face lines and leaves long cuts as one segment, with
    // zero-width bridges back along the same edge; drawn straight in Mercator (or lon/lat) those open
    // into slivers.
    const stepsOf = (b: number, i: number, j: number) => Math.max(1, Math.ceil(Math.max(Math.abs(src[2 * (b + j)] - src[2 * (b + i)]), Math.abs(src[2 * (b + j) + 1] - src[2 * (b + i) + 1])) / MAX_SEGMENT));
    // First pass: how many parts and vertices come out.
    let np = 0, nv = 0;
    for (let fi = 0; fi < layer.features.length; fi++) {
      const type = typeOf(layer.features[fi].type);
      if (!type) continue;
      for (let p = fs[fi]; p < fs[fi + 1]; p++) {
        if (type === MVT_POINT) { const k = ps[p + 1] - ps[p]; np += k; nv += k; continue; }
        const closed = type === MVT_POLYGON, len = lenOf(p, closed), b = ps[p];
        np++; nv += len;
        for (let i = 0; i < (closed ? len : len - 1); i++) nv += stepsOf(b, i, i + 1 === len ? 0 : i + 1) - 1;
      }
    }
    const features: ProjectedLayer["features"] = [];
    const featureStart = new Uint32Array(layer.features.length + 1), partStart = new Uint32Array(np + 1);
    const coords = new Float32Array(2 * nv), bbox = new Float32Array(4 * np), outer = new Uint8Array(np);
    let w = 0, q = 0;
    /** Appends one vertex at source position (sx, sy); returns its x as stored. */
    let prevX = ax;
    const put = (sx: number, sy: number) => {
      faceToMercator(face, (ix + sx * invE) * invN, (iy + sy * invE) * invN, m);
      let mx = m[0];
      mx += Math.round(prevX - mx); // keep longitudes continuous (across the antimeridian)
      prevX = mx;
      coords[w] = (mx - ax) * n; coords[w + 1] = (m[1] - ay) * n;
      w += 2;
    };
    const closePart = (from: number) => {
      let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
      for (let i = from; i < w; i += 2) {
        const x = coords[i], y = coords[i + 1];
        if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
      }
      bbox[4 * q] = bx0; bbox[4 * q + 1] = by0; bbox[4 * q + 2] = bx1; bbox[4 * q + 3] = by1;
      if (bx0 < minX) minX = bx0; if (bx1 > maxX) maxX = bx1;
      q++;
      partStart[q] = w >> 1;
    };
    for (let fi = 0; fi < layer.features.length; fi++) {
      const f = layer.features[fi], type = typeOf(f.type);
      if (!type) continue;
      featureStart[features.length] = q;
      for (let p = fs[fi]; p < fs[fi + 1]; p++) {
        const b = ps[p];
        if (type === MVT_POINT) {
          // Every vertex is a part of its own.
          for (let v = b; v < ps[p + 1]; v++) { const from = w; prevX = ax; put(src[2 * v], src[2 * v + 1]); closePart(from); }
          continue;
        }
        const closed = type === MVT_POLYGON, len = lenOf(p, closed), from = w;
        prevX = ax;
        let area = 0;
        for (let i = 0; i < len; i++) {
          const vx = src[2 * (b + i)], vy = src[2 * (b + i) + 1];
          put(vx, vy);
          if (closed) { const k = b + (i === 0 ? len - 1 : i - 1); area += (src[2 * k] - vx) * (vy + src[2 * k + 1]); }
          if (!closed && i === len - 1) continue;
          const j = i + 1 === len ? 0 : i + 1, wx = src[2 * (b + j)], wy = src[2 * (b + j) + 1];
          const steps = stepsOf(b, i, j);
          for (let s = 1; s < steps; s++) put(vx + ((wx - vx) * s) / steps, vy + ((wy - vy) * s) / steps);
        }
        if (closed) outer[q] = area > 0 ? 1 : 0; // counter-clockwise in source (y up) = outer (SPEC.md)
        closePart(from);
      }
      const id = typeof f.id === "bigint" ? (Number.isSafeInteger(Number(f.id)) ? Number(f.id) : undefined) : f.id;
      features.push({ id, type: type as 1 | 2 | 3, properties: cleanProps(f.properties) });
    }
    featureStart[features.length] = q;
    vertices += nv;
    out.push({ name: layer.name, features, featureStart: featureStart.subarray(0, features.length + 1), partStart, coords, bbox, outer });
  }
  return { order, ax, ay, minX, maxX, layers: out, vertices };
}

const isFlat = (layers: SourceLayer[] | FlatLayer[]): layers is FlatLayer[] => layers.length > 0 && "coords" in layers[0];

// Buffers reused by renderTile.
const outBuf = new Pairs(new Int32Array(1 << 12)), roundBuf = new Pairs(new Int32Array(1 << 12)), simpBuf = new Pairs(new Int32Array(1 << 12));

/** Rounds part vertices from .. to - 1 into output coordinates in `out`, dropping repeated points. */
function toOutput(c: Float32Array, from: number, to: number, A: number, B: number, S: number, closed: boolean, out: Pairs<Int32Array>): Pairs<Int32Array> {
  out.clear();
  let lx = NaN, ly = NaN;
  for (let i = from; i < to; i++) {
    const x = Math.round(A + c[2 * i] * S), y = Math.round(B + c[2 * i + 1] * S);
    if (x !== lx || y !== ly) { out.push(x, y); lx = x; ly = y; }
  }
  if (closed && out.n > 1 && out.x(0) === lx && out.y(0) === ly) out.n--;
  return out;
}

/** A ring's pairs reversed, as a new array. */
function reversed(r: Pairs<Int32Array>): Int32Array {
  const a = new Int32Array(2 * r.n);
  for (let i = 0, j = r.n - 1; i < r.n; i++, j--) { a[2 * i] = r.a[2 * j]; a[2 * i + 1] = r.a[2 * j + 1]; }
  return a;
}

/** Cuts the part of a projected tile that falls in Mercator tile `t`, appending to `out` per layer. */
export function renderTile(pt: ProjectedTile, t: Target, out: Map<string, FlatMvtFeature[]> = new Map()): Map<string, FlatMvtFeature[]> {
  const N = 2 ** t.z;
  const S = (t.extent * N) / 2 ** pt.order; // output units per relative unit
  const min = -t.buffer, max = t.extent + t.buffer;
  const tol = t.simplify ?? 0;
  // The tile may need drawing once, or (at the lowest zooms, near the antimeridian) also one world over.
  for (const k of [0, -1, 1]) {
    const A = ((pt.ax + k) * N - t.x) * t.extent;
    const B = (pt.ay * N - t.y) * t.extent;
    if (A + pt.maxX * S < min || A + pt.minX * S > max) continue;
    // Each output unit is (min..max) in relative units: (v - A) / S.
    const r0 = (min - A) / S, r1 = (max - A) / S, s0 = (min - B) / S, s1 = (max - B) / S;
    for (const layer of pt.layers) {
      const bb = layer.bbox, c = layer.coords, ps = layer.partStart;
      const inside = (i: number) => bb[i * 4] >= r0 && bb[i * 4 + 2] <= r1 && bb[i * 4 + 1] >= s0 && bb[i * 4 + 3] <= s1;
      const misses = (i: number) => bb[i * 4 + 2] < r0 || bb[i * 4] > r1 || bb[i * 4 + 3] < s0 || bb[i * 4 + 1] > s1;
      const list: FlatMvtFeature[] = [];
      for (let fi = 0; fi < layer.features.length; fi++) {
        const f = layer.features[fi], p0 = layer.featureStart[fi], p1 = layer.featureStart[fi + 1];
        const geometry: Int32Array[] = [];
        if (f.type === MVT_POINT) {
          // A point belongs to one tile only: keep it if it falls inside, without buffer.
          for (let p = p0; p < p1; p++) {
            const v = ps[p], x = Math.round(A + c[2 * v] * S), y = Math.round(B + c[2 * v + 1] * S);
            if (x >= 0 && x < t.extent && y >= 0 && y < t.extent) { const a = new Int32Array(2); a[0] = x; a[1] = y; geometry.push(a); }
          }
        } else if (f.type === MVT_LINESTRING) {
          for (let p = p0; p < p1; p++) {
            if (misses(p)) continue;
            const pts = toOutput(c, ps[p], ps[p + 1], A, B, S, false, outBuf);
            const emit = (piece: Pairs<Int32Array>) => {
              const d = tol > 0 ? simplifyLineFlat(piece, tol, simpBuf) : piece;
              if (d.n > 1) geometry.push(d.copy());
            };
            if (inside(p)) emit(pts);
            else clipLineFlat(pts, min, max, (piece) => emit(dedupeRoundedFlat(piece, false, roundBuf)));
          }
        } else {
          // Outer rings are counter-clockwise on the ground; MVT wants them with positive area in
          // y-down pixels, so every ring is reversed. A hole whose outer ring is gone is dropped.
          let outerKept = false;
          for (let p = p0; p < p1; p++) {
            const isOuter = layer.outer[p] === 1;
            if (!isOuter && !outerKept) continue;
            if (misses(p)) { if (isOuter) outerKept = false; continue; }
            let ring = toOutput(c, ps[p], ps[p + 1], A, B, S, true, outBuf);
            if (!inside(p)) ring = dedupeRoundedFlat(clipRingFlat(ring, min, max), true, roundBuf);
            if (tol > 0) ring = simplifyRingFlat(ring, tol, simpBuf);
            // Rings smaller than the tolerance squared are specks at this zoom: drop them (an outer ring takes its holes along).
            if (ring.n < 3 || (tol > 0 && Math.abs(ringAreaFlat(ring)) < tol * tol)) { if (isOuter) outerKept = false; continue; }
            if (isOuter) outerKept = true;
            geometry.push(reversed(ring));
          }
        }
        if (geometry.length) list.push({ id: f.id, type: f.type, geometry, properties: f.properties });
      }
      if (!list.length) continue;
      const prev = out.get(layer.name);
      if (prev) prev.push(...list); else out.set(layer.name, list);
    }
  }
  return out;
}

/** Features with flat parts as MvtFeature (x, y pairs as [x, y] points). */
export function toPoints(features: FlatMvtFeature[]): MvtFeature[] {
  return features.map((f) => ({ ...f, geometry: f.geometry.map((a) => { const r: [number, number][] = []; for (let i = 0; i < a.length; i += 2) r.push([a[i], a[i + 1]]); return r; }) }));
}
