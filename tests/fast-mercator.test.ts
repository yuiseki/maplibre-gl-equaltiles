import { describe, expect, it } from "vitest";
import { MAX_MERCATOR_LAT } from "../src/mercator.ts";
import { faceToMercator } from "../src/projected.ts";
import { xyfToLonLat } from "../src/vendor/healpix.ts";

const D2R = Math.PI / 180;
/** The reference path: face (x, y) -> lon/lat in degrees -> Web Mercator in [0, 1]. */
function reference(face: number, x: number, y: number): [number, number] {
  const ll = xyfToLonLat(face, x, y);
  const lat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, ll[1]));
  const s = Math.sin(lat * D2R);
  return [(ll[0] + 180) / 360, 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)];
}

describe("faceToMercator", () => {
  it("matches face -> lon/lat -> Mercator on every face, including just outside a face", () => {
    let seed = 1;
    const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const out: [number, number] = [0, 0];
    for (let face = 0; face < 12; face++) {
      for (let i = 0; i < 2000; i++) {
        const x = rnd() * 1.04 - 0.02, y = rnd() * 1.04 - 0.02;
        const [rx, ry] = reference(face, x, y);
        faceToMercator(face, x, y, out);
        // x may differ by a whole world at the antimeridian; callers keep longitudes continuous.
        const dx = out[0] - rx - Math.round(out[0] - rx);
        expect(Math.abs(dx)).toBeLessThan(1e-12);
        expect(Math.abs(out[1] - ry)).toBeLessThan(1e-9);
      }
    }
  });
});
