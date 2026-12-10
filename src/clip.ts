/** Clipping to an axis-aligned square [min, max]², in tile pixel coordinates. */

export type Pt = [number, number];

/** Sutherland–Hodgman clip of one polygon ring (open: last point != first). Keeps orientation. */
export function clipRing(ring: Pt[], min: number, max: number): Pt[] {
  let pts = ring;
  // axis 0 = x, axis 1 = y; side -1 keeps >= min, +1 keeps <= max
  for (const [axis, bound, keepGreater] of [[0, min, true], [0, max, false], [1, min, true], [1, max, false]] as const) {
    if (pts.length === 0) break;
    const out: Pt[] = [];
    const inside = (p: Pt) => (keepGreater ? p[axis] >= bound : p[axis] <= bound);
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      const ia = inside(a), ib = inside(b);
      if (ia) out.push(a);
      if (ia !== ib) {
        const t = (bound - a[axis]) / (b[axis] - a[axis]);
        const p: Pt = axis === 0 ? [bound, a[1] + t * (b[1] - a[1])] : [a[0] + t * (b[0] - a[0]), bound];
        out.push(p);
      }
    }
    pts = out;
  }
  return pts;
}

/** Clips a line string, returning the pieces that lie inside (Liang–Barsky per segment). */
export function clipLine(line: Pt[], min: number, max: number): Pt[][] {
  const pieces: Pt[][] = [];
  let cur: Pt[] = [];
  for (let i = 0; i + 1 < line.length; i++) {
    const a = line[i], b = line[i + 1];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    let t0 = 0, t1 = 1, ok = true;
    for (const [p, q] of [[-dx, a[0] - min], [dx, max - a[0]], [-dy, a[1] - min], [dy, max - a[1]]]) {
      if (p === 0) { if (q < 0) { ok = false; break; } continue; }
      const r = q / p;
      if (p < 0) { if (r > t1) { ok = false; break; } if (r > t0) t0 = r; }
      else { if (r < t0) { ok = false; break; } if (r < t1) t1 = r; }
    }
    if (!ok) { if (cur.length > 1) pieces.push(cur); cur = []; continue; }
    const s: Pt = t0 === 0 ? a : [a[0] + t0 * dx, a[1] + t0 * dy];
    const e: Pt = t1 === 1 ? b : [a[0] + t1 * dx, a[1] + t1 * dy];
    if (cur.length === 0) cur.push(s);
    cur.push(e);
    if (t1 < 1) { if (cur.length > 1) pieces.push(cur); cur = []; }
  }
  if (cur.length > 1) pieces.push(cur);
  return pieces;
}
