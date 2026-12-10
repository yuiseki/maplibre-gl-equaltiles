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

export interface MvtLayer {
  name: string;
  extent: number;
  features: MvtFeature[];
}

const zig = (n: number) => (n << 1) ^ (n >> 31);

function geometryCommands(f: MvtFeature): number[] {
  const out: number[] = [];
  let x = 0, y = 0;
  const moveTo = (p: [number, number]) => { out.push(zig(p[0] - x), zig(p[1] - y)); x = p[0]; y = p[1]; };
  if (f.type === MVT_POINT) {
    const pts = f.geometry.flat();
    out.push((pts.length << 3) | 1);
    for (const p of pts) moveTo(p);
    return out;
  }
  for (const part of f.geometry) {
    out.push((1 << 3) | 1);
    moveTo(part[0]);
    out.push(((part.length - 1) << 3) | 2);
    for (let i = 1; i < part.length; i++) moveTo(part[i]);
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

function writeLayer(layer: MvtLayer, pbf: PbfWriter): void {
  pbf.writeVarintField(15, 2);
  pbf.writeStringField(1, layer.name);
  const keys: string[] = [], keyIdx = new Map<string, number>();
  const values: PropValue[] = [], valIdx = new Map<string, number>();
  const tagsOf = (props: Record<string, PropValue>): number[] => {
    const tags: number[] = [];
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined) continue;
      let ki = keyIdx.get(k);
      if (ki === undefined) { ki = keys.length; keys.push(k); keyIdx.set(k, ki); }
      const vk = `${typeof v}:${v}`;
      let vi = valIdx.get(vk);
      if (vi === undefined) { vi = values.length; values.push(v); valIdx.set(vk, vi); }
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

export function encodeMvt(layers: MvtLayer[]): Uint8Array {
  const pbf = new PbfWriter();
  for (const layer of layers) if (layer.features.length) pbf.writeMessage(3, writeLayer, layer);
  return pbf.finish();
}
