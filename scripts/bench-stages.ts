// Where the time goes when one Mercator tile is built: network, MLT decode, coordinate transform,
// clipping and the rest of reprojection, MVT encode. Run with one CPU for comparable numbers.
import { PMTiles } from "pmtiles";
import { decodeMlt } from "../src/archive.ts";
import { chooseOrder, coverBounds } from "../src/cover.ts";
import { makeProjector, tileBounds } from "../src/mercator.ts";
import { encodeMvt, type MvtFeature } from "../src/mvt.ts";
import { reprojectLayers } from "../src/reproject.ts";
import { cellOf, xyfToLonLat } from "../src/vendor/healpix.ts";

const base = "https://tiles.equaltiles.org/osm-world-base-mlt";
const faces = new Map<number, PMTiles>();
const pmOf = (f: number) => { if (!faces.has(f)) faces.set(f, new PMTiles(`${base}/face${f}.pmtiles`)); return faces.get(f)!; };
const ms = (t: number) => `${t.toFixed(0).padStart(5)} ms`;

console.log("tile            src  net(par)  decode  transform  reproj-total  encode   vertices   out");
for (const [z, x, y] of [[4, 14, 6], [6, 56, 25], [8, 227, 100], [10, 909, 403], [12, 3638, 1612], [14, 14552, 6451]]) {
  const b = tileBounds(z, x, y);
  const order = chooseOrder(z, (b.north + b.south) / 2, 4, 12);
  const tiles = coverBounds(order, b);
  // warm the PMTiles directories so the network time is tile data only
  await Promise.all([...new Set(tiles.map((p) => cellOf(order, p).face))].map((f) => pmOf(f).getHeader()));
  let t = performance.now();
  const raw = await Promise.all(tiles.map((p) => { const c = cellOf(order, p); return pmOf(c.face).getZxy(order, c.ix, c.iy); }));
  const tNet = performance.now() - t;
  t = performance.now();
  const dec = raw.map((r) => (r ? decodeMlt(new Uint8Array(r.data)) : null));
  const tDec = performance.now() - t;
  // pure coordinate transform: every vertex HEALPix -> lon/lat -> Mercator, nothing else
  const proj = makeProjector(z, x, y, 4096); const ll = [0, 0]; const pp: [number, number] = [0, 0];
  let nv = 0; t = performance.now();
  dec.forEach((layers, i) => { if (!layers) return; const c = cellOf(order, tiles[i]), n = 2 ** order;
    for (const l of layers) for (const f of l.features) for (const part of f.parts) for (const v of part) {
      xyfToLonLat(c.face, (c.ix + v.x / l.extent) / n, (c.iy + v.y / l.extent) / n, ll); proj(ll[0], ll[1], pp); nv++; } });
  const tTr = performance.now() - t;
  t = performance.now();
  const out = new Map<string, MvtFeature[]>();
  dec.forEach((layers, i) => { if (!layers) return;
    for (const [k, v] of reprojectLayers(layers, order, cellOf(order, tiles[i]), { z, x, y, extent: 4096, buffer: 64 })) out.set(k, [...(out.get(k) ?? []), ...v]); });
  const tRep = performance.now() - t;
  t = performance.now();
  const mvt = encodeMvt([...out].map(([name, features]) => ({ name, extent: 4096, features })));
  const tEnc = performance.now() - t;
  const kb = raw.reduce((s, r) => s + (r ? r.data.byteLength : 0), 0) / 1024;
  console.log(`z${z}/${x}/${y}`.padEnd(16), String(tiles.length).padStart(3), ms(tNet), ms(tDec), ms(tTr), "  ", ms(tRep), "  ", ms(tEnc), String(nv).padStart(9), `${(mvt.length / 1024).toFixed(0)}KiB (in ${kb.toFixed(0)}KiB)`);
}
