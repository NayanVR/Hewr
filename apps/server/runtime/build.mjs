// Builds the app it is run in, ready to go online: `site/` for the browser and `server.js`.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bundleServer, KEPT, loadVite } from "./server.mjs";

const root = process.cwd();
const out = process.argv[2];
process.env.NODE_ENV = "production";
const vite = await loadVite(root);
await vite.build({ root, logLevel: "error", build: { outDir: join(out, "site"), emptyOutDir: true, assetsDir: KEPT } });
writeFileSync(join(out, "server.js"), (await bundleServer(vite, root)).code);

// The page says when it was opened, and by which link. Nothing is kept in the browser for it.
const page = join(out, "site/index.html");
const HELLO = '<script>navigator.sendBeacon?.("/api/_hewr",JSON.stringify({from:document.referrer}))</script>';
/**
 * When a file can't be loaded, because the app changed while the page was open, the page starts afresh: once a minute at most, and not without internet.
 * For a file that is gone Cloudflare gives the main page, which a browser then keeps in its place. So what the server does have is fetched again, and
 * nothing else: that would only keep more of the wrong thing.
 */
async function again() {
  try {
    if (Date.now() - sessionStorage._hewr < 60_000) return;
    sessionStorage._hewr = Date.now();
    const files = [...document.querySelectorAll("script[src],link[href]")].map((one) => one.src || one.href).concat(performance.getEntriesByType("resource").map(({ name }) => name));
    for (const file of new Set(files.filter((one) => one.startsWith(`${location.origin}/KEPT/`)))) {
      const now = await fetch(file, { cache: "no-store" });
      if (now.ok && !/html/.test(now.headers.get("content-type"))) await fetch(file, { cache: "reload" });
    }
    location.reload();
  } catch {}
}
const AGAIN = `<script>{const again=${String(again).replace("KEPT", KEPT)};addEventListener("vite:preloadError",again);addEventListener("error",({target:t})=>(t.src||t.href||"").includes?.("/${KEPT}/")&&again(),true)}</script>`;
if (existsSync(page)) {
  const html = readFileSync(page, "utf8").replace(/<script/i, (first) => AGAIN + first); // Before anything that can fail.
  const end = html.lastIndexOf("</body>");
  writeFileSync(page, end < 0 ? html + HELLO : html.slice(0, end) + HELLO + html.slice(end));
}
