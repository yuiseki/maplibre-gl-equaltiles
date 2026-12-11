// Network timeline of the first load (until every tile is loaded): each request with its start,
// end and size, relative to navigation. Usage: tsx scripts/load-timeline.ts [query]
import { chromium } from "playwright";
const base = process.env.EXAMPLE_URL ?? "http://127.0.0.1:5180/";
const env = { ...process.env } as Record<string, string>;
delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, env, args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-gl=angle", "--use-angle=gl-egl"] });
const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
const rows: { url: string; start: number; end: number; bytes: number; range: string }[] = [];
const t0 = Date.now();
page.on("requestfinished", async (r) => {
  const u = r.url();
  if (u.startsWith("http://127.0.0.1")) return;
  const s = await r.sizes().catch(() => null), t = r.timing();
  rows.push({ url: u.replace(/^https:\/\/[^/]+/, "").slice(0, 60), start: t.startTime - t0, end: t.startTime - t0 + t.responseEnd, bytes: s?.responseBodySize ?? 0, range: (await r.allHeaders())["range"] ?? "" });
});
await page.goto(`${base}?${process.argv[2] ?? ""}#10/35.6812/139.7671`);
await page.waitForFunction(() => (window as any).map?.loaded() && (window as any).map?.areTilesLoaded(), null, { timeout: 90000 });
const done = Date.now() - t0;
const nav = await page.evaluate(() => { const n = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming; return { dcl: n.domContentLoadedEventEnd, load: n.loadEventEnd }; });
console.log(`all tiles loaded at ${done} ms; DOMContentLoaded ${nav.dcl.toFixed(0)} ms, load ${nav.load.toFixed(0)} ms`);
for (const r of rows.sort((a, b) => a.start - b.start)) console.log(`${r.start.toFixed(0).padStart(5)} -> ${r.end.toFixed(0).padStart(5)} ms ${(r.bytes / 1024).toFixed(0).padStart(6)} KiB  ${r.url} ${r.range}`);
await browser.close();
