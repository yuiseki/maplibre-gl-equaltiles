import { encodeTile } from "@maplibre/mlt";
import { PbfReader } from "pbf";
import { VectorTile } from "@mapbox/vector-tile";
import { describe, expect, it } from "vitest";
import { EqualTilesArchive, type EqualTilesIndex } from "../src/archive.ts";
import { Protocol } from "../src/protocol.ts";
import { cellOf, lonLatToNest, lonLatToXYF } from "../src/vendor/healpix.ts";

const index: EqualTilesIndex = { minOrder: 4, maxOrder: 12, layers: ["places"], attribution: "test", faces: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((f) => ({ face: f, file: `face${f}.pmtiles` })) };

/** A fake bundle: one place point in every source tile that holds one of the given points. */
function fakeArchive(points: { lon: number; lat: number; name: string }[], reads: string[] = []) {
  return new EqualTilesArchive("https://example.test/b", {
    index,
    readTile: async (face, order, ix, iy) => {
      reads.push(`${face}/${order}/${ix}/${iy}`);
      const n = 2 ** order;
      const feats = points.filter((p) => { const c = cellOf(order, lonLatToNest(p.lon, p.lat, order)); return c.face === face && c.ix === ix && c.iy === iy; })
        .map((p) => { const f = lonLatToXYF(p.lon, p.lat); return { geometry: { type: "Point" as const, coordinates: [Math.round((f.x * n - ix) * 4096), Math.round((f.y * n - iy) * 4096)] as [number, number] }, properties: { name: p.name } }; });
      if (!feats.length) return undefined;
      return encodeTile([{ name: "places", extent: 4096, features: feats }]);
    },
  });
}

const decode = (data: ArrayBuffer) => new VectorTile(new PbfReader(new Uint8Array(data)));

describe("Protocol", () => {
  it("returns TileJSON for a bundle URL", async () => {
    const proto = new Protocol();
    proto.add(fakeArchive([]));
    const { data } = await proto.tile({ url: "equaltiles://https://example.test/b" });
    expect(data).toMatchObject({ tiles: ["equaltiles://https://example.test/b/{z}/{x}/{y}"], minzoom: 6, maxzoom: 15, attribution: "test", vector_layers: [{ id: "places" }] });
  });

  it("puts a place from EqualTiles into the right Mercator tile", async () => {
    const proto = new Protocol();
    proto.add(fakeArchive([{ lon: 139.767, lat: 35.681, name: "Tokyo Station" }]));
    // z12 tile of Tokyo Station: 3638/1612
    const { data } = await proto.tile({ url: "equaltiles://https://example.test/b/12/3638/1612" });
    const vt = decode(data as ArrayBuffer);
    expect(vt.layers.places.length).toBe(1);
    const gj = vt.layers.places.feature(0).toGeoJSON(3638, 1612, 12);
    const [lon, lat] = (gj.geometry as { coordinates: number[] }).coordinates;
    expect(lon).toBeCloseTo(139.767, 3);
    expect(lat).toBeCloseTo(35.681, 3);
    expect(gj.properties).toEqual({ name: "Tokyo Station" });
    // The neighbour tile does not get the point.
    const n = await proto.tile({ url: "equaltiles://https://example.test/b/12/3639/1612" });
    expect(decode(n.data as ArrayBuffer).layers.places).toBeUndefined();
  });

  it("reads each source tile once for neighbouring Mercator tiles", async () => {
    const reads: string[] = [];
    const proto = new Protocol();
    proto.add(fakeArchive([], reads));
    await proto.tile({ url: "equaltiles://https://example.test/b/12/3638/1612" });
    const first = reads.length;
    await proto.tile({ url: "equaltiles://https://example.test/b/12/3638/1612" });
    expect(reads.length).toBe(first);
    expect(new Set(reads).size).toBe(reads.length);
  });

  it("returns an empty tile when too many source tiles would be needed", async () => {
    const reads: string[] = [];
    const proto = new Protocol();
    proto.add(fakeArchive([], reads));
    const { data } = await proto.tile({ url: "equaltiles://https://example.test/b/0/0/0" });
    expect((data as ArrayBuffer).byteLength).toBe(0);
    expect(reads).toEqual([]);
  });
});
