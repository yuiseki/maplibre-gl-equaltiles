import { describe, expect, it } from "vitest";
import { chooseOrder, coverBounds } from "../src/cover.ts";
import { tileBounds } from "../src/mercator.ts";
import { cellOf, lonLatToNest, xyfToLonLat } from "../src/vendor/healpix.ts";

/** Brute force: sample the bounds densely and collect the tiles hit. */
function sampleCover(order: number, b: ReturnType<typeof tileBounds>, n = 200): number[] {
  const s = new Set<number>();
  for (let i = 0; i <= n; i++)
    for (let j = 0; j <= n; j++)
      s.add(lonLatToNest(b.west + ((b.east - b.west) * i) / n, b.south + ((b.north - b.south) * j) / n, order));
  return [...s].sort((a, c) => a - c);
}

describe("chooseOrder", () => {
  it("is about zoom - 2.6 at the equator", () => {
    expect(chooseOrder(10, 0, 0, 24)).toBe(7);
    expect(chooseOrder(15, 0, 0, 24)).toBe(12);
  });
  it("goes finer towards the poles (Mercator tiles get smaller on the ground)", () => {
    expect(chooseOrder(10, 60, 0, 24)).toBe(8);
  });
  it("clamps to the data's order range", () => {
    expect(chooseOrder(2, 0, 4, 12)).toBe(4);
    expect(chooseOrder(20, 35, 4, 12)).toBe(12);
  });
});

describe("coverBounds", () => {
  const cases: [string, number, number, number][] = [
    ["Tokyo z10", 10, 909, 403],
    ["Tokyo z14", 14, 14552, 6451],
    ["equator, prime meridian z6", 6, 32, 32],
    ["antimeridian west edge z5", 5, 0, 12],
    ["antimeridian east edge z5", 5, 31, 12],
    ["far north z4", 4, 3, 1],
    ["far south z4", 4, 10, 14],
    ["face corner (lon 0, lat 41.8) z7", 7, 64, 47],
  ];
  for (const [name, z, x, y] of cases) {
    it(`contains every tile a dense sample hits: ${name}`, () => {
      const b = tileBounds(z, x, y);
      const order = chooseOrder(z, (b.north + b.south) / 2, 0, 24);
      const cover = coverBounds(order, b);
      for (const p of sampleCover(order, b)) expect(cover).toContain(p);
    });
    it(`adds no tile that misses the bounds: ${name}`, () => {
      const b = tileBounds(z, x, y);
      const order = chooseOrder(z, (b.north + b.south) / 2, 0, 24);
      const cover = coverBounds(order, b);
      const sampled = new Set(sampleCover(order, b, 400));
      // A tile not hit by a 400x400 sample may only graze the bounds: its centre must be close.
      for (const p of cover) {
        if (sampled.has(p)) continue;
        const c = cellOf(order, p), n = 2 ** order;
        const ll = xyfToLonLat(c.face, (c.ix + 0.5) / n, (c.iy + 0.5) / n);
        const w = b.east - b.west;
        expect(ll[1]).toBeGreaterThan(b.south - w * 2);
        expect(ll[1]).toBeLessThan(b.north + w * 2);
      }
      expect(cover.length).toBeLessThan(20);
    });
  }
});
