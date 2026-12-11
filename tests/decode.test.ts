import { encodeTile } from "@maplibre/mlt";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EqualTilesArchive, decodeVectorTile, isMlt } from "../src/archive.ts";
import { encodeMvt } from "../src/mvt.ts";

// One polygon (outer counter-clockwise with y up, as EqualTiles stores it) and one point, in both formats.
const ring: [number, number][] = [[100, 100], [300, 100], [300, 300], [100, 300]];
const mlt = encodeTile([{ name: "buildings", extent: 4096, features: [{ id: 5, geometry: { type: "Polygon", coordinates: [ring] }, properties: { height: 12.5 } }, { geometry: { type: "Point", coordinates: [7, 9] }, properties: { name: "x" } }] }]);
const mvt = encodeMvt([{ name: "buildings", extent: 4096, features: [{ id: 5, type: 3, geometry: [ring], properties: { height: 12.5 } }, { type: 1, geometry: [[[7, 9]]], properties: { name: "x" } }] }]);

describe("decodeVectorTile", () => {
  it("tells MLT from MVT", () => {
    expect(isMlt(mlt)).toBe(true);
    expect(isMlt(mvt)).toBe(false);
  });
  it("gives the same layers, geometry and properties for both formats", () => {
    const strip = (ls: ReturnType<typeof decodeVectorTile>) => ls.map((l) => ({ name: l.name, extent: l.extent, features: l.features.map((f) => ({
      kind: f.type % 3, // MLT 2/5 and MVT-derived 5 are both polygons, 0/3 points
      id: f.id === undefined ? undefined : Number(f.id),
      parts: f.parts.map((p) => { const pts = p.map((v) => [v.x, v.y]); const a = pts[0], b = pts[pts.length - 1]; return pts.length > 1 && a[0] === b[0] && a[1] === b[1] ? pts.slice(0, -1) : pts; }),
      properties: f.properties,
    })) }));
    expect(strip(decodeVectorTile(mvt))).toEqual(strip(decodeVectorTile(mlt)));
  });
});

describe("index.json", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("is read also when stored gzip-compressed without Content-Encoding", async () => {
    const idx = { minOrder: 12, maxOrder: 12, layers: ["buildings"], faces: [{ face: 1, file: "face1.pmtiles" }] };
    vi.stubGlobal("fetch", async () => new Response(gzipSync(JSON.stringify(idx)), { headers: { "content-type": "application/json" } }));
    expect(await new EqualTilesArchive("https://example.test/b").index()).toEqual(idx);
  });
  it("is read when plain", async () => {
    const idx = { minOrder: 4, maxOrder: 12, faces: [] };
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(idx)));
    expect(await new EqualTilesArchive("https://example.test/b").index()).toEqual(idx);
  });
});
