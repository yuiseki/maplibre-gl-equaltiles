// Opens the example and prints where the map is and what it reports (diagnostics for 3D terrain).
// Usage: tsx scripts/peek-terrain.ts <url>
import { chromium } from "playwright";
const env = { ...process.env } as Record<string, string>;
delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, env, args: ["--ignore-gpu-blocklist", "--enable-gpu", "--use-gl=angle", "--use-angle=gl-egl"] });
const page = await browser.newPage({ viewport: { width: 1024, height: 768 } });
page.on("console", (m) => console.log("console", m.type(), m.text().slice(0, 300)));
page.on("pageerror", (e) => console.log("pageerror", e.message));
await page.goto(process.argv[2]);
await page.waitForTimeout(8000);
console.log(await page.evaluate(() => {
  const m = (window as any).map;
  return JSON.stringify({ href: location.href, c: m.getCenter(), z: m.getZoom(), pitch: m.getPitch(), terrain: m.getTerrain(), loaded: m.loaded() });
}));
await browser.close();
