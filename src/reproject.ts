/** Moves features of one EqualTiles tile into the pixel space of one Web Mercator tile. */
import { clipLine, clipRing, type Pt } from "./clip.js";
import { makeProjector, tileBounds } from "./mercator.js";
import { MVT_LINESTRING, MVT_POINT, MVT_POLYGON, type MvtFeature, type PropValue } from "./mvt.js";
import { xyfToLonLat, type HpxCell } from "./vendor/healpix.js";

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

export interface Target {
  z: number;
  x: number;
  y: number;
  /** Output tile extent (MVT units). */
  extent: number;
  /** Clip buffer around the output tile, in output units. */
  buffer: number;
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

const signedArea = (ring: Pt[]): number => {
  let s = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) s += (ring[j][0] - ring[i][0]) * (ring[i][1] + ring[j][1]);
  return s / 2; // > 0 = counter-clockwise when y points up
};

function dedupe(pts: Pt[], closed: boolean): Pt[] {
  const out: Pt[] = [];
  for (const p of pts) {
    const q = out[out.length - 1];
    if (!q || q[0] !== p[0] || q[1] !== p[1]) out.push(p);
  }
  if (closed && out.length > 1) {
    const a = out[0], b = out[out.length - 1];
    if (a[0] === b[0] && a[1] === b[1]) out.pop();
  }
  return out;
}

/**
 * Reprojects one EqualTiles tile's layers into the target Mercator tile.
 * Returns features per layer name, in integer output coordinates, clipped to the tile plus buffer.
 */
export function reprojectLayers(layers: SourceLayer[], order: number, cell: HpxCell, t: Target): Map<string, MvtFeature[]> {
  const n = 2 ** order;
  const project = makeProjector(t.z, t.x, t.y, t.extent);
  const b = tileBounds(t.z, t.x, t.y);
  const centreLon = (b.west + b.east) / 2;
  const min = -t.buffer, max = t.extent + t.buffer;
  const ll = [0, 0];
  const pp: [number, number] = [0, 0];
  const out = new Map<string, MvtFeature[]>();

  for (const layer of layers) {
    const E = layer.extent;
    const list: MvtFeature[] = [];
    for (const f of layer.features) {
      // Each part is projected with longitudes kept continuous, starting near the tile centre.
      const toPixels = (part: { x: number; y: number }[]): Pt[] => {
        const res: Pt[] = [];
        let prev = centreLon;
        for (const v of part) {
          xyfToLonLat(cell.face, (cell.ix + v.x / E) / n, (cell.iy + v.y / E) / n, ll);
          const lon = ll[0] + 360 * Math.round((prev - ll[0]) / 360);
          prev = lon;
          project(lon, ll[1], pp);
          res.push([pp[0], pp[1]]);
        }
        return res;
      };
      const props = cleanProps(f.properties);
      const id = typeof f.id === "bigint" ? (Number.isSafeInteger(Number(f.id)) ? Number(f.id) : undefined) : f.id;
      const round = (pts: Pt[]): Pt[] => pts.map(([x, y]) => [Math.round(x), Math.round(y)] as Pt);

      if (f.type === 0 || f.type === 3) {
        // A point belongs to one tile only: keep it if it falls inside, without buffer, to avoid duplicates.
        const pts = f.parts.flat().map((v) => toPixels([v])[0]).filter(([x, y]) => x >= 0 && x < t.extent && y >= 0 && y < t.extent);
        if (pts.length) list.push({ id, type: MVT_POINT, geometry: round(pts).map((p) => [p]), properties: props });
      } else if (f.type === 1 || f.type === 4) {
        const geometry: Pt[][] = [];
        for (const part of f.parts) for (const piece of clipLine(toPixels(part), min, max)) {
          const d = dedupe(round(piece), false);
          if (d.length > 1) geometry.push(d);
        }
        if (geometry.length) list.push({ id, type: MVT_LINESTRING, geometry, properties: props });
      } else if (f.type === 2 || f.type === 5) {
        // Source rings: outer counter-clockwise, holes clockwise (y up). The map to Mercator keeps
        // orientation on the ground, and MVT wants outer rings with positive area in y-down pixels,
        // so every ring is reversed. A hole whose outer ring was clipped away is dropped.
        const geometry: Pt[][] = [];
        let outerKept = false;
        for (const part of f.parts) {
          const src = dedupe(part.map((v) => [v.x, v.y] as Pt), true);
          if (src.length < 3) continue;
          const isOuter = signedArea(src) > 0;
          if (!isOuter && !outerKept) continue;
          const ring = dedupe(round(clipRing(toPixels(src.map(([x, y]) => ({ x, y }))), min, max)), true);
          if (ring.length < 3) { if (isOuter) outerKept = false; continue; }
          if (isOuter) outerKept = true;
          geometry.push(ring.reverse());
        }
        if (geometry.length) list.push({ id, type: MVT_POLYGON, geometry, properties: props });
      }
    }
    if (list.length) out.set(layer.name, list);
  }
  return out;
}
