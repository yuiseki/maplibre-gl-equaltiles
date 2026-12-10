// Build a few real Mercator tiles from the public bundle and list layer/kind values and timings.
import { EqualTilesArchive } from "../src/archive.ts";
import { PbfReader } from "pbf";
import { VectorTile } from "@mapbox/vector-tile";

const a = new EqualTilesArchive("https://tiles.equaltiles.org/osm-world-base-mlt");
const kinds = new Map<string, Map<string, number>>();
const keys = new Map<string, Set<string>>();
for (const [z, x, y] of [[6, 56, 25], [8, 227, 100], [10, 909, 403], [12, 3638, 1612], [14, 14552, 6451], [15, 29105, 12903]]) {
  const t = performance.now();
  const plan = await a.plan(z, x, y);
  const bytes = await a.mercatorTile(z, x, y);
  const dt = performance.now() - t;
  const vt = new VectorTile(new PbfReader(bytes));
  const counts = Object.fromEntries(Object.entries(vt.layers).map(([k, l]) => [k, l.length]));
  console.log(`z${z}/${x}/${y} order ${plan.order} src ${plan.tiles.length} ${(bytes.length / 1024).toFixed(0)}KiB ${dt.toFixed(0)}ms`, JSON.stringify(counts));
  for (const [name, l] of Object.entries(vt.layers)) for (let i = 0; i < l.length; i++) {
    const p = l.feature(i).properties;
    const k = `${p.kind}${p.kind_detail !== undefined ? "/" + p.kind_detail : ""}`;
    if (!kinds.has(name)) kinds.set(name, new Map());
    kinds.get(name)!.set(k, (kinds.get(name)!.get(k) ?? 0) + 1);
    if (!keys.has(name)) keys.set(name, new Set());
    for (const kk of Object.keys(p)) keys.get(name)!.add(kk);
  }
}
for (const [name, m] of kinds) {
  console.log(`\n## ${name} keys: ${[...keys.get(name)!].join(",")}`);
  console.log([...m].sort((p, q) => q[1] - p[1]).slice(0, 40).map(([k, n]) => `${k}:${n}`).join("  "));
}
