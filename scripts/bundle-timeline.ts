// When each bundle's tiles start and finish on the first load (from the example's ?trace=1).
// Usage: tsx scripts/bundle-timeline.ts [query] [hash]
import { chromium } from "playwright";
const base = process.env.EXAMPLE_URL ?? "http://127.0.0.1:5180/";
const env = { ...process.env } as Record<string, string>;
delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, env, args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-gl=angle", "--use-angle=gl-egl"] });
const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
await page.goto(`${base}?trace=1&${process.argv[2] ?? ""}#${process.argv[3] ?? "10/35.6812/139.7671"}`);
await page.waitForFunction(() => (window as any).map?.loaded() && (window as any).map?.areTilesLoaded(), null, { timeout: 120000 });
const loaded = await page.evaluate(() => performance.now());
const trace: { url: string; t0: number; t1?: number; aborted?: boolean }[] = await page.evaluate(() => (window as any).__trace);
const by = new Map<string, { n: number; first: number; last: number; aborted: number }>();
for (const e of trace) {
  const m = /equaltiles:\/\/(.*)\/\d+\/\d+\/\d+$/.exec(e.url);
  if (!m) continue;
  const name = m[1].split("/").pop()!;
  const b = by.get(name) ?? { n: 0, first: Infinity, last: 0, aborted: 0 };
  b.n++; b.first = Math.min(b.first, e.t0);
  if (e.aborted) b.aborted++; else b.last = Math.max(b.last, e.t1 ?? 0);
  by.set(name, b);
}
console.log(`all tiles loaded at ${loaded.toFixed(0)} ms`);
for (const [name, b] of by) console.log(`  ${name.padEnd(24)} ${String(b.n).padStart(3)} tiles, asked from ${b.first.toFixed(0).padStart(5)} ms, last done ${b.last.toFixed(0).padStart(5)} ms, aborted ${b.aborted}`);
await browser.close();
