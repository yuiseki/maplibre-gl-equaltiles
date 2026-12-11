import { encodeTile } from "@maplibre/mlt";
import { describe, expect, it } from "vitest";
import { EqualTilesArchive, type EqualTilesIndex } from "../src/archive.ts";
import { createWorkerHandler, LocalBackend, WorkerBackend, type WorkerLike, type WorkerRequest, type WorkerResponse } from "../src/backend.ts";
import { Protocol } from "../src/protocol.ts";
import { cellOf, lonLatToNest, lonLatToXYF } from "../src/vendor/healpix.ts";

const index: EqualTilesIndex = { minOrder: 4, maxOrder: 12, layers: ["places"], faces: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((f) => ({ face: f, file: `face${f}.pmtiles` })) };
const BASE = "https://example.test/b";

/** A bundle with one point (Tokyo Station); `gate` lets a test hold reads back. */
function archive(gate?: Promise<void>) {
  return new EqualTilesArchive(BASE, {
    index,
    readTile: async (face, order, ix, iy) => {
      if (gate) await gate;
      const c = cellOf(order, lonLatToNest(139.767, 35.681, order));
      if (c.face !== face || c.ix !== ix || c.iy !== iy) return undefined;
      const f = lonLatToXYF(139.767, 35.681), n = 2 ** order;
      return encodeTile([{ name: "places", extent: 4096, features: [{ geometry: { type: "Point", coordinates: [Math.round((f.x * n - ix) * 4096), Math.round((f.y * n - iy) * 4096)] }, properties: { name: "Tokyo Station" } }] }]);
    },
  });
}

/** A worker that runs the real handler in this thread, passing messages asynchronously like a Worker. */
function fakeWorker(gate?: Promise<void>, log: WorkerRequest[] = []): WorkerLike {
  const w: WorkerLike = {
    onmessage: null,
    postMessage: (msg) => { log.push(msg); setTimeout(() => void handle(structuredClone(msg)), 0); },
    terminate: () => {},
  };
  const handle = createWorkerHandler(
    (r: WorkerResponse) => setTimeout(() => w.onmessage?.({ data: r }), 0),
    (o) => { const b = new LocalBackend(o); b.add(archive(gate)); return b; },
  );
  return w;
}

describe("WorkerBackend", () => {
  it("gives the same tile bytes as building in this thread", async () => {
    const local = new Protocol({ workers: 0 });
    local.add(archive());
    const viaWorker = new Protocol({ workers: 2, createWorker: () => fakeWorker() });
    const url = `equaltiles://${BASE}/12/3638/1612`;
    const a = new Uint8Array((await local.tile({ url })).data as ArrayBuffer);
    const b = new Uint8Array((await viaWorker.tile({ url })).data as ArrayBuffer);
    expect(b.length).toBeGreaterThan(0);
    expect(b).toEqual(a);
  });

  it("answers TileJSON through the worker", async () => {
    const p = new Protocol({ workers: 1, createWorker: () => fakeWorker() });
    expect(await p.tile({ url: `equaltiles://${BASE}` })).toMatchObject({ data: { minzoom: 0, maxzoom: 15 } });
  });

  it("passes options to the worker", async () => {
    const log: WorkerRequest[] = [];
    new Protocol({ workers: 1, createWorker: () => fakeWorker(undefined, log), layerMaxOrder: { earth: 9 } });
    expect(log[0]).toEqual({ type: "init", options: { layerMaxOrder: { earth: 9 } } });
  });

  it("rejects with AbortError and tells the worker when MapLibre aborts", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const log: WorkerRequest[] = [];
    const p = new Protocol({ workers: 1, createWorker: () => fakeWorker(gate, log) });
    const ac = new AbortController();
    const req = p.tile({ url: `equaltiles://${BASE}/12/3638/1612` }, ac);
    // Abort once the worker has the request (a fixed wait was too short on a slow CI runner).
    for (let i = 0; i < 1000 && !log.some((m) => m.type === "tile"); i++) await new Promise((r) => setTimeout(r, 1));
    expect(log.some((m) => m.type === "tile")).toBe(true);
    ac.abort();
    open();
    await expect(req).rejects.toMatchObject({ name: "AbortError" });
    expect(log.some((m) => m.type === "cancel")).toBe(true);
  });

  it("sends neighbouring tiles to the same worker", () => {
    const wb = new WorkerBackend(() => fakeWorker(), 4, {});
    const w = wb.workerFor(14, 14552, 6451);
    for (let dx = 0; dx < 8; dx++) for (let dy = 0; dy < 8; dy++) expect(wb.workerFor(14, (14552 & ~7) + dx, (6451 & ~7) + dy)).toBe(w);
    const used = new Set<number>();
    for (let i = 0; i < 64; i++) used.add(wb.workerFor(14, i * 8, 6451));
    expect(used.size).toBe(4);
  });

  it("sends the same tile of different bundles to different workers, each bundle's neighbours together", () => {
    const wb = new WorkerBackend(() => fakeWorker(), 3, {});
    const bundles = ["https://a.test/base", "https://a.test/plus", "https://a.test/buildings"];
    expect(new Set(bundles.map((b) => wb.workerFor(10, 909, 403, b))).size).toBe(3);
    for (const b of bundles) {
      const w = wb.workerFor(10, 909, 403, b);
      for (let dx = 0; dx < 8; dx++) expect(wb.workerFor(10, (909 & ~7) + dx, 403, b)).toBe(w);
    }
  });
});

describe("WorkerBackend prefetch", () => {
  it("builds the tile in the worker that later serves it, and sends no bytes back", async () => {
    let reads = 0;
    const counting = () => {
      const w: WorkerLike = { onmessage: null, postMessage: (msg) => setTimeout(() => void handle(structuredClone(msg)), 0), terminate: () => {} };
      const handle = createWorkerHandler((r: WorkerResponse) => setTimeout(() => w.onmessage?.({ data: r }), 0), (o) => {
        const b = new LocalBackend(o);
        b.add(new EqualTilesArchive(BASE, { index, readTile: async () => { reads++; return undefined; } }));
        return b;
      });
      return w;
    };
    const wb = new WorkerBackend(counting, 3, {});
    await wb.prefetch(BASE, 9, 454, 201);
    const after = reads;
    expect(after).toBeGreaterThan(0);
    await wb.tile(BASE, 9, 454, 201);
    expect(reads).toBe(after);
  });
});

describe("reads done before the tile (onFetched)", () => {
  it("is called when the source tiles are read, before the tile is built, also through a worker", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const events: string[] = [];
    const wb = new WorkerBackend(() => fakeWorker(gate), 1, {});
    const p = wb.tile(BASE, 12, 3638, 1612, undefined, () => events.push("fetched")).then(() => events.push("tile"));
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual([]);
    open();
    await p;
    expect(events).toEqual(["fetched", "tile"]);
  });

  it("is called for a tile already built", async () => {
    const a = archive();
    await a.mercatorTile(12, 3638, 1612);
    let fetched = false;
    await a.mercatorTile(12, 3638, 1612, undefined, () => { fetched = true; });
    expect(fetched).toBe(true);
  });
});

describe("a worker of its own for elevation", () => {
  it("sends the tiles of an elevation bundle to another worker than the map's", async () => {
    const logs: WorkerRequest[][] = [];
    const make = () => {
      const log: WorkerRequest[] = [];
      logs.push(log);
      const w: WorkerLike = { onmessage: null, terminate: () => {}, postMessage: (msg) => {
        log.push(msg);
        if (msg.type === "init" || msg.type === "cancel") return;
        const data = msg.type === "index" ? { ...index, kind: msg.base.endsWith("dem") ? "raster-dem" : undefined } : new ArrayBuffer(0);
        setTimeout(() => w.onmessage?.({ data: { id: msg.id, ok: true, data } as WorkerResponse }), 0);
      } };
      return w;
    };
    const wb = new WorkerBackend(make, 1, {}, 1);
    await wb.tile("https://example.test/dem", 10, 909, 403);
    await wb.tile(BASE, 10, 909, 403);
    const tilesIn = logs.map((l) => l.filter((m) => m.type === "tile").map((m) => (m as { base: string }).base));
    expect(tilesIn).toEqual([[BASE], ["https://example.test/dem"]]);
  });
});
