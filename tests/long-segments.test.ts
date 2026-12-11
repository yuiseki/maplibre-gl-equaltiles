import { describe, expect, it } from "vitest";
import { projectTile, projectedPart, type SourceLayer } from "../src/projected.ts";
import { xyfToLonLat } from "../src/vendor/healpix.ts";

// The OSM base bundle cuts polygons at tile edges with straight lines in face coordinates, and
// leaves long cuts as one segment. A lake cut at an edge where a peninsula crosses it goes along
// the edge in one segment and comes back over the peninsula in a zero-width bridge whose ends lie on
// the edge. Read as straight in lon/lat (or in Mercator), the long segment strays from the edge by up
// to a kilometre at order 5 while the bridge ends stay on it: the bridge opens into a sliver of lake
// across the land, and two neighbouring tiles' cuts no longer meet (a thin line along the tile edge,
// seen at z7 over Lake Superior: face 3, order 5, tiles (3, 31) and (4, 31)). Long segments are
// therefore followed in face coordinates; short ones are the same either way.

const E = 4096;
const D2R = Math.PI / 180;
const merc = (lon: number, lat: number): [number, number] => {
  const s = Math.sin(lat * D2R);
  return [(lon + 180) / 360, 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)];
};

/** Distance from point p to polyline `a` (x, y pairs), in the same units. */
function distToPolyline(a: Float32Array, p: [number, number]): number {
  let best = Infinity;
  for (let i = 0; i + 3 < a.length; i += 2) {
    const ax = a[i], ay = a[i + 1], bx = a[i + 2], by = a[i + 3];
    const dx = bx - ax, dy = by - ay;
    const t = Math.max(0, Math.min(1, ((p[0] - ax) * dx + (p[1] - ay) * dy) / (dx * dx + dy * dy || 1)));
    best = Math.min(best, Math.hypot(ax + t * dx - p[0], ay + t * dy - p[1]));
  }
  return best;
}

describe("projectTile follows long segments in face coordinates", () => {
  const order = 5, n = 2 ** order, cell = { face: 3, ix: 3, iy: 31 };
  /** Where a source point (tile units) lands, in projectTile's relative units. */
  const rel = (pt: { ax: number; ay: number }, x: number, y: number): [number, number] => {
    const ll = xyfToLonLat(3, (cell.ix + x / E) / n, (cell.iy + y / E) / n, [0, 0]) as number[];
    const m = merc(ll[0], ll[1]);
    return [(m[0] - pt.ax) * n, (m[1] - pt.ay) * n];
  };
  // relative units: one source tile is about one unit; a quarter source unit is 1/16384
  const tol = 1 / 16384;

  it("keeps a long segment along a tile edge on the edge", () => {
    const layers: SourceLayer[] = [{ name: "water", extent: E, features: [{ type: 1, parts: [[{ x: E, y: 0 }, { x: E, y: 3641 }]], properties: {} }] }];
    const pt = projectTile(layers, order, cell);
    const part = projectedPart(pt.layers[0], 0);
    for (let y = 100; y < 3641; y += 100) expect(distToPolyline(part, rel(pt, E, y))).toBeLessThan(tol);
  });

  it("keeps a zero-width bridge back along the edge zero-width", () => {
    // A ring along the right edge from 0 up to 3641, into the tile, back to the edge at 2061, down the
    // edge to 1702 (the bridge over land), into the tile, and home.
    const ring = [{ x: E, y: 0 }, { x: E, y: 3641 }, { x: 3000, y: 3000 }, { x: E, y: 2061 }, { x: E, y: 1702 }, { x: 3000, y: 1000 }];
    const layers: SourceLayer[] = [{ name: "water", extent: E, features: [{ type: 2, parts: [ring], properties: {} }] }];
    const pt = projectTile(layers, order, cell);
    const a = projectedPart(pt.layers[0], 0);
    // the first stretch (0 -> 3641) must pass through the bridge's ends
    const firstStretchEnd = (() => { for (let i = 0; i < a.length; i += 2) if (Math.hypot(a[i] - rel(pt, E, 3641)[0], a[i + 1] - rel(pt, E, 3641)[1]) < tol) return i + 2; return a.length; })();
    const stretch = a.slice(0, firstStretchEnd);
    expect(distToPolyline(stretch, rel(pt, E, 1702))).toBeLessThan(tol);
    expect(distToPolyline(stretch, rel(pt, E, 2061))).toBeLessThan(tol);
  });

  it("adds no points to short segments", () => {
    const short: SourceLayer[] = [{ name: "water", extent: E, features: [{ type: 1, parts: [[{ x: 100, y: 100 }, { x: 120, y: 140 }]], properties: {} }] }];
    expect(projectedPart(projectTile(short, order, cell).layers[0], 0).length).toBe(4);
  });
});
