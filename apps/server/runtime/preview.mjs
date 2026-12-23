// Runs the user's app with the app's own Vite, plus a small bridge to the Hewr window.
// Plain JavaScript, and never bundled: it runs from the project folder. The project's own files are not changed.
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { bridge } from "./bridge.mjs";

const root = process.cwd();
const require = createRequire(join(root, "package.json"));
const vite = await import(pathToFileURL(require.resolve("vite")).href);

// Prepared up front. Found later, a package makes Vite rebuild React mid-session, and the app crashes until it reloads.
const { dependencies = {} } = require("./package.json");
const include = ["lucide-react", "clsx", "tailwind-merge", "class-variance-authority"].filter((d) => d in dependencies);

const ID = "/@hewr/bridge";
const server = await vite.createServer({
  root,
  logLevel: "error",
  clearScreen: false,
  optimizeDeps: { include },
  server: { host: "127.0.0.1", port: Number(process.argv[2]), strictPort: true, open: false, hmr: { overlay: false } },
  plugins: [
    {
      name: "hewr-bridge",
      resolveId: (id) => (id === ID ? ID : undefined),
      load: (id) => (id === ID ? `(${bridge})(import.meta.hot)` : undefined),
      transformIndexHtml: () => [{ tag: "script", attrs: { type: "module", src: ID }, injectTo: "head-prepend" }],
    },
  ],
});
await server.listen();
process.on("disconnect", () => process.exit(0));
process.send?.("ready");
