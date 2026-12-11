import { describe, expect, it } from "vitest";
import type { Pt } from "../src/clip.ts";
import { simplifyLine, simplifyRing } from "../src/simplify.ts";

describe("simplify", () => {
  it("drops points within the tolerance and keeps the ends", () => {
    const line: Pt[] = [[0, 0], [10, 1], [20, 0], [30, 1], [40, 0]];
    expect(simplifyLine(line, 2)).toEqual([[0, 0], [40, 0]]);
    expect(simplifyLine(line, 0.5)).toEqual(line);
  });
  it("keeps a corner", () => {
    expect(simplifyLine([[0, 0], [5, 0], [10, 0], [10, 5], [10, 10]], 1)).toEqual([[0, 0], [10, 0], [10, 10]]);
  });
  it("keeps a square ring's corners, in order, and drops points on its edges", () => {
    const ring: Pt[] = [[0, 0], [50, 0], [100, 0], [100, 50], [100, 100], [50, 100], [0, 100], [0, 50]];
    const r = simplifyRing(ring, 1);
    expect(r).toHaveLength(4);
    expect(r).toEqual([[0, 0], [100, 0], [100, 100], [0, 100]]);
  });
  it("lets a tiny ring collapse", () => {
    expect(simplifyRing([[0, 0], [1, 0], [1, 1], [0, 1]], 2).length).toBeLessThan(3);
  });
});
