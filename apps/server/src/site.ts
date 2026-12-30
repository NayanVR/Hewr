import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import type { PartChange, Schedule, SiteView } from "@hewr/contracts";
import { Effect } from "effect";
import { bindingOf, compareSteps, readSteps, RUNS, RUNTIME, type Step, STEPS_DONE, STEPS_TABLE, stepSql, TIMER } from "../runtime/server.mjs";
import * as cloudflare from "./cloudflare.ts";
import { appLock } from "./copies.ts";
import type { ProjectRow } from "./db.ts";
import { dataDir, nodeEnv, projectsDir, serverRoot } from "./env.ts";
import * as git from "./git.ts";
import { keyOf, kindOf, nameOf, readNeeds, readSchedules } from "./needs.ts";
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

const folder = (project: Target) => join(dataDir, "parts", project.id);
const short = (project: Target) => project.id.replaceAll("-", "").slice(0, 12);
const tagOf = (project: Target) => `hewr-${short(project)}`;

/** What we last put online. Only needed for the address, and while Cloudflare can't be asked. */
type Record = { account: string; url: string | null; sha: string | null; at: number };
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
export type Online = { script: string; sha: string | null; uses: Set<string>; does: Set<string> };
export const find = Effect.fnUntraced(function* (project: Target, connection: Connection) {
  const tag = tagOf(project);
  const script = (yield* cloudflare.scripts(connection)).find(({ tags }) => tags.includes(tag));
  if (!script) return null;
  const tagged = (start: string) => script.tags.find((t) => t.startsWith(start))?.slice(start.length) ?? "";
  const many = (start: string) => new Set(tagged(start).split("+").filter(Boolean));
  return { script: script.id, sha: tagged("version-") || null, uses: many("uses-"), does: many("does-") } satisfies Online;
});

/** `online` is undefined when Cloudflare couldn't be asked. */
export const view = Effect.fnUntraced(function* (project: Target, online: Online | null | undefined) {
  const record = recorded(project);
  if (!record && !online) return null;
  const { url = null, at = null } = record ?? {};
  const site = (state: SiteView["state"]): SiteView => ({ url, at, state });
  if (online === undefined) return site("unknown");
  if (!online) return record?.sha ? site("missing") : null; // Without a version it never got there.
  // The note is written last, so if it disagrees, publishing was cut off partway. Publishing again puts that right.
  const now = yield* git.head(project.path).pipe(Effect.orElseSucceed(() => null));
  return site(record?.sha === online.sha && online.sha === now ? "current" : "behind");
});

/** An app has a quarter of an hour. */
const LONGEST = 20 * 60_000;
/** What the app does by itself, and how that went last time. `cloud`: where its databases are. */
export const schedules = Effect.fnUntraced(function* (project: Target, connection: Connection | null, online: Online | null | undefined, cloud: Map<string, string> | null) {
  const { all, database } = yield* readSchedules(project.path);
  if (!all.length) return [];
  const place = online?.does.size ? cloud?.get(database) : undefined;
  const runs: any[] | null = !connection || !place
    ? []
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
  /** Per database, what still has to be done to it. */
  steps: { id: string; cloudId: string; pending: Step[] }[];
};
const output = (project: Target) => join(folder(project), "build");

/** Whether a step could remove, rename or overwrite what is saved. Texts, names and comments don't count, and "ON DELETE CASCADE" describes a link between tables. */
const RISKY = /\b(drop|delete|truncate|update|replace|rename)\b/i;
const ASIDE = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|\bon\s+(?:delete|update)\b/gi;
export const isRisky = ({ sql }: Step) => RISKY.test(sql.replace(ASIDE, " "));

/** Build the app as it is now, away from everything else, and see what its databases still need. Changes nothing online. */
export const prepare = Effect.fnUntraced(function* (project: Target, connection: Connection, cloud: Map<string, string>, online: Online | null) {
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
    const waiting = [...needs.keys()].filter((id) => !cloud.has(id));
    if (waiting.length) return yield* new Problem(`Your app uses something that isn’t there yet: ${waiting.map((id) => nameOf(id, needs)).join(", ")}. Add it first, below.`);

    const steps: Ready["steps"] = [];
    const changes: PartChange[] = [];
    for (const id of needs.keys()) {
      if (kindOf(id) !== "database") continue;
      const cloudId = cloud.get(id)!;
      const all = yield* Effect.try({ try: () => readSteps(cwd, keyOf(id)), catch: (error) => new Problem(UNREADY, String(error)) });
      const done = yield* cloudflare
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
      changes.push({ id: `steps.${id}`, title: `Get ${name} ready`, effect: "Makes room for what your app saves. Everything already in it stays.", cost: "No change in cost.", danger: false });
    }

    // Last, because it takes the longest.
    yield* installPackages(cwd);
    const { code, out: log } = yield* exec(process.execPath, [join(serverRoot, "runtime/build.mjs"), out], { cwd, env: nodeEnv(), timeout: 5 * 60_000 });
    if (code !== 0) return yield* new Problem(UNREADY, log.trim().slice(-4_000));
    const hasServer = existsSync(join(out, "server.js"));
    const timed = hasServer ? (yield* readSchedules(cwd)).all : [];
    const ready: Ready = { sha, uses: hasServer ? [...needs.keys()] : [], does: timed.map(({ key }) => key), steps };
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
export const release = Effect.fnUntraced(function* (project: Target, connection: Connection, ready: Ready, cloud: Map<string, string>) {
  const all = yield* cloudflare.scripts(connection);
  const tag = tagOf(project);
  // Never the name of something else in the account: that would replace it.
  const taken = new Set(all.map(({ id }) => id));
  const pretty = `${slug(project.name ?? "app")}-${short(project).slice(0, 4)}`;
  const mine = all.find(({ tags }) => tags.includes(tag));
  const script = mine?.id ?? (taken.has(pretty) ? tag : pretty);
  if (script === tag && taken.has(tag) && !all.some(({ tags }) => tags.includes(tag))) return yield* new Problem("Something else in your Cloudflare account already has this app’s name.", tag);

  // Before anything is there, so that an app cut off halfway is not taken for one that never went online.
  if (!recorded(project)) note(project, { account: connection.account, url: null, sha: null, at: Date.now() });
  const jwt = yield* cloudflare.sendFiles(connection, script, yield* filesIn(join(output(project), "site")));
  for (const { id, cloudId, pending } of ready.steps) {
    yield* cloudflare.query(connection, cloudId, STEPS_TABLE);
    for (const step of pending) {
      yield* cloudflare
        .query(connection, cloudId, stepSql(step))
        .pipe(Effect.mapError(({ detail }) => new Problem("Your app’s information couldn’t be made ready, so your app online stays as it was. Ask in the chat to have it fixed.", `${keyOf(id)}/${step.name}: ${detail}`)));
    }
  }

  const server = join(output(project), "server.js");
  const code = existsSync(server) ? readFileSync(server, "utf8") : null;
  const handlers = yield* cloudflare.putScript(
    connection,
    script,
    {
      compatibility_date: RUNTIME.date,
      compatibility_flags: RUNTIME.flags,
      // ponytail: also those of a service the app has dropped since. They do no harm; list them on the page if people ask.
      keep_bindings: ["secret_text"],
      assets: { jwt, config: { not_found_handling: "single-page-application", ...(code === null ? {} : { run_worker_first: ["/api/*"] }) } },
      bindings: ready.uses.map((id) => {
        const name = bindingOf(keyOf(id));
        const kind = kindOf(id);
        if (kind === "database") return { type: "d1", name, id: cloud.get(id) };
        return kind === "files" ? { type: "r2_bucket", name, bucket_name: cloud.get(id) } : { type: "queue", name, queue_name: `${tag}-${keyOf(id)}` };
      }),
      tags: [tag, `version-${ready.sha}`, `uses-${ready.uses.join("+")}`, ...(ready.does.length ? [`does-${ready.does.join("+")}`] : [])],
    },
    code,
  );
  for (const [id, queue] of cloud) {
    if (kindOf(id) === "queue") yield* cloudflare.deliver(connection, queue, script, ready.uses.includes(id) && handlers.includes("queue"));
  }
  const url = yield* cloudflare.makePublic(connection, script, `hewr-${crypto.randomUUID().slice(0, 8)}`);
  const done = { account: connection.account, url, at: Date.now() };
  if (ready.does.length || mine?.tags.some((t) => t.startsWith("does-"))) {
    note(project, { ...done, sha: recorded(project)?.sha ?? null }); // Not finished until this has worked too, so the page keeps offering to update.
    yield* cloudflare
      .setTimers(connection, script, ready.does.length ? [TIMER] : [])
      .pipe(Effect.mapError((problem) => (/cron|limit/i.test(problem.detail) ? new Problem(NO_ROOM, problem.detail) : problem)));
  }
  note(project, { ...done, sha: ready.sha });
  rmSync(output(project), { recursive: true, force: true });
});

/** The link stops working. What the app has saved stays where it is. */
export const takeDown = Effect.fnUntraced(function* (project: Target, connection: Connection, online: Online, cloud: Map<string, string>) {
  for (const [id, queue] of cloud) if (kindOf(id) === "queue") yield* cloudflare.deliver(connection, queue, online.script, false);
  yield* cloudflare.deleteScript(connection, online.script);
  rmSync(recordFile(project), { force: true });
});
