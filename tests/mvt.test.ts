import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { describe, expect, it } from "vitest";
import { encodeMvt, MVT_LINESTRING, MVT_POINT, MVT_POLYGON, type EncodableLayer, type FlatMvtFeature, type MvtFeature } from "../src/mvt.js";

const toFlat = (f: MvtFeature): FlatMvtFeature => ({
  ...f,
  geometry: f.geometry.map((part) => {
    const a = new Int32Array(part.length * 2);
    for (let i = 0; i < part.length; i++) { a[2 * i] = part[i][0]; a[2 * i + 1] = part[i][1]; }
    return a;
  }),
});

describe("encodeMvt", () => {
  it("produces byte-for-byte identical MVT for tuple and flat Int32Array geometries", () => {
    const features: MvtFeature[] = [
      { id: 0, type: MVT_POINT, geometry: [[[10, 20]], [[-5, 4100]]], properties: { name: "pt", ok: true, off: false, z: 0 } },
      { id: 42, type: MVT_LINESTRING, geometry: [[[-64, 0], [100, 200], [4160, 4096]], [[50, 50], [60, 70]]], properties: { neg: -123, big: 2 ** 40, dbl: 3.14159 } },
      {
        type: MVT_POLYGON,
        geometry: [
          [[0, 0], [1000, 0], [1000, 1000], [0, 1000]],
          [[200, 200], [200, 400], [400, 400], [400, 200]],
          [[2000, 2000], [2500, 2000], [2500, 2500], [2000, 2500]],
        ],
        properties: { kind: "lake", name: "pt", count: 1, flag: true },
      },
    ];
    const tupleBytes = encodeMvt([{ name: "mix", extent: 4096, features }]);
    const flatBytes = encodeMvt([{ name: "mix", extent: 4096, features: features.map(toFlat) }]);
    expect(flatBytes).toEqual(tupleBytes);

    const vt = new VectorTile(new PbfReader(flatBytes));
    const layer = vt.layers.mix;
    expect(layer.extent).toBe(4096);
    expect(layer.length).toBe(3);

    const f0 = layer.feature(0);
    expect(f0.id).toBe(0);
    expect(f0.type).toBe(1);
    expect(f0.properties).toEqual({ name: "pt", ok: true, off: false, z: 0 });
    expect(f0.loadGeometry()).toEqual([[{ x: 10, y: 20 }], [{ x: -5, y: 4100 }]]);

    const f1 = layer.feature(1);
    expect(f1.id).toBe(42);
    expect(f1.type).toBe(2);
    expect(f1.properties).toEqual({ neg: -123, big: 2 ** 40, dbl: 3.14159 });
    expect(f1.loadGeometry()).toEqual([
      [{ x: -64, y: 0 }, { x: 100, y: 200 }, { x: 4160, y: 4096 }],
      [{ x: 50, y: 50 }, { x: 60, y: 70 }],
    ]);

    const f2 = layer.feature(2);
    expect(f2.id).toBeUndefined();
    expect(f2.type).toBe(3);
    expect(f2.properties).toEqual({ kind: "lake", name: "pt", count: 1, flag: true });
    const rings = f2.loadGeometry();
    expect(rings).toHaveLength(3);
    expect(rings[0][0]).toEqual(rings[0][rings[0].length - 1]); // closed by ClosePath
  });

  it("distinguishes values of different types with the same string representation", () => {
    const layer: EncodableLayer = {
      name: "types",
      extent: 4096,
      features: [
        { type: MVT_POINT, geometry: [[[1, 1]]], properties: { v: "1", b: "true" } },
        { type: MVT_POINT, geometry: [[[2, 2]]], properties: { v: 1, b: true } },
        { type: MVT_POINT, geometry: [[[3, 3]]], properties: { v: "0", b: false } },
        { type: MVT_POINT, geometry: [[[4, 4]]], properties: { v: 0, b: "false" } },
      ],
    };
    const vt = new VectorTile(new PbfReader(encodeMvt([layer])));
    expect(vt.layers.types.feature(0).properties).toEqual({ v: "1", b: "true" });
    expect(vt.layers.types.feature(1).properties).toEqual({ v: 1, b: true });
    expect(vt.layers.types.feature(2).properties).toEqual({ v: "0", b: false });
    expect(vt.layers.types.feature(3).properties).toEqual({ v: 0, b: "false" });
  });

  it("skips empty layers and handles many features without buffer corruption", () => {
    const many: FlatMvtFeature[] = Array.from({ length: 600 }, (_, i) => ({
      id: i + 1,
      type: MVT_LINESTRING,
      geometry: [Int32Array.from([i, i * 2, i + 10, i * 2 + 5, i + 20, i * 2 + 10])],
      properties: { idx: i, group: i % 7 === 0 ? "a" : "b", even: i % 2 === 0 },
    }));
    const bytes = encodeMvt([
      { name: "empty", extent: 4096, features: [] },
      { name: "roads", extent: 4096, features: many },
    ]);
    const vt = new VectorTile(new PbfReader(bytes));
    expect(vt.layers.empty).toBeUndefined();
    expect(vt.layers.roads.length).toBe(600);
    for (const i of [0, 1, 299, 599]) {
      const f = vt.layers.roads.feature(i);
      expect(f.id).toBe(i + 1);
      expect(f.properties).toEqual({ idx: i, group: i % 7 === 0 ? "a" : "b", even: i % 2 === 0 });
      expect(f.loadGeometry()[0]).toEqual([{ x: i, y: i * 2 }, { x: i + 10, y: i * 2 + 5 }, { x: i + 20, y: i * 2 + 10 }]);
    }
  });
});
