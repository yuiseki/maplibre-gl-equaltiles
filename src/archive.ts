/** One EqualTiles bundle: index.json plus face{f}.pmtiles, read by HTTP range requests. */
import { PMTiles } from "pmtiles";
import { BatchReader } from "./batch-reader.js";
import { decodeTile } from "@maplibre/mlt";
import { chooseOrder, coverBounds } from "./cover.js";
import { tileBounds } from "./mercator.js";
import { encodeMvt, type MvtFeature, type MvtLayer } from "./mvt.js";
import { mergePolygons, projectTile, renderTile, type ProjectedTile, type SourceLayer } from "./projected.js";
import { cellOf } from "./vendor/healpix.js";
import { GRID_ZOOM_OFFSET, gridToTile } from "./healpix-crs.js";
import { flipLayers } from "./native.js";
import { simplifyLine, simplifyRing } from "./simplify.js";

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
  /**
   * Zooms below the bundle's own range (Mercator z < minOrder + 2): build them from the coarsest
   * order anyway, merging many EqualTiles tiles into each Mercator tile. `layers` keeps only those
   * layers there (all by default). `false` leaves those zooms empty. Default `{ minZoom: 0 }`.
   */
  overview?: { minZoom?: number; layers?: string[] } | false;
  /** Douglas–Peucker tolerance in output units (extent 4096). Default 1. */
  simplify?: number;
  /** HTTP range requests in flight at once, per archive. Default 16. */
  maxRequests?: number;
  /** Total vertices kept in the cache of projected tiles (8 bytes each). Default 8 million. */
  cacheVertices?: number;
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
  private readonly opts: Required<Omit<ArchiveOptions, "readTile" | "index" | "layerMaxOrder" | "overview">>;
  private readonly overview: { minZoom: number; layers?: string[] } | false;
  private cachedVertices = 0;
  private readonly cacheSizes = new Map<string, number>();
  private readonly layerMaxOrder: Record<string, number>;
  private readonly readTile: RawTileReader;
  private indexPromise: Promise<EqualTilesIndex>;
  private readonly faces = new Map<number, BatchReader>();
  private readonly cache = new Map<string, Promise<ProjectedTile | null>>();

  constructor(baseUrl: string, options: ArchiveOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.opts = {
      orderOffset: options.orderOffset ?? 0,
      maxSourceTiles: options.maxSourceTiles ?? 32,
      cacheSize: options.cacheSize ?? 256,
      extent: options.extent ?? 4096,
      buffer: options.buffer ?? 64,
      simplify: options.simplify ?? 1,
      maxRequests: options.maxRequests ?? 16,
      cacheVertices: options.cacheVertices ?? 8_000_000,
    };
    this.overview = options.overview === false ? false : { minZoom: options.overview?.minZoom ?? 0, layers: options.overview?.layers };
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
    let r = this.faces.get(face);
    if (!r) { r = new BatchReader(new PMTiles(`${this.baseUrl}/${entry.file}`), { maxRequests: this.opts.maxRequests }); this.faces.set(face, r); }
    return r.read(order, ix, iy);
  }

  /** Range requests made, bytes fetched and tiles read so far, over all faces. */
  requestStats(): { requests: number; bytes: number; tiles: number } {
    const s = { requests: 0, bytes: 0, tiles: 0 };
    for (const r of this.faces.values()) { s.requests += r.stats.requests; s.bytes += r.stats.bytes; s.tiles += r.stats.tiles; }
    return s;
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
    this.cache.set(key, p);
    p.then((pt) => {
      if (this.cache.get(key) !== p || !pt) return;
      this.cacheSizes.set(key, pt.vertices);
      this.cachedVertices += pt.vertices;
      this.evict();
    }, () => this.drop(key));
    this.evict();
    return p;
  }

  private drop(key: string): void {
    this.cache.delete(key);
    const v = this.cacheSizes.get(key);
    if (v !== undefined) { this.cachedVertices -= v; this.cacheSizes.delete(key); }
  }

  private evict(): void {
    while (this.cache.size > this.opts.cacheSize || (this.cachedVertices > this.opts.cacheVertices && this.cache.size > 1)) {
      this.drop(this.cache.keys().next().value!);
    }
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
    const idx = await this.index();
    const overview = z < idx.minOrder + 2;
    if (overview && (!this.overview || z < this.overview.minZoom)) return new Uint8Array(0);
    if (!overview && tiles.length > this.opts.maxSourceTiles) return new Uint8Array(0);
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
    const passes: { order: number; tiles: number[]; layers?: string[] }[] = [{ order, tiles, layers: overview && this.overview ? this.overview.layers ?? mainLayers : mainLayers }];
    const b = tileBounds(z, x, y);
    for (const [k, names] of capped) passes.push({ order: k, tiles: coverBounds(k, b), layers: [...names].sort() });

    const projected = await Promise.all(passes.map((p) => Promise.all(p.tiles.map((t) => this.projectedTile(p.order, t, p.layers)))));
    signal?.throwIfAborted();
    const layers = new Map<string, MvtFeature[]>();
    const target = { z, x, y, extent: this.opts.extent, buffer: this.opts.buffer, simplify: this.opts.simplify };
    for (const list of projected) for (const pt of list) if (pt) renderTile(pt, target, layers);
    return encodeMvt([...layers].map(([name, features]) => ({ name, extent: this.opts.extent, features: overview ? mergePolygons(features) : features })));
  }

  /** Grid tile z/x/y of the HEALPix CRS (see healpix-crs.ts) as MVT bytes: the EqualTiles tile with y turned over. */
  async healpixTile(z: number, x: number, y: number, signal?: AbortSignal): Promise<Uint8Array> {
    const idx = await this.index();
    const finest = idx.minOrder + GRID_ZOOM_OFFSET;
    if (z >= finest) {
      const t = gridToTile(z, x, y);
      if (!t) return new Uint8Array(0);
      const raw = await this.readTile(t.face, t.order, t.ix, t.iy);
      signal?.throwIfAborted();
      const layers = raw ? flipLayers(decodeMlt(raw)) : [];
      layers.push(faceLayer([{ face: t.face, a: 0, b: 0 }], 1));
      return encodeMvt(layers);
    }
    // Overview: the m x m grid tiles of the coarsest order under this one, shrunk into it. Grid tiles
    // above order 0 (z < 3) span several faces; the grid takes care of that.
    if (!this.overview || z < this.overview.minZoom) return new Uint8Array(0);
    const m = 2 ** (finest - z);
    const keep = this.overview.layers;
    const jobs: Promise<{ a: number; b: number; layers: MvtLayer[] } | null>[] = [];
    const cells: { face: number; a: number; b: number }[] = [];
    for (let b = 0; b < m; b++) for (let a = 0; a < m; a++) {
      const t = gridToTile(finest, x * m + a, y * m + b);
      if (!t) continue;
      cells.push({ face: t.face, a, b });
      jobs.push(this.readTile(t.face, t.order, t.ix, t.iy).then((raw) => (raw ? { a, b, layers: flipLayers(decodeMlt(raw).filter((l) => !keep || keep.includes(l.name))) } : null)));
    }
    const children = await Promise.all(jobs);
    signal?.throwIfAborted();
    const merged = new Map<string, MvtLayer>();
    for (const c of children) {
      if (!c) continue;
      for (const l of c.layers) {
        let out = merged.get(l.name);
        if (!out) { out = { name: l.name, extent: l.extent, features: [] }; merged.set(l.name, out); }
        const E = l.extent;
        for (const f of l.features)
          out.features.push({ ...f, geometry: f.geometry.map((part) => part.map(([px, py]) => [(c.a * E + px) / m, (c.b * E + py) / m] as [number, number])) });
      }
    }
    const out = [...merged.values()].map((l) => ({ ...l, features: mergePolygons(tidy(l.features, this.opts.simplify)) }));
    if (cells.length) out.push(faceLayer(cells, m));
    return encodeMvt(out);
  }
}

/**
 * The "healpix" layer of a HEALPix-CRS tile: the parts of the tile that lie on a base face, one
 * feature per face (property `face`). The plane outside the 12 faces is not the Earth; fill this
 * layer for the ocean instead of using a background colour.
 */
export const FACE_LAYER = "healpix";
function faceLayer(cells: { face: number; a: number; b: number }[], m: number): MvtLayer {
  const E = 4096, byFace = new Map<number, [number, number][][]>();
  for (const c of cells) {
    const x0 = Math.round((c.a * E) / m), x1 = Math.round(((c.a + 1) * E) / m), y0 = Math.round((c.b * E) / m), y1 = Math.round(((c.b + 1) * E) / m);
    // Clockwise in y-down coordinates = positive area = an outer ring for MVT.
    const ring: [number, number][] = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    if (!byFace.has(c.face)) byFace.set(c.face, []);
    byFace.get(c.face)!.push(ring);
  }
  return { name: FACE_LAYER, extent: E, features: [...byFace].map(([face, geometry]) => ({ type: 3 as const, geometry, properties: { face } })) };
}

/** Rounds, removes repeated points, simplifies, and drops specks (for shrunken overview tiles). */
function tidy(features: MvtFeature[], tol: number): MvtFeature[] {
  const out: MvtFeature[] = [];
  for (const f of features) {
    const geometry: [number, number][][] = [];
    let outerKept = false;
    for (const part of f.geometry) {
      const r: [number, number][] = [];
      for (const [x0, y0] of part) {
        const x = Math.round(x0), y = Math.round(y0), q = r[r.length - 1];
        if (!q || q[0] !== x || q[1] !== y) r.push([x, y]);
      }
      if (f.type === 3) {
        if (r.length > 1 && r[0][0] === r[r.length - 1][0] && r[0][1] === r[r.length - 1][1]) r.pop();
        const s = tol > 0 ? simplifyRing(r, tol) : r;
        let a = 0;
        for (let i = 0, j = s.length - 1; i < s.length; j = i++) a += s[j][0] * s[i][1] - s[i][0] * s[j][1];
        // Outer rings have positive area here (flipLayers); a hole whose outer ring was dropped goes too.
        const isOuter = a > 0;
        if (!isOuter && !outerKept) continue;
        const kept = s.length >= 3 && Math.abs(a / 2) >= Math.max(tol * tol, 0.5);
        if (isOuter) outerKept = kept;
        if (kept) geometry.push(s);
      } else if (f.type === 2) {
        const s = tol > 0 ? simplifyLine(r, tol) : r;
        if (s.length > 1) geometry.push(s);
      } else geometry.push(r);
    }
    if (geometry.length) out.push({ ...f, geometry });
  }
  return out;
}
