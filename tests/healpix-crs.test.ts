import { describe, expect, it } from "vitest";
import { FACE_OFFSET, gridToTile, lonLatToPlane, planeToLonLat } from "../src/healpix-crs.ts";
import { cellOf, lonLatToNest, lonLatToXYF } from "../src/vendor/healpix.ts";

let seed = 11;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const points = Array.from({ length: 2000 }, () => [rnd() * 360 - 180, (Math.asin(rnd() * 2 - 1) * 180) / Math.PI]);

describe("HEALPix plane", () => {
  it("round-trips lon/lat through the plane", () => {
    for (const [lon, lat] of points) {
      const [u, v] = lonLatToPlane(lon, lat);
      const back = planeToLonLat(u, v)!;
      expect(back[1]).toBeCloseTo(lat, 9);
      if (Math.abs(lat) < 89.99) expect(Math.abs((((back[0] - lon) % 360) + 540) % 360 - 180)).toBeLessThan(1e-7);
    }
  });

  it("is continuous across the equatorial-to-cap face borders (no tears outside the polar cuts)", () => {
    // Walk short steps north across the lat ~41.8 border between E and N faces and south across the S border.
    for (const lon of [-170, -100, -30, 10, 80, 150]) for (const [a, b] of [[41.6, 42.0], [-42.0, -41.6]]) {
      let prev = lonLatToPlane(lon, a);
      for (let lat = a; lat <= b; lat += 0.01) {
        const p = lonLatToPlane(lon, lat);
        expect(Math.hypot(p[0] - prev[0], p[1] - prev[1])).toBeLessThan(0.01);
        prev = p;
      }
    }
  });

  it("is continuous along the equator from 180W to 180E except where it wraps", () => {
    let prev = lonLatToPlane(-179.99, 0), jumps = 0;
    for (let lon = -179.9; lon < 180; lon += 0.1) {
      const p = lonLatToPlane(lon, 0);
      if (Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 0.01) jumps++;
      prev = p;
    }
    expect(jumps).toBe(1);
  });

  it("returns null outside the faces", () => {
    expect(planeToLonLat(7.5, 0.5)).toBeNull();
    expect(planeToLonLat(0.5, -6.5)).toBeNull();
  });

  it("all faces fit in the 8 x 8 grid square with top-left (0, 1)", () => {
    for (const [u, v] of FACE_OFFSET) { expect(u).toBeGreaterThanOrEqual(0); expect(u + 1).toBeLessThanOrEqual(8); expect(v + 1).toBeLessThanOrEqual(1); expect(v).toBeGreaterThanOrEqual(-7); }
  });
});

describe("gridToTile", () => {
  it("finds the EqualTiles tile under a point, from the grid tile MapLibre would ask for", () => {
    for (const order of [0, 4, 9, 12]) for (const [lon, lat] of points.slice(0, 300)) {
      const [u, v] = lonLatToPlane(lon, lat);
      const n = 2 ** order, z = order + 3;
      const x = Math.floor((u - 0) * n), y = Math.floor((1 - v) * n);
      const t = gridToTile(z, x, y)!;
      const c = cellOf(order, lonLatToNest(lon, lat, order));
      const f = lonLatToXYF(lon, lat);
      // Points exactly on a tile edge may fall either side through floating point; skip those.
      if (Math.abs(f.x * n - Math.round(f.x * n)) < 1e-9 || Math.abs(f.y * n - Math.round(f.y * n)) < 1e-9) continue;
      expect(t).toEqual({ face: c.face, order, ix: c.ix, iy: c.iy });
    }
  });
  it("is null above order 0 and in empty grid cells", () => {
    expect(gridToTile(2, 0, 0)).toBeNull();
    expect(gridToTile(3, 7, 7)).toBeNull();
    expect(gridToTile(3, 0, 0)).toEqual({ face: 4, order: 0, ix: 0, iy: 0 }); // E0: row 0 is v in [0, 1)
    expect(gridToTile(3, 0, 1)).toEqual({ face: 8, order: 0, ix: 0, iy: 0 }); // S0 below it
  });
});
