import { Api, Refused } from "@hewr/contracts";
import { Effect, Fiber, Stream } from "effect";
import * as claude from "./claude.ts";
import { disconnect } from "./cloudflare.ts";
import { items, projects } from "./db.ts";
import * as git from "./git.ts";
import { listen } from "./hub.ts";
import * as parts from "./parts.ts";
import { openPreview, previewState, restartPreview, watch } from "./preview.ts";
import { exec } from "./proc.ts";
import * as work from "./projects.ts";

const load = (id: string) =>
  Effect.suspend(() => {
    const project = projects.get(id);
    return project ? Effect.succeed(project) : Effect.fail(new Refused({ message: "This app is no longer in Hewr." }));
  });
const loadIdle = (id: string) =>
  Effect.suspend(() => (work.isRunning(id) ? Effect.fail(new Refused({ message: "Hewr is still working on this app." })) : load(id)));

/**
 * Work that changes something. When a client goes away, its unfinished requests are interrupted; a window that reloads
 * must not cut an install, a restore or a change to someone's cloud account in half, so those run on their own.
 */
const finish = <A, E>(change: Effect.Effect<A, E>) =>
  Effect.forkDetach(change, { startImmediately: true }).pipe(Effect.flatMap(Fiber.join));

const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";

export const handlers = Api.toLayer({
  "setup.status": () => claude.status,
  "setup.install": () => finish(claude.install.pipe(Effect.andThen(claude.status))),
  "setup.login": () => finish(claude.login),
  "setup.setApiKey": ({ key }) => Effect.sync(() => claude.setApiKey(key)).pipe(Effect.andThen(claude.status)),
  "setup.installGit": () =>
    finish(
      process.platform === "darwin"
        ? exec("xcode-select", ["--install"])
        : process.platform === "win32"
          ? exec("cmd", ["/c", "start", "https://git-scm.com/download/win"])
          : exec("xdg-open", ["https://git-scm.com/download/linux"]),
    ).pipe(Effect.asVoid),

  "projects.list": () => Effect.sync(() => projects.list().map(work.toPublic)),
  "projects.create": ({ prompt }) => finish(work.create(prompt)).pipe(Effect.map(work.toPublic), Effect.orDie),
  "projects.rename": ({ id, name }) => load(id).pipe(Effect.andThen(Effect.sync(() => void projects.rename(id, name)))),
  "projects.forget": ({ id }) => load(id).pipe(Effect.flatMap((project) => finish(work.forget(project)))),
  "projects.reveal": ({ id }) => load(id).pipe(Effect.flatMap((project) => finish(exec(opener, [project.path]))), Effect.asVoid),
  "projects.events": ({ id }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const project = yield* load(id);
        const events = yield* listen(id); // Before reading, so nothing falls between.
        yield* watch(id, () => work.isRunning(id));
        if (!work.isRunning(id)) yield* Effect.forkDetach(openPreview(project), { startImmediately: true });
        const snapshot = {
          t: "snapshot" as const,
          project: work.toPublic(project),
          ...items.page(id),
          running: work.isRunning(id),
          preview: previewState(id),
        };
        return Stream.concat(Stream.succeed(snapshot), events);
      }),
    ),

  "chat.send": ({ id, text, about }) =>
    loadIdle(id).pipe(
      Effect.flatMap((project) => Effect.forkDetach(work.send(project, text, about), { startImmediately: true })),
      Effect.asVoid,
    ),
  "chat.stop": ({ id }) => work.stop(id),
  "chat.history": ({ id, before }) => Effect.sync(() => items.page(id, before)),
  "chat.detail": ({ id, itemId }) => Effect.sync(() => items.detail(id, itemId)),

  // A failing git is a bug or a broken computer, not something its message would explain to the user.
  "versions.list": ({ id }) => load(id).pipe(Effect.flatMap((project) => Effect.orDie(git.versions(project.path)))),
  "versions.restore": ({ id, sha }) => loadIdle(id).pipe(Effect.flatMap((project) => finish(work.restore(project, sha)))),
  "versions.undo": ({ id, sha }) =>
    loadIdle(id).pipe(
      Effect.flatMap((project) =>
        finish(Effect.orDie(git.parentOf(project.path, sha)).pipe(Effect.flatMap((parent) => work.restore(project, parent)))),
      ),
    ),

  "parts.status": ({ id }) => load(id).pipe(Effect.flatMap((project) => parts.status(project))),
  "parts.plan": ({ id, remove }) => loadIdle(id).pipe(Effect.flatMap((project) => finish(parts.plan(project, remove)))),
  "parts.approve": ({ id, planId }) => load(id).pipe(Effect.flatMap((project) => finish(parts.apply(project, planId)))),
  "parts.history": ({ id }) => load(id).pipe(Effect.map(parts.history)),
  "parts.connect": ({ id, token }) => load(id).pipe(Effect.flatMap((project) => finish(parts.connect(project, token)))),
  "parts.disconnect": ({ id }) =>
    load(id).pipe(
      Effect.tap(() => Effect.sync(disconnect)),
      Effect.flatMap((project) => parts.status(project)),
    ),

  "preview.restart": ({ id }) => load(id).pipe(Effect.flatMap((project) => finish(restartPreview(project)))),
});
