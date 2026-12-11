/** Douglas–Peucker simplification of integer tile coordinates. */
import type { Pt } from "./clip.js";

function sqSegDist(p: Pt, a: Pt, b: Pt): number {
  let x = a[0], y = a[1];
  let dx = b[0] - x, dy = b[1] - y;
  if (dx !== 0 || dy !== 0) {
    const t = ((p[0] - x) * dx + (p[1] - y) * dy) / (dx * dx + dy * dy);
    if (t > 1) { x = b[0]; y = b[1]; } else if (t > 0) { x += dx * t; y += dy * t; }
  }
  dx = p[0] - x; dy = p[1] - y;
  return dx * dx + dy * dy;
}

/** Keeps the points that deviate more than `tolerance` from the simplified line (iterative, no recursion). */
export function simplifyLine(pts: Pt[], tolerance: number): Pt[] {
  if (pts.length <= 2 || tolerance <= 0) return pts;
  const sq = tolerance * tolerance;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  while (stack.length) {
    const [first, last] = stack.pop()!;
    let maxSq = 0, index = -1;
    for (let i = first + 1; i < last; i++) {
      const d = sqSegDist(pts[i], pts[first], pts[last]);
      if (d > maxSq) { maxSq = d; index = i; }
    }
    if (index >= 0 && maxSq > sq) {
      keep[index] = 1;
      stack.push([first, index], [index, last]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

/** Simplifies a ring (open, no repeated first point). Returns fewer than 3 points if it collapses. */
export function simplifyRing(ring: Pt[], tolerance: number): Pt[] {
  if (ring.length <= 3 || tolerance <= 0) return ring;
  // Split at the point farthest from the first so both halves have fixed ends.
  let far = 0, best = -1;
  for (let i = 1; i < ring.length; i++) {
    const d = (ring[i][0] - ring[0][0]) ** 2 + (ring[i][1] - ring[0][1]) ** 2;
    if (d > best) { best = d; far = i; }
  }
  const a = simplifyLine(ring.slice(0, far + 1), tolerance);
  const b = simplifyLine([...ring.slice(far), ring[0]], tolerance);
  return [...a, ...b.slice(1, -1)];
}
