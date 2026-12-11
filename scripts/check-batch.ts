// The batched reader must return the same bytes as PMTiles.getZxy, with fewer requests.
import { PMTiles } from "pmtiles";
import { BatchReader } from "../src/batch-reader.ts";
const url = "https://tiles.equaltiles.org/osm-world-base-mlt/face1.pmtiles";
const plain = new PMTiles(url), batch = new BatchReader(new PMTiles(url));
const want: [number, number, number][] = [];
for (let i = 0; i < 256; i++) want.push([4, i % 16, i >> 4]);
for (let i = 0; i < 64; i++) want.push([10, 500 + (i % 8), 392 + (i >> 3)]);
let t = performance.now();
const a = await Promise.all(want.map(([z, x, y]) => plain.getZxy(z, x, y).then((r) => (r ? new Uint8Array(r.data) : undefined))));
const tPlain = performance.now() - t;
t = performance.now();
const b = await Promise.all(want.map(([z, x, y]) => batch.read(z, x, y)));
const tBatch = performance.now() - t;
let same = 0, diff = 0;
a.forEach((x, i) => { const y = b[i]; if ((!x && !y) || (x && y && x.length === y.length && x.every((v, j) => v === y[j]))) same++; else diff++; });
console.log(`${want.length} tiles: same ${same}, different ${diff}; plain ${tPlain.toFixed(0)} ms, batched ${tBatch.toFixed(0)} ms in ${batch.stats.requests} requests (${(batch.stats.bytes / 1e6).toFixed(2)} MB for ${batch.stats.tiles} tiles)`);
