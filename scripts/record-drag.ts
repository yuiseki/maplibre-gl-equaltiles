// Record a video of dragging a pitched map with the mouse (the way buildings flicker shows up).
// Usage: tsx scripts/record-drag.ts <out-dir> [hash] [drags]   (env CHROMIUM_PATH, EXAMPLE_URL, QUERY)
import { chromium } from "playwright";

const [outDir, hash = "12.6/35.681/139.767/0/70", dragsArg = "6"] = process.argv.slice(2);
const base = process.env.EXAMPLE_URL ?? "http://127.0.0.1:5180/";
const env = { ...process.env } as Record<string, string>;
delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  env,
  args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-gl=angle", "--use-angle=gl-egl"],
});
const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, recordVideo: { dir: outDir, size: { width: 1024, height: 768 } } });
const page = await context.newPage();
await page.goto(`${base}${process.env.QUERY ?? ""}#${hash}`);
await page.waitForFunction(() => (window as any).map?.loaded() && (window as any).map?.areTilesLoaded(), null, { timeout: 120000 }).catch(() => console.log("timeout waiting for tiles"));
await page.waitForTimeout(1000);
const t0 = Date.now();
console.log("drag starts at", ((Date.now() - t0) / 1000).toFixed(1));
for (let i = 0; i < Number(dragsArg); i++) {
  // Small drags back and forth across the middle of the screen.
  const dx = i % 2 ? -Number(process.env.DX ?? 150) : Number(process.env.DX ?? 150), dy = 0;
  await page.mouse.move(512, 450);
  await page.mouse.down();
  for (let k = 1; k <= 15; k++) { await page.mouse.move(512 + (dx * k) / 15, 450 + (dy * k) / 15); await page.waitForTimeout(Number(process.env.STEP_MS ?? 30)); }
  await page.mouse.up();
  await page.waitForTimeout(Number(process.env.PAUSE_MS ?? 700));
}
await page.waitForFunction(() => (window as any).map?.areTilesLoaded(), null, { timeout: 120000 }).catch(() => console.log("timeout after the drags"));
await page.waitForTimeout(1500);
// Building tiles the view wants that are not drawn: errored, or never loaded.
console.log("missing", JSON.stringify(await page.evaluate(() => {
  const map = (window as any).map, tm = map.style.tileManagers.buildings, src = tm.getSource();
  return map.coveringTiles({ tileSize: 512, minzoom: src.minzoom, maxzoom: src.maxzoom })
    .map((id: any) => ({ id: `${id.canonical.z}/${id.canonical.x}/${id.canonical.y}`, state: tm.getTileByID(id.key)?.state ?? "none" }))
    .filter((t: any) => t.state !== "loaded");
})));
await context.close();
console.log((await page.video()?.path()) ?? "no video");
await browser.close();
