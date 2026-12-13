/** One EqualTiles bundle: index.json plus face{f}.pmtiles, read by HTTP range requests. */
import type { DemOptions } from "./dem.js";
import { PMTiles } from "pmtiles";
import { BatchReader } from "./batch-reader.js";
import { decodeTile } from "@maplibre/mlt";
import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { chooseOrder, coverBounds } from "./cover.js";
import { tileBounds, type LonLatBounds } from "./mercator.js";
import { encodeMvt, type EncodableLayer, type FlatMvtFeature, type MvtFeature, type MvtLayer } from "./mvt.js";
import { Pairs, clipLineFlat, clipRingFlat, ringAreaFlat } from "./flatgeom.js";
import { mergePolygons, projectTile, renderTile, type ProjectedTile, type SourceLayer } from "./projected.js";
import { cellOf } from "./vendor/healpix.js";
import { GRID_ZOOM_OFFSET, gridToTile } from "./healpix-crs.js";
import { flipFlatLayers, flipLayers, type FlatMvtLayer } from "./native.js";
import { decodeMltFlat, decodeMvtFlat, type FlatLayer } from "./flat.js";
import { simplifyLine, simplifyRing } from "./simplify.js";
import { stitchFlatFeatures } from "./stitch.js";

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
  /** Elevation bundles: tiles from this order down hold differences from the parent. */
  rootOrder?: number;
  /** Elevation and raster bundles: tile width in pixels. */
  width?: number;
}

/** Returns the raw (decompressed) bytes of a tile, or undefined if the archive has none. */
export type RawTileReader = (face: number, order: number, ix: number, iy: number) => Promise<Uint8Array | undefined>;

export interface ArchiveOptions {
  /**
   * Shift of the chosen HEALPix order. Default -0.5: the matching order rounded down, as the HEALPix
   * page does. 0 rounds to the nearest (4x the tiles on half the zooms); +1 fetches finer tiles.
   */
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
   * Shallowest HEALPix order that holds each layer (the plus bundle keeps landuse at orders 6-10).
   * At zooms whose order is coarser, the layer is read from tiles of that order, merged, and only
   * its large polygons are kept (`floorMinArea`). Skipped where that needs more than `floorMaxTiles`
   * tiles.
   */
  layerMinOrder?: Record<string, number>;
  /** Most tiles read for a layerMinOrder layer in one Mercator tile. Default 64. */
  floorMaxTiles?: number;
  /** Smallest polygon kept from a layerMinOrder layer read finer than the zoom, in square pixels (512 px tiles). Default 36. */
  floorMinArea?: number;
  /**
   * Zooms below the bundle's own range (Mercator z < minOrder + 2): build them from the coarsest
   * order anyway, merging many EqualTiles tiles into each Mercator tile. `layers` keeps only those
   * layers there (all by default). `false` leaves those zooms empty, except one zoom below the
   * range, which is drawn from the coarsest tiles directly while it needs no more than
   * `maxSourceTiles` of them. Default `{ minZoom: 0 }`. Bundles that start finer than order 6 never
   * get an overview (the building bundles start at order 12: one would read millions of tiles).
   */
  overview?: { minZoom?: number; layers?: string[] } | false;
  /**
   * Draw the bundle from this Mercator zoom on, also below its own range (z < minOrder + 1), for
   * bundles without an overview such as the building bundles: those zooms read the coarsest order
   * (at most `floorMaxTiles` tiles) and keep only polygons of at least `floorMinArea` square
   * pixels, unmerged. Unset: the range starts at minOrder + 1.
   */
  minZoom?: number;
  /** Douglas–Peucker tolerance in output units (extent 4096). Default 1. */
  simplify?: number;
  /** Stitch exactly matching line paths and polygon shells within each Mercator tile. Default false. */
  stitchFeatures?: boolean;
  /** HTTP range requests in flight at once, per archive. Default 16. */
  maxRequests?: number;
  /** Total vertices kept in the cache of projected tiles (8 bytes each). Default 8 million. */
  cacheVertices?: number;
  /**
   * The bundle stores each feature whole in one tile (the one holding its centroid), so features
   * reach into neighbouring tiles, as in the EqualTiles building bundles. Then every output tile also
   * takes what reaches in from its neighbours, and clips it. Default false (base maps are cut at
   * tile edges, and reading neighbours would only cost).
   */
  wholeFeatures?: boolean;
  /** Bytes of finished Mercator tiles kept (prefetched tiles wait here). Default 64 MiB. */
  cacheTileBytes?: number;
  /** Elevation bundles (`kind: "raster-dem"`): size of the Terrarium tiles made, and caches. */
  dem?: DemOptions;
  /**
   * Order among bundles, for the protocol: a bundle's tiles start only when no bundle with a smaller
   * number has tiles waiting or downloading (base map 0, then green areas, buildings, elevation).
   * Bundles with the same number load together. Default 0.
   */
  priority?: number;
  /** Options for particular bundles, by bundle URL; they override the options above for that bundle. */
  bundles?: Record<string, Omit<ArchiveOptions, "readTile" | "index" | "bundles">>;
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

/** Decodes an MVT tile into the same shape (MVT types 1/2/3 become MLT's multi types 3/4/5). */
export function decodeMvt(bytes: Uint8Array): SourceLayer[] {
  const vt = new VectorTile(new PbfReader(bytes));
  return Object.values(vt.layers).map((layer) => {
    const features = [];
    for (let i = 0; i < layer.length; i++) {
      const f = layer.feature(i);
      features.push({ id: f.id, type: f.type === 1 ? 3 : f.type === 2 ? 4 : f.type === 3 ? 5 : -1, parts: f.loadGeometry(), properties: f.properties as Record<string, unknown> });
    }
    return { name: layer.name, extent: layer.extent, features };
  });
}

/**
 * True for MLT, false for MVT. An MLT tile starts with a layer's length (a varint) and then its tag
 * 0x01; in MVT that byte is the first field tag of a layer (0x0a, 0x12, 0x1a, 0x22, 0x28, 0x78),
 * never 0x01.
 */
export function isMlt(bytes: Uint8Array): boolean {
  let i = 0;
  while (i < bytes.length && bytes[i] & 0x80) i++;
  return bytes[i + 1] === 0x01;
}

/** Decodes an EqualTiles tile, MLT or MVT. */
export function decodeVectorTile(bytes: Uint8Array): SourceLayer[] {
  if (bytes.length === 0) return [];
  return isMlt(bytes) ? decodeMlt(bytes) : decodeMvt(bytes);
}

/** Decodes an EqualTiles tile, MLT or MVT, into the flat form used inside (see flat.ts). */
export function decodeFlat(bytes: Uint8Array): FlatLayer[] {
  if (bytes.length === 0) return [];
  return isMlt(bytes) ? decodeMltFlat(bytes) : decodeMvtFlat(bytes);
}

/**
 * Polygons whose outer ring is smaller than `minArea` (output units squared) are dropped, with their
 * holes; other features are kept as they are.
 */
export function dropSmallPolygons<F extends MvtFeature | FlatMvtFeature>(features: F[], minArea: number): F[] {
  const out: F[] = [];
  for (const f of features) {
    if (f.type !== 3) { out.push(f); continue; }
    const geometry: F["geometry"][number][] = [];
    let keep = false;
    for (const ring of f.geometry) {
      let a: number;
      if (ring instanceof Int32Array) a = ringAreaFlat(ring);
      else {
        a = 0;
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
        a /= 2;
      }
      if (a > 0) keep = a >= minArea; // an outer ring (positive in y-down MVT coordinates)
      if (keep) geometry.push(ring);
    }
    if (geometry.length) out.push({ ...f, geometry } as F);
  }
  return out;
}

/** The overview setting in effect for a bundle starting at `minOrder` (see ArchiveOptions.overview). */
export function resolveOverview(option: ArchiveOptions["overview"], minOrder: number): { minZoom: number; layers?: string[] } | false {
  if (option === false || minOrder > 6) return false;
  return { minZoom: option?.minZoom ?? 0, layers: option?.layers };
}

/**
 * Bounds grown by 6 % of a HEALPix tile of `order` on every side: whole features (buildings) reach
 * that far out of the tile that stores them (about 70 m at order 12 in the building bundles).
 */
function widen(b: LonLatBounds, order: number): LonLatBounds {
  const side = (Math.sqrt(Math.PI / 3) / 2 ** order) * (180 / Math.PI); // tile width in degrees of latitude
  const m = 0.06 * side, lat = Math.max(Math.abs(b.north), Math.abs(b.south));
  const mLon = m / Math.max(Math.cos((lat * Math.PI) / 180), 0.01);
  return { west: Math.max(-180, b.west - mLon), east: Math.min(180, b.east + mLon), south: Math.max(-90, b.south - m), north: Math.min(90, b.north + m) };
}

/** Reads index.json, also when it is stored gzip-compressed without a Content-Encoding header. */
async function readIndex(url: string): Promise<EqualTilesIndex> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`EqualTiles: ${url} returned ${r.status}`);
  const buf = new Uint8Array(await r.arrayBuffer());
  let text: string;
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
    text = await new Response(stream).text();
  } else text = new TextDecoder().decode(buf);
  return JSON.parse(text) as EqualTilesIndex;
}

export class EqualTilesArchive {
  readonly baseUrl: string;
  private readonly opts: Required<Omit<ArchiveOptions, "readTile" | "index" | "layerMaxOrder" | "layerMinOrder" | "overview" | "bundles" | "dem" | "minZoom" | "priority">>;
  private readonly layerMinOrder: Record<string, number>;
  private readonly flipped = new Map<string, Promise<FlippedTile | null>>();
  /** Finished Mercator tiles, least recently used first. */
  private readonly built = new Map<string, Uint8Array>();
  private builtBytes = 0;
  /** Mercator tiles being built; aborted only when every caller that can abort has. */
  private readonly building = new Map<string, { promise: Promise<Uint8Array>; fetched: Promise<void>; ac: AbortController; waiters: number; pinned: boolean }>();
  /** Source tiles being read (not yet decoded), by projectedTile key. */
  private readonly reading = new Map<string, Promise<unknown>>();
  private overview: { minZoom: number; layers?: string[] } | false;
  private readonly overviewOption: ArchiveOptions["overview"];
  private readonly minZoom?: number;
  private cachedVertices = 0;
  private readonly cacheSizes = new Map<string, number>();
  private readonly layerMaxOrder: Record<string, number>;
  private readonly readTile: RawTileReader;
  private readonly indexPromise: Promise<EqualTilesIndex>;
  private loadedIndex?: EqualTilesIndex;
  private readonly faces = new Map<number, BatchReader>();
  private readonly cache = new Map<string, Promise<ProjectedTile | null>>();

  constructor(baseUrl: string, allOptions: ArchiveOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    const options: ArchiveOptions = { ...allOptions, ...(allOptions.bundles?.[this.baseUrl] ?? {}) };
    this.opts = {
      orderOffset: options.orderOffset ?? -0.5,
      maxSourceTiles: options.maxSourceTiles ?? 32,
      cacheSize: options.cacheSize ?? 256,
      extent: options.extent ?? 4096,
      buffer: options.buffer ?? 64,
      simplify: options.simplify ?? 1,
      stitchFeatures: options.stitchFeatures ?? false,
      maxRequests: options.maxRequests ?? 16,
      cacheVertices: options.cacheVertices ?? 8_000_000,
      wholeFeatures: options.wholeFeatures ?? false,
      cacheTileBytes: options.cacheTileBytes ?? 64 * 1024 * 1024,
      floorMaxTiles: options.floorMaxTiles ?? 64,
      floorMinArea: options.floorMinArea ?? 36,
    };
    this.overviewOption = options.overview;
    this.minZoom = options.minZoom;
    this.overview = false;
    this.layerMaxOrder = options.layerMaxOrder ?? {};
    this.layerMinOrder = options.layerMinOrder ?? {};
    this.indexPromise = (options.index
      ? Promise.resolve(options.index)
      : readIndex(`${this.baseUrl}/index.json`)).then((index) => {
      this.loadedIndex = index;
      return index;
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

  /** The stored bytes of one tile (decompressed as PMTiles says), or undefined if there is none. */
  readRaw(face: number, order: number, ix: number, iy: number): Promise<Uint8Array | undefined> {
    return this.readTile(face, order, ix, iy);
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
    const read = this.readTile(c.face, order, c.ix, c.iy);
    this.reading.set(key, read);
    const unread = () => { if (this.reading.get(key) === read) this.reading.delete(key); };
    read.then(unread, unread);
    const p = read.then((b) => (b ? projectTile(decodeFlat(b), order, c, keep) : null));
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

  /** Settles when the source tile of projectedTile(order, npix, layers) has been read. */
  private readDone(order: number, npix: number, layers?: string[]): Promise<unknown> {
    return this.reading.get(`${order}/${npix}${layers ? "/" + layers.join(",") : ""}`)?.catch(() => {}) ?? Promise.resolve();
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
    const order = this.orderFor(z, b, idx);
    return { order, tiles: coverBounds(order, this.opts.wholeFeatures ? widen(b, order) : b) };
  }

  private orderFor(z: number, b: LonLatBounds, idx: EqualTilesIndex, orderOffset = this.opts.orderOffset): number {
    return chooseOrder(z, (b.north + b.south) / 2, idx.minOrder, idx.maxOrder, orderOffset);
  }

  /** Wait for the shared index without keeping an aborted caller waiting for the network. */
  private waitForIndex(signal?: AbortSignal): Promise<EqualTilesIndex> {
    if (!signal) return this.indexPromise;
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      void this.indexPromise.then(resolve, reject).then(() => signal.removeEventListener("abort", abort));
    });
  }

  /**
   * Mercator tile z/x/y as MVT bytes (an empty array means nothing to draw). `onFetched` is called
   * once its source tiles have been read (before they are decoded and drawn), so a caller can let
   * other downloads start. See `shared` for the cache.
   */
  async mercatorTile(z: number, x: number, y: number, signal?: AbortSignal, onFetched?: () => void, orderOffset?: number): Promise<Uint8Array> {
    signal?.throwIfAborted();
    const idx = this.loadedIndex ?? await this.waitForIndex(signal);
    signal?.throwIfAborted();
    const b = tileBounds(z, x, y);
    const order = this.orderFor(z, b, idx, orderOffset);
    return this.shared(`${z}/${x}/${y}/${order}`, (s, f) => this.buildMercatorTile(z, x, y, b, idx, order, s, f), signal, onFetched);
  }

  /**
   * One output tile, built once: finished tiles are kept, and a request for a tile already being
   * built waits for that build. A build stops when all its callers have aborted; a caller without a
   * signal (a prefetch) keeps it going.
   */
  private shared(key: string, build: (signal: AbortSignal, fetched: () => void) => Promise<Uint8Array>, signal?: AbortSignal, onFetched?: () => void): Promise<Uint8Array> {
    const hit = this.built.get(key);
    if (hit) { this.built.delete(key); this.built.set(key, hit); onFetched?.(); return Promise.resolve(hit); }
    let job = this.building.get(key);
    if (!job) {
      const ac = new AbortController();
      let markFetched!: () => void;
      const fetched = new Promise<void>((r) => { markFetched = r; });
      const promise = build(ac.signal, markFetched).then((bytes) => { this.keep(key, bytes); return bytes; });
      promise.then(markFetched, markFetched);
      job = { promise, fetched, ac, waiters: 0, pinned: false };
      this.building.set(key, job);
      const done = () => { if (this.building.get(key) === job) this.building.delete(key); };
      promise.then(done, done);
    }
    const j = job;
    if (onFetched) void j.fetched.then(onFetched);
    if (!signal) { j.pinned = true; return j.promise; }
    if (signal.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    j.waiters++;
    return new Promise<Uint8Array>((resolve, reject) => {
      const onAbort = () => {
        j.waiters--;
        if (j.waiters === 0 && !j.pinned) {
          // Forget the build now, not when it settles: a request for the same tile in between (a drag
          // away and back) would join it and get its abort, and MapLibre leaves that tile empty.
          if (this.building.get(key) === j) this.building.delete(key);
          j.ac.abort();
        }
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      j.promise.then((b) => { signal.removeEventListener("abort", onAbort); j.waiters--; resolve(b); }, (e) => { signal.removeEventListener("abort", onAbort); j.waiters--; reject(e); });
    });
  }

  /** True if Mercator tile z/x/y is finished and kept. */
  hasMercatorTile(z: number, x: number, y: number, orderOffset?: number): boolean {
    if (!this.loadedIndex) return false;
    const order = this.orderFor(z, tileBounds(z, x, y), this.loadedIndex, orderOffset);
    return this.built.has(`${z}/${x}/${y}/${order}`);
  }

  private keep(key: string, bytes: Uint8Array): void {
    this.built.set(key, bytes);
    this.builtBytes += bytes.byteLength + 64;
    while (this.builtBytes > this.opts.cacheTileBytes && this.built.size > 1) {
      const [k, b] = this.built.entries().next().value!;
      this.built.delete(k);
      this.builtBytes -= b.byteLength + 64;
    }
  }

  private async buildMercatorTile(z: number, x: number, y: number, b: LonLatBounds, idx: EqualTilesIndex, order: number, signal: AbortSignal, fetched: () => void): Promise<Uint8Array> {
    const tiles = coverBounds(order, this.opts.wholeFeatures ? widen(b, order) : b);
    this.overview = resolveOverview(this.overviewOption, idx.minOrder);
    const overview = z < idx.minOrder + 2 && !!this.overview;
    if (overview && this.overview && z < this.overview.minZoom) return new Uint8Array(0);
    // Below the bundle's range without an overview: drawn only from minZoom on, large polygons only.
    const below = !overview && z < idx.minOrder + 1;
    if (below && (this.minZoom === undefined || z < this.minZoom || tiles.length > this.opts.floorMaxTiles)) return new Uint8Array(0);
    if (!overview && !below && tiles.length > this.opts.maxSourceTiles) return new Uint8Array(0);
    // Layers capped below the chosen order are read from coarser tiles.
    const capped = new Map<number, Set<string>>();
    for (const [name, max] of Object.entries(this.layerMaxOrder)) {
      if (max >= order) continue;
      if (!capped.has(max)) capped.set(max, new Set());
      capped.get(max)!.add(name);
    }
    // Layers that start below the chosen order ("floor" layers) are read from finer tiles.
    const floored = new Map<number, Set<string>>();
    for (const [name, min] of Object.entries(this.layerMinOrder)) {
      if (min <= order) continue;
      if (!floored.has(min)) floored.set(min, new Set());
      floored.get(min)!.add(name);
    }
    // Main pass: every layer except the capped and floor ones. Capped layers: one pass per cap order.
    const all = (await this.index()).layers;
    const cappedNames = new Set([...capped.values(), ...floored.values()].flatMap((v) => [...v]));
    const mainLayers = cappedNames.size && all ? all.filter((n) => !cappedNames.has(n)) : undefined;
    const passes: { order: number; tiles: number[]; layers?: string[] }[] = [{ order, tiles, layers: overview && this.overview ? this.overview.layers ?? mainLayers : mainLayers }];
    for (const [k, names] of capped) passes.push({ order: k, tiles: coverBounds(k, b), layers: [...names].sort() });
    const floorNames = new Set<string>();
    for (const [k, names] of floored) {
      const t = coverBounds(k, b);
      if (t.length > this.opts.floorMaxTiles) continue;
      passes.push({ order: k, tiles: t, layers: [...names].sort() });
      for (const n of names) floorNames.add(n);
    }

    const pending = passes.map((p) => Promise.all(p.tiles.map((t) => this.projectedTile(p.order, t, p.layers))));
    void Promise.all(passes.flatMap((p) => p.tiles.map((t) => this.readDone(p.order, t, p.layers)))).then(fetched);
    const projected = await Promise.all(pending);
    signal.throwIfAborted();
    const layers = new Map<string, FlatMvtFeature[]>();
    const target = { z, x, y, extent: this.opts.extent, buffer: this.opts.buffer, simplify: this.opts.simplify };
    for (const list of projected) for (const pt of list) if (pt) renderTile(pt, target, layers);
    // Floor layers: large polygons only (area in output units: (extent / 512 px)^2 per square pixel).
    const minArea = this.opts.floorMinArea * (this.opts.extent / 512) ** 2;
    const output: EncodableLayer[] = [];
    for (const [name, fragments] of layers) {
      const floor = floorNames.has(name);
      let features = floor || below ? dropSmallPolygons(fragments, minArea) : fragments;
      if (this.opts.stitchFeatures) {
        features = stitchFlatFeatures(features);
      }
      if (floor) features = mergePolygons(features);
      if (floor && below) features = dropSmallPolygons(features, minArea);
      if (overview) features = mergePolygons(features);
      if (features.length) output.push({ name, extent: this.opts.extent, features });
    }
    return encodeMvt(output);
  }

  /**
   * Grid tile z/x/y above the bundle's coarsest order, for a bundle without an overview (building
   * bundles): drawn from `minZoom` on, from the m x m tiles of that order under it (and, with
   * `wholeFeatures`, the ring of tiles around them), at most `floorMaxTiles` of them. Features are
   * kept as they are (not merged); polygons under `floorMinArea` square pixels are dropped.
   */
  private async gridTileBelow(z: number, x: number, y: number, finest: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (this.minZoom === undefined || z < this.minZoom) return new Uint8Array(0);
    const m = 2 ** (finest - z);
    if (m * m > this.opts.floorMaxTiles) return new Uint8Array(0);
    const r = this.opts.wholeFeatures ? 1 : 0, cells: { face: number; a: number; b: number }[] = [];
    const jobs: Promise<{ a: number; b: number; tile: FlippedTile | null }>[] = [];
    for (let b = -r; b < m + r; b++) for (let a = -r; a < m + r; a++) {
      const t = gridToTile(finest, x * m + a, y * m + b);
      if (!t) continue;
      if (a >= 0 && a < m && b >= 0 && b < m) cells.push({ face: t.face, a, b });
      jobs.push(this.flippedTile(t.face, t.order, t.ix, t.iy).then((tile) => ({ a, b, tile })));
    }
    const parts = await Promise.all(jobs);
    signal?.throwIfAborted();
    let layers: EncodableLayer[] = gatherCells(parts, m, this.opts.buffer);
    const minArea = this.opts.floorMinArea * (this.opts.extent / 512) ** 2;
    if (minArea > 0) layers = layers.map((l) => ({ ...l, features: dropSmallPolygons(l.features, minArea) })).filter((l) => l.features.length);
    if (cells.length) layers.push(faceLayer(cells, m));
    return encodeMvt(layers);
  }

  /** One source tile decoded, flipped to y-down, with per-feature bboxes, cached briefly. */
  private flippedTile(face: number, order: number, ix: number, iy: number): Promise<FlippedTile | null> {
    const key = `${face}/${order}/${ix}/${iy}`;
    const hit = this.flipped.get(key);
    if (hit) { this.flipped.delete(key); this.flipped.set(key, hit); return hit; }
    const p = this.readTile(face, order, ix, iy).then((b) => (b ? makeFlippedTile(flipFlatLayers(decodeFlat(b))) : null));
    p.catch(() => this.flipped.delete(key));
    this.flipped.set(key, p);
    while (this.flipped.size > 64) this.flipped.delete(this.flipped.keys().next().value!);
    return p;
  }

  /**
   * Grid tile z/x/y of the HEALPix CRS (see healpix-crs.ts) as MVT bytes: the EqualTiles tile with y
   * turned over. Kept and shared like Mercator tiles (`shared`).
   */
  healpixTile(z: number, x: number, y: number, signal?: AbortSignal, onFetched?: () => void): Promise<Uint8Array> {
    return this.shared(`healpix/${z}/${x}/${y}`, (s) => this.buildHealpixTile(z, x, y, s), signal, onFetched);
  }

  private async buildHealpixTile(z: number, x: number, y: number, signal?: AbortSignal): Promise<Uint8Array> {
    const idx = await this.index();
    const finest = idx.minOrder + GRID_ZOOM_OFFSET;
    if (z >= finest) {
      const t = gridToTile(z, x, y);
      if (!t) return new Uint8Array(0);
      let layers: EncodableLayer[];
      if (!this.opts.wholeFeatures) {
        const raw = await this.readTile(t.face, t.order, t.ix, t.iy);
        signal?.throwIfAborted();
        layers = raw ? flipFlatLayers(decodeFlat(raw)) : [];
      } else {
        // The tile and its neighbours on the same face; what reaches into this tile is kept, clipped.
        const n = 2 ** t.order, parts: { dx: number; dy: number; tile: FlippedTile | null }[] = [];
        await Promise.all([-1, 0, 1].flatMap((dy) => [-1, 0, 1].map(async (dx) => {
          const ix = t.ix + dx, iy = t.iy + dy;
          if (ix < 0 || iy < 0 || ix >= n || iy >= n) return;
          parts.push({ dx, dy, tile: await this.flippedTile(t.face, t.order, ix, iy) });
        })));
        signal?.throwIfAborted();
        layers = gatherNeighbours(parts, this.opts.buffer);
      }
      layers.push(faceLayer([{ face: t.face, a: 0, b: 0 }], 1));
      return encodeMvt(layers);
    }
    // Overview: the m x m grid tiles of the coarsest order under this one, shrunk into it. Grid tiles
    // above order 0 (z < 3) span several faces; the grid takes care of that.
    this.overview = resolveOverview(this.overviewOption, (await this.index()).minOrder);
    if (!this.overview) return this.gridTileBelow(z, x, y, finest, signal);
    if (z < this.overview.minZoom) return new Uint8Array(0);
    const m = 2 ** (finest - z);
    const keep = this.overview.layers;
    const jobs: Promise<{ a: number; b: number; layers: MvtLayer[] } | null>[] = [];
    const cells: { face: number; a: number; b: number }[] = [];
    for (let b = 0; b < m; b++) for (let a = 0; a < m; a++) {
      const t = gridToTile(finest, x * m + a, y * m + b);
      if (!t) continue;
      cells.push({ face: t.face, a, b });
      jobs.push(this.readTile(t.face, t.order, t.ix, t.iy).then((raw) => (raw ? { a, b, layers: flipLayers(decodeVectorTile(raw).filter((l) => !keep || keep.includes(l.name))) } : null)));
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

interface FlippedTile {
  layers: FlatMvtLayer[];
  /** Per layer: [x0, y0, x1, y1] bounding box per feature. */
  bboxes: Float32Array[];
}

function makeFlippedTile(layers: FlatMvtLayer[]): FlippedTile {
  const bboxes = layers.map((l) => {
    const nf = l.features.length;
    const bb = new Float32Array(nf << 2);
    for (let fi = 0; fi < nf; fi++) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      const geom = l.features[fi].geometry;
      for (let gi = 0; gi < geom.length; gi++) {
        const part = geom[gi];
        for (let i = 0; i < part.length; i += 2) {
          const x = part[i], y = part[i + 1];
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
      const o = fi << 2;
      bb[o] = x0; bb[o + 1] = y0; bb[o + 2] = x1; bb[o + 3] = y1;
    }
    return bb;
  });
  return { layers, bboxes };
}

const gatherShiftBuf = new Pairs(new Float64Array(1 << 10));

function roundPairsToInt32(p: Pairs<Float64Array>): Int32Array {
  const len = p.n << 1, src = p.a;
  const out = new Int32Array(len);
  for (let i = 0; i < len; i++) out[i] = Math.round(src[i]);
  return out;
}

/**
 * Moves the tiles under a grid tile (cell a, b of an m x m block, b down; -1 and m for neighbours)
 * into its own y-down coordinates and clips them to the tile plus `buffer`. Points are kept only
 * from the cells inside.
 */
function gatherCells(parts: { a: number; b: number; tile: FlippedTile | null }[], m: number, buffer: number): FlatMvtLayer[] {
  const out = new Map<string, FlatMvtLayer>();
  for (const p of parts) {
    if (!p.tile) continue;
    const inside = p.a >= 0 && p.a < m && p.b >= 0 && p.b < m;
    for (let li = 0; li < p.tile.layers.length; li++) {
      const l = p.tile.layers[li], bb = p.tile.bboxes[li];
      const E = l.extent, min = -buffer, max = E + buffer;
      const ox = p.a * E, oy = p.b * E, invM = 1 / m;
      const srcMinX = min * m - ox, srcMaxX = max * m - ox;
      const srcMinY = min * m - oy, srcMaxY = max * m - oy;
      let o = out.get(l.name);
      if (!o) { o = { name: l.name, extent: E, features: [] }; out.set(l.name, o); }
      for (let fi = 0, nf = l.features.length; fi < nf; fi++) {
        const f = l.features[fi];
        if (f.type === 1) {
          if (inside) {
            const geometry: Int32Array[] = new Array(f.geometry.length);
            for (let gi = 0; gi < f.geometry.length; gi++) {
              const part = f.geometry[gi], dst = new Int32Array(part.length);
              for (let i = 0; i < part.length; i += 2) {
                dst[i] = Math.round((part[i] + ox) * invM);
                dst[i + 1] = Math.round((part[i + 1] + oy) * invM);
              }
              geometry[gi] = dst;
            }
            o.features.push({ ...f, geometry });
          }
          continue;
        }
        const bo = fi << 2;
        if (bb[bo + 2] < srcMinX || bb[bo] > srcMaxX || bb[bo + 3] < srcMinY || bb[bo + 1] > srcMaxY) continue;
        const geometry: Int32Array[] = [];
        if (f.type === 2) {
          for (let gi = 0; gi < f.geometry.length; gi++) {
            const part = f.geometry[gi], n = part.length >> 1;
            gatherShiftBuf.ensure(n);
            const sa = gatherShiftBuf.a;
            for (let i = 0; i < part.length; i += 2) { sa[i] = (part[i] + ox) * invM; sa[i + 1] = (part[i + 1] + oy) * invM; }
            gatherShiftBuf.n = n;
            clipLineFlat(gatherShiftBuf, min, max, (piece) => { if (piece.n > 1) geometry.push(roundPairsToInt32(piece)); });
          }
        } else {
          let outerKept = false;
          for (let gi = 0; gi < f.geometry.length; gi++) {
            const part = f.geometry[gi], n = part.length >> 1;
            gatherShiftBuf.ensure(n);
            const sa = gatherShiftBuf.a;
            for (let i = 0; i < part.length; i += 2) { sa[i] = (part[i] + ox) * invM; sa[i + 1] = (part[i + 1] + oy) * invM; }
            gatherShiftBuf.n = n;
            const isOuter = ringAreaFlat(gatherShiftBuf) > 0;
            if (!isOuter && !outerKept) continue;
            const clipped = clipRingFlat(gatherShiftBuf, min, max);
            const kept = clipped.n >= 3;
            if (isOuter) outerKept = kept;
            if (kept) geometry.push(roundPairsToInt32(clipped));
          }
        }
        if (geometry.length) o.features.push({ ...f, geometry });
      }
    }
  }
  return [...out.values()].filter((l) => l.features.length);
}

/**
 * Joins a grid tile and its same-face neighbours (dx, dy in face cells, y up) into the grid tile's
 * own y-down coordinates, clipped to the tile plus `buffer`. Points are kept only from the tile itself.
 */
function gatherNeighbours(parts: { dx: number; dy: number; tile: FlippedTile | null }[], buffer: number): FlatMvtLayer[] {
  const out = new Map<string, FlatMvtLayer>();
  for (const p of parts) {
    if (!p.tile) continue;
    const isSelf = p.dx === 0 && p.dy === 0;
    for (let li = 0; li < p.tile.layers.length; li++) {
      const l = p.tile.layers[li], bb = p.tile.bboxes[li];
      const E = l.extent, ox = p.dx * E, oy = -p.dy * E, min = -buffer, max = E + buffer;
      const srcMinX = min - ox, srcMaxX = max - ox, srcMinY = min - oy, srcMaxY = max - oy;
      let o = out.get(l.name);
      if (!o) { o = { name: l.name, extent: E, features: [] }; out.set(l.name, o); }
      for (let fi = 0, nf = l.features.length; fi < nf; fi++) {
        const f = l.features[fi];
        if (f.type === 1) { if (isSelf) o.features.push(f); continue; }
        const bo = fi << 2;
        const x0 = bb[bo], y0 = bb[bo + 1], x1 = bb[bo + 2], y1 = bb[bo + 3];
        // Quick reject without allocating shifted coordinates.
        if (x1 < srcMinX || x0 > srcMaxX || y1 < srcMinY || y0 > srcMaxY) continue;
        // Fast path: feature in self tile already completely inside [min, max]^2 needs no shift or clip.
        if (isSelf && x0 >= min && x1 <= max && y0 >= min && y1 <= max) {
          o.features.push(f);
          continue;
        }
        const geometry: Int32Array[] = [];
        if (f.type === 2) {
          for (let gi = 0; gi < f.geometry.length; gi++) {
            const part = f.geometry[gi], n = part.length >> 1;
            gatherShiftBuf.ensure(n);
            const sa = gatherShiftBuf.a;
            for (let i = 0; i < part.length; i += 2) { sa[i] = part[i] + ox; sa[i + 1] = part[i + 1] + oy; }
            gatherShiftBuf.n = n;
            clipLineFlat(gatherShiftBuf, min, max, (piece) => { if (piece.n > 1) geometry.push(roundPairsToInt32(piece)); });
          }
        } else {
          // Rings in order: outer (positive area), then its holes. A hole whose outer ring is gone goes too.
          let outerKept = false;
          for (let gi = 0; gi < f.geometry.length; gi++) {
            const part = f.geometry[gi], n = part.length >> 1;
            gatherShiftBuf.ensure(n);
            const sa = gatherShiftBuf.a;
            for (let i = 0; i < part.length; i += 2) { sa[i] = part[i] + ox; sa[i + 1] = part[i + 1] + oy; }
            gatherShiftBuf.n = n;
            const isOuter = ringAreaFlat(gatherShiftBuf) > 0;
            if (!isOuter && !outerKept) continue;
            const clipped = clipRingFlat(gatherShiftBuf, min, max);
            const kept = clipped.n >= 3;
            if (isOuter) outerKept = kept;
            if (kept) geometry.push(roundPairsToInt32(clipped));
          }
        }
        if (geometry.length) o.features.push({ ...f, geometry });
      }
    }
  }
  return [...out.values()].filter((l) => l.features.length);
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
