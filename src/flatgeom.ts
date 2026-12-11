/**
 * Clipping, rounding and simplification on flat x, y arrays, for renderTile. The same operations,
 * in the same order and arithmetic, as clip.ts, simplify.ts and the Pt[] code they replace (so the
 * tiles come out byte for byte the same), but working in reused buffers: only the finished parts
 * are allocated.
 */

/** A growable buffer of x, y pairs. */
export class Pairs<T extends Float64Array | Int32Array> {
  n = 0;
  constructor(public a: T) {}
  clear(): this { this.n = 0; return this; }
  push(x: number, y: number): void {
    if (2 * this.n + 2 > this.a.length) {
      const b = new (this.a.constructor as { new (n: number): T })(this.a.length * 2);
      b.set(this.a);
      this.a = b;
    }
    this.a[2 * this.n] = x; this.a[2 * this.n + 1] = y; this.n++;
  }
  x(i: number): number { return this.a[2 * i]; }
  y(i: number): number { return this.a[2 * i + 1]; }
  /** A copy of pairs from .. to - 1 as an Int32Array. */
  copy(from = 0, to = this.n): Int32Array { return Int32Array.from(this.a.subarray(2 * from, 2 * to)); }
}

const ping = new Pairs(new Float64Array(1 << 12)), pong = new Pairs(new Float64Array(1 << 12));

/**
 * Sutherland–Hodgman clip of a ring (open) held in `src` to [min, max]², as clipRing. Returns a
 * buffer owned by this module, valid until the next call.
 */
export function clipRingFlat(src: Pairs<Int32Array>, min: number, max: number): Pairs<Float64Array> {
  let inp: Pairs<Float64Array> = ping.clear();
  for (let i = 0; i < src.n; i++) inp.push(src.x(i), src.y(i));
  let out: Pairs<Float64Array> = pong;
  for (let pass = 0; pass < 4; pass++) {
    if (inp.n === 0) break;
    const axis = pass >> 1, bound = pass & 1 ? max : min, keepGreater = (pass & 1) === 0;
    out.clear();
    const len = inp.n, a = inp.a;
    for (let i = 0; i < len; i++) {
      const j = i + 1 === len ? 0 : i + 1;
      const ax = a[2 * i], ay = a[2 * i + 1], bx = a[2 * j], by = a[2 * j + 1];
      const av = axis === 0 ? ax : ay, bv = axis === 0 ? bx : by;
      const ia = keepGreater ? av >= bound : av <= bound, ib = keepGreater ? bv >= bound : bv <= bound;
      if (ia) out.push(ax, ay);
      if (ia !== ib) {
        const t = (bound - av) / (bv - av);
        if (axis === 0) out.push(bound, ay + t * (by - ay)); else out.push(ax + t * (bx - ax), bound);
      }
    }
    const s = inp; inp = out; out = s;
  }
  return inp;
}

/**
 * Liang–Barsky clip of a line held in `src`, as clipLine: calls `piece(buf)` for each piece inside,
 * with a buffer valid during the call.
 */
export function clipLineFlat(src: Pairs<Int32Array>, min: number, max: number, piece: (p: Pairs<Float64Array>) => void): void {
  const cur = ping.clear();
  for (let i = 0; i + 1 < src.n; i++) {
    const a0 = src.x(i), a1 = src.y(i), b0 = src.x(i + 1), b1 = src.y(i + 1);
    const dx = b0 - a0, dy = b1 - a1;
    let t0 = 0, t1 = 1, ok = true;
    for (let k = 0; k < 4; k++) {
      const p = k === 0 ? -dx : k === 1 ? dx : k === 2 ? -dy : dy;
      const q = k === 0 ? a0 - min : k === 1 ? max - a0 : k === 2 ? a1 - min : max - a1;
      if (p === 0) { if (q < 0) { ok = false; break; } continue; }
      const r = q / p;
      if (p < 0) { if (r > t1) { ok = false; break; } if (r > t0) t0 = r; }
      else { if (r < t0) { ok = false; break; } if (r < t1) t1 = r; }
    }
    if (!ok) { if (cur.n > 1) piece(cur); cur.clear(); continue; }
    if (cur.n === 0) { if (t0 === 0) cur.push(a0, a1); else cur.push(a0 + t0 * dx, a1 + t0 * dy); }
    if (t1 === 1) cur.push(b0, b1); else cur.push(a0 + t1 * dx, a1 + t1 * dy);
    if (t1 < 1) { if (cur.n > 1) piece(cur); cur.clear(); }
  }
  if (cur.n > 1) piece(cur);
}

/** Rounds pairs into `out`, dropping repeated points (and a closing repeat of the first, for rings). */
export function dedupeRoundedFlat(src: Pairs<Float64Array>, closed: boolean, out: Pairs<Int32Array>): Pairs<Int32Array> {
  out.clear();
  for (let i = 0; i < src.n; i++) {
    const x = Math.round(src.x(i)), y = Math.round(src.y(i));
    if (out.n === 0 || out.x(out.n - 1) !== x || out.y(out.n - 1) !== y) out.push(x, y);
  }
  if (closed && out.n > 1 && out.x(0) === out.x(out.n - 1) && out.y(0) === out.y(out.n - 1)) out.n--;
  return out;
}

let keep = new Uint8Array(1 << 12);
let stack = new Int32Array(1 << 12);

/** Douglas–Peucker flags for pairs off .. off + n - 1 of `a`, as simplifyLine. */
function dpKeep(a: Int32Array, off: number, n: number, sq: number): Uint8Array {
  if (n > keep.length) keep = new Uint8Array(Math.max(n, keep.length * 2));
  keep.fill(0, 0, n);
  keep[0] = keep[n - 1] = 1;
  let top = 0;
  const push = (f: number, l: number) => {
    if (top + 2 > stack.length) { const s = new Int32Array(stack.length * 2); s.set(stack); stack = s; }
    stack[top++] = f; stack[top++] = l;
  };
  push(0, n - 1);
  while (top) {
    const last = stack[--top], first = stack[--top];
    const fx = a[2 * (off + first)], fy = a[2 * (off + first) + 1], lx = a[2 * (off + last)], ly = a[2 * (off + last) + 1];
    let maxSq = 0, index = -1;
    for (let i = first + 1; i < last; i++) {
      const px = a[2 * (off + i)], py = a[2 * (off + i) + 1];
      let x = fx, y = fy, dx = lx - x, dy = ly - y;
      if (dx !== 0 || dy !== 0) {
        const t = ((px - x) * dx + (py - y) * dy) / (dx * dx + dy * dy);
        if (t > 1) { x = lx; y = ly; } else if (t > 0) { x += dx * t; y += dy * t; }
      }
      dx = px - x; dy = py - y;
      const d = dx * dx + dy * dy;
      if (d > maxSq) { maxSq = d; index = i; }
    }
    if (index >= 0 && maxSq > sq) { keep[index] = 1; push(first, index); push(index, last); }
  }
  return keep;
}

/** simplifyLine of the pairs in `src`, into `out`. */
export function simplifyLineFlat(src: Pairs<Int32Array>, tolerance: number, out: Pairs<Int32Array>): Pairs<Int32Array> {
  out.clear();
  if (src.n <= 2 || tolerance <= 0) { for (let i = 0; i < src.n; i++) out.push(src.x(i), src.y(i)); return out; }
  const k = dpKeep(src.a, 0, src.n, tolerance * tolerance);
  for (let i = 0; i < src.n; i++) if (k[i]) out.push(src.x(i), src.y(i));
  return out;
}

const half = new Pairs(new Int32Array(1 << 12));

/** simplifyRing of the ring (open) in `src`, into `out`: fewer than 3 points if it collapses. */
export function simplifyRingFlat(src: Pairs<Int32Array>, tolerance: number, out: Pairs<Int32Array>): Pairs<Int32Array> {
  out.clear();
  const n = src.n;
  if (n <= 3 || tolerance <= 0) { for (let i = 0; i < n; i++) out.push(src.x(i), src.y(i)); return out; }
  // Split at the point farthest from the first so both halves have fixed ends.
  let far = 0, best = -1;
  for (let i = 1; i < n; i++) {
    const d = (src.x(i) - src.x(0)) ** 2 + (src.y(i) - src.y(0)) ** 2;
    if (d > best) { best = d; far = i; }
  }
  const sq = tolerance * tolerance;
  // First half: points 0 .. far.
  let k = dpKeep(src.a, 0, far + 1, sq);
  for (let i = 0; i <= far; i++) if (k[i]) out.push(src.x(i), src.y(i));
  // Second half: points far .. n - 1 and the first again; its ends are already in.
  half.clear();
  for (let i = far; i < n; i++) half.push(src.x(i), src.y(i));
  half.push(src.x(0), src.y(0));
  if (half.n <= 2) return out;
  k = dpKeep(half.a, 0, half.n, sq);
  for (let i = 1; i < half.n - 1; i++) if (k[i]) out.push(half.x(i), half.y(i));
  return out;
}

/** Signed area of a ring (open) of pairs, as ringArea. */
export function ringAreaFlat(a: Pairs<Int32Array> | Int32Array, n = a instanceof Int32Array ? a.length >> 1 : a.n): number {
  const c = a instanceof Int32Array ? a : a.a;
  let s = 0;
  for (let i = 0, j = n - 1; i < n; j = i++) s += c[2 * j] * c[2 * i + 1] - c[2 * i] * c[2 * j + 1];
  return s / 2;
}
