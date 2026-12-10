/** Which EqualTiles (HEALPix NESTED) tiles a Web Mercator tile needs. */
import { hpxBoundary, hpxNeighbors, lonLatToNest } from "./vendor/healpix.ts";
import type { LonLatBounds } from "./mercator.ts";

/** Side of a HEALPix tile at order 0, in Earth radii: sqrt(4π/12). */
const HPX_SIDE0 = Math.sqrt(Math.PI / 3);

/**
 * The HEALPix order whose tiles are about as wide on the ground as a Mercator tile of zoom `z`
 * at latitude `lat`. Mercator tile width is 2π·cos(lat)/2^z, HEALPix tile width is about
 * sqrt(π/3)/2^k, so k = z + log2(sqrt(π/3) / (2π·cos lat)), about z − 2.6 at the equator.
 * `offset` shifts the result (positive = more detail). The result is clamped to [minOrder, maxOrder].
 */
export function chooseOrder(z: number, lat: number, minOrder: number, maxOrder: number, offset = 0): number {
  const c = Math.max(Math.cos((lat * Math.PI) / 180), 1e-6);
  const k = Math.round(z + Math.log2(HPX_SIDE0 / (2 * Math.PI * c)) + offset);
  return Math.max(minOrder, Math.min(maxOrder, k));
}

/** Points per edge used to trace a HEALPix tile outline (its edges are curves in lon/lat). */
const STEP = 8;

/** Unwraps a ring's longitudes so it is continuous and close to `refLon`. */
function unwrapRing(ring: [number, number][], refLon: number): [number, number][] {
  const out: [number, number][] = [];
  let prev = refLon;
  for (const [lon, lat] of ring) {
    const l = lon + 360 * Math.round((prev - lon) / 360);
    out.push([l, lat]);
    prev = l;
  }
  // Shift the whole ring so its first point is nearest refLon.
  const shift = 360 * Math.round((refLon - out[0][0]) / 360);
  if (shift !== 0) for (const p of out) p[0] += shift;
  return out;
}

function pointInRing(x: number, y: number, ring: [number, number][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function segmentsCross(a: number[], b: number[], c: number[], d: number[]): boolean {
  const o = (p: number[], q: number[], r: number[]) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  return o(a, b, c) !== o(a, b, d) && o(c, d, a) !== o(c, d, b);
}

/** True if the HEALPix tile outline (lon/lat polygon) overlaps the bounds. */
export function ringIntersectsBounds(ring: [number, number][], b: LonLatBounds): boolean {
  const inB = ([x, y]: [number, number]) => x >= b.west && x <= b.east && y >= b.south && y <= b.north;
  if (ring.some(inB)) return true;
  const corners: [number, number][] = [[b.west, b.south], [b.east, b.south], [b.east, b.north], [b.west, b.north]];
  if (corners.some(([x, y]) => pointInRing(x, y, ring))) return true;
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i], q = ring[(i + 1) % ring.length];
    for (let j = 0; j < 4; j++) if (segmentsCross(p, q, corners[j], corners[(j + 1) % 4])) return true;
  }
  return false;
}

/**
 * All HEALPix tiles of `order` that overlap the lon/lat bounds, as NESTED numbers, sorted.
 * Breadth-first from the tile under the centre: the tiles that meet a convex region are connected
 * through their 8 neighbours, so this finds every one and nothing else.
 */
export function coverBounds(order: number, b: LonLatBounds): number[] {
  const cLon = (b.west + b.east) / 2, cLat = (b.south + b.north) / 2;
  const start = lonLatToNest(cLon, cLat, order);
  const seen = new Set<number>([start]);
  const out: number[] = [];
  const queue = [start];
  while (queue.length) {
    const p = queue.shift()!;
    const ring = unwrapRing(hpxBoundary(order, p, STEP), cLon);
    if (p !== start && !ringIntersectsBounds(ring, b)) continue;
    out.push(p);
    for (const nb of hpxNeighbors(order, p)) {
      if (nb >= 0 && !seen.has(nb)) { seen.add(nb); queue.push(nb); }
    }
  }
  return out.sort((a, c) => a - c);
}
