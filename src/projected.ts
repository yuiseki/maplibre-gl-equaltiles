/**
 * EqualTiles features moved once into Web Mercator, kept compact, then cut into any number of
 * Mercator tiles. One EqualTiles tile feeds several Mercator tiles (and several zooms), so the
 * HEALPix -> lon/lat -> Mercator step runs once per source vertex instead of once per output tile.
 */
import { clipLine, clipRing, type Pt } from "./clip.js";
import { simplifyLine, simplifyRing } from "./simplify.js";
import { MAX_MERCATOR_LAT } from "./mercator.js";
import { MVT_LINESTRING, MVT_POINT, MVT_POLYGON, type MvtFeature, type PropValue } from "./mvt.js";
import { xyfToLoc, type HpxCell } from "./vendor/healpix.js";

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

export interface ProjectedFeature {
  id?: number;
  type: 1 | 2 | 3;
  /** Per part: x, y pairs in units of 1/2^order of the Mercator world, relative to the tile anchor. */
  parts: Float32Array[];
  /** Per part: [minX, minY, maxX, maxY] in the same units. */
  bbox: Float32Array;
  /** Polygons: per part, 1 for an outer ring, 0 for a hole. */
  outer?: Uint8Array;
  properties: Record<string, PropValue>;
}

export interface ProjectedTile {
  order: number;
  /** Mercator world coordinates (0..1) of the anchor: the tile's centre. */
  ax: number;
  ay: number;
  /** Extent of all parts, relative units. */
  minX: number;
  maxX: number;
  layers: { name: string; features: ProjectedFeature[] }[];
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
export function mergePolygons(features: MvtFeature[]): MvtFeature[] {
  const out: MvtFeature[] = [];
  const groups = new Map<string, MvtFeature>();
  for (const f of features) {
    if (f.type !== MVT_POLYGON) { out.push(f); continue; }
    const key = JSON.stringify(Object.entries(f.properties).sort(([a], [b]) => (a < b ? -1 : 1)));
    const g = groups.get(key);
    if (g) g.geometry.push(...f.geometry);
    else { const m = { type: f.type, geometry: [...f.geometry], properties: f.properties }; groups.set(key, m); out.push(m); }
  }
  return out;
}

function cleanProps(props: Record<string, unknown>): Record<string, PropValue> {
  const out: Record<string, PropValue> = {};
  for (const [k, v] of Object.entries(props)) {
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
export function projectTile(layers: SourceLayer[], order: number, cell: HpxCell, keep?: (name: string) => boolean): ProjectedTile {
  const n = 2 ** order;
  const m: [number, number] = [0, 0];
  faceToMercator(cell.face, (cell.ix + 0.5) / n, (cell.iy + 0.5) / n, m);
  const ax = m[0], ay = m[1];
  const face = cell.face, ix = cell.ix, iy = cell.iy, invN = 1 / n;
  let vertices = 0, minX = Infinity, maxX = -Infinity;
  const out: ProjectedTile["layers"] = [];
  for (const layer of layers) {
    if (keep && !keep(layer.name)) continue;
    const E = layer.extent;
    const features: ProjectedFeature[] = [];
    for (const f of layer.features) {
      const mvtType = f.type === 0 || f.type === 3 ? MVT_POINT : f.type === 1 || f.type === 4 ? MVT_LINESTRING : f.type === 2 || f.type === 5 ? MVT_POLYGON : 0;
      if (!mvtType) continue;
      const srcParts = mvtType === MVT_POINT ? f.parts.flat().map((v) => [v]) : f.parts;
      const parts: Float32Array[] = [];
      const bbox = new Float32Array(srcParts.length * 4);
      const outer = mvtType === MVT_POLYGON ? new Uint8Array(srcParts.length) : undefined;
      srcParts.forEach((part, pi) => {
        let len = part.length;
        // Rings may repeat the first point at the end; drop it.
        if (mvtType === MVT_POLYGON && len > 1 && part[0].x === part[len - 1].x && part[0].y === part[len - 1].y) len--;
        // Vertices in Mercator, relative to the anchor. A long segment also gets points along it,
        // straight in face coordinates: the base bundle cuts polygons at tile edges with straight
        // face lines and leaves long cuts as one segment, with zero-width bridges back along the
        // same edge; drawn straight in Mercator (or lon/lat) those open into slivers.
        const out: number[] = [];
        let prevX = ax, area = 0;
        const invE = 1 / E;
        const put = (sx: number, sy: number) => {
          faceToMercator(face, (ix + sx * invE) * invN, (iy + sy * invE) * invN, m);
          let mx = m[0];
          mx += Math.round(prevX - mx); // keep longitudes continuous (across the antimeridian)
          prevX = mx;
          out.push((mx - ax) * n, (m[1] - ay) * n);
        };
        const closed = mvtType === MVT_POLYGON;
        for (let i = 0; i < len; i++) {
          const v = part[i];
          put(v.x, v.y);
          if (outer) { const w = part[(i + len - 1) % len]; area += (w.x - v.x) * (v.y + w.y); }
          if (mvtType === MVT_POINT || (!closed && i === len - 1)) continue;
          const w = part[(i + 1) % len];
          const steps = Math.ceil(Math.max(Math.abs(w.x - v.x), Math.abs(w.y - v.y)) / MAX_SEGMENT);
          for (let s = 1; s < steps; s++) put(v.x + ((w.x - v.x) * s) / steps, v.y + ((w.y - v.y) * s) / steps);
        }
        const a = new Float32Array(out);
        let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
        for (let i = 0; i < a.length; i += 2) {
          const x = a[i], y = a[i + 1];
          if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
        }
        if (outer) outer[pi] = area > 0 ? 1 : 0; // counter-clockwise in source (y up) = outer (SPEC.md)
        bbox.set([bx0, by0, bx1, by1], pi * 4);
        if (bx0 < minX) minX = bx0; if (bx1 > maxX) maxX = bx1;
        parts.push(a);
        vertices += a.length / 2;
      });
      const id = typeof f.id === "bigint" ? (Number.isSafeInteger(Number(f.id)) ? Number(f.id) : undefined) : f.id;
      features.push({ id, type: mvtType as 1 | 2 | 3, parts, bbox, outer, properties: cleanProps(f.properties) });
    }
    out.push({ name: layer.name, features });
  }
  return { order, ax, ay, minX, maxX, layers: out, vertices };
}

/** Converts a part to rounded output coordinates, dropping repeated points. */
function toOutput(a: Float32Array, A: number, B: number, S: number, closed: boolean): Pt[] {
  const out: Pt[] = [];
  let lx = NaN, ly = NaN;
  for (let i = 0; i < a.length; i += 2) {
    const x = Math.round(A + a[i] * S), y = Math.round(B + a[i + 1] * S);
    if (x !== lx || y !== ly) { out.push([x, y]); lx = x; ly = y; }
  }
  if (closed && out.length > 1 && out[0][0] === lx && out[0][1] === ly) out.pop();
  return out;
}

/** Cuts the part of a projected tile that falls in Mercator tile `t`, appending to `out` per layer. */
export function renderTile(pt: ProjectedTile, t: Target, out: Map<string, MvtFeature[]> = new Map()): Map<string, MvtFeature[]> {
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
    const inside = (bb: Float32Array, i: number) => bb[i * 4] >= r0 && bb[i * 4 + 2] <= r1 && bb[i * 4 + 1] >= s0 && bb[i * 4 + 3] <= s1;
    const misses = (bb: Float32Array, i: number) => bb[i * 4 + 2] < r0 || bb[i * 4] > r1 || bb[i * 4 + 3] < s0 || bb[i * 4 + 1] > s1;
    for (const layer of pt.layers) {
      const list: MvtFeature[] = [];
      for (const f of layer.features) {
        const geometry: Pt[][] = [];
        if (f.type === MVT_POINT) {
          // A point belongs to one tile only: keep it if it falls inside, without buffer.
          f.parts.forEach((p) => {
            const x = Math.round(A + p[0] * S), y = Math.round(B + p[1] * S);
            if (x >= 0 && x < t.extent && y >= 0 && y < t.extent) geometry.push([[x, y]]);
          });
        } else if (f.type === MVT_LINESTRING) {
          f.parts.forEach((p, i) => {
            if (misses(f.bbox, i)) return;
            const pts = toOutput(p, A, B, S, false);
            const pieces = inside(f.bbox, i) ? [pts] : clipLine(pts, min, max).map((piece) => dedupeRounded(piece, false));
            for (const piece of pieces) {
              const d = tol > 0 ? simplifyLine(piece, tol) : piece;
              if (d.length > 1) geometry.push(d);
            }
          });
        } else {
          // Outer rings are counter-clockwise on the ground; MVT wants them with positive area in
          // y-down pixels, so every ring is reversed. A hole whose outer ring is gone is dropped.
          let outerKept = false;
          f.parts.forEach((p, i) => {
            const isOuter = f.outer![i] === 1;
            if (!isOuter && !outerKept) return;
            if (misses(f.bbox, i)) { if (isOuter) outerKept = false; return; }
            let ring = toOutput(p, A, B, S, true);
            if (!inside(f.bbox, i)) ring = dedupeRounded(clipRing(ring, min, max), true);
            if (tol > 0) ring = simplifyRing(ring, tol);
            // Rings smaller than the tolerance squared are specks at this zoom: drop them (an outer ring takes its holes along).
            if (ring.length < 3 || (tol > 0 && Math.abs(ringArea(ring)) < tol * tol)) { if (isOuter) outerKept = false; return; }
            if (isOuter) outerKept = true;
            geometry.push(ring.reverse());
          });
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

function dedupeRounded(pts: Pt[], closed: boolean): Pt[] {
  const out: Pt[] = [];
  for (const [x0, y0] of pts) {
    const x = Math.round(x0), y = Math.round(y0), q = out[out.length - 1];
    if (!q || q[0] !== x || q[1] !== y) out.push([x, y]);
  }
  if (closed && out.length > 1 && out[0][0] === out[out.length - 1][0] && out[0][1] === out[out.length - 1][1]) out.pop();
  return out;
}

function ringArea(r: Pt[]): number {
  let a = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += r[j][0] * r[i][1] - r[i][0] * r[j][1];
  return a / 2;
}
