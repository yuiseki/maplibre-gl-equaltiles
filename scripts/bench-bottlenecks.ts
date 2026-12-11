/**
 * Stage-by-stage CPU bottleneck profiler across Vector Mercator, DEM Mercator, and Native HEALPix.
 * Fetches real EqualTiles once into memory, then times each pipeline stage with SHA-256 parity checks.
 *
 * Usage: npx tsx scripts/bench-bottlenecks.ts [vector|dem|healpix|all]
 */
import { createHash } from "node:crypto";
import { PMTiles } from "pmtiles";
import { EqualTilesArchive, decodeFlat, decodeVectorTile, type EqualTilesIndex } from "../src/archive.js";
import { DemArchive, demOrderFor, heightsOf, inflateRaw, parseHpxd, predictChild, terrariumOf } from "../src/dem.js";
import { lonLatToPlane } from "../src/healpix-crs.js";
import { encodeMvt, type FlatMvtFeature } from "../src/mvt.js";
import { flipLayers } from "../src/native.js";
import { encodePng } from "../src/png.js";
import { projectTile, renderTile } from "../src/projected.js";
import { cellOf, locToXYF, type HpxXYF } from "../src/vendor/healpix.js";

const mode = process.argv[2] ?? "all";
const ms = (v: number) => `${v.toFixed(1).padStart(7)} ms`;
const pct = (part: number, total: number) => `${((100 * part) / Math.max(total, 1e-6)).toFixed(1).padStart(5)}%`;

async function fetchIndex(url: string): Promise<EqualTilesIndex> {
  const b = new Uint8Array(await (await fetch(`${url}/index.json`)).arrayBuffer());
  const text = b[0] === 0x1f && b[1] === 0x8b
    ? await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream("gzip"))).text()
    : new TextDecoder().decode(b);
  return JSON.parse(text) as EqualTilesIndex;
}

function makeMemoryReader(url: string) {
  const mem = new Map<string, Uint8Array | undefined>();
  const pms = new Map<number, PMTiles>();
  const read = async (f: number, o: number, x: number, y: number) => {
    const k = `${f}/${o}/${x}/${y}`;
    if (!mem.has(k)) {
      if (!pms.has(f)) pms.set(f, new PMTiles(`${url}/face${f}.pmtiles`));
      const r = await pms.get(f)!.getZxy(o, x, y);
      mem.set(k, r ? new Uint8Array(r.data) : undefined);
    }
    return mem.get(k);
  };
  return { mem, read };
}

async function benchVector() {
  console.log("\n=== 1. Vector Mercator (z10 Tokyo 4x3 tiles) ===");
  const z = 10, n = 2 ** z;
  const cx = Math.floor(((139.7671 + 180) / 360) * n);
  const cy = Math.floor(((1 - Math.log(Math.tan(Math.PI / 4 + (35.6812 * Math.PI) / 360)) / Math.PI) / 2) * n);
  const view: [number, number, number][] = [];
  for (let dy = -1; dy <= 1; dy++) for (let dx = -2; dx <= 1; dx++) view.push([z, cx + dx, cy + dy]);

  const bundles: [string, Record<string, unknown>][] = [
    ["https://tiles.equaltiles.org/osm-world-base-mlt", { layerMaxOrder: { earth: 9 } }],
    ["https://tiles.equaltiles.org/osm-world-plus", { layerMaxOrder: { landuse: 10 }, layerMinOrder: { landuse: 6 } }],
  ];

  for (const [url, opts] of bundles) {
    const name = url.split("/").pop()!;
    const index = await fetchIndex(url);
    const { mem, read } = makeMemoryReader(url);
    // Warm raw bytes into memory
    const warm = new EqualTilesArchive(url, { ...opts, index, readTile: read });
    await Promise.all(view.map(([a, b, c]) => warm.mercatorTile(a, b, c)));

    // SHA-256 + full end-to-end median (3 runs)
    const sha = createHash("sha256");
    const runs: number[] = [];
    for (let r = 0; r < 3; r++) {
      const a = new EqualTilesArchive(url, { ...opts, index, readTile: read });
      const t0 = performance.now();
      for (const [tz, tx, ty] of view) {
        const bytes = await a.mercatorTile(tz, tx, ty);
        if (r === 0) sha.update(bytes);
      }
      runs.push(performance.now() - t0);
    }
    runs.sort((a, b) => a - b);

    // Stage breakdown: decodeFlat, projectTile, renderTile, encodeMvt
    let tDecode = 0, tProject = 0, tRender = 0, tEncode = 0;
    const projected = new Map<string, ReturnType<typeof projectTile>>();
    for (const [k, raw] of mem) {
      if (!raw) continue;
      const [f, o, ix, iy] = k.split("/").map(Number);
      let t = performance.now();
      const flat = decodeFlat(raw);
      tDecode += performance.now() - t;
      t = performance.now();
      const pt = projectTile(flat, o, { face: f, ix, iy });
      tProject += performance.now() - t;
      projected.set(k, pt);
    }
    const planner = new EqualTilesArchive(url, { ...opts, index, readTile: read });
    for (const [tz, tx, ty] of view) {
      const { order, tiles } = await planner.plan(tz, tx, ty);
      const layers = new Map<string, FlatMvtFeature[]>();
      const target = { z: tz, x: tx, y: ty, extent: 4096, buffer: 64, simplify: 1 };
      let t = performance.now();
      for (const npix of tiles) {
        const c = cellOf(order, npix);
        const pt = projected.get(`${c.face}/${order}/${c.ix}/${c.iy}`);
        if (pt) renderTile(pt, target, layers);
      }
      tRender += performance.now() - t;
      t = performance.now();
      encodeMvt([...layers].filter(([, f]) => f.length).map(([lname, features]) => ({ name: lname, extent: 4096, features })));
      tEncode += performance.now() - t;
    }
    const sum = tDecode + tProject + tRender + tEncode;
    console.log(`\n  [${name}] sha256=${sha.digest("hex").slice(0, 16)}  end-to-end median=${ms(runs[1])}  (src tiles=${mem.size})`);
    console.log(`    decodeFlat  : ${ms(tDecode)} (${pct(tDecode, sum)})`);
    console.log(`    projectTile : ${ms(tProject)} (${pct(tProject, sum)})`);
    console.log(`    renderTile  : ${ms(tRender)} (${pct(tRender, sum)})`);
    console.log(`    encodeMvt   : ${ms(tEncode)} (${pct(tEncode, sum)})`);
  }
}

async function benchDem() {
  console.log("\n=== 2. DEM Mercator (z12 Mt Fuji 3x3 tiles, 512px) ===");
  const url = "https://tiles.equaltiles.org/dem-world";
  const index = await fetchIndex(url);
  const { mem, read } = makeMemoryReader(url);
  const z = 12, n = 2 ** z;
  const cx = Math.floor(((138.73 + 180) / 360) * n);
  const s = Math.sin((35.36 * Math.PI) / 180);
  const cy = Math.floor((0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n);
  const view: [number, number, number][] = [];
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) view.push([z, cx + dx, cy + dy]);

  // Warm raw bytes
  await Promise.all(view.map(([tz, tx, ty]) => new DemArchive(read, Promise.resolve(index)).mercatorTile(tz, tx, ty)));

  // SHA-256 + full end-to-end median (3 runs)
  const sha = createHash("sha256");
  const runs: number[] = [];
  for (let r = 0; r < 3; r++) {
    const d = new DemArchive(read, Promise.resolve(index));
    const t0 = performance.now();
    for (const [tz, tx, ty] of view) {
      const png = await d.mercatorTile(tz, tx, ty);
      if (r === 0) sha.update(png);
    }
    runs.push(performance.now() - t0);
  }
  runs.sort((a, b) => a - b);

  // Stage breakdown on all cached raw DEM tiles (sorted by order)
  const entries = [...mem.entries()]
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => { const [f, o, ix, iy] = k.split("/").map(Number); return { k, f, o, ix, iy, raw: v! }; })
    .sort((a, b) => a.o - b.o);

  const root = index.rootOrder ?? 2;
  let tInflate = 0, tParse = 0, tPredictRounded = 0, tPredictSmooth = 0, tHeights = 0;
  let validMaskedCount = 0;
  const decoded = new Map<string, { fill: Float32Array; valid: Uint8Array | null }>();
  for (const e of entries) {
    let t = performance.now();
    const inf = await inflateRaw(e.raw);
    tInflate += performance.now() - t;
    t = performance.now();
    const parsed = parseHpxd(inf);
    tParse += performance.now() - t;
    const W = parsed.width;
    if (e.o <= root) {
      t = performance.now();
      const h = heightsOf(parsed, null);
      for (let i = 0; i < h.length; i++) if (Number.isNaN(h[i])) h[i] = 0;
      tHeights += performance.now() - t;
      decoded.set(e.k, { fill: h, valid: parsed.valid });
    } else {
      const parent = decoded.get(`${e.f}/${e.o - 1}/${e.ix >> 1}/${e.iy >> 1}`);
      if (!parent) continue;
      const child = (e.ix & 1) | ((e.iy & 1) << 1);
      t = performance.now();
      const pred = predictChild(parent.fill, W, child, 1 / parsed.div, parent.valid);
      tPredictRounded += performance.now() - t;
      t = performance.now();
      const h = heightsOf(parsed, pred);
      tHeights += performance.now() - t;
      if (parsed.valid) {
        validMaskedCount++;
        t = performance.now();
        const smooth = predictChild(parent.fill, W, child, 0);
        for (let i = 0; i < h.length; i++) if (!parsed.valid[i]) h[i] = smooth[i];
        tPredictSmooth += performance.now() - t;
      }
      decoded.set(e.k, { fill: h, valid: parsed.valid });
    }
  }

  // Stage breakdown on Mercator Pass 1 (locToXYF), Pass 2 (bilinear + terrarium), encodePng
  let tPass1 = 0, tPass2 = 0, tPng = 0;
  const W = index.width ?? 512, S = 512;
  for (const [tz, tx, ty] of view) {
    const k = demOrderFor(tz, ty, S, W, index.maxOrder, -1);
    const tilesPerFace = 2 ** k, N = tilesPerFace * W;
    const faces = new Uint8Array(S * S), gxs = new Float64Array(S * S), gys = new Float64Array(S * S);
    const xyf: HpxXYF = { face: 0, x: 0, y: 0 };
    let t = performance.now();
    for (let r = 0; r < S; r++) {
      const my = (ty + (r + 0.5) / S) / n, zz = Math.tanh(Math.PI * (1 - 2 * my));
      for (let c = 0; c < S; c++) {
        const mx = (tx + (c + 0.5) / S) / n;
        locToXYF(zz, (mx - 0.5) * 2 * Math.PI, xyf);
        const i = r * S + c;
        faces[i] = xyf.face; gxs[i] = xyf.x * N - 0.5; gys[i] = xyf.y * N - 0.5;
      }
    }
    tPass1 += performance.now() - t;

    const rgb = new Uint8Array(S * S * 3);
    t = performance.now();
    for (let i = 0; i < S * S; i++) {
      const gx = gxs[i], gy = gys[i], c0 = Math.floor(gx), r0 = Math.floor(gy), fx = gx - c0, fy = gy - r0;
      const g = decoded.get(`${faces[i]}/${k}/${Math.floor(c0 / W)}/${Math.floor(r0 / W)}`);
      const h = g ? g.fill[Math.max(0, Math.min(W - 1, r0 % W)) * W + Math.max(0, Math.min(W - 1, c0 % W))] * (1 - fx) * (1 - fy) : 0;
      terrariumOf(h, rgb, i * 3);
    }
    tPass2 += performance.now() - t;

    t = performance.now();
    encodePng(S, S, rgb);
    tPng += performance.now() - t;
  }

  const sum = tInflate + tParse + tPredictRounded + tPredictSmooth + tHeights + tPass1 + tPass2 + tPng;
  console.log(`\n  [dem-world] sha256=${sha.digest("hex").slice(0, 16)}  end-to-end median=${ms(runs[1])}  (src tiles=${entries.length}, masked=${validMaskedCount})`);
  console.log(`    inflateRaw      : ${ms(tInflate)} (${pct(tInflate, sum)})`);
  console.log(`    parseHpxd       : ${ms(tParse)} (${pct(tParse, sum)})`);
  console.log(`    predict (round) : ${ms(tPredictRounded)} (${pct(tPredictRounded, sum)})`);
  console.log(`    predict (smooth): ${ms(tPredictSmooth)} (${pct(tPredictSmooth, sum)})`);
  console.log(`    heightsOf       : ${ms(tHeights)} (${pct(tHeights, sum)})`);
  console.log(`    mercator pass1  : ${ms(tPass1)} (${pct(tPass1, sum)})`);
  console.log(`    mercator pass2  : ${ms(tPass2)} (${pct(tPass2, sum)})`);
  console.log(`    encodePng       : ${ms(tPng)} (${pct(tPng, sum)})`);
}

async function benchHealpix() {
  console.log("\n=== 3. Native HEALPix (Tokyo grid z15 buildings w/ wholeFeatures) ===");
  const url = "https://tiles.equaltiles.org/osm-world-buildings";
  const index = await fetchIndex(url);
  const { mem, read } = makeMemoryReader(url);
  const [u, v] = lonLatToPlane(139.7671, 35.6812);
  const z = 15, n = 2 ** (z - 3), cx = Math.floor(u * n), cy = Math.floor((1 - v) * n);
  const view: [number, number, number][] = [];
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) view.push([z, cx + dx, cy + dy]);

  const warm = new EqualTilesArchive(url, { index, wholeFeatures: true, readTile: read });
  await Promise.all(view.map(([tz, tx, ty]) => warm.healpixTile(tz, tx, ty)));

  const sha = createHash("sha256");
  const runs: number[] = [];
  for (let r = 0; r < 3; r++) {
    const a = new EqualTilesArchive(url, { index, wholeFeatures: true, readTile: read });
    const t0 = performance.now();
    for (const [tz, tx, ty] of view) {
      const b = await a.healpixTile(tz, tx, ty);
      if (r === 0) sha.update(b);
    }
    runs.push(performance.now() - t0);
  }
  runs.sort((a, b) => a - b);

  let tDecodeObj = 0, tDecodeFlat = 0, tFlip = 0, tEncode = 0;
  for (const [, raw] of mem) {
    if (!raw) continue;
    let t = performance.now();
    const obj = decodeVectorTile(raw);
    tDecodeObj += performance.now() - t;
    t = performance.now();
    decodeFlat(raw);
    tDecodeFlat += performance.now() - t;
    t = performance.now();
    const flipped = flipLayers(obj);
    tFlip += performance.now() - t;
    t = performance.now();
    encodeMvt(flipped);
    tEncode += performance.now() - t;
  }
  console.log(`\n  [osm-world-buildings healpix] sha256=${sha.digest("hex").slice(0, 16)}  end-to-end median=${ms(runs[1])}  (src tiles=${mem.size})`);
  console.log(`    decodeVectorTile (obj) : ${ms(tDecodeObj)}`);
  console.log(`    decodeFlat (flat ref)  : ${ms(tDecodeFlat)}`);
  console.log(`    flipLayers             : ${ms(tFlip)}`);
  console.log(`    encodeMvt              : ${ms(tEncode)}`);
}

if (mode === "all" || mode === "vector") await benchVector();
if (mode === "all" || mode === "dem") await benchDem();
if (mode === "all" || mode === "healpix") await benchHealpix();
