import { encodeTile } from "@maplibre/mlt";
import { PbfReader } from "pbf";
import { VectorTile } from "@mapbox/vector-tile";
import { describe, expect, it } from "vitest";
import { EqualTilesArchive } from "../src/archive.ts";
import { Protocol } from "../src/protocol.ts";

const square = (x: number, y: number, s: number) => [[[x, y], [x + s, y], [x + s, y + s], [x, y + s], [x, y]]] as [number, number][][];

/** A building bundle at order 12 only: every tile holds one large building (400 m) and one small one (6 m). */
function buildings(reads: string[], options: Record<string, unknown>) {
  return new EqualTilesArchive("https://example.test/bld", {
    index: { minOrder: 12, maxOrder: 12, extent: 4096, layers: ["buildings"], faces: Array.from({ length: 12 }, (_, f) => ({ face: f, file: `face${f}.pmtiles` })) },
    ...options,
    readTile: async (f, o, x, y) => {
      reads.push(`${f}/${o}/${x}/${y}`);
      return encodeTile([{ name: "buildings", extent: 4096, features: [
        { geometry: { type: "Polygon", coordinates: square(1000, 1000, 1000) }, properties: { size: "large" } },
        { geometry: { type: "Polygon", coordinates: square(3000, 3000, 16) }, properties: { size: "small" } },
      ] }]);
    },
  });
}

describe("minZoom: drawing a bundle below its own range", () => {
  it("draws z12 from order-12 tiles, keeping only polygons of at least floorMinArea square pixels", async () => {
    const reads: string[] = [];
    const bundles = { "https://example.test/bld": { minZoom: 12, floorMinArea: 4 } };
    const proto = new Protocol({ workers: 0, prefetch: false, bundles });
    proto.add(buildings(reads, { bundles }));
    expect((await proto.tile({ url: "equaltiles://https://example.test/bld" })).data).toMatchObject({ minzoom: 12 });
    const { data } = await proto.tile({ url: "equaltiles://https://example.test/bld/12/3638/1612" });
    const layer = new VectorTile(new PbfReader(new Uint8Array(data as ArrayBuffer))).layers.buildings;
    expect(layer.length).toBeGreaterThan(10);
    const sizes = new Set(Array.from({ length: layer.length }, (_, i) => layer.feature(i).properties.size));
    expect([...sizes]).toEqual(["large"]);
    // More order-12 tiles than maxSourceTiles (32) are read for one z12 tile.
    expect(reads.length).toBeGreaterThan(32);
  });

  it("still leaves zooms below minZoom empty, without reading", async () => {
    const reads: string[] = [];
    const proto = new Protocol({ workers: 0, prefetch: false });
    proto.add(buildings(reads, { minZoom: 12 }));
    const { data } = await proto.tile({ url: "equaltiles://https://example.test/bld/11/1819/806" });
    expect((data as ArrayBuffer).byteLength).toBe(0);
    expect(reads).toEqual([]);
  });

  it("keeps small polygons at the bundle's own zooms", async () => {
    const proto = new Protocol({ workers: 0, prefetch: false });
    proto.add(buildings([], { minZoom: 12, floorMinArea: 4 }));
    const { data } = await proto.tile({ url: "equaltiles://https://example.test/bld/14/14552/6451" });
    const layer = new VectorTile(new PbfReader(new Uint8Array(data as ArrayBuffer))).layers.buildings;
    const sizes = new Set(Array.from({ length: layer.length }, (_, i) => layer.feature(i).properties.size));
    expect(sizes.has("small")).toBe(true);
  });
});
