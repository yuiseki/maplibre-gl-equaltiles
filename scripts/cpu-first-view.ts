// CPU time to build the first view (z10 around Tokyo Station, 4x3 Mercator tiles, as MapLibre asks
// at 1024x768) per bundle, with the source tiles already in memory: decode, project, render+encode.
// Usage: tsx scripts/cpu-first-view.ts   (run with one CPU)
import { PMTiles } from "pmtiles";
import { EqualTilesArchive, decodeVectorTile } from "../src/archive.ts";
import { projectTile } from "../src/projected.ts";

const only = process.env.ONLY;
const bundles: [string, object][] = ([
  ["https://tiles.equaltiles.org/osm-world-base-mlt", { layerMaxOrder: { earth: 9 } }],
  ["https://tiles.equaltiles.org/osm-world-plus", { layerMaxOrder: { landuse: 10 }, layerMinOrder: { landuse: 6 } }],
] as [string, object][]).filter(([u]) => !only || u.includes(only));
const z = 10, n = 2 ** z;
const cx = Math.floor(((139.7671 + 180) / 360) * n), cy = Math.floor(((1 - Math.log(Math.tan(Math.PI / 4 + (35.6812 * Math.PI) / 360)) / Math.PI) / 2) * n);
const view: [number, number, number][] = [];
for (let dy = -1; dy <= 1; dy++) for (let dx = -2; dx <= 1; dx++) view.push([z, cx + dx, cy + dy]);

for (const [url, opts] of bundles) {
  const mem = new Map<string, Uint8Array | undefined>();
  const pms = new Map<number, PMTiles>();
  const fetchRaw = async (f: number, o: number, x: number, y: number) => {
    const k = `${f}/${o}/${x}/${y}`;
    if (!mem.has(k)) { if (!pms.has(f)) pms.set(f, new PMTiles(`${url}/face${f}.pmtiles`)); const r = await pms.get(f)!.getZxy(o, x, y); mem.set(k, r ? new Uint8Array(r.data) : undefined); }
    return mem.get(k);
  };
  const index = await (await fetch(`${url}/index.json`)).arrayBuffer().then(async (b) => {
    const u = new Uint8Array(b);
    const text = u[0] === 0x1f ? await new Response(new Blob([u]).stream().pipeThrough(new DecompressionStream("gzip"))).text() : new TextDecoder().decode(u);
    return JSON.parse(text);
  });
  // Fill memory with the network.
  const warm = new EqualTilesArchive(url, { ...opts, index, readTile: fetchRaw });
  await Promise.all(view.map(([a, b, c]) => warm.mercatorTile(a, b, c)));
  // A hash of the output, to check that a faster build gives the same bytes.
  {
    const { createHash } = await import("node:crypto");
    const a = new EqualTilesArchive(url, { ...opts, index, readTile: fetchRaw });
    const h = createHash("sha256");
    for (const [a1, b1, c1] of [...view, [8, 227, 100], [12, 3638, 1612], [14, 14552, 6451], [7, 113, 50]] as [number, number, number][]) h.update(await a.mercatorTile(a1, b1, c1));
    console.log(`  output sha256 ${h.digest("hex").slice(0, 16)}`);
  }
  // Whole build, from memory.
  const times: number[] = [], cpu: number[] = [];
  for (let i = 0; i < Number(process.env.REPEAT ?? 3); i++) {
    const a = new EqualTilesArchive(url, { ...opts, index, readTile: fetchRaw });
    const t = performance.now(), c = process.cpuUsage();
    for (const [a1, b1, c1] of view) await a.mercatorTile(a1, b1, c1);
    times.push(performance.now() - t);
    const d = process.cpuUsage(c); cpu.push((d.user + d.system) / 1000);
  }
  const med = (v: number[]) => [...v].sort((p, q) => p - q)[Math.floor(v.length / 2)];
  console.log(`  median wall ${med(times).toFixed(0)} ms, median CPU ${med(cpu).toFixed(0)} ms, min wall ${Math.min(...times).toFixed(0)} ms`);
  // Stages, over the source tiles read.
  let tDec = 0, tProj = 0, bytes = 0, feats = 0, verts = 0;
  for (const [k, raw] of mem) {
    if (!raw) continue;
    const [f, o, x, y] = k.split("/").map(Number);
    bytes += raw.length;
    let t = performance.now();
    const dec = decodeVectorTile(raw);
    tDec += performance.now() - t;
    for (const l of dec) for (const ft of l.features) { feats++; for (const p of ft.parts) verts += p.length; }
    t = performance.now();
    projectTile(dec, o, { face: f, ix: x, iy: y });
    tProj += performance.now() - t;
  }
  console.log(`${url.split("/").pop()}: ${mem.size} source tiles, ${(bytes / 1024).toFixed(0)} KiB, ${feats} features, ${verts} vertices`);
  console.log(`  whole build of ${view.length} Mercator tiles: ${times.map((t) => t.toFixed(0)).join(" / ")} ms;  decode ${tDec.toFixed(0)} ms, project ${tProj.toFixed(0)} ms (once each)`);
}
