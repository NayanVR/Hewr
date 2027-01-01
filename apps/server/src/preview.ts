import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { type PreviewState, Refused } from "@hewr/contracts";
import { Cause, Data, Deferred, Effect, Fiber, Semaphore } from "effect";
import { dataDir, nodeEnv, pnpmPath, serverRoot } from "./env.ts";
import { hasServer } from "../runtime/server.mjs";
import { emit } from "./hub.ts";
import { localReady, prepareLocal } from "./local.ts";
import { exec, start, stopped } from "./proc.ts";
import { previewKeys, shownBy } from "./services.ts";

export class PreviewFailed extends Data.TaggedError("PreviewFailed")<{ message: string }> {}

/** What to run for an app: the folder of the chat that is on screen, always at the app's own port. */
export type Target = { id: string; path: string; port: number };

/** One attempt at a preview, from installing until it stops. `settled` is when there is nothing left to wait for. */
type Running = { settled: Deferred.Deferred<void>; fiber: Fiber.Fiber<void> | null; child: ChildProcess | null };
/** `lock` is held for as long as anything of a preview is left, so the next one finds the folder and the port free. */
type Entry = { state: PreviewState; running: Running | null; lock: Semaphore.Semaphore; usedAt: number };
const entries = new Map<string, Entry>();
const KEEP_RUNNING = 2;

const entryOf = (id: string) => {
  let entry = entries.get(id);
  if (!entry) {
    entry = {
      state: { phase: "idle", url: null, error: null },
      running: null,
      lock: Semaphore.makeUnsafe(1),
      usedAt: 0,
    };
    entries.set(id, entry);
  }
  return entry;
};

export const previewState = (id: string) => entryOf(id).state;

function set(id: string, phase: PreviewState["phase"], extra: Partial<PreviewState> = {}) {
  const entry = entryOf(id);
  entry.state = { phase, url: null, error: null, ...extra };
  emit(id, { t: "preview", preview: entry.state });
}

/** Says so on screen, unless there is an app on screen: packages for a running one are fetched quietly. */
export const previewInstalling = (id: string) => void (entryOf(id).running || set(id, "installing"));
export const previewFailed = (id: string, error: unknown) => set(id, "failed", { error: error instanceof Error ? error.message : String(error) });

/** Get the app's packages. All apps share one store, so a second app costs links, not another download. */
export const installPackages = Effect.fnUntraced(function* (cwd: string) {
  if (!pnpmPath) return yield* new PreviewFailed({ message: "The package manager is missing from this install of Hewr." });
  const { code, out } = yield* exec(
    process.execPath,
    [pnpmPath, "install", "--prefer-offline", "--ignore-workspace", "--no-frozen-lockfile"],
    { cwd, env: nodeEnv({ CI: "1" }) },
  );
  if (code !== 0) return yield* new PreviewFailed({ message: out.trim().slice(-1_500) });
});

export const portFree = (port: number) =>
  new Promise<boolean>((resolve) => {
    const probe = createServer().once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });

const choosePort = Effect.fnUntraced(function* (preferred: number) {
  // Falling back changes the app's origin, so its saved browser data is out of reach until the port frees up.
  for (let port = preferred; port < preferred + 2_000; port += 97) if (yield* Effect.promise(() => portFree(port))) return port;
  return yield* new PreviewFailed({ message: "No free port for the preview." });
});

/** What is typed into an app with a server while trying it out. Test information: the app online has its own. */
export const previewData = (id: string) => join(dataDir, "preview", id);

/** The app got a server while it was on screen, so the preview asks for something to run it on. */
const provide = Effect.fnUntraced(function* (id: string, child: ChildProcess) {
  const { state } = entryOf(id);
  const wait = !localReady() && state.phase === "ready";
  if (wait) set(id, "installing");
  const answer = yield* prepareLocal.pipe(
    Effect.map((path) => ({ path })),
    Effect.catch((problem) => Effect.succeed({ error: `${problem.message} ${problem.detail}` })),
  );
  if (child.connected) child.send(answer);
  if (wait && child.connected && entryOf(id).state.phase === "installing") set(id, "ready", { url: state.url });
});

/** Start the dev server and wait until it answers. It is stopped when the surrounding scope closes, however that happens. */
const serve = Effect.fnUntraced(function* (project: Target, port: number) {
  const child = yield* Effect.acquireRelease(
    Effect.sync(() =>
      start(process.execPath, [join(serverRoot, "runtime/preview.mjs"), String(port), previewData(project.id), previewKeys(project.id)], {
        cwd: project.path,
        env: nodeEnv(),
        stdio: ["ignore", "ignore", "pipe", "ipc"],
      }),
    ),
    (child) => stopped(child),
  );
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk).slice(-2_000);
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  yield* Effect.callback<void, PreviewFailed>((resume) => {
    const fail = (message: string) => resume(Effect.fail(new PreviewFailed({ message })));
    child.on("message", (message: any) => {
      if (message === "server") Effect.runFork(provide(project.id, child));
      else if (message.shown) Effect.runFork(Effect.ignore(Effect.map(shownBy(project.path, message.shown), (shown) => emit(project.id, { t: "shown", shown }))));
      else if (message === "ready") resume(Effect.void);
    });
    child.once("error", (error) => fail(error.message));
    child.once("close", () => fail(stderr.trim() || "The preview stopped."));
  });
  return { child, closed };
});

/** A preview's whole life. It only ends by failing or by being interrupted, and either way the dev server goes with it. */
const live = Effect.fnUntraced(function* (project: Target, running: Running) {
  if (!existsSync(join(project.path, "node_modules", ".modules.yaml"))) {
    set(project.id, "installing");
    yield* installPackages(project.path);
  }
  if (hasServer(project.path) && !localReady()) {
    set(project.id, "installing");
    yield* prepareLocal;
  }
  set(project.id, "starting");
  const port = yield* choosePort(project.port);
  const { child, closed } = yield* serve(project, port);
  running.child = child;
  set(project.id, "ready", { url: `http://127.0.0.1:${port}` });
  yield* Deferred.succeed(running.settled, undefined);
  closeOldest();
  yield* Effect.promise(() => closed);
  return yield* new PreviewFailed({ message: "The preview stopped." });
}, Effect.scoped);

/** Has the app on screen do something it would do by itself. */
export const tryNow = Effect.fnUntraced(function* (id: string, schedule: string) {
  const child = entryOf(id).state.phase === "ready" ? entryOf(id).running?.child : null;
  if (!child?.connected) return yield* new Refused({ message: "The preview isn’t running yet. Open Build, wait until you see your app, then try again." });
  return yield* Effect.callback<{ worked: boolean; said: string }, Refused>((resume) => {
    const ask = randomUUID();
    const heard = (message: any) => message?.id === ask && resume(Effect.succeed({ worked: message.state === "done", said: String(message.said) }));
    const gone = () => resume(new Refused({ message: "The preview stopped before this was done. Try again." }));
    child.on("message", heard);
    child.once("close", gone);
    child.send({ id: ask, run: schedule });
    return Effect.sync(() => void child.off("message", heard).off("close", gone));
  }).pipe(Effect.timeoutOrElse({ duration: "2 minutes", orElse: () => Effect.fail(new Refused({ message: "This takes too long. Ask in the chat to have it made quicker." })) }));
});

/** Make sure the preview is running, and wait until it is up or has failed. Safe to call any time; concurrent calls share the work. */
export const openPreview = (project: Target): Effect.Effect<void> =>
  Effect.suspend(() => {
    const entry = entryOf(project.id);
    entry.usedAt = Date.now();
    const running = entry.running ?? begin(project, entry);
    return Deferred.await(running.settled).pipe(
      // Restarted in the meantime: wait for the new one, or its install would race whatever the caller does next.
      Effect.andThen(Effect.suspend(() => (entry.running && entry.running !== running ? openPreview(project) : Effect.void))),
    );
  });

/** The preview outlives whoever asked for it, so it runs on its own. */
function begin(project: Target, entry: Entry): Running {
  const running: Running = { settled: Deferred.makeUnsafe(), fiber: null, child: null };
  entry.running = running;
  running.fiber = live(project, running).pipe(
    entry.lock.withPermit,
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        if (entry.running !== running) return; // Closed on purpose.
        entry.running = null;
        previewFailed(project.id, Cause.squash(cause));
      }),
    ),
    Effect.ensuring(Deferred.succeed(running.settled, undefined)),
    Effect.runFork,
  );
  return running;
}

/** Waits until nothing of a closed preview is left, for whoever needs its folder. */
export const previewGone = (id: string) => Effect.void.pipe(entryOf(id).lock.withPermit, Effect.timeoutOption("10 seconds"), Effect.asVoid);

/** Returns at once. The next preview waits until this one is really gone. */
export function closePreview(id: string) {
  const entry = entryOf(id);
  end(entry.running);
  entry.running = null;
  set(id, "idle");
}
const end = (running: Running | null) => running?.fiber && Effect.runFork(Fiber.interrupt(running.fiber));

/** The new one is in place before the old one ends, so nobody waiting for this preview sees a moment without one. */
export const restartPreview = (project: Target) =>
  Effect.suspend(() => {
    const entry = entryOf(project.id);
    const old = entry.running;
    set(project.id, "idle");
    begin(project, entry);
    end(old);
    return openPreview(project);
  });

const watchers = new Map<string, number>();
export const watched = (id: string) => watchers.has(id);
const LINGER = Number(process.env.HEWR_PREVIEW_LINGER_MS ?? 60_000);

/** Someone is looking at this app, for as long as the scope is open. Once nobody has been for a minute, its preview stops. */
export const watch = (id: string, inUse: () => boolean) =>
  Effect.acquireRelease(
    Effect.sync(() => watchers.set(id, (watchers.get(id) ?? 0) + 1)),
    () =>
      Effect.suspend(() => {
        const left = (watchers.get(id) ?? 1) - 1;
        if (left > 0) return Effect.sync(() => void watchers.set(id, left));
        watchers.delete(id);
        return Effect.asVoid(Effect.forkDetach(closeLater(id, inUse)));
      }),
  );

const closeLater = Effect.fnUntraced(function* (id: string, inUse: () => boolean) {
  while (true) {
    yield* Effect.sleep(LINGER);
    const { running, state } = entryOf(id);
    if (watchers.has(id) || !running) return;
    if (!inUse() && state.phase === "ready") return closePreview(id);
  }
});

/** Dev servers are the biggest use of memory, so only the most recent few stay up. */
function closeOldest() {
  const open = [...entries].filter(([, e]) => e.state.phase === "ready").sort(([, a], [, b]) => b.usedAt - a.usedAt);
  for (const [id] of open.slice(KEEP_RUNNING)) closePreview(id);
}
