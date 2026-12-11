import { describe, expect, it, vi } from "vitest";
import { decodeMvt, EqualTilesArchive, type ArchiveOptions, type EqualTilesIndex, type RawTileReader } from "../src/archive.ts";
import { createWorkerHandler, LocalBackend, type WorkerLike } from "../src/backend.ts";
import { encodeMvt } from "../src/mvt.ts";
import { Protocol } from "../src/protocol.ts";
import { cellOf, lonLatToNest, lonLatToXYF } from "../src/vendor/healpix.ts";

const BUNDLE = "https://example.test/bundle";
const OTHER = "https://example.test/other";
const index: EqualTilesIndex = { minOrder: 8, maxOrder: 12, layers: ["places"], faces: [] };
const tile = (bundle = BUNDLE) => ({ url: `equaltiles://${bundle}/12/3638/1612` });

/** One point whose order tag identifies the source cell that was used. */
const readPlace: RawTileReader = async (face, order, ix, iy) => {
  const lon = 139.767, lat = 35.681, extent = 4096;
  const cell = cellOf(order, lonLatToNest(lon, lat, order));
  if (face !== cell.face || ix !== cell.ix || iy !== cell.iy) return undefined;
  const f = lonLatToXYF(lon, lat);
  const x = Math.round((f.x * 2 ** order - ix) * extent);
  const y = Math.round((f.y * 2 ** order - iy) * extent);
  return encodeMvt([{ name: "places", extent, features: [{ type: 1, geometry: [[[x, y]]], properties: { order } }] }]);
};

function worker(readTile: RawTileReader): WorkerLike {
  const fake: WorkerLike = {
    onmessage: null,
    postMessage: (message) => queueMicrotask(() => void handle(structuredClone(message))),
    terminate: () => {},
  };
  const handle = createWorkerHandler((response) => queueMicrotask(() => fake.onmessage?.({ data: response })),
    (options) => new LocalBackend({ ...options, index, readTile }));
  return fake;
}

async function sourceOrder(result: ReturnType<Protocol["tile"]>): Promise<unknown> {
  const { data } = await result;
  return decodeMvt(new Uint8Array(data as ArrayBuffer))[0].features[0].properties.order;
}

describe("Protocol.setOrderOffset", () => {
  it.each([0, 1])("updates one bundle and restores its configured offset (workers: %i)", async (workers) => {
    const readTile = vi.fn(readPlace);
    const options: ArchiveOptions = { orderOffset: 1, bundles: { [BUNDLE]: { orderOffset: -1 } } };
    const p = new Protocol({ ...options, workers, createWorker: () => worker(readTile), prefetch: false });
    if (workers === 0) {
      p.add(new EqualTilesArchive(BUNDLE, { ...options, index, readTile }));
      p.add(new EqualTilesArchive(OTHER, { ...options, index, readTile }));
    }
    expect(await sourceOrder(p.tile(tile()))).toBe(9);
    expect(await sourceOrder(p.tile(tile(OTHER)))).toBe(11);
    p.setOrderOffset(BUNDLE + "/", 0.25);
    expect(await sourceOrder(p.tile(tile()))).toBe(10);
    const reads = readTile.mock.calls.length;
    p.setOrderOffset(BUNDLE, 0.5); // Still rounds to order 10 at this latitude and zoom.
    expect(await sourceOrder(p.tile(tile()))).toBe(10);
    expect(readTile).toHaveBeenCalledTimes(reads);
    expect(await sourceOrder(p.tile(tile(OTHER)))).toBe(11);
    p.setOrderOffset(BUNDLE);
    expect(await sourceOrder(p.tile(tile()))).toBe(9);
    expect(readTile).toHaveBeenCalledTimes(reads);
  });

  it("keeps the offsets of queued and in-flight requests when the same tile is reloaded", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const readTile: RawTileReader = async (...args) => {
      if (args[1] === 9) await gate;
      return readPlace(...args);
    };
    const p = new Protocol({ workers: 1, createWorker: () => worker(readTile), prefetch: false });
    p.setOrderOffset(BUNDLE, -1);
    const previous = sourceOrder(p.tile(tile()));
    p.setOrderOffset(BUNDLE, 1);
    try {
      expect(await sourceOrder(p.tile(tile()))).toBe(11);
    } finally {
      release();
    }
    expect(await previous).toBe(9);
    expect(await sourceOrder(p.tile(tile()))).toBe(11);
  });

  it("rejects non-finite values without replacing a valid offset", () => {
    const p = new Protocol({ workers: 0 });
    p.setOrderOffset(BUNDLE, 0.25);
    for (const offset of [NaN, Infinity, -Infinity]) expect(() => p.setOrderOffset(BUNDLE, offset)).toThrow(RangeError);
    expect(p.optionsFor(BUNDLE).orderOffset).toBe(0.25);
  });
});

it("aborts a direct archive request while its index is still loading", async () => {
  let finishIndex!: (response: Response) => void;
  vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => { finishIndex = resolve; }));
  try {
    const archive = new EqualTilesArchive(BUNDLE, { readTile: readPlace });
    const ac = new AbortController();
    const waiting = archive.mercatorTile(12, 3638, 1612, ac.signal);
    ac.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    finishIndex(Response.json(index));
    expect((await archive.mercatorTile(12, 3638, 1612)).byteLength).toBeGreaterThan(0);
  } finally {
    vi.unstubAllGlobals();
  }
});
