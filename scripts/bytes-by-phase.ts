// Where the bytes go: PMTiles bytes per bundle in each phase of the benchmark's walk
// (load at z10, 2 s pause, zoom in to z16, 2 s pause, zoom out to z5 and settle).
// Usage: tsx scripts/bytes-by-phase.ts [query]   (env CHROMIUM_PATH, EXAMPLE_URL)
import { chromium } from "playwright";
const base = process.env.EXAMPLE_URL ?? "http://127.0.0.1:5180/";
const query = process.argv[2] ?? "";
const env = { ...process.env } as Record<string, string>;
delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, env, args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-gl=angle", "--use-angle=gl-egl"] });
const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
await page.addInitScript("window.__name = (f) => f;");
let phase = "load";
const table = new Map<string, { n: number; bytes: number }>();
page.on("requestfinished", async (r) => {
  const u = r.url();
  if (!/\.pmtiles|index\.json|\/data\/|\.pbf/.test(u)) return;
  const bundle = u.includes("tile.yuiseki.net") ? "yuiseki" : (u.match(/equaltiles\.org\/([^/]+)/)?.[1] ?? u.split("/")[2]);
  const s = await r.sizes().catch(() => null);
  const k = `${phase}|${bundle}`, e = table.get(k) ?? { n: 0, bytes: 0 };
  e.n++; e.bytes += s?.responseBodySize ?? 0; table.set(k, e);
});
const center = [139.7671, 35.6812];
const t0 = Date.now();
await page.goto(`${base}?${query}#10/${center[1]}/${center[0]}`);
await page.waitForFunction(() => (window as any).map?.loaded() && (window as any).map?.areTilesLoaded(), null, { timeout: 90000 });
const times: Record<string, number> = { load: Date.now() - t0 };
const step = async (name: string, fn: string) => {
  phase = name; const t = Date.now();
  await page.evaluate(fn);
  times[name] = Date.now() - t;
};
const settle = `new Promise((res) => { const f = () => (map.loaded() && map.areTilesLoaded() ? res() : setTimeout(f, 20)); f(); })`;
await step("pause@10", `new Promise((r) => setTimeout(r, 2000))`);
await step("in 10->16", `new Promise((res) => { map.once("moveend", res); map.easeTo({ zoom: 16, duration: 3000 }); }).then(() => ${settle})`);
await step("pause@16", `new Promise((r) => setTimeout(r, 2000))`);
await step("out 16->5", `new Promise((res) => { map.once("moveend", res); map.easeTo({ zoom: 5, duration: 3000 }); }).then(() => ${settle})`);
await page.waitForTimeout(500);
console.log("phase ms:", JSON.stringify(times));
const phases = ["load", "pause@10", "in 10->16", "pause@16", "out 16->5"];
const bundles = [...new Set([...table.keys()].map((k) => k.split("|")[1]))];
console.log(["phase".padEnd(10), ...bundles.map((b) => b.slice(0, 22).padStart(24))].join(""));
for (const p of phases) console.log([p.padEnd(10), ...bundles.map((b) => { const e = table.get(`${p}|${b}`); return (e ? `${e.n} req ${(e.bytes / 1e6).toFixed(2)} MB` : "-").padStart(24); })].join(""));
const total = [...table.values()].reduce((a, e) => a + e.bytes, 0);
console.log(`total ${(total / 1e6).toFixed(1)} MB`);
await browser.close();
