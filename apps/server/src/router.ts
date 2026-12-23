import { on } from "node:events";
import {
  apiKey, applyParts, connectCloud, createProject, historyPage, itemRef, planParts, projectId, type ProjectEvent, renameProject,
  sendMessage, versionRef,
} from "@hewr/contracts";
import { initTRPC, TRPCError } from "@trpc/server";
import * as claude from "./claude.ts";
import { disconnect } from "./cloudflare.ts";
import { items, projects } from "./db.ts";
import * as git from "./git.ts";
import { hub } from "./hub.ts";
import * as parts from "./parts.ts";
import { closePreview, openPreview, previewState, watch } from "./preview.ts";
import { run } from "./proc.ts";
import * as work from "./projects.ts";

const t = initTRPC.context<{ authorized: boolean }>().create();
const base = t.procedure.use(({ ctx, next }) => {
  if (!ctx.authorized) throw new TRPCError({ code: "UNAUTHORIZED" });
  return next();
});

function load(id: string) {
  const project = projects.get(id);
  if (!project) throw new TRPCError({ code: "NOT_FOUND", message: "This app is no longer in Hewr." });
  return project;
}
function loadIdle(id: string) {
  if (work.isRunning(id)) throw new TRPCError({ code: "CONFLICT", message: "Hewr is still working on this app." });
  return load(id);
}

export const router = t.router({
  setup: t.router({
    status: base.query(claude.status),
    install: base.mutation(async () => {
      await claude.install();
      return claude.status();
    }),
    login: base.mutation(claude.login),
    setApiKey: base.input(apiKey).mutation(({ input }) => {
      claude.setApiKey(input.key);
      return claude.status();
    }),
    /** Opens the system's own installer for git. */
    installGit: base.mutation(async () => {
      if (process.platform === "darwin") await run("xcode-select", ["--install"]);
      else if (process.platform === "win32") await run("cmd", ["/c", "start", "https://git-scm.com/download/win"]);
      else await run("xdg-open", ["https://git-scm.com/download/linux"]);
    }),
  }),

  projects: t.router({
    list: base.query(() => projects.list().map(work.toPublic)),
    create: base.input(createProject).mutation(async ({ input }) => work.toPublic(await work.create(input.prompt))),
    rename: base.input(renameProject).mutation(({ input }) => {
      load(input.id);
      projects.rename(input.id, input.name);
    }),
    forget: base.input(projectId).mutation(({ input }) => work.forget(load(input.id))),
    reveal: base.input(projectId).mutation(async ({ input }) => {
      const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
      await run(opener, [load(input.id).path]);
    }),
    /** Everything the builder shows: a bounded snapshot, then deltas. Opening it also starts the preview. */
    events: base.input(projectId).subscription(async function* ({ input, signal }): AsyncGenerator<ProjectEvent> {
      const project = load(input.id);
      const stream = on(hub, input.id, signal ? { signal } : {}); // Listen before reading, so nothing falls between.
      const leave = watch(input.id, () => work.isRunning(input.id));
      try {
        if (!work.isRunning(input.id)) void openPreview(project);
        yield {
          t: "snapshot",
          project: work.toPublic(project),
          ...items.page(input.id),
          running: work.isRunning(input.id),
          preview: previewState(input.id),
        };
        for await (const [event] of stream) yield event as ProjectEvent;
      } finally {
        leave();
      }
    }),
  }),

  chat: t.router({
    send: base.input(sendMessage).mutation(({ input }) => {
      void work.send(loadIdle(input.id), input.text, input.about);
    }),
    stop: base.input(projectId).mutation(({ input }) => work.stop(input.id)),
    history: base.input(historyPage).query(({ input }) => items.page(input.id, input.before)),
    /** Raw output is only sent when someone opens a step. */
    detail: base.input(itemRef).query(({ input }) => items.detail(input.id, input.itemId)),
  }),

  versions: t.router({
    list: base.input(projectId).query(({ input }) => git.versions(load(input.id).path)),
    restore: base.input(versionRef).mutation(({ input }) => work.restore(loadIdle(input.id), input.sha)),
    /** Undo one change: go back to how things were just before it. */
    undo: base.input(versionRef).mutation(async ({ input }) => {
      const project = loadIdle(input.id);
      await work.restore(project, await git.parentOf(project.path, input.sha));
    }),
  }),

  /** What the app uses in the user's own cloud account. Every answer is the whole picture, problems included. */
  parts: t.router({
    status: base.input(projectId).query(({ input }) => parts.status(load(input.id))),
    plan: base.input(planParts).mutation(({ input }) => parts.plan(loadIdle(input.id), input.remove)),
    approve: base.input(applyParts).mutation(({ input }) => parts.apply(load(input.id), input.planId)),
    history: base.input(projectId).query(({ input }) => parts.history(load(input.id))),
    connect: base.input(connectCloud).mutation(({ input }) => parts.connect(load(input.id), input.token)),
    disconnect: base.input(projectId).mutation(({ input }) => {
      disconnect();
      return parts.status(load(input.id));
    }),
  }),

  preview: t.router({
    restart: base.input(projectId).mutation(async ({ input }) => {
      const project = load(input.id);
      closePreview(input.id);
      await openPreview(project);
    }),
  }),
});

export type AppRouter = typeof router;
