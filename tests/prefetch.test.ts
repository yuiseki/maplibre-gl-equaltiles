import { describe, expect, it, vi } from "vitest";
import { EqualTilesArchive, type EqualTilesIndex } from "../src/archive.ts";
import type { Backend } from "../src/backend.ts";
import { Protocol, prefetchTiles } from "../src/protocol.ts";

const index: EqualTilesIndex = { minOrder: 4, maxOrder: 12, layers: ["places"], faces: Array.from({ length: 12 }, (_, f) => ({ face: f, file: `face${f}.pmtiles` })) };

describe("EqualTilesArchive order", () => {
  const ordersRead = async (orderOffset?: number) => {
    const reads = new Set<number>();
    const a = new EqualTilesArchive("https://example.test/b", { index, ...(orderOffset === undefined ? {} : { orderOffset }), readTile: async (_f, o) => { reads.add(o); return undefined; } });
    await a.mercatorTile(10, 909, 403); // Tokyo: z10 matches order 7.68
    return [...reads];
  };
  it("rounds the order down by default, as the HEALPix page does", async () => {
    expect(await ordersRead()).toEqual([7]);
  });
  it("rounds to the nearest with orderOffset 0", async () => {
    expect(await ordersRead(0)).toEqual([8]);
  });
});

describe("EqualTilesArchive output cache", () => {
  it("builds a Mercator tile once", async () => {
    const reads: string[] = [];
    const a = new EqualTilesArchive("https://example.test/b", { index, readTile: async (f, o, x, y) => { reads.push(`${f}/${o}/${x}/${y}`); return undefined; } });
    const first = await a.mercatorTile(10, 909, 403);
    const n = reads.length;
    expect(n).toBeGreaterThan(0);
    expect(await a.mercatorTile(10, 909, 403)).toBe(first); // the same bytes, not built again
    expect(reads.length).toBe(n);
  });
  it("joins a build that is already running", async () => {
    let calls = 0;
    const a = new EqualTilesArchive("https://example.test/b", { index, readTile: async () => { calls++; await new Promise((r) => setTimeout(r, 10)); return undefined; } });
    const [t1, t2] = await Promise.all([a.mercatorTile(10, 909, 403), a.mercatorTile(10, 909, 403)]);
    expect(t2).toBe(t1);
    const once = calls;
    const b = new EqualTilesArchive("https://example.test/b", { index, readTile: async () => { calls++; return undefined; } });
    calls = 0;
    await b.mercatorTile(10, 909, 403);
    expect(once).toBe(calls);
  });
  it("builds again when asked right after every caller aborted (a drag away and back)", async () => {
    const a = new EqualTilesArchive("https://example.test/b", { index, readTile: async () => { await new Promise((r) => setTimeout(r, 10)); return undefined; } });
    const ac = new AbortController();
    const first = a.mercatorTile(10, 909, 403, ac.signal);
    first.catch(() => {});
    ac.abort();
    await expect(first).rejects.toThrow();
    // The aborted build has not settled yet: a new caller must not get its abort.
    const again = await a.mercatorTile(10, 909, 403, new AbortController().signal);
    expect(again).toBeInstanceOf(Uint8Array);
  });
  it("does not join an aborted build that is still settling", async () => {
    const a = new EqualTilesArchive("https://example.test/b", { index, readTile: async () => { await new Promise((r) => setTimeout(r, 10)); return undefined; } });
    const ac = new AbortController();
    const first = a.mercatorTile(10, 909, 403, ac.signal);
    first.catch(() => {});
    await new Promise((r) => setTimeout(r, 0));
    ac.abort();
    // Same turn as the abort: the build is still in `building`.
    const again = await a.mercatorTile(10, 909, 403, new AbortController().signal);
    expect(again).toBeInstanceOf(Uint8Array);
  });
});

describe("prefetchTiles", () => {
  it("lists ancestors nearest first, each with the 3 neighbours on the side the tile lies, down to minZoom", () => {
    const t = prefetchTiles(10, 909, 403, 7);
    expect(t.map(([z]: number[]) => z)).toEqual([...Array(4).fill(9), ...Array(4).fill(8), ...Array(4).fill(7)]);
    // 909/403 is in the lower right quarter of 454/201: the 2x2 block towards +x, +y.
    expect(t.slice(0, 4)).toEqual([[9, 454, 201], [9, 455, 201], [9, 454, 202], [9, 455, 202]]);
    // At z8, 909 lies at x = 227.375: towards -x.
    expect(t.slice(4, 8).map(([, x]: number[]) => x).sort()).toEqual([226, 226, 227, 227]);
  });
  it("wraps x around the antimeridian and drops rows off the map", () => {
    const t = prefetchTiles(2, 0, 0, 1);
    expect(t[0]).toEqual([1, 0, 0]);
    expect([...t].sort()).toEqual([[1, 0, 0], [1, 1, 0]]);
    const w = prefetchTiles(3, 0, 5, 2);
    expect(w.map(([, x]: number[]) => x).sort()).toEqual([0, 0, 3, 3]);
  });
});

/** A backend that records calls and finishes each tile when told to. */
function fakeBackend() {
  const calls: { key: string; signal?: AbortSignal }[] = [];
  const pending: (() => void)[] = [];
  const backend: Backend = {
    tile: (_base, z, x, y, signal) => { calls.push({ key: `${z}/${x}/${y}`, signal }); return new Promise((res) => pending.push(() => res(new ArrayBuffer(0)))); },
    prefetch: (_base, z, x, y) => { calls.push({ key: `${z}/${x}/${y}` }); return new Promise((res) => pending.push(() => res())); },
    healpixTile: async () => new ArrayBuffer(0),
    index: async () => index,
  };
  return { backend, calls, pending };
}

/** Finishes pending calls until none come for a few turns. */
async function drain(pending: (() => void)[]) {
  for (let idle = 0; idle < 5; ) {
    await new Promise((r) => setTimeout(r, 0));
    if (pending.length) { pending.shift()!(); idle = 0; } else idle++;
  }
}

describe("Protocol prefetch", () => {
  it("drops obsolete queued prefetches and warms the same coordinates after an offset change", async () => {
    vi.useFakeTimers();
    try {
      const base = "https://example.test/b";
      const prefetch = vi.fn<Backend["prefetch"]>(async () => {});
      const p = new Protocol({ workers: 0, prefetch: { minZoom: 9, idleMs: 20 } });
      (p as unknown as { backend: Backend }).backend = {
        tile: async () => new ArrayBuffer(0),
        healpixTile: async () => new ArrayBuffer(0),
        index: async () => index,
        prefetch,
      };
      const request = () => p.tile({ url: `equaltiles://${base}/10/909/403` });
      const original = request();
      await vi.advanceTimersByTimeAsync(1);
      await original;
      p.setOrderOffset(base, 0.75);
      await vi.runAllTimersAsync();
      expect(prefetch).not.toHaveBeenCalled();

      const updated = request();
      await vi.runAllTimersAsync();
      await updated;
      expect(prefetch).toHaveBeenCalledTimes(4);
      expect(prefetch).toHaveBeenCalledWith(base, 9, 454, 201, false, 0.75);

      p.setOrderOffset(base);
      const restored = request();
      await vi.runAllTimersAsync();
      await restored;
      expect(prefetch).toHaveBeenCalledTimes(8);
      expect(prefetch).toHaveBeenCalledWith(base, 9, 454, 201, false, undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it("prefetches the ancestors after the requested tiles are done", async () => {
    const f = fakeBackend();
    const p = new Protocol({ workers: 0, prefetch: { minZoom: 8, parallel: 1, idleMs: 0 } });
    (p as unknown as { backend: Backend }).backend = f.backend;
    const req = p.tile({ url: "equaltiles://https://example.test/b/10/909/403" });
    await new Promise((r) => setTimeout(r, 0));
    expect(f.calls.map((c) => c.key)).toEqual(["10/909/403"]);
    f.pending.shift()!();
    await req;
    await new Promise((r) => setTimeout(r, 0));
    expect(f.calls.map((c) => c.key)).toEqual(["10/909/403", "9/454/201"]);
    // A new request: prefetching waits until it is done.
    const req2 = p.tile({ url: "equaltiles://https://example.test/b/10/910/403" });
    f.pending.shift()!(); // 9/454/201 finishes
    await new Promise((r) => setTimeout(r, 0));
    expect(f.calls.map((c) => c.key)).toEqual(["10/909/403", "9/454/201", "10/910/403"]);
    f.pending.shift()!();
    await req2;
    await drain(f.pending);
    const keys = f.calls.map((c) => c.key);
    // z9: both tiles pick the same 2x2 block; z8: 909 looks to -x, 910 to +x: 3 x 2, asked once.
    expect(keys.filter((k) => k.startsWith("9/")).length).toBe(4);
    expect(keys.filter((k) => k.startsWith("8/")).length).toBe(6);
    expect(keys.some((k) => k.startsWith("7/"))).toBe(false);
  });
  it("builds `parallel` tiles at once", async () => {
    const f = fakeBackend();
    const p = new Protocol({ workers: 0, prefetch: { minZoom: 8, parallel: 3, idleMs: 0 } });
    (p as unknown as { backend: Backend }).backend = f.backend;
    const req = p.tile({ url: "equaltiles://https://example.test/b/10/909/403" });
    await new Promise((r) => setTimeout(r, 0));
    f.pending.shift()!();
    await req;
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    expect(f.calls.length).toBe(1 + 3); // 3 of the 8 queued
  });

  it("waits idleMs after the last request before it starts", async () => {
    const f = fakeBackend();
    const p = new Protocol({ workers: 0, prefetch: { minZoom: 8, idleMs: 40 } });
    (p as unknown as { backend: Backend }).backend = f.backend;
    const req = p.tile({ url: "equaltiles://https://example.test/b/10/909/403" });
    await new Promise((r) => setTimeout(r, 0));
    f.pending.shift()!();
    await req;
    await new Promise((r) => setTimeout(r, 15));
    expect(f.calls.length).toBe(1);
    await new Promise((r) => setTimeout(r, 60));
    expect(f.calls.length).toBeGreaterThan(1);
  });

  it("does nothing with prefetch: false", async () => {
    const f = fakeBackend();
    const p = new Protocol({ workers: 0, prefetch: false });
    (p as unknown as { backend: Backend }).backend = f.backend;
    const req = p.tile({ url: "equaltiles://https://example.test/b/10/909/403" });
    await new Promise((r) => setTimeout(r, 0));
    f.pending.shift()!();
    await req;
    await new Promise((r) => setTimeout(r, 10));
    expect(f.calls.length).toBe(1);
  });
  it("does not prefetch below the bundle's minimum zoom", async () => {
    const f = fakeBackend();
    f.backend.index = async () => ({ ...index, minOrder: 12, maxOrder: 12 }); // starts at z13
    const p = new Protocol({ workers: 0, prefetch: { minZoom: 0, idleMs: 0 } });
    (p as unknown as { backend: Backend }).backend = f.backend;
    const req = p.tile({ url: "equaltiles://https://example.test/b/14/14552/6451" });
    await new Promise((r) => setTimeout(r, 0));
    f.pending.shift()!();
    await req;
    await drain(f.pending);
    const zs = new Set(f.calls.slice(1).map((c) => +c.key.split("/")[0]));
    expect([...zs]).toEqual([13]);
  });
});

describe("Protocol prefetch of HEALPix tiles", () => {
  it("prefetches the ancestors as grid tiles", async () => {
    const calls: string[] = [];
    const backend: Backend = {
      tile: async () => new ArrayBuffer(0),
      healpixTile: async (_b, z, x, y) => { calls.push(`tile ${z}/${x}/${y}`); return new ArrayBuffer(0); },
      prefetch: async (_b, z, x, y, healpix) => { calls.push(`${healpix ? "healpix" : "mercator"} ${z}/${x}/${y}`); },
      index: async () => index,
    };
    const p = new Protocol({ workers: 0, prefetch: { minZoom: 8, parallel: 1, idleMs: 0 } });
    (p as unknown as { backend: Backend }).backend = backend;
    await p.healpix({ url: "equaltiles-healpix://https://example.test/b/10/909/403" });
    for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
    expect(calls[0]).toBe("tile 10/909/403");
    expect(calls.slice(1).every((c) => c.startsWith("healpix "))).toBe(true);
    expect(calls).toContain("healpix 9/454/201");
  });
});
