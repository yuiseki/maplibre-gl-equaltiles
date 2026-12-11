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

describe("bundle priority and reads", () => {
  it("lets the next bundle start once the earlier one has read its data, while it still builds", async () => {
    const started: string[] = [];
    const fetched = new Map<string, () => void>(), done = new Map<string, () => void>();
    const backend: Backend = {
      tile: (base, z, x, y, _signal, onFetched) => {
        const key = `${base.split("/").pop()} ${z}/${x}/${y}`;
        started.push(key);
        fetched.set(key, () => onFetched?.());
        return new Promise((res) => done.set(key, () => res(new ArrayBuffer(0))));
      },
      prefetch: async () => {}, healpixTile: async () => new ArrayBuffer(0), index: async () => index,
    };
    const p = new Protocol({ workers: 0, prefetch: false, bundles: { "https://example.test/plus": { priority: 1 } } });
    (p as unknown as { backend: Backend }).backend = backend;
    const reqs = [p.tile(url("base", "10/1/1")), p.tile(url("plus", "10/1/1"))];
    await turn();
    expect(started).toEqual(["base 10/1/1"]);
    fetched.get("base 10/1/1")!();
    await turn();
    expect(started).toEqual(["base 10/1/1", "plus 10/1/1"]);
    // Finishing after the reads changes nothing more.
    done.get("base 10/1/1")!(); fetched.get("plus 10/1/1")!(); done.get("plus 10/1/1")!();
    await Promise.all(reqs);
  });
});

describe("nearest the screen centre first", () => {
  it("starts at most parallelTiles tiles of a bundle at once, nearest the centre first", async () => {
    const f = fakeBackend();
    const p = new Protocol({ workers: 0, prefetch: false, parallelTiles: 2, center: () => [139.767, 35.681] });
    (p as unknown as { backend: Backend }).backend = f.backend;
    // z10 tiles around Tokyo Station (909/403), asked far ones first.
    const reqs = ["10/905/403", "10/913/403", "10/909/406", "10/909/403", "10/910/403"].map((t) => p.tile(url("base", t)));
    await turn();
    expect(f.started).toEqual(["base 10/909/403", "base 10/910/403"]);
    f.pending.get("base 10/909/403")!();
    await turn();
    expect(f.started.at(-1)).toBe("base 10/909/406");
    for (const k of ["base 10/910/403", "base 10/909/406"]) f.pending.get(k)!();
    await turn();
    expect(f.started.slice(3).sort()).toEqual(["base 10/905/403", "base 10/913/403"]);
    for (const done of f.pending.values()) done();
    await Promise.all(reqs);
  });

  it("compares tiles of different zooms by distance on the ground", async () => {
    const f = fakeBackend();
    const p = new Protocol({ workers: 0, prefetch: false, parallelTiles: 1, center: () => [139.767, 35.681] });
    (p as unknown as { backend: Backend }).backend = f.backend;
    // A z6 tile far away and a z12 tile at the centre: the z12 one first.
    const reqs = [p.tile(url("base", "6/50/20")), p.tile(url("base", "12/3638/1612"))];
    await turn();
    expect(f.started).toEqual(["base 12/3638/1612"]);
    f.pending.get("base 12/3638/1612")!();
    await turn();
    f.pending.get("base 6/50/20")!();
    await Promise.all(reqs);
  });
});

describe("HEALPix tiles", () => {
  function makeHealpix(options: ConstructorParameters<typeof Protocol>[0]) {
    const started: string[] = [];
    const pending = new Map<string, () => void>();
    const backend: Backend = {
      tile: async () => { throw new Error("not a Mercator tile"); },
      healpixTile: (base, z, x, y) => {
        const key = `${base.split("/").pop()} ${z}/${x}/${y}`;
        started.push(key);
        return new Promise((res) => pending.set(key, () => res(new ArrayBuffer(0))));
      },
      prefetch: async () => {},
      index: async () => index,
    };
    const p = new Protocol({ workers: 0, prefetch: false, ...options });
    (p as unknown as { backend: Backend }).backend = backend;
    return { p, started, pending };
  }
  const hurl = (b: string, t: string) => ({ url: `equaltiles-healpix://https://example.test/${b}/${t}` });

  it("wait for the bundles before them, as Mercator tiles do", async () => {
    const { p, started, pending } = makeHealpix({ bundles: { "https://example.test/base": { priority: 0 }, "https://example.test/dem": { priority: 3 } } });
    const reqs = [p.healpix(hurl("dem", "13/10/10")), p.healpix(hurl("base", "13/10/10"))];
    await turn();
    expect(started).toEqual(["base 13/10/10"]);
    pending.get("base 13/10/10")!();
    await turn();
    expect(started).toEqual(["base 13/10/10", "dem 13/10/10"]);
    pending.get("dem 13/10/10")!();
    await Promise.all(reqs);
  });

  it("start nearest the centre, measured on the ground from the grid tile's centre", async () => {
    // Tokyo is in face 4 (E0); order 10 = grid zoom 13. Grid tiles of that face near Tokyo and far away.
    const { lonLatToPlane } = await import("../src/healpix-crs.ts");
    const [u, v] = lonLatToPlane(139.767, 35.681);
    const z = 13, n = 2 ** 10;
    const near = `${z}/${Math.floor(u * n)}/${Math.floor((1 - v) * n)}`;
    const far = `${z}/${Math.floor(u * n) + 40}/${Math.floor((1 - v) * n) + 40}`;
    const { p, started, pending } = makeHealpix({ parallelTiles: 1, center: () => [139.767, 35.681] });
    const reqs = [p.healpix(hurl("base", far)), p.healpix(hurl("base", near))];
    await turn();
    expect(started).toEqual([`base ${near}`]);
    pending.get(`base ${near}`)!();
    await turn();
    pending.get(`base ${far}`)!();
    await Promise.all(reqs);
  });
});
