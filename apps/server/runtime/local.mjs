// Runs the app's server in the preview, on Cloudflare's own runtime, with the same Keeper as online. Everything is on this computer.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { servicesOf } from "./known.mjs";
import { pretender } from "./pretend.mjs";
import { NOW } from "./schedule.mjs";
import { bindingOf, bundleServer, compareSteps, hasServer, readList, readSteps, RUNTIME } from "./server.mjs";
import { standIn } from "./standin.mjs";

/** Vite writes paths with /, and Windows with \\. */
const slashes = (path) => path.replaceAll("\\", "/");
const APP = "preview";
/** With keys of its own the preview really sends, so it gets a tight limit. */
const PER_DAY = 20;
const ours = (name) => ({ type: "ESModule", path: name, contents: readFileSync(join(import.meta.dirname, name), "utf8") });

/** Everything in the preview is test information, so a database that cannot follow the app's steps starts again. */
async function prepare(keeper, key, steps) {
  const run = async () => {
    const { pending, rewritten } = compareSteps(steps, (await keeper(key, "state")).steps);
    if (rewritten) throw new Error(`${rewritten} was changed`);
    await keeper(key, "apply", pending);
  };
  try {
    await run();
  } catch {
    // ponytail: chats share this one database, so two that disagree about it empty it in turn. One each if that annoys.
    await keeper(key, "erase");
    await run(); // Fails for real if the steps themselves are wrong.
  }
}

/** What was typed in before there was a Keeper, moved over once. */
async function bring(db, keeper, key) {
  const all = async (sql) => (await db.prepare(sql).all()).results;
  const parts = await all("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'");
  const tables = parts.filter(({ type }) => type === "table");
  if (!tables.length || (await keeper(key, "schema")).tables.length) return;
  const rows = {};
  for (const { name } of tables) {
    rows[name] = await all(`SELECT * FROM "${name.replaceAll('"', '""')}"`);
    for (const row of rows[name]) for (const field in row) if (Array.isArray(row[field])) row[field] = { base64: Buffer.from(row[field]).toString("base64") };
  }
  await keeper(key, "load", { tables, rest: parts.filter(({ type }) => type !== "table"), rows });
}

/** `runtime` gives the folder the runtime is installed in; asked only once an app has a server. `show` is told what would have been sent. */
export function localServer({ vite, root, port, data, keys, runtime, report: tell, show }) {
  let secrets = {};
  /** What is reported ends up on screen and in the chat, so keys are taken out of it first. */
  const report = (message) => tell(Object.values(secrets).reduce((text, value) => text.replaceAll(value, "•••"), message));
  const pretend = pretender(`http://127.0.0.1:${port}`);
  const door = randomBytes(32).toString("base64");
  const seal = randomBytes(32).toString("base64");
  let mf = null;
  let url = null;
  let failure = null;
  let sources = new Set();
  let turn = Promise.resolve();

  /** The same way in as Hewr has online. */
  const keeper = async (key, does, ...args) => {
    const response = await (await mf.getWorker("keeper")).fetch("http://keeper/", { method: "POST", headers: { "x-hewr": door }, body: JSON.stringify({ app: APP, key, does, args }) });
    const { ok, error } = await response.json();
    if (error !== undefined) throw new Error(error);
    return ok;
  };

  const start = async () => {
    if (!hasServer(root)) return;
    const { code, files } = await bundleServer(vite, root);
    sources = new Set(files);
    const list = readList(root);
    const needs = Object.entries(list.needs ?? {});
    secrets = keys && existsSync(keys) ? JSON.parse(readFileSync(keys, "utf8")) : {};
    const services = servicesOf(list).map((one) => ({ ...one, connected: one.keys.length > 0 && one.keys.every((name) => Object.hasOwn(secrets, name)) }));
    const { Miniflare, convertV4MiniflareOptions, Log, LogLevel, Response } = await import(
      pathToFileURL(createRequire(join(await runtime(), "package.json")).resolve("miniflare")).href
    );
    const of = (type, value = (key) => key) => Object.fromEntries(needs.filter(([, need]) => need.type === type).map(([key]) => [bindingOf(key), value(key)]));
    const moved = join(data, "moved");
    const old = existsSync(join(data, "d1")) && !existsSync(moved) ? of("database") : {};
    const both = { compatibilityDate: RUNTIME.date, compatibilityFlags: RUNTIME.flags };
    const options = convertV4MiniflareOptions({
      workers: [
        {
          name: "app",
          ...both,
          modules: [{ type: "ESModule", path: "server.js", contents: code }],
          bindings: {
            HEWR: { databases: of("database") },
            ...Object.fromEntries(services.flatMap(({ secret, open, sample, connected }) => [...secret.map((name) => [name, standIn(name)]), ...open.map((name) => [name, connected ? secrets[name] : sample[name]])])),
          },
          serviceBindings: { KEEPER: { name: "keeper", entrypoint: "App", props: { app: APP } } },
          r2Buckets: of("files"),
          queueProducers: of("queue", (key) => ({ queueName: key })),
          queueConsumers: Object.fromEntries(Object.values(of("queue")).map((key) => [key, { maxBatchTimeout: 1 }])),
        },
        {
          name: "keeper",
          ...both,
          modules: ["keeper.mjs", "standin.mjs"].map(ours),
          bindings: { DOOR_HERE: door, SEAL: seal },
          durableObjects: { KEEPER: { className: "Keeper", useSQLite: true } },
          d1Databases: old,
          serviceBindings: {
            PRETEND: async (request) => {
              const service = request.headers.get("x-hewr-service");
              const body = (await request.text()).slice(0, 20_000);
              if (request.method !== "GET") show({ service, url: request.url, body });
              return Response.json(pretend.answer(service, request.method, request.url, body));
            },
          },
        },
      ],
      resourcePersistencePath: data,
      cf: false, // Would ask Cloudflare where this computer is.
      log: new Log(LogLevel.NONE),
    });
    if (mf) await mf.setOptions(options);
    else mf = new Miniflare(options);
    url = await mf.ready;
    for (const [binding, key] of Object.entries(old)) await bring(await mf.getD1Database(binding, "keeper"), keeper, key);
    if (Object.keys(old).length) writeFileSync(moved, "");
    for (const { service, host, keys: names, connected } of services) {
      const values = connected ? Object.fromEntries(names.map((name) => [name, secrets[name]])) : null;
      await keeper(undefined, "give", service, { host, names, values, perDay: PER_DAY });
    }
    for (const key of Object.values(of("database"))) await prepare(keeper, key, readSteps(root, key));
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
      const [database] = Object.entries(readList(root).needs ?? {}).find(([, { type }]) => type === "database") ?? [];
      const time = Date.now();
      await (await mf.getWorker("app")).scheduled({ cron: NOW + key, scheduledTime: new Date(time) });
      const last = (await keeper(database, "state")).runs.find(({ name, at }) => name === key && at === time);
      if (!last) throw new Error(`"${key}" is not in this version of the app.`);
      const { state, said } = last;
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
      const page = pretend.page(req.url, req.method);
      if (page) return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(page);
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
