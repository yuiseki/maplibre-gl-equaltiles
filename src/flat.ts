/**
 * Source tiles with all vertices of a layer in one Int32Array (x0, y0, x1, y1, ...), parts and
 * features as offsets into it, instead of one object per vertex. Decoding and reprojecting a view
 * makes millions of vertices; as objects (and as one small typed array per part) they cost more in
 * allocation and garbage collection than the projection itself.
 */
import { decodeTile } from "@maplibre/mlt";
import { PbfReader } from "pbf";
import type { SourceLayer } from "./projected.js";

export interface FlatFeatureInfo {
  id?: number | bigint;
  /** MLT geometry type, as SourceFeature.type. */
  type: number;
  properties: Record<string, unknown>;
}

export interface FlatLayer {
  name: string;
  extent: number;
  features: FlatFeatureInfo[];
  /** Feature i has parts featureStart[i] .. featureStart[i + 1] - 1 (length: features + 1). */
  featureStart: Uint32Array;
  /** Part p has vertices partStart[p] .. partStart[p + 1] - 1 (length: parts + 1). */
  partStart: Uint32Array;
  /** Vertex v is (coords[2v], coords[2v + 1]), in tile units (y up), as the tile stores it. */
  coords: Int32Array;
}

/** Growable arrays for building a FlatLayer. */
class Builder {
  coords = new Int32Array(1 << 12);
  parts = new Uint32Array(1 << 10);
  feats = new Uint32Array(1 << 8);
  nv = 0;
  np = 0;
  nf = 0;
  features: FlatFeatureInfo[] = [];
  vertex(x: number, y: number): void {
    if (2 * this.nv + 2 > this.coords.length) { const a = new Int32Array(this.coords.length * 2); a.set(this.coords); this.coords = a; }
    this.coords[2 * this.nv] = x; this.coords[2 * this.nv + 1] = y; this.nv++;
  }
  /** Repeats vertex `v` (a ring's first point, for ClosePath). */
  again(v: number): void { this.vertex(this.coords[2 * v], this.coords[2 * v + 1]); }
  part(): void {
    if (this.np + 2 > this.parts.length) { const a = new Uint32Array(this.parts.length * 2); a.set(this.parts); this.parts = a; }
    this.parts[this.np++] = this.nv;
  }
  feature(info: FlatFeatureInfo): void {
    if (this.nf + 2 > this.feats.length) { const a = new Uint32Array(this.feats.length * 2); a.set(this.feats); this.feats = a; }
    this.feats[this.nf++] = this.np;
    this.features.push(info);
  }
  finish(name: string, extent: number): FlatLayer {
    const featureStart = new Uint32Array(this.nf + 1), partStart = new Uint32Array(this.np + 1);
    featureStart.set(this.feats.subarray(0, this.nf)); featureStart[this.nf] = this.np;
    partStart.set(this.parts.subarray(0, this.np)); partStart[this.np] = this.nv;
    return { name, extent, features: this.features, featureStart, partStart, coords: this.coords.slice(0, 2 * this.nv) };
  }
}

/** Layers in the flat form. */
export function toFlat(layers: SourceLayer[]): FlatLayer[] {
  return layers.map((l) => {
    const b = new Builder();
    for (const f of l.features) {
      b.feature({ id: f.id, type: f.type, properties: f.properties });
      for (const p of f.parts) { b.part(); for (const v of p) b.vertex(v.x, v.y); }
    }
    return b.finish(l.name, l.extent);
  });
}

/** Vertices of part `p` of a flat layer, as x, y pairs (a view, not a copy). */
export function flatPart(l: FlatLayer, p: number): Int32Array {
  return l.coords.subarray(2 * l.partStart[p], 2 * l.partStart[p + 1]);
}

/**
 * Decodes an MVT tile like decodeMvt (same layers, order, ids, properties; MVT types 1/2/3 become
 * 3/4/5; a ring closed by ClosePath repeats its first point), into the flat form.
 */
export function decodeMvtFlat(bytes: Uint8Array): FlatLayer[] {
  const pbf = new PbfReader(bytes);
  const layers = new Map<string, FlatLayer>();
  while (pbf.pos < pbf.length) {
    const tag = pbf.readVarint();
    if (tag !== 26) { pbf.skip(tag); continue; }
    const end = pbf.readVarint() + pbf.pos;
    let name = "", extent = 4096;
    const keys: string[] = [], values: unknown[] = [], features: number[] = [];
    while (pbf.pos < end) {
      const t = pbf.readVarint();
      if (t === 10) name = pbf.readString();
      else if (t === 18) { features.push(pbf.pos); pbf.skip(t); }
      else if (t === 26) keys.push(pbf.readString());
      else if (t === 34) values.push(readValue(pbf));
      else if (t === 40) extent = pbf.readVarint();
      else pbf.skip(t);
    }
    if (!features.length) continue;
    const b = new Builder();
    for (const at of features) {
      pbf.pos = at;
      const fe = pbf.readVarint() + pbf.pos;
      const properties: Record<string, unknown> = Object.create(null);
      let id: number | undefined, type = 0, geom = -1;
      while (pbf.pos < fe) {
        const t = pbf.readVarint();
        if (t === 8) id = pbf.readVarint();
        else if (t === 18) {
          const te = pbf.readVarint() + pbf.pos;
          while (pbf.pos < te) { const k = keys[pbf.readVarint()]; properties[k] = values[pbf.readVarint()]; }
        } else if (t === 24) type = pbf.readVarint();
        else if (t === 34) { geom = pbf.pos; pbf.skip(t); }
        else pbf.skip(t);
      }
      b.feature({ id, type: type === 1 ? 3 : type === 2 ? 4 : type === 3 ? 5 : -1, properties });
      if (geom < 0) continue;
      pbf.pos = geom;
      const ge = pbf.readVarint() + pbf.pos;
      let cmd = 1, length = 0, x = 0, y = 0, first = -1;
      while (pbf.pos < ge) {
        if (length <= 0) {
          const c = pbf.readVarint();
          cmd = c & 0x7; length = c >> 3;
          if (length === 0) continue;
        }
        length--;
        if (cmd === 1 || cmd === 2) {
          x += pbf.readSVarint(); y += pbf.readSVarint();
          if (cmd === 1) { b.part(); first = b.nv; }
          else if (first < 0) continue; // a LineTo before any MoveTo: decodeMvt drops it too
          b.vertex(x, y);
        } else if (cmd === 7) {
          if (first >= 0) b.again(first);
        } else throw new Error(`unknown command ${cmd}`);
      }
    }
    pbf.pos = end;
    // Like @mapbox/vector-tile: a layer name seen again replaces the earlier layer.
    layers.set(name, b.finish(name, extent));
  }
  return [...layers.values()];
}

function readValue(pbf: PbfReader): unknown {
  let value: unknown = null;
  const end = pbf.readVarint() + pbf.pos;
  while (pbf.pos < end) {
    const tag = pbf.readVarint();
    value = tag === 10 ? pbf.readString() : tag === 21 ? pbf.readFloat() : tag === 25 ? pbf.readDouble() : tag === 32 ? pbf.readVarint(true)
      : tag === 40 ? pbf.readVarint() : tag === 48 ? pbf.readSVarint() : tag === 56 ? pbf.readBoolean() : (pbf.skip(tag), null);
  }
  if (value == null) throw new Error("unknown feature value");
  return value;
}

/** Decodes an MLT tile into the flat form. */
export function decodeMltFlat(bytes: Uint8Array): FlatLayer[] {
  return decodeTile(bytes).map((table) => {
    const b = new Builder();
    for (const f of table.getFeatures()) {
      b.feature({ id: f.id, type: f.geometry.type as number, properties: f.properties });
      for (const p of f.geometry.coordinates as { x: number; y: number }[][]) { b.part(); for (const v of p) b.vertex(v.x, v.y); }
    }
    return b.finish(table.name, table.extent);
  });
}
