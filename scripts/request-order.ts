// The order in which MapLibre asks for tiles on the first load, and when each is answered, against
// the distance of the tile from the screen centre. Usage: tsx scripts/request-order.ts [query] [hash]
import { chromium } from "playwright";
const base = process.env.EXAMPLE_URL ?? "http://127.0.0.1:5180/";
const env = { ...process.env } as Record<string, string>;
delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, env, args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-gl=angle", "--use-angle=gl-egl"] });
const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
await page.goto(`${base}?trace=1&${process.argv[2] ?? ""}#${process.argv[3] ?? "15/35.6812/139.7671"}`);
await page.waitForFunction(() => (window as any).map?.loaded() && (window as any).map?.areTilesLoaded(), null, { timeout: 120000 });
const { trace, center } = await page.evaluate(() => ({ trace: (window as any).__trace, center: (window as any).map.getCenter() }));
const rows: { bundle: string; z: number; d: number; t0: number; t1: number; aborted: boolean }[] = [];
for (const e of trace as { url: string; t0: number; t1?: number; aborted?: boolean }[]) {
  const m = /equaltiles:\/\/(.*)\/(\d+)\/(\d+)\/(\d+)$/.exec(e.url);
  if (!m) continue;
  const z = +m[2], n = 2 ** z, s = Math.sin((center.lat * Math.PI) / 180);
  const cx = ((center.lng + 180) / 360) * n, cy = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n;
  // Distance from the centre to the tile's middle, in km on the ground.
  const km = (Math.hypot(+m[3] + 0.5 - cx, +m[4] + 0.5 - cy) / n) * 40075 * Math.cos((center.lat * Math.PI) / 180);
  rows.push({ bundle: m[1].split("/").pop()!, z, d: km, t0: e.t0, t1: e.t1 ?? NaN, aborted: !!e.aborted });
}
for (const b of [...new Set(rows.map((r) => r.bundle))]) {
  const rs = rows.filter((r) => r.bundle === b && !r.aborted);
  const top = rs;
  const fmt = (r: (typeof rs)[number]) => `${r.d.toFixed(0)}km/z${r.z}`;
  const byAsk = [...top].sort((p, q) => p.t0 - q.t0).map(fmt).join(" ");
  const byDone = [...top].sort((p, q) => p.t1 - q.t1).map((r) => `${fmt(r)}@${(r.t1 / 1000).toFixed(1)}s`).join(" ");
  const nearest = top.reduce((p, q) => (q.d < p.d ? q : p));
  console.log(`${b}: centre tile done ${nearest.t1.toFixed(0)} ms, all done ${Math.max(...top.map((r) => r.t1)).toFixed(0)} ms`);
  console.log(`  asked: ${byAsk}`);
  console.log(`  done:  ${byDone}`);
}
await browser.close();
