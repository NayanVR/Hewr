import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import type { PartChange, Schedule, SiteView } from "@hewr/contracts";
import { Effect } from "effect";
import { servicesOf } from "../runtime/known.mjs";
import { bindingOf, compareSteps, readList, readSteps, RUNS, RUNTIME, type Step, STEPS_DONE, STEPS_TABLE, stepSql, TIMER } from "../runtime/server.mjs";
import { standIn } from "../runtime/standin.mjs";
import * as cloudflare from "./cloudflare.ts";
import { appLock } from "./copies.ts";
import type { ProjectRow } from "./db.ts";
import { dataDir, nodeEnv, projectsDir, serverRoot } from "./env.ts";
import * as git from "./git.ts";
import * as keeper from "./keeper.ts";
import { keyOf, KINDS, kindOf, nameOf, readNeeds, readSchedules } from "./needs.ts";
import { installPackages } from "./preview.ts";
import { Problem } from "./problem.ts";
import { exec } from "./proc.ts";

/**
 * The app on the internet: one Worker in the user's own account, with a public address. `prepare` builds an exact
 * version and says what will happen; `release` puts that same build online. The Worker's tags say whose it is, which
 * version it runs and what it uses, so nothing depends on this computer remembering.
 */

export type Target = Pick<ProjectRow, "id" | "path"> & { name?: string };
type Connection = cloudflare.Connection;

/** The name the Keeper knows an app by. Also part of everything it has at Cloudflare. */
export const nameFor = (project: Target) => project.id.replaceAll("-", "").slice(0, 12);
/**
 * Everything an app has in the account, by the part's id. A database is in the Keeper, unless the app went online before there was one:
 * then it has a D1 database of its own, which keeps working.
 */
export type Cloud = Map<string, string>;
export const IN_KEEPER = "keeper";

const folder = (project: Target) => join(dataDir, "parts", project.id);
const tagOf = (project: Target) => `hewr-${nameFor(project)}`;

/** What we last put online. Only needed for the address, and while Cloudflare can't be asked. */
type Record = { account: string; url: string | null; sha: string | null; at: number; /** Whether the link was seen working. */ steady?: boolean; /** Taken offline on purpose. What it has saved is still in that account. */ offline?: boolean };
const recordFile = (project: Target) => join(folder(project), "site.json");
export function recorded(project: Target): Record | null {
  try {
    return JSON.parse(readFileSync(recordFile(project), "utf8")) as Record;
  } catch {
    return null;
  }
}
function note(project: Target, record: Record) {
  mkdirSync(folder(project), { recursive: true });
  writeFileSync(recordFile(project), JSON.stringify(record));
}

/** `uses`: the parts it can reach, which must therefore not be removed. `does`: what it does by itself. `kept`: whether the Keeper is behind it. */
export type Online = { script: string; sha: string | null; uses: Set<string>; does: Set<string>; kept: boolean };
export function find(project: Target, all: cloudflare.Script[]): Online | null {
  const tag = tagOf(project);
  const script = all.find(({ tags }) => tags.includes(tag));
  if (!script) return null;
  const tagged = (start: string) => script.tags.find((t) => t.startsWith(start))?.slice(start.length) ?? "";
  const many = (start: string) => new Set(tagged(start).split("+").filter(Boolean));
  return { script: script.id, sha: tagged("version-") || null, uses: many("uses-"), does: many("does-"), kept: script.tags.includes(KEPT) };
}
const KEPT = "with-keeper";

/** `online` is undefined when Cloudflare couldn't be asked. */
export const view = Effect.fnUntraced(function* (project: Target, online: Online | null | undefined) {
  const record = recorded(project);
  if (!record && !online) return null;
  const { url = null, at = null, steady = true } = record ?? {};
  const site = (state: SiteView["state"]): SiteView => ({ url, at, state, steady });
  if (online === undefined) return record?.offline ? null : site("unknown");
  if (!online) return record?.sha ? site("missing") : null; // Without a version it never got there.
  // The note is written last, so if it disagrees, publishing was cut off partway. Publishing again puts that right.
  const now = yield* git.head(project.path).pipe(Effect.orElseSucceed(() => null));
  return site(record?.sha === online.sha && online.sha === now ? "current" : "behind");
});

/** An app has a quarter of an hour. */
const LONGEST = 20 * 60_000;
/** What the app does by itself, and how that went last time. `cloud`: where its databases are. */
export const schedules = Effect.fnUntraced(function* (project: Target, connection: Connection | null, online: Online | null | undefined, cloud: Cloud | null) {
  const { all, database } = yield* readSchedules(project.path);
  if (!all.length) return [];
  const place = online?.does.size ? cloud?.get(database) : undefined;
  const runs: any[] | null = !connection || !place
    ? []
    : place === IN_KEEPER
    ? yield* keeper.talk<keeper.State>(connection, nameFor(project), keyOf(database), "state").pipe(Effect.map(({ runs }) => runs), Effect.orElseSucceed(() => null))
    : yield* cloudflare.query(connection, place, RUNS).pipe(Effect.catch((problem) => Effect.succeed(/no such table/i.test(problem.detail) ? [] : null)));
  // Cut off before its timer was set: it is there, but nothing wakes it.
  const awake = online && (recorded(project)?.sha ?? (recorded(project) ? null : online.sha)) === online.sha;
  return all.map((one): Schedule => {
    const last = runs?.find(({ name }) => name === one.key);
    return {
      ...one,
      online: online === null ? "offline" : !online || !runs ? "unknown" : awake && online.does.has(one.key) ? "on" : "waiting",
      last: last ? { at: last.at, state: last.state === "running" && Date.now() - last.at > LONGEST ? "cut" : last.state, said: last.said } : null,
    };
  });
});

/* ---------- getting a version ready ---------- */

const UNREADY = "Your app couldn’t be made ready to go online. Ask in the chat to have it fixed, then try again.";

export type Ready = {
  sha: string;
  uses: string[];
  /** What it does by itself. */
  does: string[];
  /** What it uses that isn't there yet. */
  add: string[];
  /** Per database, what still has to be done to it. `cloudId` is null for one that is in the Keeper, or will be. */
  steps: { id: string; cloudId: string | null; pending: Step[] }[];
  /** Whether its server needs the Keeper. */
  kept: boolean;
};
const output = (project: Target) => join(folder(project), "build");

/** Whether a step could remove, rename or overwrite what is saved. Texts, names and comments don't count, and "ON DELETE CASCADE" describes a link between tables. */
const RISKY = /\b(drop|delete|truncate|update|replace|rename)\b/i;
const ASIDE = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|\bon\s+(?:delete|update)\b/gi;
export const isRisky = ({ sql }: Step) => RISKY.test(sql.replace(ASIDE, " "));

/** Build the app as it is now, away from everything else, and see what its databases still need. Changes nothing online. */
export const prepare = Effect.fnUntraced(function* (project: Target, connection: Connection, cloud: Cloud, online: Online | null) {
  const cwd = join(projectsDir, ".chats", `online-${project.id}`);
  const clear = Effect.suspend(() => {
    const gone = Effect.sync(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
    return existsSync(cwd) ? Effect.andThen(git.removeCopy(project.path, cwd), gone) : Effect.void;
  });
  const out = output(project);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });

  return yield* Effect.gen(function* () {
    yield* clear; // Left behind by a crash.
    yield* Effect.andThen(git.save(project.path, git.OUTSIDE), git.addCopy(project.path, cwd)).pipe(appLock(project.id).withPermit);
    const sha = yield* git.head(cwd);
    const needs = yield* readNeeds(cwd);
    const steps: Ready["steps"] = [];
    const changes: PartChange[] = [];
    const add = [...needs.keys()].filter((id) => !cloud.has(id));
    for (const id of add) {
      const again = online?.uses.has(id) && KINDS[kindOf(id)].holdsData;
      const name = nameOf(id, needs);
      changes.push({
        id,
        title: again ? `Add ${name} again, empty` : `Add ${name}`,
        effect: again ? "The old one was deleted outside Hewr, along with everything in it. This adds a new one with nothing in it." : KINDS[kindOf(id)].what,
        cost: KINDS[kindOf(id)].cost,
        danger: false,
      });
    }
    for (const id of needs.keys()) {
      if (kindOf(id) !== "database") continue;
      const place = cloud.get(id) ?? IN_KEEPER;
      const cloudId = place === IN_KEEPER ? null : place;
      const all = yield* Effect.try({ try: () => readSteps(cwd, keyOf(id)), catch: (error) => new Problem(UNREADY, String(error)) });
      const done = !cloud.has(id)
        ? []
        : cloudId === null
          ? (yield* keeper.talk<keeper.State>(connection, nameFor(project), keyOf(id), "state")).steps
          : yield* cloudflare
              .query(connection, cloudId, STEPS_DONE)
              .pipe(Effect.catch((problem) => (/no such table/i.test(problem.detail) ? Effect.succeed([]) : Effect.fail(problem))));
      const { pending, rewritten } = compareSteps(all, done);
      const name = nameOf(id, needs);
      if (rewritten) {
        return yield* new Problem(
          `How ${name} is organised was rewritten after it went online, so Hewr won’t touch it. Ask in the chat to put the earlier steps back as they were and add a new one instead.`,
          `${rewritten} in server/migrations/${keyOf(id)}`,
        );
      }
      if (!pending.length) continue;
      const risky = done.length > 0 && pending.find(isRisky);
      if (risky) {
        return yield* new Problem(
          `This version would change or remove what people have already saved in ${name}, so Hewr didn’t put it online. Your app online stays as it was. Ask in the chat to keep everything that’s saved and only add to it.`,
          `${risky.name} in server/migrations/${keyOf(id)}`,
        );
      }
      steps.push({ id, cloudId, pending });
      if (cloud.has(id)) changes.push({ id: `steps.${id}`, title: `Get ${name} ready`, effect: "Makes room for what your app saves. Everything already in it stays.", cost: "No change in cost.", danger: false });
    }

    // Last, because it takes the longest.
    yield* installPackages(cwd);
    const { code, out: log } = yield* exec(process.execPath, [join(serverRoot, "runtime/build.mjs"), out], { cwd, env: nodeEnv(), timeout: 5 * 60_000 });
    if (code !== 0) return yield* new Problem(UNREADY, log.trim().slice(-4_000));
    const hasServer = existsSync(join(out, "server.js"));
    const timed = hasServer ? (yield* readSchedules(cwd)).all : [];
    const list = readList(cwd) as { services?: object };
    const kept = hasServer && (servicesOf(list).length > 0 || [...needs.keys()].some((id) => kindOf(id) === "database" && (cloud.get(id) ?? IN_KEEPER) === IN_KEEPER));
    const ready: Ready = { sha, uses: hasServer ? [...needs.keys()] : [], does: timed.map(({ key }) => key), add, steps, kept };
    for (const id of cloud.keys()) {
      if (needs.has(id) || KINDS[kindOf(id)].holdsData) continue;
      changes.push({ id, title: `Remove ${nameOf(id, needs)}`, effect: "Your app no longer uses it. Messages still waiting in it are lost.", cost: "Nothing more to pay for it.", danger: false });
    }
    const begins = timed.filter(({ key }) => !online?.does.has(key));
    if (begins.length) {
      changes.push({
        id: "schedules",
        title: "Let your app do things by itself",
        effect: `Without anyone opening it: ${begins.map(({ label }) => label).join(", ")}. The first time can take a quarter of an hour longer.`,
        cost: "Free. A free Cloudflare account has room for five apps that do this.",
        danger: false,
      });
    }

    const news = online?.sha ? yield* git.labelsSince(project.path, online.sha).pipe(Effect.orElseSucceed(() => "")) : "";
    changes.unshift({
      id: "site",
      title: online ? "Update your app online" : "Put your app online",
      effect: online
        ? `Everyone sees the new version right away.${news && ` What’s new: ${news.split("\n").map((line) => line.replace(/^- /, "")).join("; ")}.`}`
        : "Anyone who has the link can open it. What you typed into the preview stays on this computer. The first time, the link can take a few minutes to start working.",
      cost: online
        ? "No change in cost."
        : hasServer
          ? "Free up to 100,000 requests a day. On Cloudflare’s free plan it pauses until the next day instead of billing you. The paid plan has more room, from $5 a month."
          : "Free, however many people visit.",
      danger: false,
    });
    return { ready, changes };
  }).pipe(
    Effect.mapError((error) => (error instanceof Problem ? error : new Problem(UNREADY, error.message))),
    Effect.ensuring(Effect.ignoreCause(clear)),
  );
});

/* ---------- putting it online ---------- */

const TYPES: { [extension: string]: string } = {
  html: "text/html; charset=utf-8", css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8", mjs: "text/javascript; charset=utf-8",
  json: "application/json", map: "application/json", webmanifest: "application/manifest+json", txt: "text/plain; charset=utf-8", xml: "application/xml",
  svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", ico: "image/x-icon",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf", mp3: "audio/mpeg", wav: "audio/wav", mp4: "video/mp4", webm: "video/webm",
  pdf: "application/pdf", wasm: "application/wasm",
};
const MOST = 25 * 1024 * 1024;

const filesIn = Effect.fnUntraced(function* (root: string) {
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = join(entry.parentPath, entry.name);
      const extension = extname(file).slice(1).toLowerCase();
      const content = readFileSync(file);
      return {
        path: `/${relative(root, file).split(sep).map(encodeURIComponent).join("/")}`,
        size: content.length,
        // The kind of file is stored with its content, so the same content as another kind is another file.
        hash: createHash("sha256").update(content).update(extension).digest("hex").slice(0, 32),
        type: TYPES[extension] ?? "application/octet-stream",
        read: () => readFileSync(file),
      };
    });
  const big = files.find(({ size }) => size > MOST);
  if (big) return yield* new Problem("One of the files in your app is bigger than 25 MB, which is the most Cloudflare takes. Ask in the chat to have it made smaller.", big.path);
  return files;
});

const NO_ROOM = "Your app is online, but it can’t do things by itself yet. A free Cloudflare account has room for five apps that do. Take another one offline or choose Cloudflare’s paid plan, then update this one again.";
const slug = (name: string) => name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-+|-+$/g, "") || "app";

/**
 * The files are sent first, because that is what a bad connection cuts off. Then the databases, then the app, so the new version
 * never runs on the old tables. The steps only add, so until then the old version keeps working on the new ones. Each step is safe
 * to repeat: cut off anywhere, doing it again finishes the job.
 */
export const release = Effect.fnUntraced(function* (project: Target, connection: Connection, ready: Ready, before: Cloud) {
  const cloud = new Map(before);
  const all = yield* cloudflare.scripts(connection);
  const tag = tagOf(project);
  // Never the name of something else in the account: that would replace it.
  const taken = new Set(all.map(({ id }) => id));
  const pretty = `${slug(project.name ?? "app")}-${nameFor(project).slice(0, 4)}`;
  const mine = all.find(({ tags }) => tags.includes(tag));
  const script = mine?.id ?? (taken.has(pretty) ? tag : pretty);
  if (script === tag && taken.has(tag) && !all.some(({ tags }) => tags.includes(tag))) return yield* new Problem("Something else in your Cloudflare account already has this app’s name.", tag);

  // Before anything is there, so that an app cut off halfway is not taken for one that never went online.
  if (!recorded(project)) note(project, { account: connection.account, url: null, sha: null, at: Date.now() });
  for (const id of ready.add) {
    const kind = kindOf(id);
    if (kind !== "database") cloud.set(id, yield* cloudflare.make(connection, kind, `${tag}-${keyOf(id)}`));
  }
  const app = nameFor(project);
  if (ready.kept) yield* keeper.ensure(connection);
  const { services } = ready.kept ? yield* keeper.talk<keeper.Overview>(connection, app, null, "overview") : keeper.NOTHING;
  const jwt = yield* cloudflare.sendFiles(connection, script, yield* filesIn(join(output(project), "site")));
  const unready = (step: string) => ({ detail }: Problem) => new Problem("Your app’s information couldn’t be made ready, so your app online stays as it was. Ask in the chat to have it fixed.", `${step}: ${detail}`);
  for (const id of ready.uses) if (kindOf(id) === "database" && !cloud.has(id)) yield* keeper.talk(connection, app, null, "has", keyOf(id));
  for (const { id, cloudId, pending } of ready.steps) {
    if (cloudId === null) {
      yield* keeper.talk(connection, app, keyOf(id), "apply", pending).pipe(Effect.mapError(unready(keyOf(id))));
      continue;
    }
    yield* cloudflare.query(connection, cloudId, STEPS_TABLE);
    for (const step of pending) {
      yield* cloudflare
        .query(connection, cloudId, stepSql(step))
        .pipe(Effect.mapError(unready(`${keyOf(id)}/${step.name}`)));
    }
  }

  const inKeeper = (id: string) => (cloud.get(id) ?? IN_KEEPER) === IN_KEEPER;
  const server = join(output(project), "server.js");
  const code = existsSync(server) ? readFileSync(server, "utf8") : null;
  const handlers = yield* cloudflare.putScript(
    connection,
    script,
    {
      compatibility_date: RUNTIME.date,
      compatibility_flags: RUNTIME.flags,
      // Of a service that was connected before there was a Keeper. Newer ones are only stand-ins, below.
      keep_bindings: ["secret_text"],
      assets: { jwt, config: { not_found_handling: "single-page-application", ...(code === null ? {} : { run_worker_first: ["/api/*"] }) } },
      bindings: [
        ...(code === null ? [] : [{ type: "json", name: "HEWR", json: { version: ready.sha, databases: Object.fromEntries(ready.uses.filter((id) => kindOf(id) === "database" && inKeeper(id)).map((id) => [bindingOf(keyOf(id)), keyOf(id)])) } }]),
        // Which app it is goes along here, where the app's own code can't change it.
        ...(ready.kept ? [{ type: "service", name: "KEEPER", service: keeper.NAME, entrypoint: "App", props: { app } }] : []),
        ...services.flatMap(({ names, open }) => [...names.map((name) => [name, standIn(name)]), ...Object.entries(open)].map(([name, text]) => ({ type: "secret_text", name, text }))),
        ...ready.uses.flatMap((id): object[] => {
          const name = bindingOf(keyOf(id));
          const kind = kindOf(id);
          if (kind === "database") return inKeeper(id) ? [] : [{ type: "d1", name, id: cloud.get(id) }];
          return kind === "files" ? [{ type: "r2_bucket", name, bucket_name: cloud.get(id) }] : [{ type: "queue", name, queue_name: `${tag}-${keyOf(id)}` }];
        }),
      ],
      tags: [tag, ...(ready.kept ? [KEPT] : []), `version-${ready.sha}`, `uses-${ready.uses.join("+")}`, ...(ready.does.length ? [`does-${ready.does.join("+")}`] : [])],
    },
    code === null ? [] : [["server.js", code]],
  );
  for (const [id, queue] of cloud) {
    if (kindOf(id) !== "queue") continue;
    const used = ready.uses.includes(id);
    yield* cloudflare.deliver(connection, queue, script, used && handlers.includes("queue"));
    if (!used) yield* cloudflare.unmake(connection, "queue", queue);
  }
  const url = yield* cloudflare.makePublic(connection, script);
  const done = { account: connection.account, url, at: Date.now() };
  if (ready.does.length || mine?.tags.some((t) => t.startsWith("does-"))) {
    note(project, { ...done, sha: recorded(project)?.sha ?? null }); // Not finished until this has worked too, so the page keeps offering to update.
    yield* cloudflare
      .setTimers(connection, script, ready.does.length ? [TIMER] : [])
      .pipe(Effect.mapError((problem) => (/cron|limit/i.test(problem.detail) ? new Problem(NO_ROOM, problem.detail) : problem)));
  }
  const steady = yield* settle(url, code === null ? null : ready.sha);
  note(project, { ...done, sha: ready.sha, steady });
  rmSync(output(project), { recursive: true, force: true });
});

/** Cloudflare needs a moment before a new version is everywhere, and longer for a new link. Gives back whether it got there. */
const settle = Effect.fnUntraced(function* (url: string, version: string | null) {
  const link = cloudflare.reach(url);
  let good = 0;
  for (const until = Date.now() + 3 * 60_000; Date.now() < until; ) {
    const right = yield* Effect.promise(async (signal) => {
      try {
        const answer = await fetch(version ? `${link}/api/_hewr` : link, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), headers: { "cache-control": "no-cache" } });
        const body = await answer.text();
        return answer.ok && (!version || JSON.parse(body).version === version);
      } catch {
        return false;
      }
    });
    good = right ? good + 1 : 0;
    if (good === 5) return true;
    yield* Effect.sleep(right ? cloudflare.PACE / 5 : cloudflare.PACE);
  }
  return false;
});

/** The link stops working. What the app has saved stays where it is. */
export const takeDown = Effect.fnUntraced(function* (project: Target, connection: Connection, online: Online, cloud: Cloud) {
  for (const [id, queue] of cloud) if (kindOf(id) === "queue") yield* cloudflare.deliver(connection, queue, online.script, false);
  yield* cloudflare.deleteScript(connection, online.script);
  note(project, { account: connection.account, url: null, sha: null, at: Date.now(), offline: true });
});
