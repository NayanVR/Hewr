// An app's own server, `server/index.ts`: how it is built, and how its databases get their tables. Used by the preview and
// by publishing, so what works in one works in the other. Plain JavaScript, for the same reason as preview.mjs.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** The version of Cloudflare's runtime apps are written for. The preview's own must be at least this new. */
export const RUNTIME = { date: "2026-12-01", flags: ["nodejs_compat"] };

/** The app's own Vite. */
export const loadVite = async (root) => import(pathToFileURL(createRequire(join(root, "package.json")).resolve("vite")).href);

export const hasServer = (root) => existsSync(join(root, "server/index.ts"));

/** The server as one file, and the files it was made from. */
export async function bundleServer(vite, root) {
  const built = await vite.build({
    root,
    configFile: false,
    publicDir: false,
    logLevel: "silent", // Errors are thrown.
    ssr: { noExternal: true, target: "webworker" },
    define: { "process.env.NODE_ENV": '"production"' },
    build: {
      ssr: "server/index.ts",
      write: false,
      minify: false,
      target: "es2023",
      rollupOptions: { external: [/^cloudflare:/, /^node:/], output: { format: "es", codeSplitting: false } },
    },
  });
  const [main] = [built].flat()[0].output;
  return { code: main.code, files: main.moduleIds ?? [] };
}

/** What the server knows a part by: `order-photos` is `env.ORDER_PHOTOS`. */
export const bindingOf = (key) => key.toUpperCase().replaceAll("-", "_");

const STEP = /^\d{4}_[a-z0-9_-]+\.sql$/;
/** The steps that made a database what it is, oldest first: `server/migrations/<key>/0001_name.sql`. */
export function readSteps(root, key) {
  const folder = join(root, "server/migrations", key);
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => !name.startsWith("."))
    .sort()
    .map((name) => {
      if (!STEP.test(name)) throw new Error(`server/migrations/${key}/${name}: must be named like 0001_create_orders.sql`);
      const sql = readFileSync(join(folder, name), "utf8").replaceAll("\r\n", "\n");
      return { name, sql, hash: createHash("sha256").update(sql).digest("hex").slice(0, 32) };
    });
}

export const STEPS_TABLE = "CREATE TABLE IF NOT EXISTS _hewr_steps (name TEXT PRIMARY KEY, hash TEXT NOT NULL, at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)";
export const STEPS_DONE = "SELECT name, hash FROM _hewr_steps";
/** Which steps still have to be done, and the first one that was rewritten after it had been done. */
export function compareSteps(steps, done) {
  const hashes = new Map(done.map(({ name, hash }) => [name, hash]));
  return {
    pending: steps.filter(({ name }) => !hashes.has(name)),
    rewritten: steps.find(({ name, hash }) => hashes.has(name) && hashes.get(name) !== hash)?.name ?? null,
  };
}
/** One step and the note that it was done, sent as one piece: D1 does both or neither. Names and hashes hold no quotes. */
export const stepSql = ({ name, sql, hash }) => `${sql}\n;INSERT INTO _hewr_steps (name, hash) VALUES ('${name}', '${hash}');`;
