import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import type { PreviewState } from "@hewr/contracts";
import { Cause, Data, Deferred, Effect, Fiber, Semaphore } from "effect";
import type { ProjectRow } from "./db.ts";
import { nodeEnv, pnpmPath, serverRoot } from "./env.ts";
import { emit } from "./hub.ts";
import { exec, start, stopped } from "./proc.ts";

export class PreviewFailed extends Data.TaggedError("PreviewFailed")<{ message: string }> {}

/** One attempt at a preview, from installing until it stops. `settled` is when there is nothing left to wait for. */
type Running = { settled: Deferred.Deferred<void>; fiber: Fiber.Fiber<void> | null };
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

const portFree = (port: number) =>
  new Promise<boolean>((resolve) => {
    const probe = createServer().once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });

const choosePort = Effect.fnUntraced(function* (preferred: number) {
  // Falling back changes the app's origin, so its saved browser data is out of reach until the port frees up.
  for (let port = preferred; port < preferred + 2_000; port += 97) if (yield* Effect.promise(() => portFree(port))) return port;
  return yield* new PreviewFailed({ message: "No free port for the preview." });
});

/** Start the dev server and wait until it answers. It is stopped when the surrounding scope closes, however that happens. */
const serve = Effect.fnUntraced(function* (project: ProjectRow, port: number) {
  const child = yield* Effect.acquireRelease(
    Effect.sync(() =>
      start(process.execPath, [join(serverRoot, "runtime/preview.mjs"), String(port)], {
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
    child.once("message", () => resume(Effect.void));
    child.once("error", (error) => fail(error.message));
    child.once("close", () => fail(stderr.trim() || "The preview stopped."));
  });
  return closed;
});

/** A preview's whole life. It only ends by failing or by being interrupted, and either way the dev server goes with it. */
const live = Effect.fnUntraced(function* (project: ProjectRow, settled: Deferred.Deferred<void>) {
  if (!existsSync(join(project.path, "node_modules", ".modules.yaml"))) {
    set(project.id, "installing");
    yield* installPackages(project.path);
  }
  set(project.id, "starting");
  const port = yield* choosePort(project.port);
  const closed = yield* serve(project, port);
  set(project.id, "ready", { url: `http://127.0.0.1:${port}` });
  yield* Deferred.succeed(settled, undefined);
  closeOldest();
  yield* Effect.promise(() => closed);
  return yield* new PreviewFailed({ message: "The preview stopped." });
}, Effect.scoped);

/** Make sure the preview is running, and wait until it is up or has failed. Safe to call any time; concurrent calls share the work. */
export const openPreview = (project: ProjectRow): Effect.Effect<void> =>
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
function begin(project: ProjectRow, entry: Entry): Running {
  const running: Running = { settled: Deferred.makeUnsafe(), fiber: null };
  entry.running = running;
  running.fiber = live(project, running.settled).pipe(
    entry.lock.withPermit,
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        if (entry.running !== running) return; // Closed on purpose.
        entry.running = null;
        const error = Cause.squash(cause);
        set(project.id, "failed", { error: error instanceof Error ? error.message : String(error) });
      }),
    ),
    Effect.ensuring(Deferred.succeed(running.settled, undefined)),
    Effect.runFork,
  );
  return running;
}

/** Returns at once. The next preview waits until this one is really gone. */
export function closePreview(id: string) {
  const entry = entryOf(id);
  end(entry.running);
  entry.running = null;
  set(id, "idle");
}
const end = (running: Running | null) => running?.fiber && Effect.runFork(Fiber.interrupt(running.fiber));

/** The new one is in place before the old one ends, so nobody waiting for this preview sees a moment without one. */
export const restartPreview = (project: ProjectRow) =>
  Effect.suspend(() => {
    const entry = entryOf(project.id);
    const old = entry.running;
    set(project.id, "idle");
    begin(project, entry);
    end(old);
    return openPreview(project);
  });

const watchers = new Map<string, number>();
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
