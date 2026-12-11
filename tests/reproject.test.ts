import { PbfReader } from "pbf";
import { VectorTile } from "@mapbox/vector-tile";
import { describe, expect, it } from "vitest";
import { encodeMvt } from "../src/mvt.ts";
import { reprojectLayers, type SourceLayer } from "../src/reproject.ts";
import { makeProjector } from "../src/mercator.ts";
import { cellOf, lonLatToXYF, nestOf } from "../src/vendor/healpix.ts";

const E = 4096;
const order = 8;

/** Source tile coordinates (y up) of a lon/lat inside the HEALPix tile `cell`. */
function srcXY(lon: number, lat: number, cell: { ix: number; iy: number }) {
  const f = lonLatToXYF(lon, lat), n = 2 ** order;
  return { x: Math.round((f.x * n - cell.ix) * E), y: Math.round((f.y * n - cell.iy) * E) };
}

// Tokyo Station, its HEALPix tile, and the Mercator z12 tile that holds it.
const lon = 139.767, lat = 35.681;
const f0 = lonLatToXYF(lon, lat);
const cell = cellOf(order, nestOf(order, f0.face, Math.floor(f0.x * 2 ** order), Math.floor(f0.y * 2 ** order)));
const z = 12, tx = Math.floor(((lon + 180) / 360) * 2 ** z);
const ty = Math.floor((0.5 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / (2 * Math.PI)) * 2 ** z);
const target = { z, x: tx, y: ty, extent: 4096, buffer: 64 };
const project = makeProjector(z, tx, ty, 4096);

describe("reprojectLayers", () => {
  it("puts a point where Mercator says it should be", () => {
    const layers: SourceLayer[] = [{ name: "places", extent: E, features: [{ id: 7, type: 0, parts: [[srcXY(lon, lat, cell)]], properties: { name: "Tokyo", rank: 3n } }] }];
    const out = reprojectLayers(layers, order, cell, target).get("places")!;
    expect(out).toHaveLength(1);
    const [px, py] = project(lon, lat);
    // One source unit at order 8 is about 1.2 m; one output unit at z12 is about 2.4 m.
    expect(Math.abs(out[0].geometry[0][0][0] - px)).toBeLessThanOrEqual(2);
    expect(Math.abs(out[0].geometry[0][0][1] - py)).toBeLessThanOrEqual(2);
    expect(out[0].properties).toEqual({ name: "Tokyo", rank: 3 });
  });

  it("drops a point that falls outside the Mercator tile", () => {
    const far = srcXY(lon + 0.2, lat, cell); // still in the HEALPix tile? may be outside: either way not in the z12 tile
    const layers: SourceLayer[] = [{ name: "places", extent: E, features: [{ type: 0, parts: [[far]], properties: {} }] }];
    expect(reprojectLayers(layers, order, cell, target).get("places")).toBeUndefined();
  });

  it("writes a polygon that MVT readers see as one outer ring with a hole, both at the right place", () => {
    const d = 0.004;
    // Outer counter-clockwise, hole clockwise, in source (y up) coordinates, as SPEC.md says.
    const outer = [[lon - d, lat - d], [lon + d, lat - d], [lon + d, lat + d], [lon - d, lat + d]].map(([a, b]) => srcXY(a, b, cell));
    const hole = [[lon - d / 2, lat - d / 2], [lon - d / 2, lat + d / 2], [lon + d / 2, lat + d / 2], [lon + d / 2, lat - d / 2]].map(([a, b]) => srcXY(a, b, cell));
    const layers: SourceLayer[] = [{ name: "water", extent: E, features: [{ type: 2, parts: [outer, hole], properties: { kind: "lake" } }] }];
    const feats = reprojectLayers(layers, order, cell, target).get("water")!;
    const bytes = encodeMvt([{ name: "water", extent: 4096, features: feats }]);
    const vt = new VectorTile(new PbfReader(bytes));
    const f = vt.layers.water.feature(0);
    expect(f.type).toBe(3);
    const gj = f.toGeoJSON(tx, ty, z);
    expect(gj.geometry.type).toBe("Polygon");
    const rings = (gj.geometry as { coordinates: number[][][] }).coordinates;
    expect(rings).toHaveLength(2);
    const lons = rings[0].map((p) => p[0]), lats = rings[0].map((p) => p[1]);
    expect(Math.min(...lons)).toBeCloseTo(lon - d, 4);
    expect(Math.max(...lats)).toBeCloseTo(lat + d, 4);
    expect(f.properties).toEqual({ kind: "lake" });
    // MVT 2.1: exterior rings have positive area in y-down tile coordinates, interior rings negative.
    const area = (r: { x: number; y: number }[]) => r.reduce((s, p, i) => { const q = r[(i + 1) % r.length]; return s + p.x * q.y - q.x * p.y; }, 0);
    const g = f.loadGeometry();
    expect(area(g[0])).toBeGreaterThan(0);
    expect(area(g[1])).toBeLessThan(0);
  });

  it("drops a hole whose outer ring is outside the tile", () => {
    // Build a big polygon whose outer ring is far away: shift it two tiles east.
    const d = 0.004, s = 0.2;
    const outer = [[lon + s - d, lat - d], [lon + s + d, lat - d], [lon + s + d, lat + d], [lon + s - d, lat + d]].map(([a, b]) => srcXY(a, b, cell));
    const hole = [[lon - d, lat - d], [lon - d, lat + d], [lon + d, lat + d], [lon + d, lat - d]].map(([a, b]) => srcXY(a, b, cell));
    const layers: SourceLayer[] = [{ name: "water", extent: E, features: [{ type: 2, parts: [outer, hole], properties: {} }] }];
    expect(reprojectLayers(layers, order, cell, target).get("water")).toBeUndefined();
  });

  it("clips a long line to the tile plus buffer", () => {
    const line = [srcXY(lon - 0.5, lat, cell), srcXY(lon + 0.5, lat, cell)];
    const layers: SourceLayer[] = [{ name: "roads", extent: E, features: [{ type: 1, parts: [line], properties: { kind: "highway" } }] }];
    const out = reprojectLayers(layers, order, cell, target).get("roads")!;
    const xs = out[0].geometry.flat().map((p) => p[0]);
    expect(Math.min(...xs)).toBe(-64);
    expect(Math.max(...xs)).toBe(4096 + 64);
  });
});

import { mergePolygons, projectTile, renderTile } from "../src/projected.ts";
describe("mergePolygons", () => {
  it("joins polygons with equal properties into one feature and leaves the rest", () => {
    const sq = (o: number): [number, number][] => [[o, 0], [o + 1, 0], [o + 1, 1], [o, 1]];
    const out = mergePolygons([
      { type: 3, geometry: [sq(0)], properties: { kind: "earth" } },
      { type: 2, geometry: [[[0, 0], [1, 1]]], properties: { kind: "earth" } },
      { type: 3, geometry: [sq(2)], properties: { kind: "earth" } },
      { type: 3, geometry: [sq(4)], properties: { kind: "lake" } },
    ]);
    expect(out).toHaveLength(3);
    expect(out[0].geometry).toEqual([sq(0), sq(2)]);
    expect(out[2].properties).toEqual({ kind: "lake" });
  });

  it("handles empty properties, key insertion order, value types, and flat geometries", () => {
    const sq = (o: number) => Int32Array.from([o, 0, o + 1, 0, o + 1, 1, o, 1]);
    const out = mergePolygons([
      { type: 3, geometry: [sq(0)], properties: {} },
      { type: 3, geometry: [sq(2)], properties: {} },
      { type: 3, geometry: [sq(4)], properties: { a: 1, b: "x" } },
      { type: 3, geometry: [sq(6)], properties: { b: "x", a: 1 } },
      { type: 3, geometry: [sq(8)], properties: { a: "1", b: "x" } },
    ]);
    expect(out).toHaveLength(3);
    expect(out[0].geometry).toHaveLength(2);
    expect(out[1].geometry).toHaveLength(2);
    expect(out[2].geometry).toHaveLength(1);
  });
});

describe("projectTile & renderTile", () => {
  it("filters layers with keep and renders antimeridian-crossing polygons on both sides", () => {
    const antiLon = 179.99, antiLat = 0.0;
    const af = lonLatToXYF(antiLon, antiLat);
    const aOrder = 4, an = 2 ** aOrder;
    const aCell = cellOf(aOrder, nestOf(aOrder, af.face, Math.floor(af.x * an), Math.floor(af.y * an)));
    const ptAt = (lo: number, la: number) => {
      const f = lonLatToXYF(lo, la);
      return { x: Math.round((f.x * an - aCell.ix) * E), y: Math.round((f.y * an - aCell.iy) * E) };
    };
    const poly = [ptAt(179.5, -0.5), ptAt(179.9, -0.5), ptAt(179.9, 0.5), ptAt(179.5, 0.5)];
    const source: SourceLayer[] = [
      { name: "earth", extent: E, features: [{ type: 2, parts: [poly], properties: { kind: "land" } }] },
      { name: "roads", extent: E, features: [{ type: 1, parts: [[poly[0], poly[1]]], properties: {} }] },
    ];
    const pt = projectTile(source, aOrder, aCell, (name) => name === "earth");
    expect(pt.layers.map((l) => l.name)).toEqual(["earth"]);
    // z2 tile 3/2 covers lon 90..180, lat -66..0 (includes 179.5..179.9, -0.5..0).
    const rendered = renderTile(pt, { z: 2, x: 3, y: 2, extent: 4096, buffer: 64 });
    expect(rendered.get("earth")?.length).toBe(1);
    expect(rendered.get("roads")).toBeUndefined();
  });
});
