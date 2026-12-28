// Runs the app's server in the preview, on Cloudflare's own runtime, with databases, files and queues on this computer.
import { existsSync, readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { NOW } from "./schedule.mjs";
import { bindingOf, bundleServer, compareSteps, hasServer, readSteps, RUNS, RUNTIME, STEPS_DONE, STEPS_TABLE, stepSql } from "./server.mjs";

/** Vite writes paths with /, and Windows with \\. */
const slashes = (path) => path.replaceAll("\\", "/");

const readNeeds = (root) => {
  try {
    return Object.entries(JSON.parse(readFileSync(join(root, "hewr.json"), "utf8")).needs);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw new Error(`hewr.json: ${error.message}`);
  }
};

/** Everything in the preview is test information, so a database that cannot follow the app's steps starts again. */
async function prepare(db, steps) {
  const run = async () => {
    await db.prepare(STEPS_TABLE).run();
    const { pending, rewritten } = compareSteps(steps, (await db.prepare(STEPS_DONE).all()).results);
    if (rewritten) throw new Error(`${rewritten} was changed`);
    for (const step of pending) await db.batch([db.prepare(stepSql(step))]);
  };
  try {
    await run();
  } catch {
    // ponytail: chats share this one database, so two that disagree about it empty it in turn. One each if that annoys.
    const { results } = await db.prepare("SELECT type, name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY type DESC").all();
    if (results.length) await db.batch(["PRAGMA defer_foreign_keys = ON", ...results.map(({ type, name }) => `DROP ${type} "${name.replaceAll('"', '""')}"`)].map((sql) => db.prepare(sql)));
    await run(); // Fails for real if the steps themselves are wrong.
  }
}

/** `runtime` gives the folder the runtime is installed in; asked only once an app has a server. */
export function localServer({ vite, root, data, keys, runtime, report: tell }) {
  let secrets = {};
  /** What is reported ends up on screen and in the chat, so keys are taken out of it first. */
  const report = (message) => tell(Object.values(secrets).reduce((text, value) => text.replaceAll(value, "•••"), message));
  let mf = null;
  let url = null;
  let failure = null;
  let sources = new Set();
  let turn = Promise.resolve();

  const start = async () => {
    if (!hasServer(root)) return;
    const { code, files } = await bundleServer(vite, root);
    sources = new Set(files);
    const needs = readNeeds(root);
    secrets = keys && existsSync(keys) ? JSON.parse(readFileSync(keys, "utf8")) : {};
    const { Miniflare, convertV4MiniflareOptions, Log, LogLevel } = await import(
      pathToFileURL(createRequire(join(await runtime(), "package.json")).resolve("miniflare")).href
    );
    const of = (type, value = (key) => key) => Object.fromEntries(needs.filter(([, need]) => need.type === type).map(([key]) => [bindingOf(key), value(key)]));
    const options = convertV4MiniflareOptions({
      modules: [{ type: "ESModule", path: "server.js", contents: code }],
      compatibilityDate: RUNTIME.date,
      compatibilityFlags: RUNTIME.flags,
      bindings: secrets,
      d1Databases: of("database"),
      r2Buckets: of("files"),
      queueProducers: of("queue", (key) => ({ queueName: key })),
      queueConsumers: Object.fromEntries(Object.values(of("queue")).map((key) => [key, { maxBatchTimeout: 1 }])),
      resourcePersistencePath: data,
      cf: false, // Would ask Cloudflare where this computer is.
      log: new Log(LogLevel.NONE),
    });
    if (mf) await mf.setOptions(options);
    else mf = new Miniflare(options);
    url = await mf.ready;
    for (const [binding, key] of Object.entries(of("database"))) await prepare(await mf.getD1Database(binding), readSteps(root, key));
  };
  /** Resolves to whether it worked. */
  const refresh = () =>
    (turn = turn.then(start).then(
      () => {
        failure = null;
        return true;
      },
      (error) => {
        failure = error;
        report(error.message);
        return false;
      },
    ));

  return {
    refresh,
    /** Does something the app would do by itself, right now. Gives back how that went. */
    async run(key) {
      await turn;
      if (failure || !mf) throw failure ?? new Error("The server is not running.");
      const db = bindingOf(readNeeds(root).find(([, { type }]) => type === "database")?.[0] ?? "");
      const time = Date.now();
      await (await mf.getWorker()).scheduled({ cron: NOW + key, scheduledTime: new Date(time) });
      const { results } = await (await mf.getD1Database(db)).prepare(`${RUNS} WHERE name = ? AND at = ?`).bind(key, time).all();
      if (!results[0]) throw new Error(`"${key}" is not in this version of the app.`);
      const { state, said } = results[0];
      if (state === "failed") report(`"${key}" failed when it was tried: ${said}`);
      return { state, said };
    },
    dispose: () => mf?.dispose(),
    concerns: (changed) => {
      const file = slashes(changed);
      return file.startsWith(`${slashes(root)}/server/`) || file === `${slashes(root)}/hewr.json` || sources.has(file);
    },
    /** The same paths that reach the server online. */
    async handle(req, res, next) {
      if (!req.url.startsWith("/api/") || !hasServer(root)) return next();
      await turn;
      const fail = (status, message) => {
        res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
        res.end(message);
      };
      if (failure || !url) return fail(500, failure?.message ?? "The server is not running.");
      const { method, headers } = req;
      const forward = httpRequest({ host: url.hostname, port: url.port, path: req.url, method, headers }, (answer) => {
        res.writeHead(answer.statusCode, answer.rawHeaders);
        answer.pipe(res);
        if (answer.statusCode !== 500) return;
        let text = "";
        answer.on("data", (chunk) => (text = (text + chunk).slice(0, 3_000)));
        answer.on("end", () => report(`${method} ${req.url} answered 500\n${text}`));
      });
      forward.on("error", (error) => (res.headersSent ? res.destroy() : fail(502, error.message)));
      res.on("close", () => forward.destroy());
      req.pipe(forward);
    },
  };
}
