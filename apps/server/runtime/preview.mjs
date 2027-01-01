// Runs the user's app with the app's own Vite, plus a small bridge to the Hewr window and, if it has one, its server.
// Plain JavaScript, and never bundled: it runs from the project folder. The project's own files are not changed.
import { createRequire } from "node:module";
import { join } from "node:path";
import { bridge } from "./bridge.mjs";
import { localServer } from "./local.mjs";
import { hasServer, loadVite } from "./server.mjs";

const root = process.cwd();
// `apart`: only for a picture, maybe while the person has the same folder on screen. Two that share Vite's folder would pull packages from under each other.
const [, , port, data, keys, apart] = process.argv;
const vite = await loadVite(root);

// Prepared up front. Found later, a package makes Vite rebuild React mid-session, and the app crashes until it reloads.
const { dependencies = {} } = createRequire(join(root, "package.json"))("./package.json");
const include = ["lucide-react", "clsx", "tailwind-merge", "class-variance-authority"].filter((d) => d in dependencies);

/** Only Hewr can download things, so it is asked to. */
let answered = () => {};
const runtime = () =>
  new Promise((resolve, reject) => {
    answered = ({ path, error }) => (path ? resolve(path) : reject(new Error(error)));
    process.send("server");
  });
process.on("message", async (message) => {
  if (!message.run) return answered(message);
  const { id, run } = message;
  process.send({ id, ...(await local.run(run).catch((error) => ({ state: "failed", said: error.message }))) });
});

let local = null;
const ID = "/@hewr/bridge";
const server = await vite.createServer({
  root,
  ...(apart && { cacheDir: "node_modules/.vite-look" }),
  logLevel: "error",
  clearScreen: false,
  optimizeDeps: { include },
  server: { host: "127.0.0.1", port: Number(port), strictPort: true, open: false, hmr: { overlay: false } },
  plugins: [
    {
      name: "hewr-bridge",
      resolveId: (id) => (id === ID ? ID : undefined),
      load: (id) => (id === ID ? `(${bridge})(import.meta.hot)` : undefined),
      transformIndexHtml: () => [{ tag: "script", attrs: { type: "module", src: ID }, injectTo: "head-prepend" }],
    },
    {
      name: "hewr-server",
      configureServer({ middlewares, watcher, ws }) {
        void local?.dispose(); // Vite starts over when its own settings change.
        const report = (message) => ws.send({ type: "error", err: { message, stack: "" } });
        const show = (shown) => process.send({ shown });
        local = localServer({ vite, root, port, data, keys, runtime, report, show });
        middlewares.use(local.handle);
        let soon;
        watcher.on("all", (_event, file) => {
          if (!local.concerns(file)) return;
          clearTimeout(soon); // Several files are often saved at once.
          soon = setTimeout(() => local.refresh().then((ok) => ok && ws.send({ type: "full-reload" })), 100);
        });
        if (hasServer(root)) void local.refresh();
      },
    },
  ],
});
await server.listen();
process.on("disconnect", () => {
  setTimeout(() => process.exit(0), 2_000).unref();
  void Promise.resolve(local?.dispose()).finally(() => process.exit(0));
});
process.send?.("ready");
