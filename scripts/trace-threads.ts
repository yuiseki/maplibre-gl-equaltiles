// Chrome trace of the first load: busy time per thread (main, MapLibre workers, EqualTiles worker)
// in 100 ms bins, until every tile is loaded. Usage: tsx scripts/trace-threads.ts [query]
// EXAMPLE_URL picks the page (healpix.html too), VIEW the hash (default 10/35.6812/139.7671).
import { chromium } from "playwright";
import { readFileSync } from "node:fs";
const base = process.env.EXAMPLE_URL ?? "http://127.0.0.1:5180/";
const env = { ...process.env } as Record<string, string>;
delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, env, args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-gl=angle", "--use-angle=gl-egl"] });
const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
const file = `${process.env.TRACE_DIR ?? "logs"}/trace-first-load.json`;
await browser.startTracing(page, { path: file, categories: ["devtools.timeline", "disabled-by-default-devtools.timeline", "v8.execute", "toplevel"] });
const t0 = Date.now();
await page.goto(`${base}?${process.argv[2] ?? ""}#${process.env.VIEW ?? "10/35.6812/139.7671"}`);
await page.waitForFunction(() => (window as any).map?.loaded() && (window as any).map?.areTilesLoaded(), null, { timeout: 90000 });
const loaded = Date.now() - t0;
await browser.stopTracing();
await browser.close();
const ev = JSON.parse(readFileSync(file, "utf8")).traceEvents as any[];
const names = new Map<string, string>();
for (const e of ev) if (e.ph === "M" && e.name === "thread_name") names.set(`${e.pid}:${e.tid}`, e.args.name);
const nav = ev.find((e) => e.name === "navigationStart" || e.name === "TracingStartedInBrowser")?.ts ?? Math.min(...ev.filter((e) => e.ts).map((e) => e.ts));
const busy = new Map<string, number[]>();
for (const e of ev) {
  if (e.ph !== "X" || !(e.name === "RunTask" || e.name === "ThreadControllerImpl::RunTask")) continue;
  const k = names.get(`${e.pid}:${e.tid}`) ?? `${e.pid}:${e.tid}`;
  if (!/Main|Worker|Compositor|VizCompositor|GpuMain/i.test(k)) continue;
  const key = `${k} ${e.tid}`;
  if (!busy.has(key)) busy.set(key, new Array(Math.ceil(loaded / 100) + 5).fill(0));
  const arr = busy.get(key)!;
  let s = (e.ts - nav) / 1000, end = s + e.dur / 1000;
  while (s < end) { const b = Math.floor(s / 100); const nb = Math.min(end, (b + 1) * 100); if (b >= 0 && b < arr.length) arr[b] += nb - s; s = nb; }
}
console.log(`loaded at ${loaded} ms (page clock); busy ms per 100 ms bin:`);
for (const [k, arr] of [...busy].sort()) {
  const tot = arr.reduce((a, b) => a + b, 0);
  if (tot < 20) continue;
  console.log(`${k.padEnd(28)} total ${tot.toFixed(0).padStart(5)} | ${arr.map((v) => (v < 5 ? "." : v < 50 ? "o" : "#")).join("")}`);
}
