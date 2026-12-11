// Looks for spare bits in vertex coordinates of real tiles: coordinate range against the extent,
// and how the low bits are spread. Usage: tsx scripts/probe-vertex-bits.ts <bundle-url> z/x/y [face]
import { PMTiles } from "pmtiles";
import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader as Pbf } from "pbf";
const [url, zxy, face = "5"] = process.argv.slice(2);
const pm = new PMTiles(`${url}/face${face}.pmtiles`);
const [z, x, y] = zxy.split("/").map(Number);
const r = await pm.getZxy(z, x, y);
if (!r) throw new Error("missing tile");
const bytes = new Uint8Array(r.data);
if (bytes[0] !== 0x1a) { console.log("not MVT (first byte", bytes[0], "), probably MLT; skipping"); process.exit(0); }
const vt = new VectorTile(new Pbf(bytes));
for (const name of Object.keys(vt.layers)) {
  const l = vt.layers[name];
  let n = 0, min = Infinity, max = -Infinity, odd = 0, mod4 = 0, mod16 = 0;
  const keys = new Set<string>();
  for (let i = 0; i < l.length; i++) {
    const f = l.feature(i);
    Object.keys(f.properties).forEach((k) => keys.add(k));
    for (const ring of f.loadGeometry()) for (const p of ring) for (const v of [p.x, p.y]) {
      n++; min = Math.min(min, v); max = Math.max(max, v);
      if (v & 1) odd++; if (v % 4 === 0) mod4++; if (v % 16 === 0) mod16++;
    }
  }
  console.log(`${name}: extent ${l.extent}, ${l.length} features, ${n / 2} vertices, coords ${min}..${max}, odd ${(odd / n * 100).toFixed(1)}%, %4==0 ${(mod4 / n * 100).toFixed(1)}%, %16==0 ${(mod16 / n * 100).toFixed(1)}%, keys ${[...keys].slice(0, 12).join(",")}`);
}
