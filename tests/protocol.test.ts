import { encodeTile } from "@maplibre/mlt";
import { PbfReader } from "pbf";
import { VectorTile } from "@mapbox/vector-tile";
import { describe, expect, it } from "vitest";
import { EqualTilesArchive, type ArchiveOptions, type EqualTilesIndex } from "../src/archive.ts";
import { Protocol } from "../src/protocol.ts";
import { cellOf, lonLatToNest, lonLatToXYF } from "../src/vendor/healpix.ts";

const index: EqualTilesIndex = { minOrder: 4, maxOrder: 12, layers: ["places"], attribution: "test", faces: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((f) => ({ face: f, file: `face${f}.pmtiles` })) };

/** A fake bundle: one place point in every source tile that holds one of the given points. */
function fakeArchive(points: { lon: number; lat: number; name: string }[], reads: string[] = [], options: ArchiveOptions = {}) {
  return new EqualTilesArchive("https://example.test/b", {
    index,
    ...options,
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

/** A fake bundle whose "earth" layer (one polygon filling the tile) exists only up to order 9, like the OSM base bundle. */
function earthUpTo9(reads: string[] = []) {
  return (opts: { layerMaxOrder?: Record<string, number> }) => new EqualTilesArchive("https://example.test/b", {
    index, ...opts,
    readTile: async (face, order, ix, iy) => {
      reads.push(`${face}/${order}/${ix}/${iy}`);
      if (order > 9) return undefined;
      return encodeTile([{ name: "earth", extent: 4096, features: [{ geometry: { type: "Polygon", coordinates: [[[0, 0], [4096, 0], [4096, 4096], [0, 4096]]] }, properties: { kind: "earth" } }] }]);
    },
  });
}

describe("layerMaxOrder", () => {
  it("without it, a z14 tile over land has no earth (the bundle stops earth at order 9)", async () => {
    const proto = new Protocol();
    proto.add(earthUpTo9()({}));
    const { data } = await proto.tile({ url: "equaltiles://https://example.test/b/14/14552/6451" });
    expect(decode(data as ArrayBuffer).layers.earth).toBeUndefined();
  });
  it("with { earth: 9 }, the z14 tile takes earth from order 9 and covers the whole tile", async () => {
    const reads: string[] = [];
    const proto = new Protocol();
    proto.add(earthUpTo9(reads)({ layerMaxOrder: { earth: 9 } }));
    const { data } = await proto.tile({ url: "equaltiles://https://example.test/b/14/14552/6451" });
    const earth = decode(data as ArrayBuffer).layers.earth;
    expect(earth.length).toBeGreaterThan(0);
    expect(reads.some((r) => r.split("/")[1] === "9")).toBe(true);
    // The union of the pieces covers the tile: its corners and centre are inside some piece.
    const rings = Array.from({ length: earth.length }, (_, i) => earth.feature(i).loadGeometry()[0]);
    const inside = (x: number, y: number) => rings.some((r) => { let c = false; for (let i = 0, j = r.length - 1; i < r.length; j = i++) if ((r[i].y > y) !== (r[j].y > y) && x < ((r[j].x - r[i].x) * (y - r[i].y)) / (r[j].y - r[i].y) + r[i].x) c = !c; return c; });
    for (const [x, y] of [[1, 1], [4095, 1], [1, 4095], [4095, 4095], [2048, 2048]]) expect(inside(x, y)).toBe(true);
  });
});

describe("Protocol", () => {
  it("returns TileJSON for a bundle URL", async () => {
    const proto = new Protocol();
    proto.add(fakeArchive([]));
    const { data } = await proto.tile({ url: "equaltiles://https://example.test/b" });
    expect(data).toMatchObject({ tiles: ["equaltiles://https://example.test/b/{z}/{x}/{y}"], minzoom: 0, maxzoom: 15, attribution: "test", vector_layers: [{ id: "places" }] });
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

  it("builds overview zooms below the bundle's range from its coarsest tiles", async () => {
    const reads: string[] = [];
    const proto = new Protocol();
    proto.add(fakeArchive([{ lon: 139.767, lat: 35.681, name: "Tokyo Station" }], reads));
    // z2 tile 3/1 holds Tokyo; it needs hundreds of order-4 tiles.
    const { data } = await proto.tile({ url: "equaltiles://https://example.test/b/2/3/1" });
    expect(reads.length).toBeGreaterThan(100);
    expect(reads.every((r) => r.split("/")[1] === "4")).toBe(true);
    const places = decode(data as ArrayBuffer).layers.places;
    expect(places.length).toBe(1);
    const [lon, lat] = (places.feature(0).toGeoJSON(3, 1, 2).geometry as { coordinates: number[] }).coordinates;
    expect(lon).toBeCloseTo(139.767, 0);
    expect(lat).toBeCloseTo(35.681, 0);
  });

  it("keeps only overview.layers at overview zooms", async () => {
    const proto = new Protocol();
    proto.add(fakeArchive([{ lon: 139.767, lat: 35.681, name: "Tokyo Station" }], [], { overview: { layers: ["earth"] } }));
    const { data } = await proto.tile({ url: "equaltiles://https://example.test/b/2/3/1" });
    expect(decode(data as ArrayBuffer).layers.places).toBeUndefined();
  });


  it("with overview: false, zooms below the range are empty and read nothing", async () => {
    const reads: string[] = [];
    const proto = new Protocol({ overview: false });
    proto.add(fakeArchive([], reads, { overview: false }));
    const { data } = await proto.tile({ url: "equaltiles://https://example.test/b/0/0/0" });
    expect((data as ArrayBuffer).byteLength).toBe(0);
    expect(reads).toEqual([]);
    // One zoom below the range is still drawn straight from the coarsest tiles.
    expect((await proto.tile({ url: "equaltiles://https://example.test/b" })).data).toMatchObject({ minzoom: 5 });
  });

  it("turns the overview off by default for bundles that start at a fine order", async () => {
    const reads: string[] = [];
    const proto = new Protocol({ workers: 0 });
    proto.add(new EqualTilesArchive("https://example.test/bld", {
      index: { minOrder: 12, maxOrder: 12, extent: 4096, layers: ["buildings"], faces: Array.from({ length: 12 }, (_, f) => ({ face: f, file: `face${f}.pmtiles` })) },
      readTile: async (f, o, x, y) => { reads.push(`${f}/${o}/${x}/${y}`); return undefined; },
    }));
    expect((await proto.tile({ url: "equaltiles://https://example.test/bld" })).data).toMatchObject({ minzoom: 13 });
    expect((await proto.healpix({ url: "equaltiles-healpix://https://example.test/bld" })).data).toMatchObject({ minzoom: 15 });
    await proto.tile({ url: "equaltiles://https://example.test/bld/10/909/403" });
    expect(reads).toEqual([]);
    await proto.tile({ url: "equaltiles://https://example.test/bld/13/7276/3225" });
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.length).toBeLessThanOrEqual(32);
  });

});
