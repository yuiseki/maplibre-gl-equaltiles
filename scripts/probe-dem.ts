// Decodes the elevation chain down to one place and prints heights and a check for stretch artefacts.
// Usage: tsx scripts/probe-dem.ts <lon> <lat> [maxOrder] [shift]
import { PMTiles } from "pmtiles";
import { lonLatToXYF } from "../src/vendor/healpix.js";
import { heightsOf, inflateRaw, parseHpxd } from "../src/dem.js";
const [lon, lat] = [Number(process.argv[2] ?? 138.7274), Number(process.argv[3] ?? 35.3606)];
const maxOrder = Number(process.argv[4] ?? 10), shift = Number(process.argv[5] ?? -0.25);
const base = process.env.DEM ?? "https://tiles.equaltiles.org/dem-world";
const f = lonLatToXYF(lon, lat);
const pm = new PMTiles(`${base}/face${f.face}.pmtiles`);
// Same as predictChild, with the alignment shift as a parameter.
function predict(parent: Float32Array, W: number, child: number, step: number): Float32Array {
  const out = new Float32Array(W * W), ox = (child & 1) * (W / 2), oy = (child >> 1) * (W / 2);
  for (let r = 0; r < W; r++) {
    const v = Math.min(W - 1, Math.max(0, oy + r / 2 + shift)), r0 = Math.floor(v), r1 = Math.min(W - 1, r0 + 1), fy = v - r0;
    for (let c = 0; c < W; c++) {
      const u = Math.min(W - 1, Math.max(0, ox + c / 2 + shift)), c0 = Math.floor(u), c1 = Math.min(W - 1, c0 + 1), fx = u - c0;
      const h = (parent[r0 * W + c0] * (1 - fx) + parent[r0 * W + c1] * fx) * (1 - fy) + (parent[r1 * W + c0] * (1 - fx) + parent[r1 * W + c1] * fx) * fy;
      out[r * W + c] = Number.isNaN(h) ? 0 : Math.round(h / step) * step;
    }
  }
  return out;
}
let H: Float32Array | null = null;
const raws = await Promise.all(Array.from({ length: maxOrder - 1 }, (_, i) => i + 2).map((k) => pm.getZxy(k, Math.floor(f.x * 2 ** k), Math.floor(f.y * 2 ** k))));
for (let k = 2; k <= maxOrder; k++) {
  const r = raws[k - 2];
  if (!r) { console.log(`order ${k}: missing`); break; }
  const t = parseHpxd(await inflateRaw(new Uint8Array(r.data)));
  const W = t.width;
  const child = (Math.floor(f.x * 2 ** k) & 1) | ((Math.floor(f.y * 2 ** k) & 1) << 1);
  H = heightsOf(t, k === 2 ? null : predict(H!, W, child, 1 / t.div));
  const col = Math.floor((f.x * 2 ** k % 1) * W), row = Math.floor((f.y * 2 ** k % 1) * W);
  // Second differences along x at even vs odd columns (a misaligned stretch shows up as a difference).
  let se = 0, so = 0, ne = 0, no = 0;
  for (let rr = 0; rr < W; rr++) for (let c = 1; c < W - 1; c++) {
    const a = H[rr * W + c - 1], b = H[rr * W + c], d = H[rr * W + c + 1];
    if (Number.isNaN(a + b + d)) continue;
    const s = Math.abs(a - 2 * b + d);
    if (c & 1) { so += s; no++; } else { se += s; ne++; }
  }
  let mx = -Infinity; for (let rr = row - 8; rr <= row + 8; rr++) for (let c = col - 8; c <= col + 8; c++) if (rr >= 0 && c >= 0 && rr < W && c < W) mx = Math.max(mx, H[rr * W + c]);
  // Valid pixels next to an invalid one (coast): their heights should look like a coast.
  const coast: number[] = [];
  for (let rr = 1; rr < W - 1; rr++) for (let c = 1; c < W - 1; c++) {
    const i = rr * W + c;
    if (Number.isNaN(H[i])) continue;
    if (Number.isNaN(H[i - 1]) || Number.isNaN(H[i + 1]) || Number.isNaN(H[i - W]) || Number.isNaN(H[i + W])) coast.push(H[i]);
  }
  coast.sort((p1, p2) => p1 - p2);
  if (coast.length) console.log(`  coast pixels ${coast.length}: p1 ${coast[Math.floor(coast.length * 0.01)]} median ${coast[coast.length >> 1]} p99 ${coast[Math.floor(coast.length * 0.99)]}`);
  console.log(`order ${k} v${t.version} tol ${t.tol} div ${t.div}: height ${H[row * W + col].toFixed(2)} m, max nearby ${mx.toFixed(2)} m; 2nd diff even ${(se / ne).toFixed(2)} odd ${(so / no).toFixed(2)}; valid ${t.valid ? t.q.length : "all"}`);
}
