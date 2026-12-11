// CPU of building DEM Mercator tiles around Mt Fuji, with the source tiles already in memory.
// Usage: tsx scripts/cpu-dem.ts [z]
import { EqualTilesArchive } from "../src/archive.js";
import { DemArchive } from "../src/dem.js";
const z = Number(process.argv[2] ?? 12);
const url = "https://tiles.equaltiles.org/dem-world";
const a = new EqualTilesArchive(url);
const raw = new Map<string, Uint8Array | undefined>();
const read = async (f: number, o: number, x: number, y: number) => {
  const k = `${f}/${o}/${x}/${y}`;
  if (!raw.has(k)) raw.set(k, await a.readRaw(f, o, x, y));
  return raw.get(k);
};
const n = 2 ** z, cx = Math.floor(((138.73 + 180) / 360) * n), s = Math.sin((35.36 * Math.PI) / 180);
const cy = Math.floor((0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n);
const view: [number, number, number][] = [];
for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) view.push([z, cx + dx, cy + dy]);
await Promise.all(view.map(([zz, x, y]) => new DemArchive(read, a.index()).mercatorTile(zz, x, y))); // warm the raw bytes
{
  const { createHash } = await import("node:crypto");
  const d = new DemArchive(read, a.index()), h = createHash("sha256");
  for (const [zz, x, y] of view) h.update(await d.mercatorTile(zz, x, y));
  console.log(`output sha256 ${h.digest("hex").slice(0, 16)}`);
}
for (let i = 0; i < 3; i++) {
  const d = new DemArchive(read, a.index());
  const t = performance.now();
  for (const [zz, x, y] of view) await d.mercatorTile(zz, x, y);
  const total = performance.now() - t;
  const t2 = performance.now();
  for (const [zz, x, y] of view) await d.mercatorTile(zz, x + 3, y); // decoded tiles partly cached
  console.log(`z${z}: 9 tiles from raw bytes ${total.toFixed(0)} ms (${(total / 9).toFixed(0)} ms each); 9 more nearby ${(performance.now() - t2).toFixed(0)} ms`);
}
