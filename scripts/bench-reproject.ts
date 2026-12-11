// CPU time to build the tiles of one view, Mercator (reprojected) against the HEALPix CRS (native),
// with the source tiles already in memory: what is left is decode, reprojection and encode. The
// source tiles are read once from tiles.equaltiles.org and kept in BENCH_CACHE (default: a folder in
// the system temp dir). PROFILE=mercator (or healpix) adds the functions that took the most time, by self time.
// HASHES=<file> checks every tile against the hashes in that file (writes it when missing), to
// show a faster build makes the same bytes.
// Usage: tsx scripts/bench-reproject.ts [runs]   (run on one CPU for comparable numbers)
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "node:inspector/promises";
import { createHash } from "node:crypto";
import { PMTiles } from "pmtiles";
import { EqualTilesArchive, type ArchiveOptions, type EqualTilesIndex } from "../src/archive.ts";
import { FACE_METRES, GRID_ZOOM_OFFSET, lonLatToPlane } from "../src/healpix-crs.ts";

// As example/switch.ts (which pulls in the worker build): grid zoom minus Mercator zoom at `lat`.
const healpixZoomOffset = (lat: number) => Math.log2((2 ** GRID_ZOOM_OFFSET * FACE_METRES) / (2 * Math.PI * 6378137 * Math.cos((lat * Math.PI) / 180)));

const runs = Number(process.argv[2] ?? 5);
const cacheDir = process.env.BENCH_CACHE ?? join(tmpdir(), "equaltiles-bench-cache");
mkdirSync(cacheDir, { recursive: true });

// The bundles and options of example/main.ts.
const bundles: [string, string, ArchiveOptions][] = [
  ["base", "https://tiles.equaltiles.org/osm-world-base-mlt", { layerMaxOrder: { earth: 9 }, overview: { layers: ["earth"] } }],
  ["plus", "https://tiles.equaltiles.org/osm-world-plus", { layerMaxOrder: { landuse: 10 }, layerMinOrder: { landuse: 6 } }],
  ["buildings", "https://tiles.equaltiles.org/osm-world-buildings", { wholeFeatures: true, minZoom: 12, floorMinArea: 0 }],
];
// Mercator zoom and centre; the HEALPix view is the same place at the same ground scale.
const views: [string, number, number, number][] = [
  ["tokyo-z10", 10, 139.7671, 35.6812],
  ["tokyo-z13", 13, 139.7671, 35.6812],
  ["tokyo-z15.86", 15.86, 139.765344, 35.680504],
];
const W = 1024, H = 768, TILE = 512;

/** Mercator tiles of a W x H view (512 px tiles), capped at the bundle's maxzoom. */
function mercatorTiles(z: number, lng: number, lat: number, maxzoom: number): [number, number, number][] {
  const tz = Math.min(Math.floor(z), maxzoom), n = 2 ** tz, scale = 2 ** (z - tz) * TILE;
  const cx = ((lng + 180) / 360) * n, cy = ((1 - Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360)) / Math.PI) / 2) * n;
  const hx = W / 2 / scale, hy = H / 2 / scale, out: [number, number, number][] = [];
  for (let y = Math.floor(cy - hy); y <= Math.floor(cy + hy); y++) for (let x = Math.floor(cx - hx); x <= Math.floor(cx + hx); x++) out.push([tz, x, y]);
  return out;
}

/** Grid tiles of the same ground area in the HEALPix CRS (a square as wide as the view's diagonal: the view is turned 45°). */
function gridTiles(z: number, lng: number, lat: number, maxzoom: number): [number, number, number][] {
  const gz = z + healpixZoomOffset(lat), tz = Math.min(Math.floor(gz), maxzoom), n = 2 ** tz;
  const [u, v] = lonLatToPlane(lng, lat);
  const cx = (u / 2 ** GRID_ZOOM_OFFSET) * n, cy = ((1 - v) / 2 ** GRID_ZOOM_OFFSET) * n;
  const scale = 2 ** (gz - tz) * TILE, h = Math.hypot(W, H) / 2 / scale / Math.SQRT2, out: [number, number, number][] = [];
  for (let y = Math.floor(cy - h); y <= Math.floor(cy + h); y++) for (let x = Math.floor(cx - h); x <= Math.floor(cx + h); x++) out.push([tz, x, y]);
  return out;
}

async function readIndex(url: string): Promise<EqualTilesIndex> {
  const file = join(cacheDir, `${encodeURIComponent(url)}.index.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
  const u = new Uint8Array(await (await fetch(`${url}/index.json`)).arrayBuffer());
  const text = u[0] === 0x1f ? await new Response(new Blob([u]).stream().pipeThrough(new DecompressionStream("gzip"))).text() : new TextDecoder().decode(u);
  writeFileSync(file, text);
  return JSON.parse(text);
}

/** Source tiles from the disk cache, fetched on a miss; all of them kept in `mem` too. */
function diskReader(url: string, idx: EqualTilesIndex, mem: Map<string, Uint8Array | undefined>) {
  const pms = new Map<number, PMTiles>();
  return async (f: number, o: number, x: number, y: number) => {
    const k = `${f}/${o}/${x}/${y}`;
    if (mem.has(k)) return mem.get(k);
    const file = join(cacheDir, `${encodeURIComponent(url)}.${f}.${o}.${x}.${y}`);
    let b: Uint8Array | undefined;
    if (existsSync(file)) { const d = readFileSync(file); b = d.length ? new Uint8Array(d) : undefined; }
    else {
      const entry = idx.faces.find((e) => e.face === f);
      if (entry) {
        if (!pms.has(f)) pms.set(f, new PMTiles(`${url}/${entry.file}`));
        const r = await pms.get(f)!.getZxy(o, x, y);
        b = r ? new Uint8Array(r.data) : undefined;
      }
      writeFileSync(file, b ?? new Uint8Array(0));
    }
    mem.set(k, b);
    return b;
  };
}

// Self time per function over the profiled runs (PROFILE=mercator or PROFILE=healpix).
const self = new Map<string, number>();
const session = process.env.PROFILE ? new Session() : undefined;
if (session) { session.connect(); await session.post("Profiler.enable"); await session.post("Profiler.setSamplingInterval", { interval: 100 }); }

const hashes = new Map<string, string>();
const sha = (b: Uint8Array) => createHash("sha1").update(b).digest("hex");
console.log(`runs ${runs}; ms per view, median (tiles, output KiB)`);
console.log("view            bundle      mercator                 healpix");
const totals = { mercator: 0, healpix: 0 };
for (const [vname, z, lng, lat] of views) {
  for (const [bname, url, options] of bundles) {
    const idx = await readIndex(url), mem = new Map<string, Uint8Array | undefined>();
    const disk = diskReader(url, idx, mem);
    // Source tiles each mode reads (and their bytes), to compare how much one view needs.
    let used = new Map<string, number>();
    const read = async (f: number, o: number, x: number, y: number) => { const b = await disk(f, o, x, y); used.set(`${f}/${o}/${x}/${y}`, b?.byteLength ?? 0); return b; };
    const usage = () => { const u = used; used = new Map(); return { n: u.size, kib: [...u.values()].reduce((a, b) => a + b, 0) / 1024 }; };
    const mt = mercatorTiles(z, lng, lat, idx.maxOrder + 3), gt = gridTiles(z, lng, lat, idx.maxOrder + GRID_ZOOM_OFFSET);
    // ORDER_OFFSET=-0.5 picks orders as the HEALPix CRS does (rounded down); Mercator tiles only.
    const off = Number(process.env.ORDER_OFFSET ?? 0);
    const fresh = () => new EqualTilesArchive(url, { ...options, orderOffset: off, index: idx, readTile: read });
    // Fill the cache (network on the first run of the script).
    await Promise.all(mt.map(([a, b, c]) => fresh().mercatorTile(a, b, c)));
    const mu = usage();
    await Promise.all(gt.map(([a, b, c]) => fresh().healpixTile(a, b, c)));
    const hu = usage();
    for (const [a, b, c] of mt) hashes.set(`${bname}/m/${a}/${b}/${c}`, sha(await fresh().mercatorTile(a, b, c)));
    for (const [a, b, c] of gt) hashes.set(`${bname}/h/${a}/${b}/${c}`, sha(await fresh().healpixTile(a, b, c)));
    const time = async (healpix: boolean) => {
      const ms: number[] = [];
      let bytes = 0;
      for (let r = 0; r < runs; r++) {
        const a = fresh(), t = performance.now();
        // One after the other, as one worker does; the archive's caches start empty each run.
        bytes = 0;
        for (const [tz, x, y] of healpix ? gt : mt) bytes += (await (healpix ? a.healpixTile(tz, x, y) : a.mercatorTile(tz, x, y))).byteLength;
        ms.push(performance.now() - t);
      }
      ms.sort((p, q) => p - q);
      return { ms: ms[Math.floor(ms.length / 2)], kib: bytes / 1024 };
    };
    const profiled = async (healpix: boolean) => {
      const on = session && process.env.PROFILE === (healpix ? "healpix" : "mercator");
      if (on) await session.post("Profiler.start");
      const r = await time(healpix);
      if (on) { const { profile } = await session.post("Profiler.stop"); addProfile(profile); }
      return r;
    };
    const m = await profiled(false), h = await profiled(true);
    totals.mercator += m.ms; totals.healpix += h.ms;
    const cell = (r: { ms: number; kib: number }, n: number) => `${r.ms.toFixed(1).padStart(7)} ms (${String(n).padStart(3)}, ${r.kib.toFixed(0).padStart(5)} KiB)`;
    console.log(vname.padEnd(15), bname.padEnd(10), cell(m, mt.length), "  ", cell(h, gt.length));
    console.log("".padEnd(26), `reads ${mu.n} source tiles (${mu.kib.toFixed(0)} KiB)`.padEnd(32), `reads ${hu.n} (${hu.kib.toFixed(0)} KiB)`);
  }
}
console.log("total".padEnd(26), `${totals.mercator.toFixed(1).padStart(7)} ms`, " ".repeat(20), `${totals.healpix.toFixed(1).padStart(7)} ms`);

if (process.env.HASHES) {
  const file = process.env.HASHES;
  if (!existsSync(file)) { writeFileSync(file, JSON.stringify(Object.fromEntries(hashes), null, 1)); console.log(`wrote ${hashes.size} hashes to ${file}`); }
  else {
    const want = JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
    const bad = [...hashes].filter(([k, v]) => want[k] !== v).map(([k]) => k);
    console.log(bad.length ? `DIFFERENT: ${bad.length} of ${hashes.size} tiles: ${bad.slice(0, 8).join(" ")}` : `same bytes: all ${hashes.size} tiles`);
  }
}

function addProfile(p: { nodes: { id: number; callFrame: { functionName: string; url: string; lineNumber: number }; }[]; samples?: number[]; timeDeltas?: number[] }) {
  const byId = new Map(p.nodes.map((n) => [n.id, n]));
  (p.samples ?? []).forEach((id, i) => {
    const cf = byId.get(id)!.callFrame;
    const k = `${cf.functionName || "(anonymous)"} ${cf.url.replace(/^.*\//, "")}:${cf.lineNumber + 1}`;
    self.set(k, (self.get(k) ?? 0) + (p.timeDeltas?.[i] ?? 0) / 1000);
  });
}
if (session) {
  const all = [...self.values()].reduce((a, b) => a + b, 0);
  console.log(`\nself time, top 25 of ${all.toFixed(0)} ms`);
  for (const [k, v] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(`${v.toFixed(0).padStart(7)} ms ${((100 * v) / all).toFixed(1).padStart(5)} %  ${k}`);
}
