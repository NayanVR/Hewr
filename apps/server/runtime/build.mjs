// Builds the app it is run in, ready to go online: `site/` for the browser and `server.js`.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundleServer, loadVite } from "./server.mjs";

const root = process.cwd();
const out = process.argv[2];
process.env.NODE_ENV = "production";
const vite = await loadVite(root);
await vite.build({ root, logLevel: "error", build: { outDir: join(out, "site"), emptyOutDir: true } });
writeFileSync(join(out, "server.js"), (await bundleServer(vite, root)).code);

// The page says when it was opened, and by which link. Nothing is kept in the browser for it.
const page = join(out, "site/index.html");
const HELLO = '<script>navigator.sendBeacon?.("/api/_hewr",JSON.stringify({from:document.referrer}))</script>';
if (existsSync(page)) {
  const html = readFileSync(page, "utf8");
  const end = html.lastIndexOf("</body>");
  writeFileSync(page, end < 0 ? html + HELLO : html.slice(0, end) + HELLO + html.slice(end));
}
