import { describe, expect, it } from "vitest";
import { clipLine, clipRing, type Pt } from "../src/clip.ts";

describe("clipRing", () => {
  it("cuts a square that sticks out of the tile", () => {
    const r = clipRing([[-10, 10], [20, 10], [20, 20], [-10, 20]], 0, 15);
    expect(r).toHaveLength(4);
    expect(r).toEqual(expect.arrayContaining([[0, 10], [15, 10], [15, 15], [0, 15]]));
  });
  it("returns nothing for a ring outside", () => {
    expect(clipRing([[20, 20], [30, 20], [30, 30]], 0, 10)).toEqual([]);
  });
  it("keeps a ring inside untouched", () => {
    const r: Pt[] = [[1, 1], [5, 1], [5, 5]];
    expect(clipRing(r, 0, 10)).toEqual(r);
  });
});

describe("clipLine", () => {
  it("splits a line that leaves and comes back", () => {
    const pieces = clipLine([[1, 1], [20, 1], [20, 5], [1, 5]], 0, 10);
    expect(pieces).toEqual([[[1, 1], [10, 1]], [[10, 5], [1, 5]]]);
  });
  it("cuts a segment crossing the whole tile", () => {
    expect(clipLine([[-5, 5], [15, 5]], 0, 10)).toEqual([[[0, 5], [10, 5]]]);
  });
  it("drops a line outside", () => {
    expect(clipLine([[-5, -5], [-1, -1]], 0, 10)).toEqual([]);
  });
});
