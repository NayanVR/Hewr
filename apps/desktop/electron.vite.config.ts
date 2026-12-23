import { resolve } from "node:path";
import { defineConfig } from "electron-vite";
import web from "../web/vite.config.ts";

const external = ["electron", "bufferutil", "utf-8-validate"];

export default defineConfig({
  main: {
    build: {
      // Everything is bundled, so the packaged app carries no node_modules.
      externalizeDeps: false,
      minify: true,
      rollupOptions: {
        external,
        input: { index: resolve("src/main.ts"), server: resolve("../server/src/main.ts") },
      },
    },
  },
  preload: {
    build: {
      externalizeDeps: false,
      rollupOptions: { external, input: resolve("src/preload.ts"), output: { format: "cjs", entryFileNames: "preload.cjs" } },
    },
  },
  // The web config is bundled into this one, so its own folder is not known there.
  renderer: { ...web, root: resolve("../web"), resolve: { alias: { "@": resolve("../web/src") } }, build: { minify: true, rollupOptions: { input: resolve("../web/index.html") } } },
});
