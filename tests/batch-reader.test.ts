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
});
