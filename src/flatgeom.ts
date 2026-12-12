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
  ensure(cap: number): void {
    const need = cap << 1;
    if (need > this.a.length) {
      let len = this.a.length;
      while (len < need) len <<= 1;
      const b = new (this.a.constructor as { new (n: number): T })(len);
      b.set(this.a);
      this.a = b;
    }
  }
  push(x: number, y: number): void {
    const i = this.n << 1;
    if (i + 2 > this.a.length) {
      const b = new (this.a.constructor as { new (n: number): T })(this.a.length << 1);
      b.set(this.a);
      this.a = b;
    }
    this.a[i] = x; this.a[i + 1] = y; this.n++;
  }
  x(i: number): number { return this.a[i << 1]; }
  y(i: number): number { return this.a[(i << 1) + 1]; }
  /** A copy of pairs from .. to - 1 as an Int32Array. */
  copy(from = 0, to = this.n): Int32Array {
    if (this.a instanceof Int32Array) return this.a.slice(from << 1, to << 1);
    return Int32Array.from(this.a.subarray(from << 1, to << 1));
  }
}

const ping = new Pairs(new Float64Array(1 << 12)), pong = new Pairs(new Float64Array(1 << 12));

/**
 * Sutherland–Hodgman clip of a ring (open) held in `src` to [min, max]², as clipRing. Returns a
 * buffer owned by this module, valid until the next call.
 */
export function clipRingFlat(src: Pairs<Int32Array> | Pairs<Float64Array>, min: number, max: number, clipMask = 15): Pairs<Float64Array> {
  const sn = src.n;
  ping.ensure(sn);
  const sa = src.a, pa = ping.a;
  for (let i = 0, end = sn << 1; i < end; i++) pa[i] = sa[i];
  ping.n = sn;
  let inp: Pairs<Float64Array> = ping;
  let out: Pairs<Float64Array> = pong;

  // Pass 0: x >= min
  if ((clipMask & 1) !== 0 && inp.n > 0) {
    const len = inp.n, a = inp.a;
    out.ensure(len << 1);
    const oa = out.a;
    let w = 0;
    for (let i = 0; i < len; i++) {
      const i2 = i << 1, j2 = (i + 1 === len ? 0 : i + 1) << 1;
      const ax = a[i2], ay = a[i2 + 1], bx = a[j2], by = a[j2 + 1];
      const ia = ax >= min, ib = bx >= min;
      if (ia) { oa[w++] = ax; oa[w++] = ay; }
      if (ia !== ib) {
        const t = (min - ax) / (bx - ax);
        oa[w++] = min; oa[w++] = ay + t * (by - ay);
      }
    }
    out.n = w >> 1;
    const s = inp; inp = out; out = s;
  }
  // Pass 1: x <= max
  if ((clipMask & 2) !== 0 && inp.n > 0) {
    const len = inp.n, a = inp.a;
    out.ensure(len << 1);
    const oa = out.a;
    let w = 0;
    for (let i = 0; i < len; i++) {
      const i2 = i << 1, j2 = (i + 1 === len ? 0 : i + 1) << 1;
      const ax = a[i2], ay = a[i2 + 1], bx = a[j2], by = a[j2 + 1];
      const ia = ax <= max, ib = bx <= max;
      if (ia) { oa[w++] = ax; oa[w++] = ay; }
      if (ia !== ib) {
        const t = (max - ax) / (bx - ax);
        oa[w++] = max; oa[w++] = ay + t * (by - ay);
      }
    }
    out.n = w >> 1;
    const s = inp; inp = out; out = s;
  }
  // Pass 2: y >= min
  if ((clipMask & 4) !== 0 && inp.n > 0) {
    const len = inp.n, a = inp.a;
    out.ensure(len << 1);
    const oa = out.a;
    let w = 0;
    for (let i = 0; i < len; i++) {
      const i2 = i << 1, j2 = (i + 1 === len ? 0 : i + 1) << 1;
      const ax = a[i2], ay = a[i2 + 1], bx = a[j2], by = a[j2 + 1];
      const ia = ay >= min, ib = by >= min;
      if (ia) { oa[w++] = ax; oa[w++] = ay; }
      if (ia !== ib) {
        const t = (min - ay) / (by - ay);
        oa[w++] = ax + t * (bx - ax); oa[w++] = min;
      }
    }
    out.n = w >> 1;
    const s = inp; inp = out; out = s;
  }
  // Pass 3: y <= max
  if ((clipMask & 8) !== 0 && inp.n > 0) {
    const len = inp.n, a = inp.a;
    out.ensure(len << 1);
    const oa = out.a;
    let w = 0;
    for (let i = 0; i < len; i++) {
      const i2 = i << 1, j2 = (i + 1 === len ? 0 : i + 1) << 1;
      const ax = a[i2], ay = a[i2 + 1], bx = a[j2], by = a[j2 + 1];
      const ia = ay <= max, ib = by <= max;
      if (ia) { oa[w++] = ax; oa[w++] = ay; }
      if (ia !== ib) {
        const t = (max - ay) / (by - ay);
        oa[w++] = ax + t * (bx - ax); oa[w++] = max;
      }
    }
    out.n = w >> 1;
    const s = inp; inp = out; out = s;
  }
  return inp;
}

/**
 * Liang–Barsky clip of a line held in `src`, as clipLine: calls `piece(buf)` for each piece inside,
 * with a buffer valid during the call.
 */
export function clipLineFlat(src: Pairs<Int32Array> | Pairs<Float64Array>, min: number, max: number, piece: (p: Pairs<Float64Array>) => void): void {
  const cur = ping.clear();
  const sa = src.a, n = src.n;
  for (let i = 0; i + 1 < n; i++) {
    const i2 = i << 1;
    const a0 = sa[i2], a1 = sa[i2 + 1], b0 = sa[i2 + 2], b1 = sa[i2 + 3];
    const dx = b0 - a0, dy = b1 - a1;
    let t0 = 0, t1 = 1;
    if (dx === 0) { if (a0 < min || a0 > max) { if (cur.n > 1) piece(cur); cur.clear(); continue; } }
    else {
      const r0 = (a0 - min) / -dx, r1 = (max - a0) / dx;
      if (dx > 0) {
        if (r0 > t1 || r1 < t0) { if (cur.n > 1) piece(cur); cur.clear(); continue; }
        if (r0 > t0) t0 = r0;
        if (r1 < t1) t1 = r1;
      } else {
        if (r1 > t1 || r0 < t0) { if (cur.n > 1) piece(cur); cur.clear(); continue; }
        if (r1 > t0) t0 = r1;
        if (r0 < t1) t1 = r0;
      }
    }
    if (dy === 0) { if (a1 < min || a1 > max) { if (cur.n > 1) piece(cur); cur.clear(); continue; } }
    else {
      const r0 = (a1 - min) / -dy, r1 = (max - a1) / dy;
      if (dy > 0) {
        if (r0 > t1 || r1 < t0) { if (cur.n > 1) piece(cur); cur.clear(); continue; }
        if (r0 > t0) t0 = r0;
        if (r1 < t1) t1 = r1;
      } else {
        if (r1 > t1 || r0 < t0) { if (cur.n > 1) piece(cur); cur.clear(); continue; }
        if (r1 > t0) t0 = r1;
        if (r0 < t1) t1 = r0;
      }
    }
    if (cur.n === 0) { if (t0 === 0) cur.push(a0, a1); else cur.push(a0 + t0 * dx, a1 + t0 * dy); }
    if (t1 === 1) cur.push(b0, b1); else cur.push(a0 + t1 * dx, a1 + t1 * dy);
    if (t1 < 1) { if (cur.n > 1) piece(cur); cur.clear(); }
  }
  if (cur.n > 1) piece(cur);
}

/** Rounds pairs into `out`, dropping repeated points (and a closing repeat of the first, for rings). */
export function dedupeRoundedFlat(src: Pairs<Float64Array>, closed: boolean, out: Pairs<Int32Array>): Pairs<Int32Array> {
  const sn = src.n;
  out.ensure(sn);
  const sa = src.a, oa = out.a;
  let w = 0, lx = NaN, ly = NaN;
  for (let i = 0, end = sn << 1; i < end; i += 2) {
    const x = Math.round(sa[i]), y = Math.round(sa[i + 1]);
    if (x !== lx || y !== ly) { oa[w++] = x; oa[w++] = y; lx = x; ly = y; }
  }
  let n = w >> 1;
  if (closed && n > 1 && oa[0] === lx && oa[1] === ly) n--;
  out.n = n;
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
  stack[top++] = 0;
  stack[top++] = n - 1;
  while (top) {
    const last = stack[--top], first = stack[--top];
    const f2 = (off + first) << 1, l2 = (off + last) << 1;
    const fx = a[f2], fy = a[f2 + 1], lx = a[l2], ly = a[l2 + 1];
    const sdx = lx - fx, sdy = ly - fy;
    const lenSq = sdx * sdx + sdy * sdy;
    let maxSq = 0, index = -1;
    if (lenSq !== 0) {
      for (let i = first + 1; i < last; i++) {
        const i2 = (off + i) << 1;
        const px = a[i2], py = a[i2 + 1];
        const t = ((px - fx) * sdx + (py - fy) * sdy) / lenSq;
        let x: number, y: number;
        if (t > 1) { x = lx; y = ly; } else if (t > 0) { x = fx + sdx * t; y = fy + sdy * t; } else { x = fx; y = fy; }
        const dx = px - x, dy = py - y;
        const d = dx * dx + dy * dy;
        if (d > maxSq) { maxSq = d; index = i; }
      }
    } else {
      for (let i = first + 1; i < last; i++) {
        const i2 = (off + i) << 1;
        const dx = a[i2] - fx, dy = a[i2 + 1] - fy;
        const d = dx * dx + dy * dy;
        if (d > maxSq) { maxSq = d; index = i; }
      }
    }
    if (index >= 0 && maxSq > sq) {
      keep[index] = 1;
      if (top + 4 > stack.length) { const s = new Int32Array(stack.length << 1); s.set(stack); stack = s; }
      stack[top++] = first; stack[top++] = index;
      stack[top++] = index; stack[top++] = last;
    }
  }
  return keep;
}

/** simplifyLine of the pairs in `src`, into `out`. */
export function simplifyLineFlat(src: Pairs<Int32Array>, tolerance: number, out: Pairs<Int32Array>): Pairs<Int32Array> {
  const n = src.n;
  out.ensure(n);
  const sa = src.a, oa = out.a;
  if (n <= 2 || tolerance <= 0) {
    for (let i = 0, end = n << 1; i < end; i++) oa[i] = sa[i];
    out.n = n;
    return out;
  }
  const k = dpKeep(sa, 0, n, tolerance * tolerance);
  let w = 0;
  for (let i = 0; i < n; i++) if (k[i]) { const i2 = i << 1; oa[w++] = sa[i2]; oa[w++] = sa[i2 + 1]; }
  out.n = w >> 1;
  return out;
}

const half = new Pairs(new Int32Array(1 << 12));

/** simplifyRing of the ring (open) in `src`, into `out`: fewer than 3 points if it collapses. */
export function simplifyRingFlat(src: Pairs<Int32Array>, tolerance: number, out: Pairs<Int32Array>): Pairs<Int32Array> {
  const n = src.n;
  out.ensure(n);
  const sa = src.a, oa = out.a;
  if (n <= 3 || tolerance <= 0) {
    for (let i = 0, end = n << 1; i < end; i++) oa[i] = sa[i];
    out.n = n;
    return out;
  }
  // Split at the point farthest from the first so both halves have fixed ends.
  const x0 = sa[0], y0 = sa[1];
  let far = 0, best = -1;
  for (let i = 1; i < n; i++) {
    const i2 = i << 1;
    const dx = sa[i2] - x0, dy = sa[i2 + 1] - y0;
    const d = dx * dx + dy * dy;
    if (d > best) { best = d; far = i; }
  }
  const sq = tolerance * tolerance;
  // First half: points 0 .. far.
  let k = dpKeep(sa, 0, far + 1, sq);
  let w = 0;
  for (let i = 0; i <= far; i++) if (k[i]) { const i2 = i << 1; oa[w++] = sa[i2]; oa[w++] = sa[i2 + 1]; }
  // Second half: points far .. n - 1 and the first again; its ends are already in.
  const hn = n - far + 1;
  if (hn <= 2) { out.n = w >> 1; return out; }
  half.ensure(hn);
  const ha = half.a;
  let hw = 0;
  for (let i = far << 1, end = n << 1; i < end; i++) ha[hw++] = sa[i];
  ha[hw++] = x0; ha[hw++] = y0;
  k = dpKeep(ha, 0, hn, sq);
  for (let i = 1; i < hn - 1; i++) if (k[i]) { const i2 = i << 1; oa[w++] = ha[i2]; oa[w++] = ha[i2 + 1]; }
  out.n = w >> 1;
  return out;
}

/** Signed area of a ring (open) of pairs, as ringArea. */
export function ringAreaFlat(a: Pairs<Int32Array> | Pairs<Float64Array> | Int32Array | Float64Array, n = (a instanceof Int32Array || a instanceof Float64Array) ? a.length >> 1 : a.n): number {
  const c = (a instanceof Int32Array || a instanceof Float64Array) ? a : a.a;
  let s = 0;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const i2 = i << 1, j2 = j << 1;
    s += c[j2] * c[i2 + 1] - c[i2] * c[j2 + 1];
  }
  return s / 2;
}
