import { Api, Refused } from "@hewr/contracts";
import { Effect, Fiber, Stream } from "effect";
import * as work from "./chats.ts";
import { setApiKey } from "./claude.ts";
import { chats, items, projects, settings } from "./db.ts";
import * as git from "./git.ts";
import { EVERYONE, listen } from "./hub.ts";
import * as parts from "./parts.ts";
import * as providers from "./providers.ts";
import { previewState, tryNow, watch } from "./preview.ts";
import { exec } from "./proc.ts";
import * as apps from "./projects.ts";

const load = (id: string) =>
  Effect.suspend(() => {
    const project = projects.get(id);
    return project ? Effect.succeed(project) : Effect.fail(new Refused({ message: "This app is no longer in Hewr." }));
  });
const loadChat = Effect.fnUntraced(function* (id: string) {
  const chat = chats.get(id);
  if (!chat) return yield* new Refused({ message: "This chat is no longer in Hewr." });
  return { chat, project: yield* load(chat.project) };
});
const loadIdle = (id: string) =>
  Effect.suspend(() => (work.isRunning(id) ? Effect.fail(new Refused({ message: "Hewr is still working in this chat." })) : loadChat(id)));

/**
 * Work that changes something. When a client goes away, its unfinished requests are interrupted; a window that reloads
 * must not cut an install, a restore or a change to someone's cloud account in half, so those run on their own.
 */
const finish = <A, E>(change: Effect.Effect<A, E>) =>
  Effect.forkDetach(
    Effect.acquireUseRelease(
      Effect.sync(() => void changing++),
      () => change,
      () => Effect.sync(() => void changing--),
    ),
    { startImmediately: true },
  ).pipe(Effect.flatMap(Fiber.join));
let changing = 0;

const orBug = <A>(change: Effect.Effect<A, Refused | git.GitFailed>) => Effect.catchTag(change, "GitFailed", Effect.die);

/** The preview reads its keys when it starts. */
const retry = (project: Parameters<typeof work.reshow>[0], where: "online" | "preview") =>
  where === "preview" ? Effect.forkDetach(work.reshow(project)) : Effect.void;

const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";

export const handlers = Api.toLayer({
  busy: () => Effect.sync(() => changing > 0 || work.anyRunning()),

  "setup.status": () => providers.status,
  "setup.install": ({ provider }) => finish(providers.install(provider).pipe(Effect.andThen(providers.status))),
  "setup.guard": ({ provider }) => finish(providers.guard(provider).pipe(Effect.andThen(providers.status))),
  "setup.login": ({ provider }) => finish(providers.login(provider)),
  "setup.setApiKey": ({ key }) => Effect.sync(() => setApiKey(key)).pipe(Effect.andThen(providers.status)),
  "setup.installGit": () =>
    finish(
      process.platform === "darwin"
        ? exec("xcode-select", ["--install"])
        : process.platform === "win32"
          ? exec("cmd", ["/c", "start", "https://git-scm.com/download/win"])
          : exec("xdg-open", ["https://git-scm.com/download/linux"]),
    ).pipe(Effect.asVoid),

  "settings.get": () => Effect.sync(settings.get),
  "settings.update": (patch) => Effect.sync(() => settings.update(patch)),

  "projects.list": () =>
    // Ports are handed out in turn, so they also say which app came first.
    Effect.sync(() => projects.list().map((project) => ({ ...work.toPublic(project), order: project.port, chats: work.chatsOf(project.id) }))),
  "projects.create": ({ prompt }) => finish(apps.create(prompt)).pipe(Effect.map(work.toPublic), Effect.orDie),
  "projects.update": ({ id, ...patch }) => load(id).pipe(Effect.map((project) => apps.change(project, patch))),
  "projects.copy": ({ id }) => load(id).pipe(Effect.flatMap((project) => finish(apps.copy(project))), Effect.map(work.toPublic)),
  "projects.forget": ({ id }) => load(id).pipe(Effect.flatMap((project) => finish(apps.forget(project)))),
  "projects.reveal": ({ id }) => load(id).pipe(Effect.flatMap((project) => finish(exec(opener, [project.path]))), Effect.asVoid),
  "projects.events": ({ id, chat: wanted }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const project = yield* load(id);
        const all = chats.of(id);
        const latest = all.filter((c) => !c.archived).sort((a, b) => b.updatedAt - a.updatedAt)[0];
        const chat = wanted ? all.find((c) => c.id === wanted)?.id : (latest?.id ?? work.create(project));
        if (!chat) return yield* new Refused({ message: "This chat is no longer in Hewr." });
        const events = yield* listen(id, chat, EVERYONE); // Before reading, so nothing falls between.
        yield* watch(id, () => work.showingRuns(id));
        yield* Effect.forkDetach(work.show(project, chat), { startImmediately: true });
        if (chats.get(chat)?.unread) {
          chats.update(chat, { unread: false });
          work.announce(id);
        }
        const snapshot = {
          t: "snapshot" as const,
          project: work.toPublic(project),
          chats: work.chatsOf(id),
          chat,
          ...items.page(chat),
          preview: previewState(id),
        };
        return Stream.concat(Stream.succeed(snapshot), events);
      }),
    ),

  "chat.create": ({ id }) => load(id).pipe(Effect.map(work.create)),
  "chat.update": ({ chat: id, ...patch }) =>
    loadChat(id).pipe(
      Effect.flatMap(({ project }) => {
        chats.update(id, patch);
        work.announce(project.id);
        return Effect.asVoid(work.refresh(project));
      }),
    ),
  "chat.send": ({ chat: id, text, about }) =>
    loadIdle(id).pipe(
      Effect.flatMap(({ project, chat }) => Effect.forkDetach(work.send(project, chat, text, about), { startImmediately: true })),
      Effect.asVoid,
    ),
  "chat.stop": ({ chat }) => work.stop(chat),
  "chat.join": ({ chat: id }) =>
    loadIdle(id).pipe(
      Effect.flatMap(({ project, chat }) => Effect.forkDetach(work.joinAnyway(project, chat), { startImmediately: true })),
      Effect.asVoid,
    ),
  "chat.discard": ({ chat: id }) => loadIdle(id).pipe(Effect.flatMap(({ project, chat }) => finish(Effect.orDie(work.discard(project, chat))))),
  "chat.history": ({ chat, before }) => Effect.sync(() => items.page(chat, before)),
  "chat.detail": ({ chat, itemId }) => Effect.sync(() => items.detail(chat, itemId)),

  // A failing git is a bug or a broken computer, not something its message would explain to the user.
  "versions.list": ({ id }) => load(id).pipe(Effect.flatMap((project) => Effect.orDie(git.versions(project.path)))),
  "versions.restore": ({ chat: id, sha }) =>
    loadIdle(id).pipe(Effect.flatMap(({ project, chat }) => finish(orBug(apps.restore(project, chat, sha))))),
  "versions.undo": ({ chat: id, sha }) =>
    loadIdle(id).pipe(Effect.flatMap(({ project, chat }) => finish(orBug(apps.undo(project, chat, sha))))),

  "parts.status": ({ id }) => load(id).pipe(Effect.flatMap((project) => parts.status(project))),
  "parts.plan": ({ id, remove }) => load(id).pipe(Effect.flatMap((project) => finish(parts.plan(project, remove)))),
  "site.plan": ({ id, offline }) => load(id).pipe(Effect.flatMap((project) => finish(parts.planSite(project, offline)))),
  "site.used": ({ id }) => load(id).pipe(Effect.flatMap(parts.used)),
  "site.back": ({ id, at }) => load(id).pipe(Effect.flatMap((project) => finish(parts.planBack(project, at)))),
  "address.plan": ({ id, name, whole }) => load(id).pipe(Effect.flatMap((project) => finish(parts.planAddress(project, name, whole)))),
  "address.check": ({ id }) => load(id).pipe(Effect.flatMap((project) => finish(parts.checkAddress(project)))),
  "address.leave": ({ id }) => load(id).pipe(Effect.flatMap((project) => finish(parts.leaveAddress(project)))),
  "parts.approve": ({ id, planId }) => load(id).pipe(Effect.flatMap((project) => finish(parts.apply(project, planId)))),
  "parts.history": ({ id }) => load(id).pipe(Effect.map(parts.history)),
  "parts.connect": ({ id, token }) => load(id).pipe(Effect.flatMap((project) => finish(parts.connect(project, token)))),
  "parts.signIn": ({ id, also }) => load(id).pipe(Effect.flatMap((project) => finish(parts.signIn(project, (url) => Effect.runFork(exec(opener, [url])), also)))),
  "parts.disconnect": ({ id }) => load(id).pipe(Effect.flatMap((project) => parts.disconnect(project))),

  "services.connect": ({ id, service, where, values }) =>
    load(id).pipe(Effect.flatMap((project) => finish(parts.connectService(project, service, where, values).pipe(Effect.tap(() => retry(project, where)))))),
  "services.disconnect": ({ id, service, where }) =>
    load(id).pipe(Effect.flatMap((project) => finish(parts.disconnectService(project, service, where).pipe(Effect.tap(() => retry(project, where)))))),

  "services.limit": ({ id, service, perDay }) => load(id).pipe(Effect.flatMap((project) => finish(parts.limitService(project, service, perDay)))),

  "schedules.try": ({ id, schedule }) => load(id).pipe(Effect.flatMap(() => tryNow(id, schedule))),

  "preview.restart": ({ id }) => load(id).pipe(Effect.flatMap((project) => finish(work.reshow(project)))),
});
