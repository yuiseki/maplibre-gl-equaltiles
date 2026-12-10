import { defineConfig } from "vite";

export default defineConfig({
  root: "example",
  base: "./",
  build: { outDir: "../dist-example", emptyOutDir: true },
  server: { host: "127.0.0.1", port: 5180 },
});
