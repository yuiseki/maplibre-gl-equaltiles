// Open the example in headless Chromium on the GPU and save screenshots.
// Usage: tsx scripts/shoot.ts <out-dir> [hash ...]   e.g. 10/35.681/139.767
import { chromium } from "playwright";
import { mkdirSync } from "node:fs";

const [outDir, ...hashes] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const base = process.env.EXAMPLE_URL ?? "http://127.0.0.1:5180/";
const env = { ...process.env } as Record<string, string>;
delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  env,
  args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-gl=angle", "--use-angle=gl-egl"],
});
const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
// Record main-thread long tasks (> 50 ms) from the start of each page.
await page.addInitScript(() => {
  (window as any).__long = [];
  new PerformanceObserver((l) => { for (const e of l.getEntries()) (window as any).__long.push(e.duration); }).observe({ type: "longtask", buffered: true });
});
const errors: string[] = [];
let netBytes = 0, netCount = 0;
page.on("requestfinished", async (r) => { if (!r.url().includes(".pmtiles")) return; netCount++; const s = await r.sizes().catch(() => null); if (s) netBytes += s.responseBodySize; });
page.on("console", async (m) => {
  if (m.type() !== "error" && m.type() !== "warning") return;
  const details = await Promise.all(m.args().map((a) => a.evaluate((v: unknown) => (v instanceof Error ? `${v.name}: ${v.message}\n${v.stack}` : String(v))).catch(() => "?")));
  errors.push(`${m.type()}: ${m.text()} ${details.join(" | ")} @ ${m.location().url}:${m.location().lineNumber}`);
});
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
for (const h of hashes.length ? hashes : ["10/35.681/139.767"]) {
  await page.goto(`${base}#${h}`);
  await page.waitForFunction(() => (window as any).map?.loaded() && (window as any).map?.areTilesLoaded(), null, { timeout: 60000 }).catch(() => errors.push(`timeout waiting for tiles at ${h}`));
  await page.waitForTimeout(500);
  // EVAL: JavaScript run on the page before the shot, with `map` in scope (to change paint properties
  // and the like); the shot waits for the map to settle again.
  if (process.env.EVAL) {
    const result = await page.evaluate((code) => new Function("map", code)((window as any).map), process.env.EVAL);
    if (result !== undefined) console.log("EVAL:", typeof result === "string" ? result : JSON.stringify(result));
    await page.waitForFunction(() => (window as any).map?.loaded() && (window as any).map?.areTilesLoaded(), null, { timeout: 60000 }).catch(() => errors.push(`timeout after EVAL at ${h}`));
    await page.waitForTimeout(500);
  }
  const renderer = await page.evaluate(() => {
    const gl = (window as any).map.painter.context.gl as WebGL2RenderingContext;
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : "?";
  }).catch(() => "?");
  const long: number[] = await page.evaluate(() => (window as any).__long);
  const loadMs = await page.evaluate(() => performance.now());
  console.log(`  pmtiles requests so far: ${netCount}, ${(netBytes / 1e6).toFixed(1)} MB`);
  console.log(`  long tasks: ${long.length}, total ${long.reduce((a, b) => a + b, 0).toFixed(0)} ms, max ${Math.max(0, ...long).toFixed(0)} ms; page time ${loadMs.toFixed(0)} ms`);
  const file = `${outDir}/${(process.env.TAG ?? "") + h.replaceAll("/", "_")}.png`;
  await page.screenshot({ path: file });
  console.log(file, renderer);
}
console.log(errors.length ? errors.join("\n") : "no console errors");
await browser.close();
