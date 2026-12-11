// Zoom smoothness benchmark: the example page with EqualTiles, against Mercator baseline styles.
// Usage: tsx scripts/bench-zoom.ts [runs]   (env CHROMIUM_PATH, EXAMPLE_URL, CASES=name,name)
// Each run is a fresh browser (cold cache): load at z10, zoom in z10 -> z16, zoom out z16 -> z5,
// each an easeTo of 3 s, then wait until every tile is loaded. Per animation it records frame
// intervals (requestAnimationFrame), the share of frames drawn while tiles were still missing, and
// how long after the animation the tiles took to settle. CPU_THROTTLE=4 slows the page's CPU 4x
// (Chrome DevTools' throttling) to stand in for a weaker device.
import { chromium } from "playwright";

const base = process.env.EXAMPLE_URL ?? "http://127.0.0.1:5180/";
const runs = Number(process.argv[2] ?? 2);
const ALL: Record<string, string> = {
  // Mercator baselines on a self-hosted OpenMapTiles server (OSMFJ's public one was used once, sparingly).
  "liberty": `${base}?style=${encodeURIComponent("https://tile.yuiseki.net/styles/osm-liberty/style.json")}`,
  "bright": `${base}?style=${encodeURIComponent("https://tile.yuiseki.net/styles/osm-bright/style.json")}`,
  "osmfj-basic": `${base}?style=${encodeURIComponent("https://tile.openstreetmap.jp/styles/maptiler-basic-ja/style.json")}`,
  "osmfj-bright": `${base}?style=${encodeURIComponent("https://tile.openstreetmap.jp/styles/osm-bright-ja/style.json")}`,
  "equaltiles": `${base}?buildings=none`,
  "equaltiles+bld": `${base}?buildings=osm`,
  "equaltiles+bld+prewarm": `${base}?buildings=osm&prewarm=1`,
  // No bundle order and no limit on tiles at once (as before the centre-first loading).
  "equaltiles+bld+unordered": `${base}?buildings=osm&order=0&parallel=1000`,
};
const cases = process.env.CASES ? process.env.CASES.split(",") : ["liberty", "bright", "equaltiles", "equaltiles+bld"];
// PAUSE_MS: stay this long at the start zoom (tiles loaded) before each animation, as a person would.
const pause = Number(process.env.PAUSE_MS ?? 0);
const env = { ...process.env } as Record<string, string>;
delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const center = [139.7671, 35.6812];

type Leg = { name: string; frames: number; p50: number; p95: number; max: number; jank: number; missingShare: number; settleMs: number; longTasks: number; longMs: number };
const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : 0; };

for (const name of cases) {
  for (let run = 1; run <= runs; run++) {
    const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, env, args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-gl=angle", "--use-angle=gl-egl"] });
    const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
    // tsx (esbuild) wraps named functions in __name(); define it in the page for page.evaluate.
    await page.addInitScript("window.__name = (f) => f;");
    await page.addInitScript(() => {
      (window as any).__long = [];
      new PerformanceObserver((l) => { for (const e of l.getEntries()) (window as any).__long.push([e.startTime, e.duration]); }).observe({ type: "longtask", buffered: true });
    });
    const throttle = Number(process.env.CPU_THROTTLE ?? 1);
    if (throttle > 1) await (await page.context().newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: throttle });
    let bytes = 0, reqs = 0;
    page.on("requestfinished", async (r) => { if (!/pmtiles|\.pbf|\.mvt|\/data\//.test(r.url())) return; reqs++; const s = await r.sizes().catch(() => null); if (s) bytes += s.responseBodySize; });
    const t0 = Date.now();
    await page.goto(`${ALL[name]}#10/${center[1]}/${center[0]}`);
    await page.waitForFunction(() => (window as any).map?.loaded() && (window as any).map?.areTilesLoaded(), null, { timeout: 90000 });
    const firstLoad = Date.now() - t0;
    const legs: Leg[] = [];
    for (const [legName, from, to] of [["in 10->16", 10, 16], ["out 16->5", 16, 5]] as const) {
      const r = await page.evaluate(async ({ from, to, center, pause }) => {
        const map = (window as any).map;
        map.jumpTo({ center, zoom: from });
        await new Promise<void>((res) => { const f = () => (map.loaded() && map.areTilesLoaded() ? res() : setTimeout(f, 50)); f(); });
        await new Promise((r) => setTimeout(r, pause));
        const times: number[] = [], missing: boolean[] = [];
        let on = true;
        const tick = (t: number) => { if (!on) return; times.push(t); missing.push(!map.areTilesLoaded()); requestAnimationFrame(tick); };
        requestAnimationFrame(tick);
        const start = performance.now();
        await new Promise<void>((res) => { map.once("moveend", () => res()); map.easeTo({ center, zoom: to, duration: 3000 }); });
        on = false;
        const end = performance.now();
        await new Promise<void>((res) => { const f = () => (map.loaded() && map.areTilesLoaded() || performance.now() - end > 60000 ? res() : setTimeout(f, 20)); f(); });
        const settle = performance.now() - end;
        const long = ((window as any).__long as [number, number][]).filter(([s]) => s >= start && s <= end);
        return { times, missing, settle, long };
      }, { from, to, center, pause });
      const iv = r.times.slice(1).map((t, i) => t - r.times[i]);
      legs.push({
        name: legName, frames: r.times.length, p50: pct(iv, 0.5), p95: pct(iv, 0.95), max: Math.max(0, ...iv),
        jank: iv.filter((d) => d > 50).length, missingShare: r.missing.filter(Boolean).length / Math.max(1, r.missing.length),
        settleMs: r.settle, longTasks: r.long.length, longMs: r.long.reduce((a, [, d]) => a + d, 0),
      });
    }
    console.log(JSON.stringify({ case: name, run, throttle, pause, firstLoadMs: firstLoad, requests: reqs, MB: +(bytes / 1e6).toFixed(1), legs: legs.map((l) => ({ ...l, p50: +l.p50.toFixed(1), p95: +l.p95.toFixed(1), max: +l.max.toFixed(0), missingShare: +l.missingShare.toFixed(2), settleMs: Math.round(l.settleMs), longMs: Math.round(l.longMs) })) }));
    await browser.close();
  }
}
