// An app's own server, `server/index.ts`: how it is built, and how its databases get their tables. Used by the preview and
// by publishing, so what works in one works in the other. Plain JavaScript, for the same reason as preview.mjs.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { servicesOf } from "./known.mjs";

/** The version of Cloudflare's runtime apps are written for. The preview's own must be at least this new. */
export const RUNTIME = { date: "2026-12-01", flags: ["nodejs_compat"] };

/** Where the files are whose name changes with what is in them, so that a browser may keep them. A folder of our own: an app may have an `assets` with others. */
export const KEPT = "_hewr";

/** The app's own Vite. */
export const loadVite = async (root) => import(pathToFileURL(createRequire(join(root, "package.json")).resolve("vite")).href);

export const hasServer = (root) => existsSync(join(root, "server/index.ts"));

const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
/** Free Cloudflare accounts have five timers for all apps together, so an app gets one and works out itself what is due. */
export const TIMER = "*/15 * * * *";
const here = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** What an app does by itself, from its `hewr.json`. Throws when it can't be right. The database is where each time is noted. */
export function schedulesOf({ needs = {}, schedules = {} }) {
  const all = Object.entries(schedules).map(([key, { label, for: about = "", at, days = null, date = null, zone = here() }]) => {
    const wrong = (what) => new Error(`schedules.${key}: ${what}`);
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(key)) throw wrong("is not a name Hewr can use");
    for (const [text, max] of [[label ?? key, 40], [about, 200]]) if (typeof text !== "string" || text.length > max) throw wrong(`label and for are texts of at most 40 and 200 letters`);
    if (at !== "hourly" && !/^([01]\d|2[0-3]):(00|15|30|45)$/.test(at)) throw wrong('at must be "hourly" or a time on the quarter hour, like "09:15"');
    if (days && !(Array.isArray(days) && days.length && days.every((day) => DAYS.includes(day)))) throw wrong('days must be a list like ["monday"]');
    if (date && !(Number.isInteger(date) && date >= 1 && date <= 28)) throw wrong("date must be a day of the month from 1 to 28");
    if (days && date) throw wrong("use days or date, not both");
    try {
      new Intl.DateTimeFormat("en", { timeZone: zone });
    } catch {
      throw wrong('zone must be a time zone like "Asia/Kolkata"');
    }
    const plain = label ?? key.replaceAll("-", " ");
    return { key, label: plain.charAt(0).toUpperCase() + plain.slice(1), about, at, days, date, zone };
  });
  if (all.length > 10) throw new Error("schedules: at most 10");
  const database = Object.keys(needs).find((key) => needs[key].type === "database");
  if (all.length && !database) throw new Error('schedules: also needs a database in "needs", to note when each was last done');
  return { all, database };
}
/** The list of what an app needs. */
export const readList = (root) => (existsSync(join(root, "hewr.json")) ? JSON.parse(readFileSync(join(root, "hewr.json"), "utf8")) : {});

/** What is really started: the app's server, with the Keeper around it and, if it does things by itself, what decides when. */
const ENTRY = "hewr-server";
function entryPlugin(root, tellsRoutes) {
  const { all, database } = schedulesOf(readList(root));
  const path = (file) => JSON.stringify(file.replaceAll("\\", "/"));
  const ours = (file) => path(join(import.meta.dirname, file));
  const server = path(join(root, "server/index.ts"));
  const there = hasServer(root); // Without one, there still is something to count the visits.
  const code = `import { around } from ${ours("around.mjs")};
${there ? `import app from ${server};` : "const app = { fetch: () => new Response(null, { status: 404 }) };"}
import { withSchedules } from ${ours("schedule.mjs")};
${there ? `export * from ${server};` : ""}
const server = around(${all.length ? `withSchedules(app, ${JSON.stringify(all)}, "${bindingOf(database)}")` : "app"});
export default ${tellsRoutes ? `{ ...server, fetch: (request, env, ctx) => (new URL(request.url).pathname === "${ROUTES}" ? Response.json(app.routes?.map(({ method, path }) => ({ method, path })) ?? null) : server.fetch(request, env, ctx)) }` : "server"};`;
  return {
    name: ENTRY,
    enforce: "pre",
    resolveId: (id) => (id.endsWith(ENTRY) ? `\0${ENTRY}` : undefined), // Vite puts the app's folder in front of it.
    load: (id) => (id === `\0${ENTRY}` ? code : undefined),
  };
}

/** What the server asks its `env` for has to be in `hewr.json`, or nobody is told what the app needs. */
function checkList(root, files) {
  const { needs = {}, services = {} } = readList(root);
  const known = new Set([...Object.keys(needs).map(bindingOf), ...servicesOf({ services }).flatMap(({ keys }) => keys)]);
  const own = `${root.replaceAll("\\", "/")}/server/`;
  for (const file of files) {
    if (!file.startsWith(own) || !existsSync(file)) continue;
    for (const [, name] of readFileSync(file, "utf8").matchAll(/(?<!process\.)\benv\.([A-Z][A-Z0-9_]*)\b/g)) {
      if (!known.has(name)) throw new Error(`${file.slice(own.length - "server/".length)} uses env.${name}, but hewr.json does not list it`);
    }
  }
}

/** Which addresses an app has. Only answered where `stranger.mjs` runs it. */
export const ROUTES = "/_hewr_routes";

/** The server as one file, and the files it was made from. */
export async function bundleServer(vite, root, { tellsRoutes = false } = {}) {
  const built = await vite.build({
    root,
    configFile: false,
    publicDir: false,
    plugins: [entryPlugin(root, tellsRoutes)],
    logLevel: "silent", // Errors are thrown.
    ssr: { noExternal: true, target: "webworker" },
    define: { "process.env.NODE_ENV": '"production"' },
    build: {
      ssr: ENTRY,
      write: false,
      minify: false,
      target: "es2023",
      rollupOptions: { external: [/^cloudflare:/, /^node:/], output: { format: "es", codeSplitting: false } },
    },
  });
  const [main] = [built].flat()[0].output;
  const files = main.moduleIds ?? [];
  checkList(root, files);
  return { code: main.code, files };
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

/** Which steps still have to be done, and the first one that was rewritten after it had been done. */
export function compareSteps(steps, done) {
  const hashes = new Map(done.map(({ name, hash }) => [name, hash]));
  return {
    pending: steps.filter(({ name }) => !hashes.has(name)),
    rewritten: steps.find(({ name, hash }) => hashes.has(name) && hashes.get(name) !== hash)?.name ?? null,
  };
}
