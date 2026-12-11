// Time to build Mercator tiles once the EqualTiles tiles are cached (CPU only, no network).
import { EqualTilesArchive } from "../src/archive.ts";
const a = new EqualTilesArchive("https://tiles.equaltiles.org/osm-world-base-mlt", { layerMaxOrder: { earth: 9 }, maxSourceTiles: 5000, cacheSize: 5000, overview: process.env.OVERVIEW_LAYERS ? { layers: process.env.OVERVIEW_LAYERS.split(",") } : undefined });
const tiles = process.argv.slice(2).map((s) => s.split("/").map(Number));
for (const [z, x, y] of tiles.length ? tiles : [[6, 56, 25], [8, 227, 100], [10, 909, 403], [12, 3638, 1612], [14, 14552, 6451], [4, 14, 6], [2, 3, 1], [0, 0, 0]]) {
  await a.mercatorTile(z, x, y);
  // neighbours reuse the same source tiles
  const t = performance.now(); const b = await a.mercatorTile(z, x, y); const dt = performance.now() - t;
  const t2 = performance.now(); if (z > 0) await a.mercatorTile(z, x + 1, y); const dn = performance.now() - t2;
  console.log(`z${z}/${x}/${y}: cached ${dt.toFixed(0)} ms, ${(b.length / 1024).toFixed(0)} KiB; east neighbour ${dn.toFixed(0)} ms (incl. any new fetch)`);
}
