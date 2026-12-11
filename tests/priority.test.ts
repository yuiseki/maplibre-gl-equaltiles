import { describe, expect, it } from "vitest";
import type { Backend } from "../src/backend.ts";
import type { EqualTilesIndex } from "../src/archive.ts";
import { Protocol } from "../src/protocol.ts";

const index: EqualTilesIndex = { minOrder: 4, maxOrder: 12, faces: [] };

/** A backend that records which bundle's tiles started, and finishes each when told to. */
function fakeBackend() {
  const started: string[] = [];
  const pending = new Map<string, () => void>();
  const backend: Backend = {
    tile: (base, z, x, y) => {
      const key = `${base.split("/").pop()} ${z}/${x}/${y}`;
      started.push(key);
      return new Promise((res) => pending.set(key, () => res(new ArrayBuffer(0))));
    },
    prefetch: async () => {},
    healpixTile: async () => new ArrayBuffer(0),
    index: async () => index,
  };
  return { backend, started, pending };
}

/** A few turns of the event loop: a finished tile wakes the waiting ones on a later timer. */
const turn = async () => { for (let i = 0; i < 3; i++) await new Promise((r) => setTimeout(r, 0)); };
const url = (b: string, t: string) => ({ url: `equaltiles://https://example.test/${b}/${t}` });

function make(bundles: Record<string, { priority: number }>) {
  const f = fakeBackend();
  const p = new Protocol({ workers: 0, prefetch: false, bundles: Object.fromEntries(Object.entries(bundles).map(([k, v]) => [`https://example.test/${k}`, v])) });
  (p as unknown as { backend: Backend }).backend = f.backend;
  return { p, ...f };
}

describe("bundle priority", () => {
  it("starts a bundle's tiles only when no bundle before it has tiles waiting or in progress", async () => {
    const { p, started, pending } = make({ base: { priority: 0 }, plus: { priority: 1 }, dem: { priority: 3 } });
    const reqs = [p.tile(url("dem", "10/1/1")), p.tile(url("plus", "10/1/1")), p.tile(url("base", "10/1/1")), p.tile(url("base", "10/2/1"))];
    await turn();
    expect(started).toEqual(["base 10/1/1", "base 10/2/1"]);
    pending.get("base 10/1/1")!();
    await turn();
    expect(started).toHaveLength(2); // one base tile is still being built
    pending.get("base 10/2/1")!();
    await turn();
    expect(started.slice(2)).toEqual(["plus 10/1/1"]);
    pending.get("plus 10/1/1")!();
    await turn();
    expect(started.slice(3)).toEqual(["dem 10/1/1"]);
    pending.get("dem 10/1/1")!();
    await Promise.all(reqs);
  });

  it("lets a new tile of an earlier bundle go ahead of waiting later ones", async () => {
    const { p, started, pending } = make({ base: { priority: 0 }, plus: { priority: 1 } });
    const r1 = p.tile(url("plus", "10/1/1"));
    await turn();
    expect(started).toEqual(["plus 10/1/1"]); // nothing before it: starts at once
    const r2 = p.tile(url("base", "10/1/1"));
    const r3 = p.tile(url("plus", "10/2/1"));
    await turn();
    expect(started).toEqual(["plus 10/1/1", "base 10/1/1"]);
    pending.get("base 10/1/1")!();
    await turn();
    expect(started.at(-1)).toBe("plus 10/2/1");
    pending.get("plus 10/1/1")!(); pending.get("plus 10/2/1")!();
    await Promise.all([r1, r2, r3]);
  });

  it("drops a waiting tile that the map no longer wants", async () => {
    const { p, started, pending } = make({ base: { priority: 0 }, plus: { priority: 1 } });
    const r1 = p.tile(url("base", "10/1/1"));
    const ac = new AbortController();
    const r2 = p.tile(url("plus", "10/1/1"), ac);
    await turn();
    ac.abort();
    await expect(r2).rejects.toMatchObject({ name: "AbortError" });
    pending.get("base 10/1/1")!();
    await r1;
    await turn();
    expect(started).toEqual(["base 10/1/1"]);
  });

  it("treats bundles without a priority as 0, all at once", async () => {
    const { p, started, pending } = make({});
    const reqs = [p.tile(url("a", "10/1/1")), p.tile(url("b", "10/1/1"))];
    await turn();
    expect(started).toHaveLength(2);
    for (const done of pending.values()) done();
    await Promise.all(reqs);
  });
});
