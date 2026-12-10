// Fetch one EqualTiles tile and print what is inside (layers, geometry types, properties).
import { PMTiles } from "pmtiles";
import { decodeTile } from "@maplibre/mlt";
import { lonLatToNest, cellOf } from "../src/vendor/healpix.ts";

const [lon, lat, order] = (process.argv.slice(2).map(Number).length === 3 ? process.argv.slice(2).map(Number) : [139.767, 35.681, 8]);
const base = "https://tiles.equaltiles.org/osm-world-base-mlt";
const npix = lonLatToNest(lon, lat, order);
const { face, ix, iy } = cellOf(order, npix);
console.log({ order, npix, face, ix, iy });
const pm = new PMTiles(`${base}/face${face}.pmtiles`);
const h = await pm.getHeader();
console.log("header", { tileType: h.tileType, tileCompression: h.tileCompression, minZoom: h.minZoom, maxZoom: h.maxZoom });
const meta = await pm.getMetadata();
console.log("metadata", JSON.stringify(meta).slice(0, 600));
const t = await pm.getZxy(order, ix, iy);
if (!t) { console.log("no tile"); process.exit(0); }
const tables = decodeTile(new Uint8Array(t.data));
for (const tb of tables) {
  const fs = tb.getFeatures();
  const types: Record<number, number> = {};
  for (const f of fs) types[f.geometry.type] = (types[f.geometry.type] ?? 0) + 1;
  console.log(tb.name, "extent", tb.extent, "n", fs.length, "types", types);
  console.log("  first", JSON.stringify(fs[0]?.properties), JSON.stringify(fs[0]?.geometry).slice(0, 200));
}
