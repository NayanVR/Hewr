// Calls every address of an app's server as someone who isn't signed in: `node stranger.mjs <app> <folder of the runtime>`. Whatever isn't under
// /api/open/ has to refuse. On Cloudflare's own runtime, like the preview, with an empty database that is thrown away and without any keys.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localServer } from "./local.mjs";
import { loadVite, ROUTES } from "./server.mjs";

const [, , root, runtime] = process.argv;
const data = mkdtempSync(join(tmpdir(), "hewr-stranger-"));
const wrong = [];
const local = localServer({ vite: await loadVite(root), root, port: 0, data, keys: null, runtime: async () => runtime, report: (message) => wrong.push(`Can't work: the server doesn't start. ${message.slice(0, 1_000)}`), show() {}, tellsRoutes: true });

/** Something that fits where an address has a changing piece. Only what begins with /api/ reaches the server. */
const filled = (path) => path.replace(/^\/(?:\*|:\w+(?:\{[^}]*\})?)/, (piece) => (piece === "/*" ? "/api/x" : "/api")).replace(/\/:\w+(?:\{[^}]*\})?\?/g, "").replace(/:\w+(?:\{[^}]*\})?/g, "1").replaceAll("*", "x");
/** Without anything, and with a sign-in that was made up. */
const AS = [{}, { authorization: `Bearer ${"0".repeat(64)}` }];
try {
  if (await local.refresh()) {
    const base = local.url();
    const told = await fetch(new URL(ROUTES, base));
    const text = await told.text();
    const routes = told.ok ? JSON.parse(text) : null;
    if (!told.ok) wrong.push(`Can't work: the server doesn't start. ${text.slice(0, 1_000)}`);
    else if (!routes) wrong.push("server/index.ts doesn't give Hono's app as its default export, so Hewr can't see which addresses it has. Do it as in CLAUDE.md.");
    const all = new Map();
    for (const { method, path } of routes ?? []) if (/^\/api(\/|$)/.test(filled(path)) && !/^\/api\/open(\/|$)/.test(path)) all.set(`${method} ${path}`, { method, path });
    const ask = async ([name, { method, path }]) => {
      for (const headers of AS) {
        const asked = method === "ALL" ? "GET" : method;
        const has = !["GET", "HEAD"].includes(asked);
        const status = await fetch(new URL(filled(path), base), {
          method: asked,
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
          headers: { ...headers, ...(has && { "content-type": "application/json" }) },
          ...(has && { body: "{}" }),
        }).then((answer) => (answer.body?.cancel(), answer.status), () => "nothing");
        // "ALL" may be something that stands before others, like the check itself, and then there is nothing behind it.
        if (status === 401 || status === 403 || (method === "ALL" && status === 404)) continue;
        return wrong.push(`${name} answers ${status} to ${headers.authorization ? "someone with a made-up sign-in" : "someone who isn't signed in"}. It has to refuse with 401 or 403 before anything else, or belongs under /api/open/ if it is meant for anyone in the world.`);
      }
    };
    const waiting = [...all];
    await Promise.all([...Array(8)].map(async () => { while (waiting.length) await ask(waiting.shift()); }));
  }
} finally {
  await local.dispose()?.catch(() => {}); // Fails once more when it never started.
  rmSync(data, { recursive: true, force: true, maxRetries: 5 });
}
writeFileSync(1, `\n${JSON.stringify(wrong)}`);
process.exit();
