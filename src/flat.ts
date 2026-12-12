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
  ensureCoords(extraPairs: number): void {
    const need = (this.nv + extraPairs) << 1;
    if (need > this.coords.length) {
      let len = this.coords.length;
      while (len < need) len <<= 1;
      const a = new Int32Array(len);
      a.set(this.coords);
      this.coords = a;
    }
  }
  vertex(x: number, y: number): void {
    const i = this.nv << 1;
    if (i + 2 > this.coords.length) { const a = new Int32Array(this.coords.length << 1); a.set(this.coords); this.coords = a; }
    this.coords[i] = x; this.coords[i + 1] = y; this.nv++;
  }
  /** Copies `count` (x, y) pairs directly from `src` starting at `srcOff`, optionally closing the ring. */
  copyRange(src: Int32Array | Uint32Array, srcOff: number, count: number, closeRing: boolean): void {
    const total = closeRing ? count + 1 : count;
    this.ensureCoords(total);
    const dstOff = this.nv << 1, len = count << 1;
    if (src instanceof Int32Array) {
      this.coords.set(src.subarray(srcOff, srcOff + len), dstOff);
    } else {
      for (let i = 0; i < len; i++) this.coords[dstOff + i] = src[srcOff + i];
    }
    if (closeRing && count > 0) {
      this.coords[dstOff + len] = this.coords[dstOff];
      this.coords[dstOff + len + 1] = this.coords[dstOff + 1];
    }
    this.nv += total;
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
      let x = 0, y = 0, first = -1;
      while (pbf.pos < ge) {
        const c = pbf.readVarint();
        const cmd = c & 0x7, len = c >> 3;
        if (len === 0) continue;
        if (cmd === 2) {
          if (first < 0) {
            for (let k = 0; k < len; k++) { x += pbf.readSVarint(); y += pbf.readSVarint(); }
          } else {
            b.ensureCoords(len);
            const dst = b.coords;
            let w = b.nv << 1;
            for (let k = 0; k < len; k++) {
              x += pbf.readSVarint(); y += pbf.readSVarint();
              dst[w++] = x; dst[w++] = y;
            }
            b.nv += len;
          }
        } else if (cmd === 1) {
          b.ensureCoords(len);
          for (let k = 0; k < len; k++) {
            x += pbf.readSVarint(); y += pbf.readSVarint();
            b.part();
            first = b.nv;
            const w = b.nv << 1;
            b.coords[w] = x; b.coords[w + 1] = y;
            b.nv++;
          }
        } else if (cmd === 7) {
          if (first >= 0) {
            for (let k = 0; k < len; k++) b.again(first);
          }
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

/** Decodes an MLT tile directly from its columnar GeometryVector into the flat form (no per-vertex Point objects). */
export function decodeMltFlat(bytes: Uint8Array): FlatLayer[] {
  const tables = decodeTile(bytes);
  const out: FlatLayer[] = new Array(tables.length);
  for (let ti = 0; ti < tables.length; ti++) {
    const table = tables[ti];
    const gv = table.geometryVector as {
      numGeometries: number;
      geometryType(i: number): number;
      containsPolygonGeometry(): boolean;
      vertexBuffer?: Int32Array | Uint32Array;
      vertexOffsets?: Uint32Array;
      mortonSettings?: unknown;
      topologyVector?: { geometryOffsets?: Uint32Array; partOffsets?: Uint32Array; ringOffsets?: Uint32Array };
    };
    const vb = gv.vertexBuffer;
    const tv = gv.topologyVector;
    // Fast path: standard non-Morton GeometryVector (all EqualTiles MLT tiles).
    if (vb && tv && !gv.mortonSettings) {
      const b = new Builder();
      const nf = table.numFeatures;
      const idVec = table.idVector;
      const propCols = table.propertyVectors;
      const nProps = propCols.length;
      const propNames: string[] = new Array(nProps);
      for (let c = 0; c < nProps; c++) propNames[c] = propCols[c]?.name ?? "";
      const geomOff = tv.geometryOffsets;
      const partOff = tv.partOffsets;
      const ringOff = tv.ringOffsets;
      const vOff = gv.vertexOffsets;
      const nonOffset = !vOff || vOff.length === 0;
      const containsPolygon = gv.containsPolygonGeometry();
      let partCounter = 1, ringCounter = 1, geomCounter = 1;
      let vbOff = 0, voOff = 0;

      const emitDict = (numVertices: number, closeRing: boolean) => {
        const total = closeRing ? numVertices + 1 : numVertices;
        b.ensureCoords(total);
        const dst = b.coords;
        let w = b.nv << 1;
        const startW = w;
        for (let k = 0; k < numVertices; k++) {
          const o = vOff![voOff++] << 1;
          dst[w++] = vb[o];
          dst[w++] = vb[o + 1];
        }
        if (closeRing && numVertices > 0) {
          dst[w++] = dst[startW];
          dst[w++] = dst[startW + 1];
        }
        b.nv += total;
      };

      for (let i = 0; i < nf; i++) {
        let id: number | bigint | undefined;
        if (idVec) {
          const v = idVec.getValue(i);
          if (v !== null) id = v;
        }
        const properties: Record<string, unknown> = {};
        for (let c = 0; c < nProps; c++) {
          const col = propCols[c];
          if (!col) continue;
          const v = col.getValue(i);
          if (v !== null) properties[propNames[c]] = v;
        }
        const gtype = gv.geometryType(i);
        b.feature({ id, type: gtype, properties });
        if (gtype === 0) { // POINT
          b.part();
          if (nonOffset) { b.vertex(vb[vbOff++], vb[vbOff++]); }
          else { const o = vOff![voOff++] << 1; b.vertex(vb[o], vb[o + 1]); }
          if (geomOff) geomCounter++;
          if (partOff) partCounter++;
          if (ringOff) ringCounter++;
        } else if (gtype === 3) { // MULTIPOINT
          const numPoints = geomOff![geomCounter] - geomOff![geomCounter - 1];
          geomCounter++;
          if (nonOffset) {
            for (let j = 0; j < numPoints; j++) { b.part(); b.vertex(vb[vbOff++], vb[vbOff++]); }
          } else {
            for (let j = 0; j < numPoints; j++) { b.part(); const o = vOff![voOff++] << 1; b.vertex(vb[o], vb[o + 1]); }
          }
          partCounter += numPoints;
          ringCounter += numPoints;
        } else if (gtype === 1) { // LINESTRING
          let numVertices: number;
          if (containsPolygon) { numVertices = ringOff![ringCounter] - ringOff![ringCounter - 1]; ringCounter++; }
          else { numVertices = partOff![partCounter] - partOff![partCounter - 1]; }
          partCounter++;
          b.part();
          if (nonOffset) { b.copyRange(vb, vbOff, numVertices, false); vbOff += numVertices << 1; }
          else emitDict(numVertices, false);
          if (geomOff) geomCounter++;
        } else if (gtype === 2) { // POLYGON
          const numRings = partOff![partCounter] - partOff![partCounter - 1];
          partCounter++;
          for (let r = 0; r < numRings; r++) {
            const numVertices = ringOff![ringCounter] - ringOff![ringCounter - 1];
            ringCounter++;
            b.part();
            if (nonOffset) { b.copyRange(vb, vbOff, numVertices, true); vbOff += numVertices << 1; }
            else emitDict(numVertices, true);
          }
          if (geomOff) geomCounter++;
        } else if (gtype === 4) { // MULTILINESTRING
          const numLines = geomOff![geomCounter] - geomOff![geomCounter - 1];
          geomCounter++;
          for (let j = 0; j < numLines; j++) {
            let numVertices: number;
            if (containsPolygon) { numVertices = ringOff![ringCounter] - ringOff![ringCounter - 1]; ringCounter++; }
            else { numVertices = partOff![partCounter] - partOff![partCounter - 1]; }
            partCounter++;
            b.part();
            if (nonOffset) { b.copyRange(vb, vbOff, numVertices, false); vbOff += numVertices << 1; }
            else emitDict(numVertices, false);
          }
        } else if (gtype === 5) { // MULTIPOLYGON
          const numPolys = geomOff![geomCounter] - geomOff![geomCounter - 1];
          geomCounter++;
          for (let j = 0; j < numPolys; j++) {
            const numRings = partOff![partCounter] - partOff![partCounter - 1];
            partCounter++;
            for (let r = 0; r < numRings; r++) {
              const numVertices = ringOff![ringCounter] - ringOff![ringCounter - 1];
              ringCounter++;
              b.part();
              if (nonOffset) { b.copyRange(vb, vbOff, numVertices, true); vbOff += numVertices << 1; }
              else emitDict(numVertices, true);
            }
          }
        } else {
          throw new Error(`The specified geometry type (${gtype}) is currently not supported.`);
        }
      }
      out[ti] = b.finish(table.name, table.extent);
    } else {
      // Fallback for Morton-encoded or GPU vectors.
      const b = new Builder();
      for (const f of table.getFeatures()) {
        b.feature({ id: f.id, type: f.geometry.type as number, properties: f.properties });
        for (const p of f.geometry.coordinates as { x: number; y: number }[][]) { b.part(); for (const v of p) b.vertex(v.x, v.y); }
      }
      out[ti] = b.finish(table.name, table.extent);
    }
  }
  return out;
}
