/** maplibregl.addProtocol handler: equaltiles://<bundle url>[/{z}/{x}/{y}] */
import { resolveOverview, type ArchiveOptions, type EqualTilesArchive } from "./archive.js";
import { LocalBackend, WorkerBackend, type Backend, type WorkerLike } from "./backend.js";
import { GRID_ZOOM_OFFSET, planeToLonLat } from "./healpix-crs.js";

export interface RequestParameters {
  url: string;
}

export interface ProtocolOptions extends Omit<ArchiveOptions, "readTile" | "index"> {
  /** Protocol name in URLs. Default "equaltiles". */
  scheme?: string;
  /**
   * Web Workers that build the tiles. 0 builds them in this thread. Default: 1 where workers exist
   * and a worker factory is available, else 0.
   */
  workers?: number;
  /** Makes one worker. The package entry point supplies a bundled one. */
  createWorker?: () => WorkerLike;
  /**
   * When no tile is being loaded, build the tiles a zoom-out will ask for: the ancestors of every
   * tile drawn, down to `minZoom` (and never below the bundle's own minimum), each with the 3
   * neighbours on the side the tile lies (a 2x2 block), nearest zoom first. EqualTiles keep coarse data in the coarse tiles only, so a
   * zoom-out otherwise waits for large tiles. `parallel` tiles are built at once, starting `idleMs`
   * after the last tile the map asked for (so a zoom-in right after a stop is not slowed). `false`
   * turns it off. Default `{ minZoom: 4, parallel: 16, idleMs: 500 }`.
   */
  prefetch?: { minZoom?: number; parallel?: number; idleMs?: number } | false;
  /** Workers of their own for elevation bundles, beside `workers` (0: they share them). Default 1. */
  demWorkers?: number;
  /**
   * The screen centre, as [lng, lat] (for example `() => map.getCenter().toArray()`). Waiting tiles
   * then start nearest the centre first, measured on the ground, across zooms.
   */
  center?: () => [number, number] | { lng: number; lat: number };
  /**
   * Tiles of one bundle downloading at once; the rest wait, nearest the centre first. Default 8
   * with `center`, else no limit.
   */
  parallelTiles?: number;
}

/**
 * Tiles to prefetch for Mercator tile z/x/y: at each zoom from z - 1 down to minZoom, the 2x2 block
 * of tiles around the ancestor's quarter that holds this tile (what a zoom-out centred near it
 * shows). x wraps around the world; rows off the map are left out.
 */
export function prefetchTiles(z: number, x: number, y: number, minZoom: number): [number, number, number][] {
  const out: [number, number, number][] = [];
  for (let j = z - 1; j >= Math.max(0, minZoom); j--) {
    const n = 2 ** j, s = 2 ** (z - j), ax = Math.floor(x / s), ay = Math.floor(y / s);
    const dx = (x + 0.5) / s - ax < 0.5 ? -1 : 1, dy = (y + 0.5) / s - ay < 0.5 ? -1 : 1;
    const seen = new Set<string>();
    for (const [ox, oy] of [[0, 0], [dx, 0], [0, dy], [dx, dy]]) {
      const tx = (((ax + ox) % n) + n) % n, ty = ay + oy;
      if (ty < 0 || ty >= n || seen.has(`${tx}/${ty}`)) continue;
      seen.add(`${tx}/${ty}`);
      out.push([j, tx, ty]);
    }
  }
  return out;
}

const ZXY = /^(.*)\/(\d+)\/(\d+)\/(\d+)(?:\.[a-z]+)?$/;
const trim = (u: string) => u.replace(/\/+$/, "");
const prefetchTag = (base: string, healpix: boolean, orderOffset?: number) => JSON.stringify([base, healpix, orderOffset]) + "/";

/**
 * Register with `maplibregl.addProtocol("equaltiles", protocol.tile)`.
 *
 * - `equaltiles://https://host/bundle` returns TileJSON built from the bundle's index.json.
 * - `equaltiles://https://host/bundle/{z}/{x}/{y}` returns one Web Mercator vector tile (MVT).
 */
export class Protocol {
  readonly scheme: string;
  readonly backend: Backend;
  private local?: LocalBackend;
  private readonly archiveOptions: Omit<ArchiveOptions, "readTile" | "index">;
  private readonly orderOffsets = new Map<string, number>();
  private readonly prefetchMinZoom: number | false;
  /** Tile requests from the map not yet answered; prefetching waits until there are none. */
  private active = 0;
  private prefetching = 0;
  private readonly prefetchParallel: number;
  private readonly prefetchIdleMs: number;
  private prefetchTimer?: ReturnType<typeof setTimeout>;
  private readonly prefetchQueue: { base: string; z: number; x: number; y: number; healpix: boolean; orderOffset?: number }[] = [];
  private readonly prefetchSeen = new Set<string>();
  /** Tiles started and not yet answered, by bundle priority. */
  private readonly running = new Map<number, number>();
  /** Tiles waiting for bundles before them, or for a free place. */
  private readonly queued: { priority: number; z: number; x: number; y: number; healpix: boolean; seq: number; start: () => void }[] = [];
  private seq = 0;
  private readonly center?: ProtocolOptions["center"];
  private readonly parallelTiles: number;
  private wakeScheduled = false;

  constructor(options: ProtocolOptions = {}) {
    const { scheme, workers, createWorker, prefetch, demWorkers, center, parallelTiles, ...archive } = options;
    this.center = center;
    this.parallelTiles = parallelTiles ?? (center ? 8 : Infinity);
    this.scheme = scheme ?? "equaltiles";
    this.prefetchMinZoom = prefetch === false ? false : prefetch?.minZoom ?? 4;
    this.prefetchParallel = prefetch === false ? 0 : Math.max(1, prefetch?.parallel ?? 16);
    this.prefetchIdleMs = prefetch === false ? 0 : prefetch?.idleMs ?? 500;
    this.archiveOptions = archive;
    const n = workers ?? (createWorker && typeof Worker !== "undefined" ? 1 : 0);
    if (n > 0) {
      if (!createWorker) throw new Error("EqualTiles: workers > 0 needs createWorker");
      this.backend = new WorkerBackend(createWorker, n, archive, demWorkers ?? 1);
    } else {
      this.local = new LocalBackend(archive);
      this.backend = this.local;
    }
  }

  /** The options that apply to one bundle (its `bundles` entry over the general ones). */
  optionsFor(base: string): Omit<ArchiveOptions, "readTile" | "index"> {
    base = trim(base);
    const options = { ...this.archiveOptions, ...(this.archiveOptions.bundles?.[base] ?? {}) };
    const override = this.orderOffsets.get(base);
    return override === undefined ? options : { ...options, orderOffset: override };
  }

  /**
   * Set the Mercator vector order offset for future requests to one bundle.
   * Omit the offset to restore the configured value. Reload the MapLibre source after changing it.
   */
  setOrderOffset(bundleUrl: string, offset?: number): void {
    if (offset !== undefined && !Number.isFinite(offset)) throw new RangeError("EqualTiles: orderOffset must be finite");
    const base = trim(bundleUrl);
    if (this.orderOffsets.get(base) === offset) return;
    if (offset === undefined) this.orderOffsets.delete(base);
    else this.orderOffsets.set(base, offset);
    for (let i = this.prefetchQueue.length - 1; i >= 0; i--) {
      const entry = this.prefetchQueue[i];
      if (entry.base !== base || entry.healpix) continue;
      this.prefetchQueue.splice(i, 1);
      this.prefetchSeen.delete(`${prefetchTag(base, false, entry.orderOffset)}${entry.z}/${entry.x}/${entry.y}`);
    }
  }

  /** Adds an archive made elsewhere (for example with a custom tile reader). Only without workers. */
  add(archive: EqualTilesArchive): void {
    if (!this.local) throw new Error("EqualTiles: add() works only with workers: 0");
    this.local.add(archive);
  }

  tile = (params: RequestParameters, abortController?: AbortController): Promise<{ data: ArrayBuffer | Record<string, unknown> }> =>
    this.serve(false, params, abortController);

  /**
   * Register with `maplibregl.addProtocol("equaltiles-healpix", protocol.healpix)` for a map whose
   * projection is the HEALPix CRS (`addProjection(healpixCrs())`). Tiles are the EqualTiles tiles
   * themselves, not reprojected. They wait their turn and are prefetched as Mercator tiles are.
   */
  healpix = (params: RequestParameters, abortController?: AbortController): Promise<{ data: ArrayBuffer | Record<string, unknown> }> =>
    this.serve(true, params, abortController);

  private async serve(healpix: boolean, params: RequestParameters, abortController?: AbortController): Promise<{ data: ArrayBuffer | Record<string, unknown> }> {
    const prefix = `${this.scheme}${healpix ? "-healpix" : ""}://`;
    if (!params.url.startsWith(prefix)) throw new Error(`EqualTiles: not a ${prefix} URL: ${params.url}`);
    const rest = params.url.slice(prefix.length);
    const m = ZXY.exec(rest);
    if (!m) return { data: healpix ? await this.healpixTileJson(rest) : await this.tileJson(rest) };
    const [, b, z, x, y] = m, base = trim(b);
    this.active++;
    clearTimeout(this.prefetchTimer);
    const priority = this.optionsFor(base).priority ?? 0;
    const orderOffset = healpix ? undefined : this.orderOffsets.get(base);
    let holding = false;
    // A tile holds back later bundles until its data is downloaded (not until it is built).
    const release = () => {
      if (!holding) return;
      holding = false;
      this.running.set(priority, (this.running.get(priority) ?? 1) - 1);
      this.scheduleWake();
    };
    try {
      await this.turnFor(priority, +z, +x, +y, healpix, abortController?.signal);
      holding = true;
      const data = healpix
        ? await this.backend.healpixTile(base, +z, +x, +y, abortController?.signal, release)
        : await this.backend.tile(base, +z, +x, +y, abortController?.signal, release, orderOffset);
      if (healpix || this.orderOffsets.get(base) === orderOffset) this.planPrefetch(base, +z, +x, +y, healpix, orderOffset);
      return { data };
    } finally {
      release();
      this.active--;
      if (this.active === 0 && this.prefetchQueue.length) {
        clearTimeout(this.prefetchTimer);
        this.prefetchTimer = setTimeout(() => this.pumpPrefetch(), this.prefetchIdleMs);
      }
    }
  }

  /**
   * Waits until tiles of bundles with a smaller priority have their data, then counts this one as running.
   * Requests of one turn of the event loop are gathered first, so they start in priority order.
   */
  private turnFor(priority: number, z: number, x: number, y: number, healpix: boolean, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      const entry = {
        priority, z, x, y, healpix, seq: this.seq++,
        start: () => {
          signal?.removeEventListener("abort", onAbort);
          this.running.set(priority, (this.running.get(priority) ?? 0) + 1);
          resolve();
        },
      };
      const onAbort = () => {
        const i = this.queued.indexOf(entry);
        if (i >= 0) this.queued.splice(i, 1);
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        this.scheduleWake();
      };
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queued.push(entry);
      this.scheduleWake();
    });
  }

  private scheduleWake(): void {
    if (this.wakeScheduled) return;
    this.wakeScheduled = true;
    setTimeout(() => { this.wakeScheduled = false; this.wake(); }, 0);
  }

  /**
   * Starts waiting tiles: smallest priority first, and only while no smaller priority is still
   * downloading; within a priority, nearest the screen centre first (else in the order asked), up to
   * `parallelTiles` at once.
   */
  private wake(): void {
    const c = this.center?.();
    const [lng, lat] = !c ? [0, 0] : Array.isArray(c) ? c : [c.lng, c.lat];
    const rank = new Map<object, number>();
    for (const e of this.queued) rank.set(e, c ? (e.healpix ? gridGroundDistance : groundDistance)(e.z, e.x, e.y, lng, lat) : e.seq);
    this.queued.sort((a, b) => a.priority - b.priority || rank.get(a)! - rank.get(b)! || a.seq - b.seq);
    const skipped: typeof this.queued = [];
    while (this.queued.length) {
      const e = this.queued.shift()!, p = e.priority;
      let blocked = false;
      for (const [q, n] of this.running) if (q < p && n > 0) { blocked = true; break; }
      if (blocked) { skipped.push(e, ...this.queued); this.queued.length = 0; break; }
      if ((this.running.get(p) ?? 0) >= this.parallelTiles) { skipped.push(e); continue; }
      e.start();
    }
    this.queued.push(...skipped);
  }

  /** Queues the tiles a zoom-out from z/x/y will want, in front of older ones. */
  private planPrefetch(base: string, z: number, x: number, y: number, healpix: boolean, orderOffset?: number): void {
    if (this.prefetchMinZoom === false) return;
    const tag = prefetchTag(base, healpix, orderOffset);
    this.prefetchSeen.add(`${tag}${z}/${x}/${y}`);
    const fresh = prefetchTiles(z, x, y, this.prefetchMinZoom)
      .filter(([tz, tx, ty]) => !this.prefetchSeen.has(`${tag}${tz}/${tx}/${ty}`))
      .map(([tz, tx, ty]) => { this.prefetchSeen.add(`${tag}${tz}/${tx}/${ty}`); return { base, z: tz, x: tx, y: ty, healpix, orderOffset }; });
    this.prefetchQueue.unshift(...fresh);
    // Nearest zoom first across all queued tiles: a small zoom-out is the likeliest.
    this.prefetchQueue.sort((a, b) => b.z - a.z);
    if (this.prefetchQueue.length > 4096) this.prefetchQueue.length = 4096;
    if (this.prefetchSeen.size > 100_000) this.prefetchSeen.clear();
  }

  /** Builds queued tiles, `parallel` at a time, only while the map is not waiting for any tile. */
  private pumpPrefetch(): void {
    while (this.prefetching < this.prefetchParallel && this.active === 0 && this.prefetchQueue.length) {
      const t = this.prefetchQueue.shift()!;
      this.prefetching++;
      void (async () => {
        try {
          const idx = await this.backend.index(t.base);
          const min = t.healpix ? this.healpixMinZoomFor(t.base, idx) : this.minZoomFor(t.base, idx);
          if (!t.healpix && this.orderOffsets.get(t.base) !== t.orderOffset) {
            this.prefetchSeen.delete(`${prefetchTag(t.base, false, t.orderOffset)}${t.z}/${t.x}/${t.y}`);
          } else if (idx.kind === "raster-dem" || t.z >= min) {
            await this.backend.prefetch(t.base, t.z, t.x, t.y, t.healpix, t.orderOffset);
          }
        } catch { /* a failed prefetch only means the tile is built when asked for */ }
        this.prefetching--;
        this.pumpPrefetch();
      })();
    }
  }

  private minZoomFor(base: string, idx: { minOrder: number }): number {
    const o = this.optionsFor(base);
    const own = minZoomOf(resolveOverview(o.overview, idx.minOrder), idx.minOrder + 1);
    return o.minZoom === undefined ? own : Math.min(own, o.minZoom);
  }

  /** First grid zoom of a bundle in the HEALPix CRS: z0 with an overview, else its own first order or minZoom. */
  private healpixMinZoomFor(base: string, idx: { minOrder: number }): number {
    const o = this.optionsFor(base);
    const own = minZoomOf(resolveOverview(o.overview, idx.minOrder), idx.minOrder + GRID_ZOOM_OFFSET);
    return o.minZoom === undefined ? own : Math.min(own, o.minZoom);
  }

  /** TileJSON for a bundle in the HEALPix CRS. Zoom range: the HEALPix orders as grid zooms. */
  async healpixTileJson(rest: string): Promise<Record<string, unknown>> {
    const prefix = `${this.scheme}-healpix://`;
    const base = trim(rest);
    const idx = await this.backend.index(base);
    // Terrarium PNG tiles, one EqualTiles tile each (width pixels: set the source's tileSize to it).
    if (idx.kind === "raster-dem") return { tilejson: "3.0.0", tiles: [`${prefix}${base}/{z}/{x}/{y}`], minzoom: 0, maxzoom: idx.maxOrder + GRID_ZOOM_OFFSET, attribution: idx.attribution, encoding: "terrarium" };
    return {
      tilejson: "3.0.0",
      tiles: [`${prefix}${base}/{z}/{x}/{y}`],
      // With overviews the grid goes down to its z0 tile (8 x 8 faces).
      minzoom: this.healpixMinZoomFor(base, idx),
      maxzoom: idx.maxOrder + GRID_ZOOM_OFFSET,
      attribution: idx.attribution,
      vector_layers: (idx.layers ?? []).map((id) => ({ id, fields: {} })),
    };
  }

  /** TileJSON for a bundle. Zoom range: the HEALPix orders mapped to Mercator zooms. */
  async tileJson(baseUrl: string): Promise<Record<string, unknown>> {
    const base = trim(baseUrl);
    const idx = await this.backend.index(base);
    if (idx.kind === "raster-dem") {
      // Terrarium PNG tiles; past maxOrder + 2 even the equator needs nothing finer.
      return { tilejson: "3.0.0", tiles: [`${this.scheme}://${base}/{z}/{x}/{y}`], minzoom: 0, maxzoom: idx.maxOrder + 2, attribution: idx.attribution, encoding: "terrarium" };
    }
    return {
      tilejson: "3.0.0",
      tiles: [`${this.scheme}://${base}/{z}/{x}/{y}`],
      minzoom: this.minZoomFor(base, idx),
      maxzoom: idx.maxOrder + 3,
      attribution: idx.attribution,
      vector_layers: (idx.layers ?? []).map((id) => ({ id, fields: {} })),
    };
  }
}

/** TileJSON minzoom: the overview's, or else the first zoom the bundle draws by itself. */
function minZoomOf(overview: ReturnType<typeof resolveOverview>, own: number): number {
  return overview ? Math.min(own, overview.minZoom) : own;
}

/** Distance on the ground from (lng, lat) to the middle of Mercator tile z/x/y, in degrees of latitude. */
function groundDistance(z: number, x: number, y: number, lng: number, lat: number): number {
  const n = 2 ** z;
  const tLng = ((x + 0.5) / n) * 360 - 180;
  const tLat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 0.5)) / n))) * 180) / Math.PI;
  let dLng = Math.abs(tLng - lng) % 360;
  if (dLng > 180) dLng = 360 - dLng;
  return Math.hypot(dLng * Math.cos((((tLat + lat) / 2) * Math.PI) / 180), tLat - lat);
}

/** Distance on the ground from (lng, lat) to the middle of grid tile z/x/y of the HEALPix CRS; Infinity off the faces. */
function gridGroundDistance(z: number, x: number, y: number, lng: number, lat: number): number {
  // Grid tile 0/0/0 is 2^GRID_ZOOM_OFFSET faces wide, its top-left corner at plane (0, 1).
  const w = 2 ** GRID_ZOOM_OFFSET / 2 ** z;
  const ll = planeToLonLat((x + 0.5) * w, 1 - (y + 0.5) * w);
  if (!ll) return Infinity;
  let dLng = Math.abs(ll[0] - lng) % 360;
  if (dLng > 180) dLng = 360 - dLng;
  return Math.hypot(dLng * Math.cos((((ll[1] + lat) / 2) * Math.PI) / 180), ll[1] - lat);
}
