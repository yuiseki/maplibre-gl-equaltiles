/**
 * Reads many tiles of one PMTiles archive with few HTTP requests.
 *
 * A clustered PMTiles archive stores tile data in tile-id (Hilbert) order, so tiles that are near
 * each other on the map, and all tiles of one zoom of a small area, sit near each other in the file.
 * Requests that arrive in the same turn of the event loop are collected; their byte ranges are
 * looked up in the directories, sorted, joined where the gap between them is small, and fetched
 * as one range each.
 */
import { findTile, zxyToTileId, type Header, type PMTiles } from "pmtiles";

interface Want {
  z: number; x: number; y: number;
  resolve: (b: Uint8Array | undefined) => void;
  reject: (e: unknown) => void;
}

export interface BatchOptions {
  /** Join two ranges when fewer than this many bytes lie between them. Default 128 KiB. */
  maxGap?: number;
  /** Never make one request longer than this. Default 8 MiB. */
  maxSpan?: number;
  /** Requests in flight at once. Default 16. */
  maxRequests?: number;
}

export class BatchReader {
  private queue: Want[] = [];
  private scheduled = false;
  private inFlight = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly maxGap: number;
  private readonly maxSpan: number;
  private readonly maxRequests: number;
  /** Requests made and bytes fetched, for measurements. */
  readonly stats = { requests: 0, bytes: 0, tiles: 0 };

  constructor(private readonly pm: PMTiles, options: BatchOptions = {}) {
    this.maxGap = options.maxGap ?? 128 * 1024;
    this.maxSpan = options.maxSpan ?? 8 * 1024 * 1024;
    this.maxRequests = options.maxRequests ?? 16;
  }

  read(z: number, x: number, y: number): Promise<Uint8Array | undefined> {
    return new Promise((resolve, reject) => {
      this.queue.push({ z, x, y, resolve, reject });
      if (!this.scheduled) { this.scheduled = true; setTimeout(() => void this.flush(), 0); }
    });
  }

  /** Byte range of a tile in the tile data section, following leaf directories like PMTiles.getZxy. */
  private async locate(h: Header, z: number, x: number, y: number): Promise<{ offset: number; length: number } | undefined> {
    if (z < h.minZoom || z > h.maxZoom) return undefined;
    const id = zxyToTileId(z, x, y);
    let offset = h.rootDirectoryOffset, length = h.rootDirectoryLength;
    for (let depth = 0; depth <= 3; depth++) {
      const dir = await this.pm.cache.getDirectory(this.pm.source, offset, length, h);
      const e = findTile(dir, id);
      if (!e) return undefined;
      if (e.runLength > 0) return { offset: e.offset, length: e.length };
      offset = h.leafDirectoryOffset + e.offset;
      length = e.length;
    }
    throw new Error("PMTiles: maximum directory depth exceeded");
  }

  private async flush(): Promise<void> {
    const wants = this.queue;
    this.queue = [];
    this.scheduled = false;
    let h: Header;
    try { h = await this.pm.getHeader(); } catch (e) { for (const w of wants) w.reject(e); return; }
    const located = await Promise.all(wants.map((w) => this.locate(h, w.z, w.x, w.y).then((r) => ({ w, r }), (e) => { w.reject(e); return null; })));
    const found: { w: Want; offset: number; length: number }[] = [];
    for (const l of located) {
      if (!l) continue;
      if (!l.r) l.w.resolve(undefined);
      else found.push({ w: l.w, offset: l.r.offset, length: l.r.length });
    }
    found.sort((a, b) => a.offset - b.offset);
    // Group into runs.
    const groups: (typeof found)[] = [];
    for (const f of found) {
      const g = groups[groups.length - 1];
      if (g) {
        const start = g[0].offset, end = Math.max(...g.map((t) => t.offset + t.length));
        if (f.offset - end <= this.maxGap && f.offset + f.length - start <= this.maxSpan) { g.push(f); continue; }
      }
      groups.push([f]);
    }
    await Promise.all(groups.map((g) => this.fetchGroup(h, g)));
  }

  private async fetchGroup(h: Header, g: { w: Want; offset: number; length: number }[]): Promise<void> {
    const start = g[0].offset, end = Math.max(...g.map((t) => t.offset + t.length));
    while (this.inFlight >= this.maxRequests) await new Promise<void>((r) => this.waiting.push(r));
    this.inFlight++;
    let data: ArrayBuffer;
    try {
      const r = await this.pm.source.getBytes(h.tileDataOffset + start, end - start, undefined, h.etag);
      data = r.data;
      this.stats.requests++; this.stats.bytes += end - start; this.stats.tiles += g.length;
    } catch (e) {
      for (const t of g) t.w.reject(e);
      return;
    } finally {
      this.inFlight--;
      this.waiting.shift()?.();
    }
    await Promise.all(g.map(async (t) => {
      try {
        const slice = data.slice(t.offset - start, t.offset - start + t.length);
        t.w.resolve(new Uint8Array(await this.pm.decompress(slice, h.tileCompression)));
      } catch (e) { t.w.reject(e); }
    }));
  }
}
