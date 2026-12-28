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
const readList = (root) => (existsSync(join(root, "hewr.json")) ? JSON.parse(readFileSync(join(root, "hewr.json"), "utf8")) : {});

/** In front of a server that does things by itself: what decides when. Without schedules nothing is added. */
const ENTRY = "hewr-schedules";
function schedulePlugin(root) {
  const { all, database } = schedulesOf(readList(root));
  if (!all.length) return null;
  const path = (file) => JSON.stringify(file.replaceAll("\\", "/"));
  const server = path(join(root, "server/index.ts"));
  return {
    name: "hewr-schedules",
    enforce: "pre",
    resolveId: (id) => (id.endsWith(ENTRY) ? `\0${ENTRY}` : undefined), // Vite puts the app's folder in front of it.
    load: (id) =>
      id === `\0${ENTRY}`
        ? `import app from ${server};\nimport { withSchedules } from ${path(join(import.meta.dirname, "schedule.mjs"))};\nexport * from ${server};\nexport default withSchedules(app, ${JSON.stringify(all)}, "${bindingOf(database)}");`
        : undefined,
  };
}

/** The server as one file, and the files it was made from. */
export async function bundleServer(vite, root) {
  const plugin = schedulePlugin(root);
  const built = await vite.build({
    root,
    configFile: false,
    publicDir: false,
    plugins: [plugin],
    logLevel: "silent", // Errors are thrown.
    ssr: { noExternal: true, target: "webworker" },
    define: { "process.env.NODE_ENV": '"production"' },
    build: {
      ssr: plugin ? ENTRY : "server/index.ts",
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

/** How the last time of each went. */
export const RUNS = "SELECT name, at, state, said FROM _hewr_runs";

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
