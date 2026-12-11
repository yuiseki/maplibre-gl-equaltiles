import { describe, expect, it } from "vitest";
import { healpixZoomOffset } from "../example/switch.ts";
import { FACE_METRES, GRID_ZOOM_OFFSET } from "../src/healpix-crs.ts";

describe("healpixZoomOffset", () => {
  it("gives a grid tile the ground width of the Mercator tile it stands for", () => {
    for (const lat of [0, 35.681, 60]) {
      const z = 13, off = healpixZoomOffset(lat);
      const mercator = (2 * Math.PI * 6378137 * Math.cos((lat * Math.PI) / 180)) / 2 ** z;
      const grid = (2 ** GRID_ZOOM_OFFSET * FACE_METRES) / 2 ** (z + off);
      expect(grid).toBeCloseTo(mercator, 6);
    }
    // Tokyo: grid zoom is about 0.68 above Mercator zoom.
    expect(healpixZoomOffset(35.681)).toBeCloseTo(0.68, 2);
  });
});

describe("healpixNorth", () => {
  it("is 45 degrees in the equatorial zone, where meridians are straight in the plane", async () => {
    const { healpixNorth } = await import("../example/switch.ts");
    expect(healpixNorth(138.735, 35.345)).toBeCloseTo(45, 6); // Mt Fuji
    expect(healpixNorth(-60, -20)).toBeCloseTo(45, 6);
  });
  it("turns away from 45 degrees in the polar caps, off a face's middle meridian", async () => {
    const { healpixNorth } = await import("../example/switch.ts");
    // Oslo (60 N, 10.75 E): north face N0 spans 0..90 E, its middle at 45 E.
    expect(Math.abs(healpixNorth(10.75, 59.91) - 45)).toBeGreaterThan(5);
    expect(healpixNorth(45, 70)).toBeCloseTo(45, 6);
  });
});

describe("trueBearing", () => {
  // Where north pointed on screen on the live page at bearing 45, measured with map.project:
  // straight up in Tokyo, 29.05 degrees clockwise at 60 N 20 E, 45 at 75 N 0 E.
  it("gives the bearing from true north that the compass needle shows", async () => {
    const { healpixNorth, trueBearing } = await import("../example/switch.ts");
    expect(trueBearing(45, healpixNorth(139.767, 35.681))).toBeCloseTo(0, 6);
    expect(trueBearing(45, healpixNorth(20, 60))).toBeCloseTo(-29.05, 1);
    expect(trueBearing(45, healpixNorth(0, 75))).toBeCloseTo(-45, 1);
  });
  it("stays in -180..180", async () => {
    const { trueBearing } = await import("../example/switch.ts");
    expect(trueBearing(-170, 45)).toBeCloseTo(145, 6);
    expect(trueBearing(170, -45)).toBeCloseTo(-145, 6);
  });
});
