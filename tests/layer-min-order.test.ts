import { encodeTile } from "@maplibre/mlt";
import { PbfReader } from "pbf";
import { VectorTile } from "@mapbox/vector-tile";
import { describe, expect, it } from "vitest";
import { EqualTilesArchive, type EqualTilesIndex } from "../src/archive.ts";

const index: EqualTilesIndex = { minOrder: 4, maxOrder: 12, layers: ["landuse", "places"], faces: Array.from({ length: 12 }, (_, f) => ({ face: f, file: `face${f}.pmtiles` })) };

/** landuse only at orders 6-10, like the plus bundle: each tile has one park filling it and one 10-unit speck. */
function plusLike(reads: string[] = []) {
  return (opts: object) => new EqualTilesArchive("https://example.test/plus", {
    index, ...opts,
    readTile: async (face, order, ix, iy) => {
      reads.push(`${face}/${order}/${ix}/${iy}`);
      if (order < 6 || order > 10) return undefined;
      return encodeTile([{ name: "landuse", extent: 4096, features: [
        { geometry: { type: "Polygon", coordinates: [[[0, 0], [4096, 0], [4096, 4096], [0, 4096]]] }, properties: { kind: "park" } },
        { geometry: { type: "Polygon", coordinates: [[[2000, 2000], [2010, 2000], [2010, 2010], [2000, 2010]]] }, properties: { kind: "grass" } },
      ] }]);
    },
  });
}

const ringArea = (r: { x: number; y: number }[]) => Math.abs(r.reduce((s, p, i) => { const q = r[(i + 1) % r.length]; return s + p.x * q.y - q.x * p.y; }, 0) / 2);
const landuse = (bytes: Uint8Array) => new VectorTile(new PbfReader(bytes)).layers.landuse;

// Mercator z7 tile over Tokyo: the chosen order is below 6.
const [z, x, y] = [7, 113, 50];

describe("layerMinOrder", () => {
  it("without it, a zoom whose order is below the layer's first order has no landuse", async () => {
    expect(landuse(await plusLike()({}).mercatorTile(z, x, y))).toBeUndefined();
  });
  it("reads the layer from its first order and keeps only the large polygons", async () => {
    const reads: string[] = [];
    const l = landuse(await plusLike(reads)({ layerMinOrder: { landuse: 6 } }).mercatorTile(z, x, y));
    expect(reads.some((r) => r.split("/")[1] === "6")).toBe(true);
    expect(l.length).toBeGreaterThan(0);
    const kinds = new Set<unknown>();
    let total = 0;
    for (let i = 0; i < l.length; i++) {
      kinds.add(l.feature(i).properties.kind);
      for (const r of l.feature(i).loadGeometry()) { expect(ringArea(r)).toBeGreaterThanOrEqual(36 * 64); total += ringArea(r); }
    }
    expect([...kinds]).toEqual(["park"]);
    expect(total).toBeGreaterThan(0.9 * 4096 * 4096); // the parks cover the tile
  });
  it("gives up past floorMaxTiles", async () => {
    const reads: string[] = [];
    const l = landuse(await plusLike(reads)({ layerMinOrder: { landuse: 6 }, floorMaxTiles: 2 }).mercatorTile(z, x, y));
    expect(l).toBeUndefined();
    expect(reads.some((r) => r.split("/")[1] === "6")).toBe(false);
  });
});
