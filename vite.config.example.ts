import { defineConfig } from "vite";
import { resolve } from "node:path";

export default defineConfig({
  root: "example",
  // Relative paths, so the built site works under any path (GitHub Pages serves it at /<repo>/).
  base: "./",
  build: {
    outDir: "../dist-example",
    emptyOutDir: true,
    rollupOptions: { input: { index: resolve(import.meta.dirname, "example/index.html"), healpix: resolve(import.meta.dirname, "example/healpix.html") } },
    // maplibre-gl alone is about 1 MB minified; the example does not split it.
    chunkSizeWarningLimit: 1600,
  },
  server: { host: "127.0.0.1", port: 5180 },
});
