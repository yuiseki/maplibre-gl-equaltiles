import { describe, expect, it } from "vitest";
import type { Pt } from "../src/clip.ts";
import { EqualTilesArchive, decodeMvt, type ArchiveOptions } from "../src/archive.ts";
import { encodeMvt, type MvtFeature } from "../src/mvt.ts";
import { Protocol } from "../src/protocol.ts";
import { stitchLineFeatures, stitchPolygonFeatures } from "../src/stitch.ts";
import { faceToMercator } from "../src/projected.ts";
import { cellOf, lonLatToNest } from "../src/vendor/healpix.ts";

const line = (points: Pt[], id = 0): MvtFeature => ({ id, type: 2, geometry: [points], properties: { kind: "road" } });
const rect = (x1: number, y1: number, x2: number, y2: number): Pt[] => [[x1, y1], [x2, y1], [x2, y2], [x1, y2]];
const polygon = (...rings: Pt[][]): MvtFeature => ({ id: 0, type: 3, geometry: rings, properties: { kind: "building" } });
const left = polygon(rect(0, 0, 4, 4));
const right = polygon(rect(4, 0, 8, 4));

describe("stitchLineFeatures", () => {
  it("joins a chain, orienting reversed parts and comparing tags independent of key order", () => {
    const a = { ...line([[0, 0], [2, 0]]), properties: { kind: "road", wide: true } };
    const b = { ...line([[4, 1], [2, 0]]), properties: { wide: true, kind: "road" } };
    const c = { ...line([[4, 1], [6, 1]]), properties: a.properties };
    expect(stitchLineFeatures([a, b, c])).toEqual([{ ...a, geometry: [[[0, 0], [2, 0], [4, 1], [6, 1]]] }]);
  });

  it("requires a matching coordinate, ID and all typed tags", () => {
    const a = line([[0, 0], [2, 0]]);
    for (const b of [
      line([[2, 1], [3, 0]]),
      line([[2, 0], [3, 0]], 1),
      { ...line([[2, 0], [3, 0]]), id: undefined },
      { ...line([[2, 0], [3, 0]]), unsafeId: true as const },
      { ...line([[2, 0], [3, 0]]), properties: { kind: "road", tunnel: false } },
    ]) {
      const features = [a, b];
      expect(stitchLineFeatures(features)).toBe(features);
    }
  });

  it("leaves degree-three vertices, closed lines and cycles unchanged", () => {
    const a = line([[0, 0], [2, 0]]), b = line([[2, 0], [4, 0]]);
    for (const features of [
      [a, b, line([[2, 0], [2, 2]])],
      [a, b, line([[2, 0], [2, 2]], 1)],
      [a, b, line([[2, 0], [2, 2], [3, 2], [2, 0]])],
      [a, b, line([[4, 0], [0, 0]])],
    ]) expect(stitchLineFeatures(features)).toBe(features);
  });

  it("keeps the remaining parts of a multipart feature together", () => {
    const a = line([[0, 0], [2, 0]]), b = line([[2, 0], [4, 0]]);
    const remainder: Pt[][] = [[[0, 1], [2, 1]], [[0, 2], [2, 2]]];
    expect(stitchLineFeatures([{ ...a, geometry: [...a.geometry, ...remainder] }, b])).toEqual([
      { ...a, geometry: [[[0, 0], [2, 0], [4, 0]]] },
      { ...a, geometry: remainder },
    ]);
  });
});

describe("stitchPolygonFeatures", () => {
  it("cancels a reversed seam and preserves the shell and area exactly", () => {
    const merged = stitchPolygonFeatures([left, right]);
    expect(merged).toEqual([polygon([[0, 0], [4, 0], [8, 0], [8, 4], [4, 4], [0, 4]])]);

    const x = 2 ** 30;
    expect(stitchPolygonFeatures([polygon(rect(x, x, x + 1, x + 1)), polygon(rect(x + 1, x, x + 2, x + 1))])).toEqual([
      polygon([[x, x], [x + 1, x], [x + 2, x], [x + 2, x + 1], [x + 1, x + 1], [x, x + 1]]),
    ]);
  });

  it("leaves holes, different IDs or tags, repeated vertices and same-direction edges untouched", () => {
    for (const candidate of [
      polygon(right.geometry[0], rect(5, 1, 7, 3).reverse()),
      { ...right, id: 1 },
      { ...right, properties: { kind: "school" } },
      polygon([[4, 0], [8, 0], [8, 0], [8, 4], [4, 4]]),
      left,
    ]) {
      const features = [left, candidate];
      expect(stitchPolygonFeatures(features)).toBe(features);
    }
  });

  it("leaves shared edges with three occurrences and T-junctions unchanged", () => {
    for (const third of [
      { ...right, id: 1 },
      { ...polygon(rect(4, 1, 6, 3)), id: 1 },
      { ...polygon(rect(4, -1, 6, 5)), id: 1 },
    ]) {
      const features = [left, right, third];
      expect(stitchPolygonFeatures(features)).toBe(features);
    }
  });

  it("does not create a self-intersecting shell from overlapping features", () => {
    const other = polygon([[4, 0], [8, 0], [8, 8], [-1, 8], [-1, 3], [1, 3], [1, 6], [6, 6], [6, 4], [4, 4]]);
    const features = [left, other];
    expect(stitchPolygonFeatures(features)).toBe(features);
  });

  it("does not merge a group whose boundary would contain a second ring", () => {
    const frame = [
      polygon([[0, 0], [2, 0], [6, 0], [8, 0], [8, 2], [6, 2], [2, 2], [0, 2]]),
      polygon(rect(0, 2, 2, 6)),
      polygon(rect(6, 2, 8, 6)),
      polygon([[0, 6], [2, 6], [6, 6], [8, 6], [8, 8], [0, 8]]),
    ];
    expect(stitchPolygonFeatures(frame)).toBe(frame);
  });
});

it("applies the opt-in after reprojection, along shared edges in adjacent EqualTiles cells", async () => {
  const order = 10, z = 12, n = 2 ** order, extent = 4096;
  const { face, ix, iy } = cellOf(order, lonLatToNest(139.767, 35.681, order));
  const centerY = extent / 2;
  const west = ix - 1;
  const [mx, my] = faceToMercator(face, ix / n, (iy + 0.5) / n, [0, 0]);
  const x = Math.floor(mx * 2 ** z), y = Math.floor(my * 2 ** z);
  const data = (base: string, options?: ArchiveOptions) => new EqualTilesArchive(base, {
    ...options,
    index: { minOrder: order, maxOrder: order, faces: [] },
    readTile: async (tileFace, _order, tx, ty) => {
      if (tileFace !== face || ty !== iy || (tx !== west && tx !== west + 1)) return undefined;
      const edge = tx === west ? extent : 0;
      const side = tx === west ? extent - 80 : 80;
      const shell = rect(Math.min(edge, side), centerY - 100, Math.max(edge, side), centerY + 100);
      const path = line([[side, centerY], [edge, centerY]]);
      return encodeMvt([{ name: "buildings", extent, features: [polygon(shell)] }, { name: "roads", extent, features: [path] }]);
    },
  });
  const protocol = new Protocol({ workers: 0, prefetch: false });
  protocol.add(data("https://example.test/off"));
  protocol.add(data("https://example.test/on", { stitchFeatures: true }));
  const request = (mode: string) => protocol.tile({ url: `equaltiles://https://example.test/${mode}/${z}/${x}/${y}` })
    .then(({ data: bytes }) => decodeMvt(new Uint8Array(bytes as ArrayBuffer)));
  expect((await request("off")).map((layer) => layer.features.length)).toEqual([2, 2]);
  expect((await request("on")).map((layer) => layer.features.length)).toEqual([1, 1]);
});
