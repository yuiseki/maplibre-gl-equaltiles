// The vendored HEALPix math must agree with healpy (fixtures from the equaltiles repository).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { cellOf, hpxNeighbors, lonLatToNest, nestOf, nestToLonLat } from "../src/vendor/healpix.ts";

const fx = JSON.parse(readFileSync(new URL("./fixtures/healpix-healpy.json", import.meta.url), "utf8"));

describe("vendored healpix", () => {
  it("lonLatToNest matches healpy.ang2pix", () => {
    for (const [lon, lat, ...pix] of fx.points) fx.orders.forEach((k: number, i: number) => expect(lonLatToNest(lon, lat, k)).toBe(pix[i]));
  });
  it("nestToLonLat matches healpy.pix2ang and round-trips", () => {
    for (const [k, p, lon, lat] of fx.centers) {
      const ll = nestToLonLat(k, p);
      expect(ll[1]).toBeCloseTo(lat, 9);
      const d = Math.abs(((ll[0] - lon + 540) % 360) - 180);
      expect(d * Math.cos((lat * Math.PI) / 180)).toBeLessThan(1e-9);
      const c = cellOf(k, p);
      expect(nestOf(k, c.face, c.ix, c.iy)).toBe(p);
    }
  });
  it("hpxNeighbors matches healpy.get_all_neighbours", () => {
    for (const [k, p, ...nb] of fx.neighbors) expect(hpxNeighbors(k, p)).toEqual(nb);
  });
});
