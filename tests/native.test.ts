import { encodeTile } from "@maplibre/mlt";
import { PbfReader } from "pbf";
import { VectorTile } from "@mapbox/vector-tile";
import { describe, expect, it } from "vitest";
import { EqualTilesArchive, type EqualTilesIndex } from "../src/archive.ts";
import { gridToTile, lonLatToPlane } from "../src/healpix-crs.ts";
import { flipLayers } from "../src/native.ts";
import { Protocol } from "../src/protocol.ts";
import { cellOf, lonLatToNest, lonLatToXYF } from "../src/vendor/healpix.ts";

const index: EqualTilesIndex = { minOrder: 4, maxOrder: 12, layers: ["places"], faces: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((f) => ({ face: f, file: `face${f}.pmtiles` })) };

describe("flipLayers", () => {
  it("turns y over and gives outer rings positive area in y-down coordinates", () => {
    const [layer] = flipLayers([{ name: "w", extent: 4096, features: [
      { type: 0, parts: [[{ x: 10, y: 100 }]], properties: {} },
      { type: 2, parts: [[{ x: 0, y: 0 }, { x: 100, y: 0 }, { x: 100, y: 100 }, { x: 0, y: 100 }, { x: 0, y: 0 }]], properties: { kind: "lake" } },
    ] }]);
    expect(layer.features[0].geometry).toEqual([[[10, 3996]]]);
    const ring = layer.features[1].geometry[0];
    expect(ring).toHaveLength(4);
    const area = ring.reduce((s, p, i) => { const q = ring[(i + 1) % ring.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0);
    expect(area).toBeGreaterThan(0);
  });
});

describe("Protocol.healpix", () => {
  const lon = 139.767, lat = 35.681, order = 10;
  const archive = () => new EqualTilesArchive("https://example.test/b", {
    index,
    readTile: async (face, o, ix, iy) => {
      const c = cellOf(o, lonLatToNest(lon, lat, o));
      if (c.face !== face || c.ix !== ix || c.iy !== iy) return undefined;
      const f = lonLatToXYF(lon, lat), n = 2 ** o;
      return encodeTile([{ name: "places", extent: 4096, features: [{ geometry: { type: "Point", coordinates: [Math.round((f.x * n - ix) * 4096), Math.round((f.y * n - iy) * 4096)] }, properties: { name: "Tokyo Station" } }] }]);
    },
  });

  it("serves the EqualTiles tile at the grid tile that holds the point, where MapLibre would draw it", async () => {
    const p = new Protocol({ workers: 0 });
    p.add(archive());
    const [u, v] = lonLatToPlane(lon, lat);
    const n = 2 ** order, z = order + 3, x = Math.floor(u * n), y = Math.floor((1 - v) * n);
    const { data } = await p.healpix({ url: `equaltiles-healpix://https://example.test/b/${z}/${x}/${y}` });
    const f = new VectorTile(new PbfReader(new Uint8Array(data as ArrayBuffer))).layers.places.feature(0);
    const [pt] = f.loadGeometry()[0];
    // Expected position inside the grid tile, y down from the tile's top edge.
    expect(pt.x).toBeCloseTo((u * n - x) * 4096, -0.5);
    expect(pt.y).toBeCloseTo(((1 - v) * n - y) * 4096, -0.5);
  });

  it("TileJSON zooms are the orders plus 3 (from grid z0 with the default overview)", async () => {
    const p = new Protocol({ workers: 0 });
    p.add(archive());
    expect((await p.healpix({ url: "equaltiles-healpix://https://example.test/b" })).data).toMatchObject({ minzoom: 0, maxzoom: 15, tiles: ["equaltiles-healpix://https://example.test/b/{z}/{x}/{y}"] });
  });
});

describe("Protocol.healpix overview", () => {
  const lon = 139.767, lat = 35.681;
  const reads: string[] = [];
  const archive = (opts = {}) => new EqualTilesArchive("https://example.test/b", {
    index, ...opts,
    readTile: async (face, o, ix, iy) => {
      reads.push(`${face}/${o}/${ix}/${iy}`);
      const c = cellOf(o, lonLatToNest(lon, lat, o));
      const square = { geometry: { type: "Polygon" as const, coordinates: [[[0, 0], [4096, 0], [4096, 4096], [0, 4096]]] as [number, number][][] }, properties: { kind: "earth" } };
      const layers = [{ name: "earth", extent: 4096, features: [square] }];
      if (c.face === face && c.ix === ix && c.iy === iy) {
        const f = lonLatToXYF(lon, lat), n = 2 ** o;
        layers.push({ name: "places", extent: 4096, features: [{ geometry: { type: "Point", coordinates: [Math.round((f.x * n - ix) * 4096), Math.round((f.y * n - iy) * 4096)] }, properties: { name: "Tokyo Station" } }] as never });
      }
      return encodeTile(layers as never);
    },
  });

  it("shrinks the order-4 tiles into an order-2 grid tile, with points in place and land merged", async () => {
    reads.length = 0;
    const p = new Protocol({ workers: 0 });
    p.add(archive());
    const order = 2, n = 2 ** order, z = order + 3;
    const [u, v] = lonLatToPlane(lon, lat);
    const x = Math.floor(u * n), y = Math.floor((1 - v) * n);
    const { data } = await p.healpix({ url: `equaltiles-healpix://https://example.test/b/${z}/${x}/${y}` });
    expect(reads).toHaveLength(16);
    const vt = new VectorTile(new PbfReader(new Uint8Array(data as ArrayBuffer)));
    const [pt] = vt.layers.places.feature(0).loadGeometry()[0];
    expect(Math.abs(pt.x - (u * n - x) * 4096)).toBeLessThan(2);
    expect(Math.abs(pt.y - ((1 - v) * n - y) * 4096)).toBeLessThan(2);
    // 16 land squares become one feature with 16 rings, each an outer ring.
    expect(vt.layers.earth.length).toBe(1);
    const rings = vt.layers.earth.feature(0).loadGeometry();
    expect(rings).toHaveLength(16);
    for (const r of rings) expect(r.reduce((s, p0, i) => { const q = r[(i + 1) % r.length]; return s + p0.x * q.y - q.x * p0.y; }, 0)).toBeGreaterThan(0);
  });

  it("draws the whole strip at grid z0 (one tile, 12 faces)", async () => {
    reads.length = 0;
    const p = new Protocol({ workers: 0 });
    p.add(archive());
    const { data } = await p.healpix({ url: "equaltiles-healpix://https://example.test/b/0/0/0" });
    expect(reads).toHaveLength(12 * 256);
    const vt = new VectorTile(new PbfReader(new Uint8Array(data as ArrayBuffer)));
    const [u, v] = lonLatToPlane(lon, lat);
    const [pt] = vt.layers.places.feature(0).loadGeometry()[0];
    expect(Math.abs(pt.x - (u / 8) * 4096)).toBeLessThan(2);
    expect(Math.abs(pt.y - ((1 - v) / 8) * 4096)).toBeLessThan(2);
  });

  it("is empty with overview: false", async () => {
    const p = new Protocol({ workers: 0, overview: false });
    p.add(archive({ overview: false }));
    const { data } = await p.healpix({ url: "equaltiles-healpix://https://example.test/b/5/1/3" });
    expect((data as ArrayBuffer).byteLength).toBe(0);
    expect((await p.healpix({ url: "equaltiles-healpix://https://example.test/b" })).data).toMatchObject({ minzoom: 7 });
  });
});

describe("healpix layer", () => {
  it("covers the whole tile on a face, and only the 12 face squares at grid z0", async () => {
    const p = new Protocol({ workers: 0 });
    p.add(new EqualTilesArchive("https://example.test/b", { index, readTile: async () => undefined }));
    const full = await p.healpix({ url: "equaltiles-healpix://https://example.test/b/7/16/16" });
    const area = (r: { x: number; y: number }[]) => r.reduce((s, p0, i) => { const q = r[(i + 1) % r.length]; return s + p0.x * q.y - q.x * p0.y; }, 0) / 2;
    const f1 = new VectorTile(new PbfReader(new Uint8Array(full.data as ArrayBuffer))).layers.healpix;
    expect(f1.length).toBe(1);
    expect(area(f1.feature(0).loadGeometry()[0])).toBe(4096 * 4096);
    const z0 = await p.healpix({ url: "equaltiles-healpix://https://example.test/b/0/0/0" });
    const l0 = new VectorTile(new PbfReader(new Uint8Array(z0.data as ArrayBuffer))).layers.healpix;
    expect(l0.length).toBe(12);
    let total = 0;
    for (let i = 0; i < l0.length; i++) for (const r of l0.feature(i).loadGeometry()) total += area(r);
    expect(total).toBeCloseTo((12 / 64) * 4096 * 4096, -3);
  });
});

describe("wholeFeatures", () => {
  // A building stored in the tile to the west (ix - 1) whose footprint runs 104 units into this tile.
  const bindex: EqualTilesIndex = { minOrder: 12, maxOrder: 12, layers: ["buildings"], faces: index.faces };
  const pick = () => { for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) if (gridToTile(3, x, y)) return [x * 4096 + 2000, y * 4096 + 2000]; throw new Error(); };
  const [gx, gy] = pick();
  const t = gridToTile(15, gx, gy)!;
  const make = (wholeFeatures: boolean) => new EqualTilesArchive("https://example.test/bld", {
    index: bindex, wholeFeatures,
    readTile: async (face, o, ix, iy) => face === t.face && o === 12 && ix === t.ix - 1 && iy === t.iy
      ? encodeTile([{ name: "buildings", extent: 4096, features: [{ geometry: { type: "Polygon", coordinates: [[[4000, 1000], [4200, 1000], [4200, 1200], [4000, 1200]]] }, properties: { height: 20 } }] }])
      : undefined,
  });
  const buildings = async (wholeFeatures: boolean) => {
    const p = new Protocol({ workers: 0 });
    p.add(make(wholeFeatures));
    const { data } = await p.healpix({ url: `equaltiles-healpix://https://example.test/bld/15/${gx}/${gy}` });
    return new VectorTile(new PbfReader(new Uint8Array(data as ArrayBuffer))).layers.buildings;
  };
  it("draws the part of a neighbour's building that reaches into the tile, clipped to the buffer", async () => {
    const l = await buildings(true);
    expect(l.length).toBe(1);
    const ring = l.feature(0).loadGeometry()[0];
    expect(Math.min(...ring.map((p) => p.x))).toBe(-64);
    expect(Math.max(...ring.map((p) => p.x))).toBe(104);
    expect(Math.min(...ring.map((p) => p.y))).toBe(4096 - 1200);
    expect(l.feature(0).properties.height).toBe(20);
  });
  it("leaves it out without the option", async () => {
    expect(await buildings(false)).toBeUndefined();
  });

  it("handles holes, lines, and points from neighbour tiles correctly", async () => {
    const p = new Protocol({ workers: 0 });
    p.add(new EqualTilesArchive("https://example.test/bld-mix", {
      index: { ...bindex, layers: ["buildings", "roads", "places"] },
      wholeFeatures: true,
      readTile: async (face, o, ix, iy) => {
        if (face !== t.face || o !== 12) return undefined;
        if (ix === t.ix - 1 && iy === t.iy) {
          // Neighbour tile: polygon with hole reaching in, line reaching in, and a point (points from neighbours must be excluded).
          return encodeTile([
            {
              name: "buildings", extent: 4096,
              features: [{
                geometry: {
                  type: "Polygon",
                  coordinates: [
                    [[4000, 1000], [4300, 1000], [4300, 1400], [4000, 1400]],
                    [[4120, 1100], [4120, 1300], [4220, 1300], [4220, 1100]],
                  ],
                },
                properties: { kind: "courtyard" },
              }],
            },
            { name: "roads", extent: 4096, features: [{ geometry: { type: "LineString", coordinates: [[3900, 2000], [4200, 2000]] }, properties: {} }] },
            { name: "places", extent: 4096, features: [{ geometry: { type: "Point", coordinates: [4050, 2000] }, properties: { from: "west" } }] },
          ]);
        }
        if (ix === t.ix && iy === t.iy) {
          return encodeTile([{ name: "places", extent: 4096, features: [{ geometry: { type: "Point", coordinates: [500, 500] }, properties: { from: "self" } }] }]);
        }
        return undefined;
      },
    }));
    const { data } = await p.healpix({ url: `equaltiles-healpix://https://example.test/bld-mix/15/${gx}/${gy}` });
    const vt = new VectorTile(new PbfReader(new Uint8Array(data as ArrayBuffer)));
    expect(vt.layers.buildings.length).toBe(1);
    expect(vt.layers.buildings.feature(0).loadGeometry()).toHaveLength(2); // outer + hole
    expect(vt.layers.roads.length).toBe(1);
    expect(vt.layers.places.length).toBe(1);
    expect(vt.layers.places.feature(0).properties.from).toBe("self");
  });
});

describe("Protocol.healpix below a bundle's orders (minZoom, building bundles)", () => {
  // A building bundle: order 12 only. Each of its tiles holds one square building in its middle,
  // a quarter of the tile wide, plus a small one (1/64 wide) near its lower-left corner.
  const bIndex: EqualTilesIndex = { minOrder: 12, maxOrder: 12, layers: ["buildings"], faces: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((f) => ({ face: f, file: `face${f}.pmtiles` })) };
  const square = (x0: number, y0: number, w: number) => ({ type: "Polygon" as const, coordinates: [[[x0, y0], [x0 + w, y0], [x0 + w, y0 + w], [x0, y0 + w], [x0, y0]] as [number, number][]] });
  const reads: string[] = [];
  const archive = (options: Record<string, unknown>) => new EqualTilesArchive("https://example.test/bld", {
    index: bIndex, wholeFeatures: true, ...options,
    readTile: async (face, o, ix, iy) => {
      reads.push(`${face}/${o}/${ix}/${iy}`);
      return encodeTile([{ name: "buildings", extent: 4096, features: [
        { geometry: square(1536, 1536, 1024), properties: { big: true } },
        { geometry: square(100, 100, 64), properties: { big: false } },
      ] }]);
    },
  });
  // Grid zoom 15 = order 12. Tokyo's grid tile at z14 covers 2 x 2 of them.
  const [u, v] = lonLatToPlane(139.767, 35.681);
  const z = 14, n = 2 ** (z - 3), x = Math.floor(u * n), y = Math.floor((1 - v) * n);
  const features = async (p: Protocol) => {
    const { data } = await p.healpix({ url: `equaltiles-healpix://https://example.test/bld/${z}/${x}/${y}` });
    const l = new VectorTile(new PbfReader(new Uint8Array(data as ArrayBuffer))).layers.buildings;
    return l ? Array.from({ length: l.length }, (_, i) => l.feature(i)) : [];
  };

  it("draws nothing there without minZoom", async () => {
    const p = new Protocol({ workers: 0 });
    p.add(archive({}));
    expect(await features(p)).toHaveLength(0);
    expect((await p.healpix({ url: "equaltiles-healpix://https://example.test/bld" })).data).toMatchObject({ minzoom: 15 });
  });

  it("from minZoom, merges the order-12 tiles under the grid tile, each building whole and in its place", async () => {
    const p = new Protocol({ workers: 0, bundles: { "https://example.test/bld": { minZoom: 13 } } });
    p.add(archive({ minZoom: 13, floorMinArea: 0 }));
    expect((await p.healpix({ url: "equaltiles-healpix://https://example.test/bld" })).data).toMatchObject({ minzoom: 13 });
    const fs = await features(p);
    // 2 x 2 tiles, two buildings each; neighbours' small ones near the edges reach into the buffer only.
    const centred = fs.filter((f) => { const ring = f.loadGeometry()[0], cx = ring.reduce((t, q) => t + q.x, 0) / ring.length, cy = ring.reduce((t, q) => t + q.y, 0) / ring.length; return cx >= 0 && cx < 4096 && cy >= 0 && cy < 4096; });
    expect(fs.filter((f) => f.properties.big)).toHaveLength(4);
    expect(centred).toHaveLength(8);
    // The big buildings are 512 units wide (a quarter of a half), centred in the four quarters.
    const centres = fs.filter((f) => f.properties.big).map((f) => {
      const ring = f.loadGeometry()[0], xs = ring.map((q) => q.x), ys = ring.map((q) => q.y);
      expect(Math.max(...xs) - Math.min(...xs)).toBe(512);
      return `${(Math.max(...xs) + Math.min(...xs)) / 2},${(Math.max(...ys) + Math.min(...ys)) / 2}`;
    }).sort();
    expect(centres).toEqual(["1024,1024", "1024,3072", "3072,1024", "3072,3072"]);
  });

  it("keeps only the large ones with floorMinArea", async () => {
    const p = new Protocol({ workers: 0 });
    p.add(archive({ minZoom: 13, floorMinArea: 36 }));
    const fs = await features(p);
    expect(fs.every((f) => f.properties.big)).toBe(true);
    expect(fs).toHaveLength(4);
  });
});
