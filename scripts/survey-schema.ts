// What an EqualTiles vector bundle holds around a point: for each Norder, per layer the feature
// count, geometry types and every property key with a few example values.
// Usage: tsx scripts/survey-schema.ts <lon> <lat> [bundle base URL or local directory]
import { openSync, readSync } from "node:fs";
import { PMTiles, type Source, type RangeResponse } from "pmtiles";
import { decodeTile } from "@maplibre/mlt";
import { lonLatToNest, cellOf } from "../src/vendor/healpix.ts";

const lon = Number(process.argv[2] ?? 7.4246), lat = Number(process.argv[3] ?? 43.7384);
const base = process.argv[4] ?? "https://tiles.equaltiles.org/osm-world-base-mlt";
// A local archive, read with positioned reads.
class FileSource implements Source {
  fd: number;
  constructor(public path: string) { this.fd = openSync(path, "r"); }
  getKey() { return this.path; }
  async getBytes(offset: number, length: number): Promise<RangeResponse> {
    const buf = Buffer.alloc(length);
    const n = readSync(this.fd, buf, 0, length, offset);
    return { data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + n) };
  }
}
const open = (file: string) => new PMTiles(/^https?:/.test(base) ? `${base}/${file}` : new FileSource(`${base}/${file}`));
const archives = new Map<number, PMTiles>();
for (let order = 0; order <= 13; order++) {
  const { face, ix, iy } = cellOf(order, lonLatToNest(lon, lat, order));
  if (!archives.has(face)) archives.set(face, open(`face${face}.pmtiles`));
  const t = await archives.get(face)!.getZxy(order, ix, iy);
  if (!t) { console.log(`N${order}: no tile`); continue; }
  console.log(`N${order} face${face} ${ix},${iy}: ${t.data.byteLength} bytes`);
  for (const tb of decodeTile(new Uint8Array(t.data))) {
    const fs = tb.getFeatures();
    const types: Record<number, number> = {};
    const props = new Map<string, Set<string>>();
    let verts = 0;
    for (const f of fs) {
      types[f.geometry.type] = (types[f.geometry.type] ?? 0) + 1;
      verts += JSON.stringify(f.geometry.coordinates ?? "").split(",").length / 2;
      for (const [k, v] of Object.entries(f.properties ?? {})) {
        if (!props.has(k)) props.set(k, new Set());
        const s = props.get(k)!;
        if (s.size < 6) s.add(String(v));
      }
    }
    console.log(`  ${tb.name}: n=${fs.length} types=${JSON.stringify(types)} ~verts=${Math.round(verts)}`);
    for (const [k, s] of props) console.log(`    ${k}: ${[...s].join(" | ")}`);
  }
}
