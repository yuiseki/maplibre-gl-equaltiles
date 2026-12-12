/** EqualTiles tiles as they are, for a map in the HEALPix CRS: only the y axis is turned over. */
import type { FlatLayer } from "./flat.js";
import { MVT_LINESTRING, MVT_POINT, MVT_POLYGON, encodeMvt, type FlatMvtFeature, type MvtFeature, type MvtLayer, type PropValue } from "./mvt.js";
import type { SourceLayer } from "./projected.js";

export interface FlatMvtLayer {
  name: string;
  extent: number;
  features: FlatMvtFeature[];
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

/**
 * Flat-array version of `flipLayers`: flips y -> extent - y and reverses polygon rings directly
 * into Int32Arrays without allocating per-vertex JS objects or arrays.
 */
export function flipFlatLayers(layers: FlatLayer[]): FlatMvtLayer[] {
  const out: FlatMvtLayer[] = new Array(layers.length);
  for (let li = 0; li < layers.length; li++) {
    const layer = layers[li];
    const E = layer.extent, src = layer.coords, ps = layer.partStart, fs = layer.featureStart;
    const features: FlatMvtFeature[] = [];
    for (let fi = 0, nf = layer.features.length; fi < nf; fi++) {
      const f = layer.features[fi], t = f.type;
      const type = t === 0 || t === 3 ? MVT_POINT : t === 1 || t === 4 ? MVT_LINESTRING : t === 2 || t === 5 ? MVT_POLYGON : 0;
      if (!type) continue;
      const geometry: Int32Array[] = [];
      const p0 = fs[fi], p1 = fs[fi + 1];
      if (type === MVT_POINT) {
        for (let p = p0; p < p1; p++) {
          for (let v = ps[p], vEnd = ps[p + 1]; v < vEnd; v++) {
            const v2 = v << 1;
            const a = new Int32Array(2);
            a[0] = src[v2];
            a[1] = E - src[v2 + 1];
            geometry.push(a);
          }
        }
      } else if (type === MVT_LINESTRING) {
        for (let p = p0; p < p1; p++) {
          const b = ps[p], len = ps[p + 1] - b;
          if (len <= 1) continue;
          const a = new Int32Array(len << 1);
          for (let i = 0, s = b << 1, end = len << 1; i < end; i += 2, s += 2) {
            a[i] = src[s];
            a[i + 1] = E - src[s + 1];
          }
          geometry.push(a);
        }
      } else {
        for (let p = p0; p < p1; p++) {
          const b = ps[p];
          let len = ps[p + 1] - b;
          if (len > 1 && src[b << 1] === src[(b + len - 1) << 1] && src[(b << 1) + 1] === src[((b + len - 1) << 1) + 1]) len--;
          if (len <= 2) continue;
          const a = new Int32Array(len << 1);
          for (let i = 0, s = (b + len - 1) << 1, end = len << 1; i < end; i += 2, s -= 2) {
            a[i] = src[s];
            a[i + 1] = E - src[s + 1];
          }
          geometry.push(a);
        }
      }
      if (!geometry.length) continue;
      const id = typeof f.id === "bigint" ? (Number.isSafeInteger(Number(f.id)) ? Number(f.id) : undefined) : f.id;
      features.push({ id, type: type as 1 | 2 | 3, geometry, properties: cleanProps(f.properties) });
    }
    out[li] = { name: layer.name, extent: E, features };
  }
  return out;
}

/**
 * EqualTiles tile coordinates have y pointing up (SPEC.md section 5); MVT has y pointing down.
 * y' = extent - y puts every vertex where MapLibre expects it. Rings keep their order on the
 * ground (outer counter-clockwise), and MVT wants outer rings with positive area in y-down
 * coordinates, that is clockwise on the ground, so rings are reversed.
 */
export function flipLayers(layers: SourceLayer[]): MvtLayer[] {
  return layers.map((layer) => {
    const E = layer.extent;
    const features: MvtFeature[] = [];
    for (const f of layer.features) {
      const type = f.type === 0 || f.type === 3 ? MVT_POINT : f.type === 1 || f.type === 4 ? MVT_LINESTRING : f.type === 2 || f.type === 5 ? MVT_POLYGON : 0;
      if (!type) continue;
      const geometry = f.parts.map((part) => {
        const pts = part.map((v) => [v.x, E - v.y] as [number, number]);
        if (type === MVT_POLYGON) {
          const a = pts[0], b = pts[pts.length - 1];
          if (pts.length > 1 && a[0] === b[0] && a[1] === b[1]) pts.pop();
          pts.reverse();
        }
        return pts;
      }).filter((p) => p.length > (type === MVT_POLYGON ? 2 : type === MVT_LINESTRING ? 1 : 0));
      if (!geometry.length) continue;
      const id = typeof f.id === "bigint" ? (Number.isSafeInteger(Number(f.id)) ? Number(f.id) : undefined) : f.id;
      features.push({ id, type: type as 1 | 2 | 3, geometry: type === MVT_POINT ? geometry.flat().map((p) => [p]) : geometry, properties: cleanProps(f.properties) });
    }
    return { name: layer.name, extent: E, features };
  });
}

export function flipToMvt(layers: SourceLayer[]): Uint8Array {
  return encodeMvt(flipLayers(layers));
}
