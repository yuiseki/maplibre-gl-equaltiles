/** One EqualTiles bundle: index.json plus face{f}.pmtiles, read by HTTP range requests. */
import { PMTiles } from "pmtiles";
import { decodeTile } from "@maplibre/mlt";
import { chooseOrder, coverBounds } from "./cover.js";
import { tileBounds } from "./mercator.js";
import { encodeMvt, type MvtFeature } from "./mvt.js";
import { projectTile, renderTile, type ProjectedTile, type SourceLayer } from "./projected.js";
import { cellOf } from "./vendor/healpix.js";
import { gridToTile } from "./healpix-crs.js";
import { flipToMvt } from "./native.js";

/** The catalog file of a bundle (SPEC.md section 7). */
export interface EqualTilesIndex {
  made?: string;
  source?: string;
  attribution?: string;
  layers?: string[];
  format?: string;
  kind?: string;
  minOrder: number;
  maxOrder: number;
  extent?: number;
  faces: { face: number; file: string; tiles?: number; bytes?: number }[];
}

/** Returns the raw (decompressed) bytes of a tile, or undefined if the archive has none. */
export type RawTileReader = (face: number, order: number, ix: number, iy: number) => Promise<Uint8Array | undefined>;

export interface ArchiveOptions {
  /** Shift the chosen HEALPix order: +1 fetches finer tiles (sharper, 4x the tiles). Default 0. */
  orderOffset?: number;
  /** Give up and return an empty tile when one Mercator tile needs more source tiles than this. Default 32. */
  maxSourceTiles?: number;
  /** Decoded source tiles kept in memory. Default 256. */
  cacheSize?: number;
  /** Output tile extent. Default 4096. */
  extent?: number;
  /** Clip buffer in output units. Default 64. */
  buffer?: number;
  /**
   * Deepest order that holds each layer, for bundles that stop a layer early. Deeper zooms take
   * that layer from the coarser tiles. The OSM base bundle has `earth` only up to order 9:
   * `{ earth: 9 }`. Layers not listed are read at the chosen order.
   */
  layerMaxOrder?: Record<string, number>;
  /** Replaces the PMTiles reader, for tests or other storage. */
  readTile?: RawTileReader;
  /** Replaces fetching index.json. */
  index?: EqualTilesIndex;
}

/** Decodes an MLT tile into the shape reprojectLayers takes. */
export function decodeMlt(bytes: Uint8Array): SourceLayer[] {
  return decodeTile(bytes).map((table) => ({
    name: table.name,
    extent: table.extent,
    features: table.getFeatures().map((f) => ({
      id: f.id,
      type: f.geometry.type as number,
      parts: f.geometry.coordinates,
      properties: f.properties,
    })),
  }));
}

export class EqualTilesArchive {
  readonly baseUrl: string;
  private readonly opts: Required<Omit<ArchiveOptions, "readTile" | "index" | "layerMaxOrder">>;
  private readonly layerMaxOrder: Record<string, number>;
  private readonly readTile: RawTileReader;
  private indexPromise: Promise<EqualTilesIndex>;
  private readonly faces = new Map<number, PMTiles>();
  private readonly cache = new Map<string, Promise<ProjectedTile | null>>();

  constructor(baseUrl: string, options: ArchiveOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.opts = {
      orderOffset: options.orderOffset ?? 0,
      maxSourceTiles: options.maxSourceTiles ?? 32,
      cacheSize: options.cacheSize ?? 256,
      extent: options.extent ?? 4096,
      buffer: options.buffer ?? 64,
    };
    this.layerMaxOrder = options.layerMaxOrder ?? {};
    this.indexPromise = options.index
      ? Promise.resolve(options.index)
      : fetch(`${this.baseUrl}/index.json`).then((r) => {
          if (!r.ok) throw new Error(`EqualTiles: ${this.baseUrl}/index.json returned ${r.status}`);
          return r.json() as Promise<EqualTilesIndex>;
        });
    this.indexPromise.catch(() => { /* reported to whoever awaits it */ });
    this.readTile = options.readTile ?? ((face, order, ix, iy) => this.readFromPmtiles(face, order, ix, iy));
  }

  index(): Promise<EqualTilesIndex> {
    return this.indexPromise;
  }

  private async readFromPmtiles(face: number, order: number, ix: number, iy: number): Promise<Uint8Array | undefined> {
    const idx = await this.indexPromise;
    const entry = idx.faces.find((f) => f.face === face);
    if (!entry) return undefined;
    let pm = this.faces.get(face);
    if (!pm) { pm = new PMTiles(`${this.baseUrl}/${entry.file}`); this.faces.set(face, pm); }
    const r = await pm.getZxy(order, ix, iy);
    return r ? new Uint8Array(r.data) : undefined;
  }

  /**
   * One source tile moved into Mercator, cached (least recently used goes first). `layers` limits
   * which layers are kept (and is part of the cache key).
   */
  projectedTile(order: number, npix: number, layers?: string[]): Promise<ProjectedTile | null> {
    const key = `${order}/${npix}${layers ? "/" + layers.join(",") : ""}`;
    const hit = this.cache.get(key);
    if (hit) { this.cache.delete(key); this.cache.set(key, hit); return hit; }
    const c = cellOf(order, npix);
    const keep = layers ? (name: string) => layers.includes(name) : undefined;
    const p = this.readTile(c.face, order, c.ix, c.iy).then((b) => (b ? projectTile(decodeMlt(b), order, c, keep) : null));
    p.catch(() => this.cache.delete(key));
    this.cache.set(key, p);
    while (this.cache.size > this.opts.cacheSize) this.cache.delete(this.cache.keys().next().value!);
    return p;
  }

  /** The HEALPix order and tiles used for Mercator tile z/x/y. */
  async plan(z: number, x: number, y: number): Promise<{ order: number; tiles: number[] }> {
    const idx = await this.indexPromise;
    const b = tileBounds(z, x, y);
    const order = chooseOrder(z, (b.north + b.south) / 2, idx.minOrder, idx.maxOrder, this.opts.orderOffset);
    return { order, tiles: coverBounds(order, b) };
  }

  /** Builds Mercator tile z/x/y as MVT bytes. An empty array means nothing to draw. */
  async mercatorTile(z: number, x: number, y: number, signal?: AbortSignal): Promise<Uint8Array> {
    const { order, tiles } = await this.plan(z, x, y);
    if (tiles.length > this.opts.maxSourceTiles) return new Uint8Array(0);
    // Layers capped below the chosen order are read from coarser tiles.
    const capped = new Map<number, Set<string>>();
    for (const [name, max] of Object.entries(this.layerMaxOrder)) {
      if (max >= order) continue;
      if (!capped.has(max)) capped.set(max, new Set());
      capped.get(max)!.add(name);
    }
    // Main pass: every layer except the capped ones. Capped layers: one pass per cap order.
    const all = (await this.index()).layers;
    const cappedNames = new Set([...capped.values()].flatMap((v) => [...v]));
    const mainLayers = cappedNames.size && all ? all.filter((n) => !cappedNames.has(n)) : undefined;
    const passes: { order: number; tiles: number[]; layers?: string[] }[] = [{ order, tiles, layers: mainLayers }];
    const b = tileBounds(z, x, y);
    for (const [k, names] of capped) passes.push({ order: k, tiles: coverBounds(k, b), layers: [...names].sort() });

    const projected = await Promise.all(passes.map((p) => Promise.all(p.tiles.map((t) => this.projectedTile(p.order, t, p.layers)))));
    signal?.throwIfAborted();
    const layers = new Map<string, MvtFeature[]>();
    const target = { z, x, y, extent: this.opts.extent, buffer: this.opts.buffer };
    for (const list of projected) for (const pt of list) if (pt) renderTile(pt, target, layers);
    return encodeMvt([...layers].map(([name, features]) => ({ name, extent: this.opts.extent, features })));
  }

  /** Grid tile z/x/y of the HEALPix CRS (see healpix-crs.ts) as MVT bytes: the EqualTiles tile with y turned over. */
  async healpixTile(z: number, x: number, y: number, signal?: AbortSignal): Promise<Uint8Array> {
    const t = gridToTile(z, x, y);
    if (!t) return new Uint8Array(0);
    const raw = await this.readTile(t.face, t.order, t.ix, t.iy);
    signal?.throwIfAborted();
    return raw ? flipToMvt(decodeMlt(raw)) : new Uint8Array(0);
  }
}
