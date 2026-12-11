import { zxyToTileId } from "pmtiles";
import { describe, expect, it } from "vitest";
import { BatchReader } from "../src/batch-reader.ts";

/** A fake PMTiles: tile data is the tile id as text, laid out at the given offsets; one root directory. */
function fakePm(layout: { z: number; x: number; y: number; offset: number }[]) {
  const size = Math.max(...layout.map((l) => l.offset)) + 64;
  const data = new Uint8Array(size);
  const entries = layout.map((l) => {
    const id = zxyToTileId(l.z, l.x, l.y), bytes = new TextEncoder().encode(String(id));
    data.set(bytes, l.offset);
    return { tileId: id, offset: l.offset, length: bytes.length, runLength: 1 };
  }).sort((a, b) => a.tileId - b.tileId);
  const calls: [number, number][] = [];
  const header = { minZoom: 0, maxZoom: 12, rootDirectoryOffset: 0, rootDirectoryLength: 1, leafDirectoryOffset: 0, tileDataOffset: 1000, tileCompression: 1, etag: undefined };
  const pm = {
    getHeader: async () => header,
    cache: { getDirectory: async () => entries },
    source: { getBytes: async (offset: number, length: number) => { calls.push([offset, length]); return { data: data.slice(offset - 1000, offset - 1000 + length).buffer }; } },
    decompress: async (b: ArrayBuffer) => b,
  };
  return { pm: pm as never, calls };
}

const text = (b?: Uint8Array) => (b ? new TextDecoder().decode(b) : undefined);

describe("BatchReader", () => {
  it("fetches tiles that are close in the file with one request, and returns each tile's own bytes", async () => {
    const { pm, calls } = fakePm([{ z: 4, x: 0, y: 0, offset: 0 }, { z: 4, x: 1, y: 0, offset: 10 }, { z: 4, x: 1, y: 1, offset: 20 }]);
    const r = new BatchReader(pm);
    const got = await Promise.all([r.read(4, 1, 1), r.read(4, 0, 0), r.read(4, 1, 0)]);
    expect(got.map(text)).toEqual([String(zxyToTileId(4, 1, 1)), String(zxyToTileId(4, 0, 0)), String(zxyToTileId(4, 1, 0))]);
    expect(calls).toHaveLength(1);
  });

  it("splits when the gap is too large", async () => {
    const { pm, calls } = fakePm([{ z: 4, x: 0, y: 0, offset: 0 }, { z: 4, x: 1, y: 0, offset: 5000 }]);
    const r = new BatchReader(pm, { maxGap: 100 });
    await Promise.all([r.read(4, 0, 0), r.read(4, 1, 0)]);
    expect(calls).toHaveLength(2);
  });

  it("returns undefined for a missing tile without a request for it", async () => {
    const { pm, calls } = fakePm([{ z: 4, x: 0, y: 0, offset: 0 }]);
    const r = new BatchReader(pm);
    expect(await r.read(4, 5, 5)).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it("splits groups when maxSpan would be exceeded and tracks stats accurately", async () => {
    const { pm, calls } = fakePm([
      { z: 4, x: 0, y: 0, offset: 0 },
      { z: 4, x: 1, y: 0, offset: 40 },
      { z: 4, x: 1, y: 1, offset: 80 },
    ]);
    const r = new BatchReader(pm, { maxGap: 100, maxSpan: 60 });
    const got = await Promise.all([r.read(4, 0, 0), r.read(4, 1, 0), r.read(4, 1, 1)]);
    expect(got.map(text)).toEqual([
      String(zxyToTileId(4, 0, 0)),
      String(zxyToTileId(4, 1, 0)),
      String(zxyToTileId(4, 1, 1)),
    ]);
    expect(calls).toHaveLength(2);
    expect(r.stats.requests).toBe(2);
    expect(r.stats.tiles).toBe(3);
    expect(r.stats.bytes).toBe(calls.reduce((s, [, len]) => s + len, 0));
  });

  it("limits concurrent range requests to maxRequests", async () => {
    const layout = Array.from({ length: 6 }, (_, i) => ({ z: 4, x: i, y: 0, offset: i * 1000 }));
    const { pm } = fakePm(layout);
    let inFlight = 0, maxInFlight = 0;
    const origGetBytes = (pm as unknown as { source: { getBytes: (o: number, l: number) => Promise<{ data: ArrayBuffer }> } }).source.getBytes;
    (pm as unknown as { source: { getBytes: (o: number, l: number) => Promise<{ data: ArrayBuffer }> } }).source.getBytes = async (o, l) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((res) => setTimeout(res, 10));
      const res = await origGetBytes(o, l);
      inFlight--;
      return res;
    };
    const r = new BatchReader(pm, { maxGap: 10, maxRequests: 2 });
    const got = await Promise.all(layout.map((l) => r.read(l.z, l.x, l.y)));
    expect(got.every((b) => b !== undefined)).toBe(true);
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(maxInFlight).toBe(2);
  });

  it("propagates getBytes errors to all tiles in the failed group", async () => {
    const { pm } = fakePm([{ z: 4, x: 0, y: 0, offset: 0 }, { z: 4, x: 1, y: 0, offset: 10 }]);
    (pm as unknown as { source: { getBytes: () => Promise<never> } }).source.getBytes = async () => { throw new Error("network down"); };
    const r = new BatchReader(pm);
    const results = await Promise.allSettled([r.read(4, 0, 0), r.read(4, 1, 0)]);
    expect(results.every((res) => res.status === "rejected" && /network down/.test(String(res.reason)))).toBe(true);
  });
});
