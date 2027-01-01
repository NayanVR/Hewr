import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import type { PartChange, Schedule, SiteView } from "@hewr/contracts";
import { Effect } from "effect";
import { bindingOf, compareSteps, KEPT, readSteps, RUNTIME, type Step, TIMER } from "../runtime/server.mjs";
import { standIn } from "../runtime/standin.mjs";
import * as cloudflare from "./cloudflare.ts";
import { appLock } from "./copies.ts";
import type { ProjectRow } from "./db.ts";
import { dataDir, nodeEnv, projectsDir, serverRoot } from "./env.ts";
import * as git from "./git.ts";
import * as keeper from "./keeper.ts";
import { keyOf, KINDS, kindOf, nameOf, readActions, readNeeds, readSchedules } from "./needs.ts";
import { installPackages } from "./preview.ts";
import { Problem } from "./problem.ts";
import { exec } from "./proc.ts";
import { inKeeper, isCareful, rehearse, things } from "./rehearse.ts";

/**
 * The app on the internet: one Worker in the user's own account, with a public address. `prepare` builds an exact
 * version and says what will happen; `release` puts that same build online. The Worker's tags say whose it is, which
 * version it runs and what it uses, so nothing depends on this computer remembering.
 */

export type Target = Pick<ProjectRow, "id" | "path"> & { name?: string };
type Connection = cloudflare.Connection;

/** The name the Keeper knows an app by. Also part of everything it has at Cloudflare. */
export const nameFor = (project: Target) => project.id.replaceAll("-", "").slice(0, 12);
/** Everything an app has in the account, by the part's id. */
export type Cloud = Map<string, string>;

/**
 * What it takes to become the owner of an app online. Made from the part of its id that never leaves this computer, so there is nothing to keep.
 * Worth nothing once there is an owner.
 */
const ownerCode = (project: Target) => createHash("sha256").update(`owner ${project.id}`).digest("hex").slice(0, 32);
const owned = new Set<string>();
/** The link to become the owner with, while there is none. Only for apps with the sign-in of the starter. */
export const ownerLink = Effect.fnUntraced(function* (project: Target, url: string) {
  const server = join(project.path, "server/index.ts");
  if (owned.has(project.id) || !existsSync(server) || !readFileSync(server, "utf8").includes("./sign-in")) return null;
  const needed = yield* Effect.promise((signal) =>
    fetch(`${cloudflare.reach(url)}/api/open/setup`, { signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]) })
      .then(async (answer) => ((await answer.json()) as { needed?: unknown }).needed)
      .catch(() => null),
  );
  if (needed === false) owned.add(project.id);
  return needed === true ? `${url}/#owner=${ownerCode(project)}` : null;
});

const folder = (project: Target) => join(dataDir, "parts", project.id);
const tagOf = (project: Target) => `hewr-${nameFor(project)}`;

/** What we last put online. Only needed for the address, and while Cloudflare can't be asked. */
type Record = { account: string; url: string | null; sha: string | null; at: number; /** Whether the link was seen working. */ steady?: boolean; /** Taken offline on purpose. What it has saved is still in that account. */ offline?: boolean; /** The version it had then. */ last?: string | null };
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

/** `uses`: the parts it can reach, which must therefore not be removed. `does`: what it does by itself. */
export type Online = { script: string; sha: string | null; uses: Set<string>; does: Set<string>};
export function find(project: Target, all: cloudflare.Script[]): Online | null {
  const tag = tagOf(project);
  const script = all.find(({ tags }) => tags.includes(tag));
  if (!script) return null;
  const tagged = (start: string) => script.tags.find((t) => t.startsWith(start))?.slice(start.length) ?? "";
  const many = (start: string) => new Set(tagged(start).split("+").filter(Boolean));
  return { script: script.id, sha: tagged("version-") || null, uses: many("uses-"), does: many("does-") };
}
/** How long there is a way back to a moment. Cloudflare's own limit. */
export const KEPT_FOR = 30 * 86_400_000;

/** `online` is undefined when Cloudflare couldn't be asked. */
export const view = Effect.fnUntraced(function* (project: Target, online: Online | null | undefined) {
  const record = recorded(project);
  if (!record && !online) return null;
  const { url = null, at = null, steady = true } = record ?? {};
  const site = (state: SiteView["state"]): SiteView => ({ url, at, state, steady, owner: null });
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
  const runs = !connection || !online?.does.size || !cloud?.has(database)
    ? []
    : yield* keeper.talk<keeper.State>(connection, nameFor(project), keyOf(database), "state").pipe(Effect.map(({ runs }) => runs), Effect.orElseSucceed(() => null));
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
  /** What people do in it, to be counted. */
  actions: { readonly [asked: string]: string };
  /** What it does by itself. */
  does: string[];
  /** What it uses that isn't there yet. */
  add: string[];
  /** Per database, what still has to be done to it. */
  steps: { id: string; name: string; pending: Step[] }[];
};
const output = (project: Target) => join(folder(project), "build");

/** Tries what still has to be done to a database on a copy of it. Gives back how many saved things change. */
const tryOut = (project: Target, connection: Connection, { id, name, pending }: Ready["steps"][number]) =>
  rehearse(name, pending, inKeeper(connection, nameFor(project), keyOf(id)));

/** Turns a copy of an app into what goes online. In an object so that the tests can make the same app only once. */
export const workshop = {
  build: Effect.fnUntraced(function* (cwd: string, out: string) {
    yield* installPackages(cwd);
    return yield* exec(process.execPath, [join(serverRoot, "runtime/build.mjs"), out], { cwd, env: nodeEnv(), timeout: 5 * 60_000 });
  }),
};

/** Build the app as it is now, or as it was in version `at`, away from everything else, and see what its databases still need. Changes nothing online. */
export const prepare = Effect.fnUntraced(function* (project: Target, connection: Connection, cloud: Cloud, online: Online | null, at: string | null = null) {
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
    if (at) yield* git.follow(cwd, at).pipe(Effect.mapError(({ message }) => new Problem("Hewr no longer has the version that was online then, so it can’t go back to that moment.", message)));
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
      const all = yield* Effect.try({ try: () => readSteps(cwd, keyOf(id)), catch: (error) => new Problem(UNREADY, String(error)) });
      const done = cloud.has(id) ? (yield* keeper.talk<keeper.State>(connection, nameFor(project), keyOf(id), "state")).steps : [];
      const { pending, rewritten } = compareSteps(all, done);
      const name = nameOf(id, needs);
      if (rewritten) {
        return yield* new Problem(
          `How ${name} is organised was rewritten after it went online, so Hewr won’t touch it. Ask in the chat to put the earlier steps back as they were and add a new one instead.`,
          `${rewritten} in server/migrations/${keyOf(id)}`,
        );
      }
      if (!pending.length) continue;
      const step = { id, name, pending };
      const changed = done.length ? yield* tryOut(project, connection, step) : 0;
      steps.push(step);
      if (changed) {
        changes.push({
          id: `steps.${id}`,
          title: `Change ${things(changed)} saved in ${name}`,
          effect: `Tried on a copy: nothing gets lost, but these get other values. You can go back for 30 days.`,
          cost: "No change in cost.",
          danger: true,
        });
      } else if (cloud.has(id)) changes.push({ id: `steps.${id}`, title: `Get ${name} ready`, effect: `Makes room for something new. Everything saved stays.`, cost: "No change in cost.", danger: false });
    }

    // Last, because it takes the longest.
    const { code, out: log } = yield* workshop.build(cwd, out);
    if (code !== 0) return yield* new Problem(UNREADY, log.trim().slice(-4_000));
    const hasServer = existsSync(join(cwd, "server/index.ts"));
    const timed = hasServer ? (yield* readSchedules(cwd)).all : [];
    const ready: Ready = { sha, uses: [...needs.keys()], actions: yield* readActions(cwd), does: timed.map(({ key }) => key), add, steps };
    for (const id of cloud.keys()) {
      if (needs.has(id) || KINDS[kindOf(id)].holdsData) continue;
      changes.push({ id, title: `Remove ${nameOf(id, needs)}`, effect: "Your app no longer uses it. Messages still waiting in it are lost.", cost: "Nothing more to pay for it.", danger: false });
    }
    const begins = timed.filter(({ key }) => !online?.does.has(key));
    if (begins.length) {
      changes.push({
        id: "schedules",
        title: "Let your app do things by itself",
        effect: `${begins.map(({ label }) => label).join(", ")}.`,
        cost: "Free, for up to five of your apps.",
        danger: false,
      });
    }

    const news = online?.sha ? yield* git.labelsSince(project.path, online.sha).pipe(Effect.orElseSucceed(() => "")) : "";
    changes.unshift({
      id: "site",
      title: online ? "Update your app online" : "Put your app online",
      effect: online
        ? `Everyone sees the new version right away.${news && ` What’s new: ${news.split("\n").map((line) => line.replace(/^- /, "")).join("; ")}.`}`
        : "Anyone who has the link can open it. What you typed into the preview stays here.",
      cost: online
        ? "No change in cost."
        : hasServer
          ? "Free up to 100,000 requests a day. On Cloudflare’s free plan it then pauses instead of billing you."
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

type Put = { connection: Connection; app: string; owner: string; tag: string; script: string; cloud: Cloud; services: keeper.Overview["services"] };
/** Puts a build live, with everything it uses. `jwt` is for its files, which are at Cloudflare by now. */
const put = Effect.fnUntraced(function* ({ connection, app, owner, tag, script, cloud, services }: Put, from: string, ready: Ready, jwt: string) {
  const handlers = yield* cloudflare.putScript(
    connection,
    script,
    {
      compatibility_date: RUNTIME.date,
      compatibility_flags: RUNTIME.flags,
      assets: { jwt, config: { not_found_handling: "single-page-application", run_worker_first: ["/api/*"], _headers: `/${KEPT}/*\n  Cache-Control: public, max-age=31536000, immutable\n` } },
      bindings: [
        { type: "json", name: "HEWR", json: { version: ready.sha, owner, actions: ready.actions, zone: Intl.DateTimeFormat().resolvedOptions().timeZone, databases: Object.fromEntries(ready.uses.filter((id) => kindOf(id) === "database").map((id) => [bindingOf(keyOf(id)), keyOf(id)])) } },
        // Which app it is goes along here, where the app's own code can't change it.
        { type: "service", name: "KEEPER", service: keeper.NAME, entrypoint: "App", props: { app } },
        ...services.flatMap(({ names, open }) => [...names.map((name) => [name, standIn(name)]), ...Object.entries(open)].map(([name, text]) => ({ type: "secret_text", name, text }))),
        ...ready.uses.flatMap((id): object[] => {
          const name = bindingOf(keyOf(id));
          const kind = kindOf(id);
          if (kind === "database") return [];
          return kind === "files" ? [{ type: "r2_bucket", name, bucket_name: cloud.get(id) }] : [{ type: "queue", name, queue_name: `${tag}-${keyOf(id)}` }];
        }),
      ],
      tags: [tag, `version-${ready.sha}`, `uses-${ready.uses.join("+")}`, ...(ready.does.length ? [`does-${ready.does.join("+")}`] : [])],
    },
    [["server.js", readFileSync(join(from, "server.js"), "utf8")]],
  );
  for (const [id, queue] of cloud) if (kindOf(id) === "queue") yield* cloudflare.deliver(connection, queue, script, ready.uses.includes(id) && handlers.includes("queue"));
  return yield* cloudflare.makePublic(connection, script);
});
const setTimers = ({ connection, script }: Put, ready: Ready) =>
  cloudflare
    .setTimers(connection, script, ready.does.length ? [TIMER] : [])
    .pipe(Effect.mapError((problem) => (/cron|limit/i.test(problem.detail) ? new Problem(NO_ROOM, problem.detail) : problem)));

/** Notes how everything the app has saved is now, so that it can go back to it. */
const remember = Effect.fnUntraced(function* (project: Target, connection: Connection, cloud: Cloud, at: number, what: string, sha: string) {
  for (const id of cloud.keys()) {
    if (kindOf(id) !== "database") continue;
    const moment = yield* keeper.talk<string>(connection, nameFor(project), keyOf(id), "mark");
    yield* keeper.talk(connection, nameFor(project), null, "remember", { at, key: keyOf(id), moment, what, sha });
  }
});

/** The build that is online, kept to go back to when the next one doesn't work. */
const live = (project: Target) => join(folder(project), "live");
const keepLive = (project: Target, ready: Ready) => {
  rmSync(live(project), { recursive: true, force: true });
  try {
    writeFileSync(join(output(project), "ready.json"), JSON.stringify(ready));
    renameSync(output(project), live(project));
  } catch {
    rmSync(output(project), { recursive: true, force: true }); // Windows, when something is reading it. Then there is nothing to go back to.
  }
};
/**
 * What pages that are open now may still ask for goes along for a month after it was replaced (`kept.json`). Otherwise they would get the main page
 * in its place, and browsers would keep that. Done once for each build.
 */
const keepOld = (project: Target) => {
  const [from, to] = [live(project), output(project)].map((root) => join(root, "site", KEPT)) as [string, string];
  const noted = join(output(project), "kept.json");
  if (!existsSync(from) || existsSync(noted)) return;
  const before = join(live(project), "kept.json");
  const since: { [file: string]: number } = existsSync(before) ? JSON.parse(readFileSync(before, "utf8")) : {};
  const kept: typeof since = {};
  mkdirSync(to, { recursive: true });
  for (const file of readdirSync(from)) {
    const at = since[file] ?? Date.now();
    if (existsSync(join(to, file)) || at < Date.now() - 30 * 86_400_000) continue;
    copyFileSync(join(from, file), join(to, file));
    kept[file] = at;
  }
  writeFileSync(noted, JSON.stringify(kept));
};
const readLive = (project: Target, sha: string | null): Ready | null => {
  try {
    const ready = JSON.parse(readFileSync(join(live(project), "ready.json"), "utf8")) as Ready;
    return ready.sha === sha ? ready : null; // Otherwise another computer has put something online since.
  } catch {
    return null;
  }
};

/**
 * The files are sent first, because that is what a bad connection cuts off. Then a moment to go back to, then the databases, then the
 * app, so the new version never runs on the old tables. The steps only add, so until then the old version keeps working on the new ones,
 * and it can always be put back. Each step is safe to repeat: cut off anywhere, doing it again finishes the job.
 */
export const release = Effect.fnUntraced(function* (project: Target, connection: Connection, ready: Ready, before: Cloud, back: keeper.Overview["moments"] = []) {
  const cloud = new Map(before);
  const all = yield* cloudflare.scripts(connection);
  const tag = tagOf(project);
  // Never the name of something else in the account: that would replace it.
  const taken = new Set(all.map(({ id }) => id));
  const pretty = `${slug(project.name ?? "app")}-${nameFor(project).slice(0, 4)}`;
  const mine = all.find(({ tags }) => tags.includes(tag));
  const script = mine?.id ?? (taken.has(pretty) ? tag : pretty);
  if (script === tag && taken.has(tag) && !mine) return yield* new Problem("Something else in your Cloudflare account already has this app’s name.", tag);
  const was = find(project, all);
  const sha = was?.sha ?? recorded(project)?.last ?? null;

  // Before anything is there, so that an app cut off halfway is not taken for one that never went online.
  if (!recorded(project)) note(project, { account: connection.account, url: null, sha: null, at: Date.now() });
  for (const id of ready.add) {
    const kind = kindOf(id);
    if (kind !== "database") cloud.set(id, yield* cloudflare.make(connection, kind, `${tag}-${keyOf(id)}`));
  }
  const app = nameFor(project);
  yield* keeper.ensure(connection);
  const { services } = yield* keeper.talk<keeper.Overview>(connection, app, null, "overview");
  const here: Put = { connection, app, owner: ownerCode(project), tag, script, cloud, services };
  keepOld(project);
  const jwt = yield* cloudflare.sendFiles(connection, script, yield* filesIn(join(output(project), "site")));
  // People kept saving since it was tried and read.
  for (const step of ready.steps) if (before.has(step.id) && isCareful(step.pending)) yield* tryOut(project, connection, step);
  const at = Date.now();
  if (sha) yield* remember(project, connection, before, at, back.length ? "Before you went back" : "Before an update", sha);
  const unready = (step: string) => ({ detail }: Problem) => new Problem("Your app’s information couldn’t be made ready, so your app online stays as it was. Ask in the chat to have it fixed.", `${step}: ${detail}`);
  for (const id of ready.uses) if (kindOf(id) === "database" && !cloud.has(id)) yield* keeper.talk(connection, app, null, "has", keyOf(id));
  for (const { id, pending } of ready.steps) yield* keeper.talk(connection, app, keyOf(id), "apply", pending).pipe(Effect.mapError(unready(keyOf(id))));

  const url = yield* put(here, output(project), ready, jwt);
  const done = { account: connection.account, url, at: Date.now() };
  if (ready.does.length || was?.does.size) {
    note(project, { ...done, sha: recorded(project)?.sha ?? null }); // Not finished until this has worked too, so the page keeps offering to update.
    yield* setTimers(here, ready);
  }
  const went = yield* settle(url, ready.sha);
  if (went === "broken") {
    const old = was && readLive(project, was.sha);
    if (!old) {
      note(project, { ...done, sha: null });
      return yield* new Problem("Your app is online, but it doesn’t work there yet. What people saved is safe. Ask in the chat to have it fixed, then update it.", `${url}/api/_hewr`);
    }
    // What it uses is all still there, and what people saved meanwhile stays.
    const again = yield* put(here, live(project), old, yield* cloudflare.sendFiles(connection, script, yield* filesIn(join(live(project), "site"))));
    if (ready.does.length || old.does.length) yield* setTimers(here, old);
    note(project, { ...done, sha: old.sha, steady: (yield* settle(again, old.sha)) === "steady" });
    return yield* new Problem("The new version didn’t work online, so Hewr put the one from before back. Nothing people saved is lost. Ask in the chat to have it fixed, then update again.", `${url}/api/_hewr`);
  }
  if (back.length) yield* remember(project, connection, before, at, "Before you went back", sha!); // Once more: people kept saving until now.
  for (const { key, moment } of back) yield* keeper.talk(connection, app, key, "back", moment);
  for (const [id, queue] of cloud) if (kindOf(id) === "queue" && !ready.uses.includes(id)) yield* cloudflare.unmake(connection, "queue", queue);
  note(project, { ...done, sha: ready.sha, steady: went === "steady" });
  keepLive(project, ready);
});

/** So often in a row, half a minute, and it isn't Cloudflare catching its breath. */
const BROKEN = 20;
/**
 * Cloudflare needs a moment before a new version is everywhere, and longer for a new link. Says whether it got there, answers with
 * errors, or neither: no internet here, or a link that needs longer.
 * ponytail: sees a server that doesn't start or can't reach its data, not one that starts and then does something wrong.
 */
const settle = Effect.fnUntraced(function* (url: string, version: string) {
  const link = cloudflare.reach(url);
  let good = 0;
  let bad = 0;
  for (const until = Date.now() + 3 * 60_000; Date.now() < until; ) {
    const seen = yield* Effect.promise(async (signal) => {
      try {
        const answer = await fetch(`${link}/api/_hewr`, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), headers: { "cache-control": "no-cache" } });
        const body = await answer.text();
        if (answer.status >= 500) return "broken";
        return answer.ok && JSON.parse(body).version === version ? "right" : "other";
      } catch {
        return "other";
      }
    });
    good = seen === "right" ? good + 1 : 0;
    bad = seen === "broken" ? bad + 1 : 0;
    if (good === 5) return "steady";
    if (bad === BROKEN) return "broken";
    yield* Effect.sleep(good ? cloudflare.PACE / 5 : cloudflare.PACE);
  }
  return "unsure";
});

/** The link stops working. What the app has saved stays where it is. */
export const takeDown = Effect.fnUntraced(function* (project: Target, connection: Connection, online: Online, cloud: Cloud) {
  for (const [id, queue] of cloud) if (kindOf(id) === "queue") yield* cloudflare.deliver(connection, queue, online.script, false);
  yield* cloudflare.deleteScript(connection, online.script);
  note(project, { account: connection.account, url: null, sha: null, at: Date.now(), offline: true, last: online.sha });
});
