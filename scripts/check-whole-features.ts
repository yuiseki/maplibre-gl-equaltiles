// For Mercator tiles around Tokyo Station: buildings drawn with and without reading neighbours.
import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { EqualTilesArchive } from "../src/archive.ts";
const url = process.argv[2] ?? "https://tiles.equaltiles.org/osm-world-buildings";
const on = new EqualTilesArchive(url, { wholeFeatures: true }), off = new EqualTilesArchive(url);
const z = 16, n = 2 ** z;
const cx = Math.floor(((139.7671 + 180) / 360) * n), cy = Math.floor(((1 - Math.log(Math.tan(Math.PI / 4 + (35.6812 * Math.PI) / 360)) / Math.PI) / 2) * n);
const count = (b: Uint8Array) => { const l = new VectorTile(new PbfReader(b)).layers.buildings; return l ? l.length : 0; };
let a = 0, c = 0;
for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
  const x = cx + dx, y = cy + dy;
  const [t1, t0] = await Promise.all([on.mercatorTile(z, x, y), off.mercatorTile(z, x, y)]);
  const p = (await on.plan(z, x, y)).tiles.length, q = (await off.plan(z, x, y)).tiles.length;
  const k1 = count(t1), k0 = count(t0); a += k1; c += k0;
  if (k1 !== k0) console.log(`${z}/${x}/${y}: with neighbours ${k1} (${p} source tiles), without ${k0} (${q})`);
}
console.log("total", a, c, on.requestStats?.());
