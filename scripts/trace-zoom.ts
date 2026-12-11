// One zoom-out (z16 -> z5, 3 s) on the example with ?trace=1; prints per-zoom tile latency and aborts.
// Usage: tsx scripts/trace-zoom.ts [query]   (env CHROMIUM_PATH, EXAMPLE_URL)
import { chromium } from "playwright";
const base = process.env.EXAMPLE_URL ?? "http://127.0.0.1:5180/";
const query = process.argv[2] ?? "buildings=none";
const env = { ...process.env } as Record<string, string>;
delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, env, args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-gl=angle", "--use-angle=gl-egl"] });
const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
await page.addInitScript("window.__name = (f) => f;");
let net = 0, netBytes = 0; const netLog: [number, number, number][] = [];
page.on("requestfinished", async (r) => { if (!r.url().includes(".pmtiles")) return; const t = r.timing(); const s = await r.sizes().catch(() => null); net++; netBytes += s?.responseBodySize ?? 0; netLog.push([t.startTime, t.responseEnd, s?.responseBodySize ?? 0]); });
await page.goto(`${base}?trace=1&${query}#16/35.6812/139.7671`);
await page.waitForFunction(() => (window as any).map?.loaded() && (window as any).map?.areTilesLoaded(), null, { timeout: 90000 });
// Time spent at z16 before zooming out (prefetching runs then). WAIT_MS, default 0.
const wait = Number(process.env.WAIT_MS ?? 0);
const t1 = Date.now(), n1 = net;
await page.waitForTimeout(wait);
if (wait) console.log(`waited ${wait} ms at z16: pmtiles requests ${net - n1}, ${((netBytes) / 1e6).toFixed(1)} MB so far`);
void t1;
const before = net, beforeBytes = netBytes;
const r = await page.evaluate(async () => {
  const map = (window as any).map, trace = (window as any).__trace as any[];
  const n0 = trace.length, start = performance.now();
  await new Promise<void>((res) => { map.once("moveend", () => res()); map.easeTo({ zoom: 5, duration: 3000 }); });
  const end = performance.now();
  await new Promise<void>((res) => { const f = () => (map.loaded() && map.areTilesLoaded() ? res() : setTimeout(f, 20)); f(); });
  const settle = performance.now() - end;
  return { settle, rows: trace.slice(n0).filter((e) => /\/\d+\/\d+\/\d+$/.test(e.url)).map((e) => ({ z: +e.url.split("/").at(-3), t0: e.t0 - start, t1: (e.t1 ?? performance.now()) - start, aborted: !!e.aborted, bytes: e.bytes ?? 0 })) };
});
const byZ = new Map<number, typeof r.rows>();
for (const x of r.rows) { if (!byZ.has(x.z)) byZ.set(x.z, []); byZ.get(x.z)!.push(x); }
console.log(`settle ${r.settle.toFixed(0)} ms after the 3000 ms animation; pmtiles requests during: ${net - before}, ${((netBytes - beforeBytes) / 1e6).toFixed(1)} MB`);
console.log("z  asked done aborted  first-ask  median-latency(done)  max-latency(done)  KiB(out)");
for (const z of [...byZ.keys()].sort((a, b) => b - a)) {
  const rows = byZ.get(z)!, done = rows.filter((x) => !x.aborted), lat = done.map((x) => x.t1 - x.t0).sort((a, b) => a - b);
  console.log(`${String(z).padStart(2)} ${String(rows.length).padStart(5)} ${String(done.length).padStart(4)} ${String(rows.length - done.length).padStart(7)} ${Math.min(...rows.map((x) => x.t0)).toFixed(0).padStart(10)} ${(lat[Math.floor(lat.length / 2)] ?? NaN).toFixed(0).padStart(21)} ${(lat.at(-1) ?? NaN).toFixed(0).padStart(18)} ${(done.reduce((a, x) => a + x.bytes, 0) / 1024).toFixed(0).padStart(9)}`);
}
await browser.close();
