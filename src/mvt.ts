/** A small Mapbox Vector Tile (v2) encoder. */
import { PbfWriter } from "pbf";

export const MVT_POINT = 1, MVT_LINESTRING = 2, MVT_POLYGON = 3;

export type PropValue = string | number | boolean;

export interface MvtFeature {
  id?: number;
  /** The source ID could not be represented exactly as a JavaScript number. */
  unsafeId?: true;
  type: 1 | 2 | 3;
  /** Integer tile coordinates. Points: one part per point. Lines: one part per line. Polygons: one part per ring, open (no repeated first point), outer rings clockwise in y-down coordinates. */
  geometry: [number, number][][];
  properties: Record<string, PropValue>;
}

/** An MvtFeature whose parts are flat x, y pairs (as the Mercator path makes them). */
export interface FlatMvtFeature {
  id?: number;
  unsafeId?: true;
  type: 1 | 2 | 3;
  geometry: Int32Array[];
  properties: Record<string, PropValue>;
}

export interface MvtLayer {
  name: string;
  extent: number;
  features: MvtFeature[];
}

/** What encodeMvt takes: features with either kind of parts. */
export interface EncodableLayer {
  name: string;
  extent: number;
  features: (MvtFeature | FlatMvtFeature)[];
}

const zig = (n: number) => (n << 1) ^ (n >> 31);

function fillGeometryCommands(f: MvtFeature | FlatMvtFeature, out: number[]): number[] {
  out.length = 0;
  let x = 0, y = 0;
  if (f.type === MVT_POINT) {
    let count = 0;
    for (let gi = 0; gi < f.geometry.length; gi++) {
      const part = f.geometry[gi];
      count += part instanceof Int32Array ? part.length >> 1 : part.length;
    }
    out.push((count << 3) | 1);
    for (let gi = 0; gi < f.geometry.length; gi++) {
      const part = f.geometry[gi];
      if (part instanceof Int32Array) {
        for (let i = 0; i < part.length; i += 2) {
          const px = part[i], py = part[i + 1];
          out.push(zig(px - x), zig(py - y));
          x = px; y = py;
        }
      } else {
        for (let i = 0; i < part.length; i++) {
          const px = part[i][0], py = part[i][1];
          out.push(zig(px - x), zig(py - y));
          x = px; y = py;
        }
      }
    }
    return out;
  }
  const isPoly = f.type === MVT_POLYGON;
  for (let gi = 0; gi < f.geometry.length; gi++) {
    const part = f.geometry[gi];
    out.push((1 << 3) | 1);
    if (part instanceof Int32Array) {
      const n = part.length >> 1;
      const p0x = part[0], p0y = part[1];
      out.push(zig(p0x - x), zig(p0y - y));
      x = p0x; y = p0y;
      out.push(((n - 1) << 3) | 2);
      for (let i = 1; i < n; i++) {
        const px = part[2 * i], py = part[2 * i + 1];
        out.push(zig(px - x), zig(py - y));
        x = px; y = py;
      }
    } else {
      const p0x = part[0][0], p0y = part[0][1];
      out.push(zig(p0x - x), zig(p0y - y));
      x = p0x; y = p0y;
      out.push(((part.length - 1) << 3) | 2);
      for (let i = 1; i < part.length; i++) {
        const px = part[i][0], py = part[i][1];
        out.push(zig(px - x), zig(py - y));
        x = px; y = py;
      }
    }
    if (isPoly) out.push((1 << 3) | 7);
  }
  return out;
}

function writeValue(v: PropValue, pbf: PbfWriter): void {
  if (typeof v === "string") pbf.writeStringField(1, v);
  else if (typeof v === "boolean") pbf.writeBooleanField(7, v);
  else if (Number.isInteger(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER) {
    if (v < 0) pbf.writeSVarintField(6, v);
    else pbf.writeVarintField(5, v);
  } else pbf.writeDoubleField(3, v);
}

interface FeatureScratch {
  id: number | undefined;
  type: 1 | 2 | 3;
  tags: number[];
  geom: number[];
}

function writeFeature(ctx: FeatureScratch, p: PbfWriter): void {
  if (ctx.id !== undefined && ctx.id >= 0) p.writeVarintField(1, ctx.id);
  p.writePackedVarint(2, ctx.tags);
  p.writeVarintField(3, ctx.type);
  p.writePackedVarint(4, ctx.geom);
}

function writeLayer(layer: EncodableLayer, pbf: PbfWriter): void {
  pbf.writeVarintField(15, 2);
  pbf.writeStringField(1, layer.name);
  const keys: string[] = [], keyIdx = new Map<string, number>();
  // Values by type (as `${typeof v}:${v}` would tell them apart, without making that string).
  const values: PropValue[] = [], strIdx = new Map<string, number>(), numIdx = new Map<number, number>(), boolIdx: (number | undefined)[] = [undefined, undefined];
  const ctx: FeatureScratch = { id: undefined, type: 1, tags: [], geom: [] };
  const tags = ctx.tags, geom = ctx.geom;
  for (let fi = 0; fi < layer.features.length; fi++) {
    const f = layer.features[fi];
    tags.length = 0;
    const props = f.properties;
    for (const k in props) {
      const v = props[k];
      if (v === null || v === undefined) continue;
      let ki = keyIdx.get(k);
      if (ki === undefined) { ki = keys.length; keys.push(k); keyIdx.set(k, ki); }
      let vi: number | undefined;
      if (typeof v === "string") { vi = strIdx.get(v); if (vi === undefined) { vi = values.length; values.push(v); strIdx.set(v, vi); } }
      else if (typeof v === "number") { vi = numIdx.get(v); if (vi === undefined) { vi = values.length; values.push(v); numIdx.set(v, vi); } }
      else { const b = v ? 1 : 0; vi = boolIdx[b]; if (vi === undefined) { vi = values.length; values.push(v); boolIdx[b] = vi; } }
      tags.push(ki, vi);
    }
    fillGeometryCommands(f, geom);
    ctx.id = f.id;
    ctx.type = f.type;
    pbf.writeMessage(2, writeFeature, ctx);
  }
  for (let i = 0; i < keys.length; i++) pbf.writeStringField(3, keys[i]);
  for (let i = 0; i < values.length; i++) pbf.writeMessage(4, writeValue, values[i]);
  pbf.writeVarintField(5, layer.extent);
}

export function encodeMvt(layers: EncodableLayer[]): Uint8Array {
  const pbf = new PbfWriter();
  for (let i = 0; i < layers.length; i++) if (layers[i].features.length) pbf.writeMessage(3, writeLayer, layers[i]);
  return pbf.finish();
}
