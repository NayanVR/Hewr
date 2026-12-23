// Builds the app it is run in, ready to go online: `site/` for the browser and, if the app has a server, `server.js`.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundleServer, hasServer, loadVite } from "./server.mjs";

const root = process.cwd();
const out = process.argv[2];
process.env.NODE_ENV = "production";
const vite = await loadVite(root);
await vite.build({ root, logLevel: "error", build: { outDir: join(out, "site"), emptyOutDir: true } });
if (hasServer(root)) writeFileSync(join(out, "server.js"), (await bundleServer(vite, root)).code);
