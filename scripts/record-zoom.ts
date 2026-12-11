// Records the benchmark's zoom (z10 -> z16 -> z5, 3 s each) for each case as a WebM video.
// Usage: tsx scripts/record-zoom.ts <out-dir> <case>=<url> ...   (env CHROMIUM_PATH, CPU_THROTTLE)
import { chromium } from "playwright";
import { mkdirSync, renameSync } from "node:fs";

const [outDir, ...pairs] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const env = { ...process.env } as Record<string, string>;
delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const center = [139.7671, 35.6812];
for (const pair of pairs) {
  const i = pair.indexOf("="), name = pair.slice(0, i), url = pair.slice(i + 1);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, env, args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-gl=angle", "--use-angle=gl-egl"] });
  const context = await browser.newContext({ viewport: { width: 640, height: 480 }, recordVideo: { dir: outDir, size: { width: 640, height: 480 } } });
  const page = await context.newPage();
  const videoStart = Date.now();
  await page.addInitScript("window.__name = (f) => f;");
  const throttle = Number(process.env.CPU_THROTTLE ?? 1);
  if (throttle > 1) await (await context.newCDPSession(page)).send("Emulation.setCPUThrottlingRate", { rate: throttle });
  const t0 = Date.now();
  await page.goto(`${url}#10/${center[1]}/${center[0]}`);
  await page.waitForFunction(() => (window as any).map?.loaded() && (window as any).map?.areTilesLoaded(), null, { timeout: 90000 });
  const loaded = Date.now() - t0;
  const zoomAt = (Date.now() - videoStart) / 1000;
  await page.evaluate(async (center) => {
    const map = (window as any).map;
    const settle = () => new Promise<void>((res) => { const f = () => (map.loaded() && map.areTilesLoaded() ? res() : setTimeout(f, 50)); f(); });
    for (const z of [16, 5]) {
      await new Promise<void>((res) => { map.once("moveend", () => res()); map.easeTo({ center, zoom: z, duration: 3000 }); });
      await settle();
      await new Promise((r) => setTimeout(r, 500));
    }
  }, center);
  const video = page.video()!;
  await context.close();
  const file = `${outDir}/${name}.webm`;
  renameSync(await video.path(), file);
  // The zoom starts zoomAt seconds into the video (trim there to line videos up).
  console.log(JSON.stringify({ name, loadedMs: loaded, zoomAt, file }));
  await browser.close();
}
