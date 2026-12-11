/** Where the work happens: in this thread, or in Web Workers. Both answer the same two questions. */
import { EqualTilesArchive, type ArchiveOptions, type EqualTilesIndex } from "./archive.js";
import { DemArchive } from "./dem.js";

export interface Backend {
  /** One Mercator vector tile (MVT bytes, possibly empty). */
  tile(base: string, z: number, x: number, y: number, signal?: AbortSignal): Promise<ArrayBuffer>;
  /** One grid tile of the HEALPix CRS (MVT bytes, possibly empty). */
  healpixTile(base: string, z: number, x: number, y: number, signal?: AbortSignal): Promise<ArrayBuffer>;
  /** The bundle's index.json. */
  index(base: string): Promise<EqualTilesIndex>;
  /** Builds Mercator tile z/x/y and keeps it, without sending it back (for a later request). */
  prefetch(base: string, z: number, x: number, y: number): Promise<void>;
}

/** Runs everything in the calling thread. Used in Node, in tests, and inside each worker. */
export class LocalBackend implements Backend {
  private readonly archives = new Map<string, EqualTilesArchive>();
  private readonly dems = new Map<string, Promise<DemArchive | null>>();
  constructor(private readonly options: ArchiveOptions = {}) {}

  /** The elevation reader for a bundle, or null when the bundle is not an elevation one. */
  dem(base: string): Promise<DemArchive | null> {
    let d = this.dems.get(base);
    if (!d) {
      const a = this.archive(base);
      d = a.index().then((idx) => idx.kind === "raster-dem"
        ? new DemArchive((f, o, x, y) => a.readRaw(f, o, x, y), Promise.resolve(idx), { ...this.options.dem, ...this.options.bundles?.[a.baseUrl]?.dem })
        : null);
      d.catch(() => this.dems.delete(base));
      this.dems.set(base, d);
    }
    return d;
  }

  archive(base: string): EqualTilesArchive {
    let a = this.archives.get(base);
    if (!a) { a = new EqualTilesArchive(base, this.options); this.archives.set(base, a); }
    return a;
  }

  add(archive: EqualTilesArchive): void {
    this.archives.set(archive.baseUrl, archive);
  }

  async tile(base: string, z: number, x: number, y: number, signal?: AbortSignal): Promise<ArrayBuffer> {
    const dem = await this.dem(base);
    const b = dem ? await dem.mercatorTile(z, x, y, signal) : await this.archive(base).mercatorTile(z, x, y, signal);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  }

  async healpixTile(base: string, z: number, x: number, y: number, signal?: AbortSignal): Promise<ArrayBuffer> {
    if (await this.dem(base)) throw new Error("EqualTiles: elevation bundles are drawn in Web Mercator only");
    const b = await this.archive(base).healpixTile(z, x, y, signal);
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
  }

  async prefetch(base: string, z: number, x: number, y: number): Promise<void> {
    const dem = await this.dem(base);
    if (dem) await dem.mercatorTile(z, x, y); else await this.archive(base).mercatorTile(z, x, y);
  }

  index(base: string): Promise<EqualTilesIndex> {
    return this.archive(base).index();
  }
}

/** Messages between the page and a worker. */
export type WorkerRequest =
  | { type: "init"; options: Omit<ArchiveOptions, "readTile" | "index"> }
  | { type: "tile" | "healpixTile"; id: number; base: string; z: number; x: number; y: number }
  | { type: "index" | "prefetch"; id: number; base: string; z?: number; x?: number; y?: number }
  | { type: "cancel"; id: number };

export type WorkerResponse =
  | { id: number; ok: true; data: ArrayBuffer | EqualTilesIndex }
  | { id: number; ok: false; error: string; aborted?: boolean };

/** The worker side: turns requests into responses. Kept free of `self` so tests can drive it. */
export function createWorkerHandler(
  post: (msg: WorkerResponse, transfer?: Transferable[]) => void,
  makeBackend: (options: ArchiveOptions) => LocalBackend = (o) => new LocalBackend(o),
) {
  let backend = makeBackend({});
  const running = new Map<number, AbortController>();
  return async (msg: WorkerRequest): Promise<void> => {
    if (msg.type === "init") { backend = makeBackend(msg.options); return; }
    if (msg.type === "cancel") { running.get(msg.id)?.abort(); return; }
    const ac = new AbortController();
    running.set(msg.id, ac);
    try {
      if (msg.type === "tile" || msg.type === "healpixTile") {
        const data = await backend[msg.type](msg.base, msg.z, msg.x, msg.y, ac.signal);
        post({ id: msg.id, ok: true, data }, [data]);
      } else if (msg.type === "prefetch") {
        await backend.prefetch(msg.base, msg.z!, msg.x!, msg.y!);
        post({ id: msg.id, ok: true, data: new ArrayBuffer(0) });
      } else {
        post({ id: msg.id, ok: true, data: await backend.index(msg.base) });
      }
    } catch (e) {
      const aborted = ac.signal.aborted;
      post({ id: msg.id, ok: false, error: e instanceof Error ? e.message : String(e), aborted });
    } finally {
      running.delete(msg.id);
    }
  };
}

/** The minimal part of a Worker the pool uses (so tests can pass a fake). */
export interface WorkerLike {
  postMessage(msg: WorkerRequest, transfer?: Transferable[]): void;
  onmessage: ((ev: { data: WorkerResponse }) => void) | null;
  terminate(): void;
}

/**
 * Sends requests to a few workers. Tiles near each other go to the same worker, so they share its
 * cache of decoded EqualTiles tiles (one EqualTiles tile feeds several Mercator tiles).
 */
export class WorkerBackend implements Backend {
  private readonly workers: WorkerLike[];
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  constructor(createWorker: () => WorkerLike, count: number, options: Omit<ArchiveOptions, "readTile" | "index">) {
    this.workers = Array.from({ length: Math.max(1, count) }, () => {
      const w = createWorker();
      w.onmessage = (ev) => {
        const r = ev.data, p = this.pending.get(r.id);
        if (!p) return;
        this.pending.delete(r.id);
        if (r.ok) p.resolve(r.data);
        else { const e = new Error(r.error); if (r.aborted) e.name = "AbortError"; p.reject(e); }
      };
      w.postMessage({ type: "init", options });
      return w;
    });
  }

  private readonly bundleIndex = new Map<string, number>();

  /**
   * Worker for a tile: by its ancestor 3 zooms up, so a block of 8x8 tiles shares one worker (and
   * its caches), shifted by the bundle's index, so the same block of different bundles is built in
   * different workers at once.
   */
  workerFor(z: number, x: number, y: number, base = ""): number {
    let b = this.bundleIndex.get(base);
    if (b === undefined) { b = this.bundleIndex.size; this.bundleIndex.set(base, b); }
    const s = Math.max(0, z - 3), h = ((x >> (z - s)) * 73856093) ^ ((y >> (z - s)) * 19349663) ^ (s * 83492791);
    return (Math.abs(h) + b) % this.workers.length;
  }

  private send<T>(w: number, msg: WorkerRequest & { id: number }, signal?: AbortSignal): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) { reject(Object.assign(new Error("aborted"), { name: "AbortError" })); return; }
      this.pending.set(msg.id, { resolve: resolve as (v: unknown) => void, reject });
      signal?.addEventListener("abort", () => {
        // Settle now: MapLibre has moved on, whatever the worker still sends is dropped.
        if (!this.pending.delete(msg.id)) return;
        this.workers[w].postMessage({ type: "cancel", id: msg.id });
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      }, { once: true });
      this.workers[w].postMessage(msg);
    });
  }

  tile(base: string, z: number, x: number, y: number, signal?: AbortSignal): Promise<ArrayBuffer> {
    return this.send(this.workerFor(z, x, y, base), { type: "tile", id: this.nextId++, base, z, x, y }, signal);
  }

  healpixTile(base: string, z: number, x: number, y: number, signal?: AbortSignal): Promise<ArrayBuffer> {
    return this.send(this.workerFor(z, x, y, base), { type: "healpixTile", id: this.nextId++, base, z, x, y }, signal);
  }

  async prefetch(base: string, z: number, x: number, y: number): Promise<void> {
    await this.send(this.workerFor(z, x, y, base), { type: "prefetch", id: this.nextId++, base, z, x, y });
  }

  index(base: string): Promise<EqualTilesIndex> {
    return this.send(0, { type: "index", id: this.nextId++, base });
  }

  terminate(): void {
    for (const w of this.workers) w.terminate();
  }
}
