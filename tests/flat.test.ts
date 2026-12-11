import { encodeTile } from "@maplibre/mlt";
import { describe, expect, it } from "vitest";
import { decodeMlt, decodeMvt } from "../src/archive.ts";
import { clipLine, clipRing, type Pt } from "../src/clip.ts";
import { decodeMltFlat, decodeMvtFlat, toFlat } from "../src/flat.ts";
import { Pairs, clipLineFlat, clipRingFlat, dedupeRoundedFlat, ringAreaFlat, simplifyLineFlat, simplifyRingFlat } from "../src/flatgeom.ts";
import { encodeMvt, type MvtLayer } from "../src/mvt.ts";
import { simplifyLine, simplifyRing } from "../src/simplify.ts";

// A tile with what the bundles hold: polygons with holes, lines, points, several layers, and every kind of property value.
const ring = (x: number, y: number, w: number): [number, number][] => [[x, y], [x + w, y], [x + w, y + w], [x, y + w]];
const layers: MvtLayer[] = [
  { name: "water", extent: 4096, features: [
    { id: 1, type: 3 as const, geometry: [ring(0, 0, 1000), ring(100, 100, 50).reverse()], properties: { kind: "lake", area: 1.5, big: true } },
    { type: 2 as const, geometry: [[[0, 0], [10, 20], [30, -5]], [[7, 7], [8, 8]]] as [number, number][][], properties: { n: -3 } },
  ] },
  { name: "places", extent: 512, features: [{ id: 9, type: 1 as const, geometry: [[[5, 6]], [[7, 8]]] as [number, number][][], properties: { name: "x", rank: 2 ** 40 } }] },
];

describe("decodeMvtFlat", () => {
  it("decodes what decodeMvt does", () => {
    const b = encodeMvt(layers);
    expect(decodeMvtFlat(b)).toEqual(toFlat(decodeMvt(b)));
  });
  it("decodes an empty tile to nothing", () => {
    expect(decodeMvtFlat(new Uint8Array(0))).toEqual([]);
  });
});

describe("decodeMltFlat", () => {
  it("decodes what decodeMlt does", () => {
    const b = encodeTile([{ name: "b", extent: 4096, features: [
      { id: 5, geometry: { type: "Polygon", coordinates: [ring(100, 100, 200)] }, properties: { height: 12.5 } },
      { geometry: { type: "Point", coordinates: [7, 9] }, properties: { name: "x" } },
    ] }]);
    expect(decodeMltFlat(b)).toEqual(toFlat(decodeMlt(b)));
  });
});

/** A seeded random walk, rounded to integers (what renderTile hands the clippers). */
function walk(seed: number, n: number, spread: number): Pt[] {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);
  const out: Pt[] = [];
  let x = rnd() * spread - spread / 4, y = rnd() * spread - spread / 4;
  for (let i = 0; i < n; i++) { x += Math.round((rnd() - 0.5) * spread / 4); y += Math.round((rnd() - 0.5) * spread / 4); out.push([Math.round(x), Math.round(y)]); }
  return out;
}
const pairs = (p: Pt[]) => { const b = new Pairs(new Int32Array(4)); for (const [x, y] of p) b.push(x, y); return b; };
const back = (b: Pairs<Int32Array | Float64Array>): Pt[] => Array.from({ length: b.n }, (_, i) => [b.x(i) + 0, b.y(i) + 0]);
// Math.round gives -0 where an Int32Array holds 0; MVT encodes both as 0.
const z = (p: Pt[]): Pt[] => p.map(([x, y]) => [x + 0, y + 0]);
const rounded = (p: Pt[], closed: boolean): Pt[] => {
  const out: Pt[] = [];
  for (const [x0, y0] of p) { const x = Math.round(x0), y = Math.round(y0), q = out[out.length - 1]; if (!q || q[0] !== x || q[1] !== y) out.push([x, y]); }
  if (closed && out.length > 1 && out[0][0] === out[out.length - 1][0] && out[0][1] === out[out.length - 1][1]) out.pop();
  return out;
};

describe("flat geometry gives what the Pt[] functions give", () => {
  const cases = Array.from({ length: 300 }, (_, i) => walk(i + 1, 3 + (i % 40), 300));
  it("clipRingFlat and dedupeRoundedFlat", () => {
    for (const r of cases) expect(back(dedupeRoundedFlat(clipRingFlat(pairs(r), -10, 110), true, new Pairs(new Int32Array(4))))).toEqual(z(rounded(clipRing(r, -10, 110), true)));
  });
  it("clipLineFlat", () => {
    for (const l of cases) {
      const got: Pt[][] = [];
      clipLineFlat(pairs(l), -10, 110, (p) => got.push(back(p)));
      expect(got).toEqual(clipLine(l, -10, 110).map(z));
    }
  });
  it("simplifyLineFlat and simplifyRingFlat", () => {
    for (const tol of [0, 1, 3, 20]) for (const p of cases) {
      expect(back(simplifyLineFlat(pairs(p), tol, new Pairs(new Int32Array(4))))).toEqual(z(simplifyLine(p, tol)));
      expect(back(simplifyRingFlat(pairs(p), tol, new Pairs(new Int32Array(4))))).toEqual(z(simplifyRing(p, tol)));
    }
  });
  it("ringAreaFlat", () => {
    expect(ringAreaFlat(Int32Array.from([0, 0, 10, 0, 10, 10, 0, 10]))).toBe(100);
    expect(ringAreaFlat(pairs([[0, 0], [0, 10], [10, 10], [10, 0]]))).toBe(-100);
  });
});
