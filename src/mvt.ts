/** A small Mapbox Vector Tile (v2) encoder. */
import { PbfWriter } from "pbf";

export const MVT_POINT = 1, MVT_LINESTRING = 2, MVT_POLYGON = 3;

export type PropValue = string | number | boolean;

export interface MvtFeature {
  id?: number;
  type: 1 | 2 | 3;
  /** Integer tile coordinates. Points: one part per point. Lines: one part per line. Polygons: one part per ring, open (no repeated first point), outer rings clockwise in y-down coordinates. */
  geometry: [number, number][][];
  properties: Record<string, PropValue>;
}

/** An MvtFeature whose parts are flat x, y pairs (as the Mercator path makes them). */
export interface FlatMvtFeature {
  id?: number;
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

function geometryCommands(f: MvtFeature | FlatMvtFeature): number[] {
  const out: number[] = [];
  let x = 0, y = 0;
  const moveTo = (px: number, py: number) => { out.push(zig(px - x), zig(py - y)); x = px; y = py; };
  if (f.type === MVT_POINT) {
    let count = 0;
    for (const part of f.geometry) count += part instanceof Int32Array ? part.length >> 1 : part.length;
    out.push((count << 3) | 1);
    for (const part of f.geometry) {
      if (part instanceof Int32Array) for (let i = 0; i < part.length; i += 2) moveTo(part[i], part[i + 1]);
      else for (const p of part) moveTo(p[0], p[1]);
    }
    return out;
  }
  for (const part of f.geometry) {
    out.push((1 << 3) | 1);
    if (part instanceof Int32Array) {
      const n = part.length >> 1;
      moveTo(part[0], part[1]);
      out.push(((n - 1) << 3) | 2);
      for (let i = 1; i < n; i++) moveTo(part[2 * i], part[2 * i + 1]);
    } else {
      moveTo(part[0][0], part[0][1]);
      out.push(((part.length - 1) << 3) | 2);
      for (let i = 1; i < part.length; i++) moveTo(part[i][0], part[i][1]);
    }
    if (f.type === MVT_POLYGON) out.push((1 << 3) | 7);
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

function writeLayer(layer: EncodableLayer, pbf: PbfWriter): void {
  pbf.writeVarintField(15, 2);
  pbf.writeStringField(1, layer.name);
  const keys: string[] = [], keyIdx = new Map<string, number>();
  // Values by type (as `${typeof v}:${v}` would tell them apart, without making that string).
  const values: PropValue[] = [], strIdx = new Map<string, number>(), numIdx = new Map<number, number>(), boolIdx: (number | undefined)[] = [undefined, undefined];
  const tags: number[] = [];
  const tagsOf = (props: Record<string, PropValue>): number[] => {
    tags.length = 0;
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
    return tags;
  };
  for (const f of layer.features) {
    const tags = tagsOf(f.properties);
    const geom = geometryCommands(f);
    pbf.writeMessage(2, (_: unknown, p: PbfWriter) => {
      if (f.id !== undefined && f.id >= 0) p.writeVarintField(1, f.id);
      p.writePackedVarint(2, tags);
      p.writeVarintField(3, f.type);
      p.writePackedVarint(4, geom);
    }, null);
  }
  for (const k of keys) pbf.writeStringField(3, k);
  for (const v of values) pbf.writeMessage(4, (val: PropValue, p: PbfWriter) => writeValue(val, p), v);
  pbf.writeVarintField(5, layer.extent);
}

export function encodeMvt(layers: EncodableLayer[]): Uint8Array {
  const pbf = new PbfWriter();
  for (const layer of layers) if (layer.features.length) pbf.writeMessage(3, writeLayer, layer);
  return pbf.finish();
}
