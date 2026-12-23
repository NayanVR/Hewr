import { randomUUID } from "node:crypto";
import { cpSync, existsSync } from "node:fs";
import { join } from "node:path";
import { type About, type ChatItem, type Project, Refused } from "@hewr/contracts";
import { Cause, Deferred, Effect, Stream } from "effect";
import { runClaude } from "./claude.ts";
import { items, type ProjectRow, projects } from "./db.ts";
import { projectsDir, serverRoot } from "./env.ts";
import * as git from "./git.ts";
import { emit, post, update } from "./hub.ts";
import { nameFrom } from "./name.ts";
import { closePreview, installPackages, openPreview } from "./preview.ts";
import type { AgentEvent } from "./translate.ts";

/** `stop`: the user asked to stop. `ended`: the work is over and the project is free again. */
type Work = { stop: Deferred.Deferred<void>; ended: Deferred.Deferred<void> };
/** Projects with work in progress. Work holds the project: no second message, no restore. */
const busy = new Map<string, Work>();
export const isRunning = (id: string) => busy.has(id);

/** Hold a project while `work` runs. Freed again however it ends. */
const holding = <A, E>(id: string, work: (stop: Deferred.Deferred<void>) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const held: Work = { stop: Deferred.makeUnsafe(), ended: Deferred.makeUnsafe() };
      busy.set(id, held);
      emit(id, { t: "running", running: true });
      return held;
    }),
    ({ stop }) => work(stop),
    ({ ended }) =>
      Effect.suspend(() => {
        busy.delete(id);
        emit(id, { t: "running", running: false });
        return Deferred.succeed(ended, undefined);
      }),
  );

export const toPublic = ({ id, name, path, lastRequest, updatedAt }: ProjectRow): Project => ({
  id,
  name,
  path,
  lastRequest,
  updatedAt,
});

export const create = Effect.fnUntraced(function* (prompt: string) {
  const name = nameFrom(prompt);
  const slug = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "app";
  let path = join(projectsDir, slug);
  for (let n = 2; existsSync(path); n++) path = join(projectsDir, `${slug}-${n}`);
  cpSync(join(serverRoot, "templates/starter"), path, { recursive: true });
  yield* git.init(path);
  const project: ProjectRow = {
    id: randomUUID(),
    name,
    path,
    port: projects.nextPort(),
    session: null,
    note: null,
    lastRequest: prompt.slice(0, 200),
    updatedAt: Date.now(),
  };
  projects.insert(project);
  yield* Effect.forkDetach(send(project, prompt), { startImmediately: true });
  return project;
});

type AgentProblem = NonNullable<Extract<AgentEvent, { t: "end" }>["problem"]>;
const STOPPED: AgentProblem = { code: "stopped", text: "" };

/** One message from the user, through to a saved version. Never fails: problems are reported in the chat. */
export const send = (project: ProjectRow, text: string, about?: About) =>
  holding(project.id, (stop) => {
    const { id, path: cwd } = project;
    return Effect.gen(function* () {
      post(id, { kind: "user", text, ...(about ? { about: about.label } : {}) });
      projects.touch(id, text);
      // The agent may add packages, which must not race the first install.
      yield* openPreview(project);
      if (Deferred.isDoneUnsafe(stop)) return void post(id, { kind: "problem", ...STOPPED });
      const prompt = [project.note, about?.context, text].filter(Boolean).join("\n\n");
      projects.setNote(id, null);
      const problem = yield* converse(project, prompt).pipe(
        // Whichever is first ends the other, and only then does this go on: files are not saved while Claude still writes.
        Effect.raceFirst(Deferred.await(stop).pipe(Effect.as(STOPPED))),
      );
      const version = yield* git.save(cwd, text);
      if (version) post(id, { kind: "version", ...version });
      if (problem) post(id, { kind: "problem", ...problem });
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          const error = Cause.squash(cause);
          post(id, { kind: "problem", code: "failed", text: error instanceof Error ? error.message : String(error) });
        }),
      ),
    );
  });

/** Runs the agent and keeps the chat up to date. Gives back what went wrong, or null. */
const converse = Effect.fnUntraced(function* (project: ProjectRow, prompt: string) {
  const { id } = project;
  type TextItem = Extract<ChatItem, { kind: "text" }>;
  type StepItem = Extract<ChatItem, { kind: "step" }>;
  const texts = new Map<string, TextItem>();
  const steps = new Map<string, { item: StepItem; detail: string }>();
  let problem: AgentProblem | null = null;

  const handle = (event: AgentEvent, deltas: Map<number, string>) => {
    switch (event.t) {
      case "session":
        projects.setSession(id, event.id);
        break;
      case "text-start":
        texts.set(event.key, post(id, { kind: "text", text: "" }) as TextItem);
        break;
      case "text": {
        const item = texts.get(event.key);
        if (!item) break;
        texts.set(event.key, { ...item, text: item.text + event.delta });
        deltas.set(item.id, (deltas.get(item.id) ?? "") + event.delta);
        break;
      }
      case "text-end": {
        const item = texts.get(event.key);
        if (!item) break;
        texts.delete(event.key);
        deltas.delete(item.id); // The whole text goes out instead.
        update(id, item);
        break;
      }
      case "step": {
        const { key, action, label, detail } = event;
        const known = steps.get(key);
        const item = known
          ? { ...known.item, action, label }
          : (post(id, { kind: "step", action, label, state: "running" }, detail) as StepItem);
        steps.set(key, { item, detail: detail ?? "" });
        if (known) update(id, item, detail);
        break;
      }
      case "step-end": {
        const step = steps.get(event.key);
        if (!step) break;
        steps.delete(event.key);
        update(id, { ...step.item, state: event.ok ? "done" : "failed" }, `${step.detail}\n\n${event.output.slice(0, 20_000)}`.trim());
        break;
      }
      case "end":
        problem = event.problem;
    }
  };

  yield* runClaude({ cwd: project.path, session: project.session, prompt }).pipe(
    // Tokens arrive far faster than anyone can see. One batch per tick keeps the socket and the UI quiet.
    Stream.groupedWithin(1_000, "40 millis"),
    Stream.runForEach((events) =>
      Effect.sync(() => {
        const deltas = new Map<number, string>();
        for (const event of events) handle(event, deltas);
        // Stored as it grows, so a window opened halfway through a sentence starts with all of it.
        for (const item of texts.values()) if (deltas.has(item.id)) items.set(item);
        for (const [item, delta] of deltas) emit(id, { t: "text", id: item, delta });
      }),
    ),
    Effect.ensuring(
      // Whatever was still open when the run ended is saved as it stands.
      Effect.sync(() => {
        for (const item of texts.values()) update(id, item);
        for (const { item } of steps.values()) update(id, { ...item, state: "stopped" });
      }),
    ),
  );
  return problem as AgentProblem | null;
});

export const stop = (id: string) =>
  Effect.suspend(() => {
    const work = busy.get(id);
    return work ? Effect.asVoid(Deferred.succeed(work.stop, undefined)) : Effect.void;
  });

export const restore = Effect.fnUntraced(function* (project: ProjectRow, sha: string) {
  const { id, path: cwd } = project;
  const target = (yield* Effect.orDie(git.versions(cwd))).find((v) => v.sha === sha);
  if (!target) return yield* new Refused({ message: "That version no longer exists." });
  // "Back to: Back to: x" helps nobody.
  const label = target.label.replace(/^Back to: /, "");
  yield* holding(id, () =>
    Effect.gen(function* () {
      const saved = yield* git.restore(cwd, sha, `Back to: ${label}`);
      if (!saved) return;
      yield* installPackages(cwd);
      projects.setNote(
        id,
        `(The user went back to an earlier version of the app, "${label}". Files may differ from what you remember; read them again before editing.)`,
      );
      post(id, { kind: "restored", label });
    }).pipe(Effect.orDie),
  );
});

/** Forget the project. The folder is the user's, so it stays exactly where it is. */
export const forget = Effect.fnUntraced(function* (project: ProjectRow) {
  const work = busy.get(project.id);
  yield* stop(project.id);
  closePreview(project.id);
  if (work) yield* Deferred.await(work.ended); // It still has things to say about this project.
  projects.remove(project.id);
});
