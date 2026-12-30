import { randomUUID } from "node:crypto";
import { cpSync, existsSync } from "node:fs";
import { basename, join } from "node:path";
import { Refused } from "@hewr/contracts";
import { Effect } from "effect";
import * as work from "./chats.ts";
import * as copies from "./copies.ts";
import { chats, type ChatRow, type ProjectPatch, type ProjectRow, projects } from "./db.ts";
import { projectsDir, serverRoot } from "./env.ts";
import * as git from "./git.ts";
import { post } from "./hub.ts";
import { nameFrom } from "./name.ts";
import { leave, mayBeOnline } from "./parts.ts";
import { removeFolder } from "./proc.ts";
import { previewData } from "./preview.ts";
import { forgetPreview } from "./services.ts";

export function change(project: ProjectRow, patch: ProjectPatch) {
  projects.update(project, patch);
  work.announce(project.id);
}

/** A folder for a new app that is not taken yet. */
function newFolder(name: string) {
  const slug = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "app";
  let path = join(projectsDir, slug);
  for (let n = 2; existsSync(path); n++) path = join(projectsDir, `${slug}-${n}`);
  return path;
}

export const create = Effect.fnUntraced(function* (prompt: string) {
  const name = nameFrom(prompt);
  const path = newFolder(name);
  cpSync(join(serverRoot, "templates/starter"), path, { recursive: true });
  yield* git.init(path);
  const project: ProjectRow = {
    id: randomUUID(),
    name,
    path,
    port: projects.nextPort(),
    instructions: "",
    model: null,
    pinned: false,
    archived: false,
    lastRequest: prompt.slice(0, 200),
    updatedAt: Date.now(),
  };
  projects.insert(project);
  const chat = chats.get(work.create(project))!;
  yield* Effect.forkDetach(work.send(project, chat, prompt), { startImmediately: true });
  return project;
});

/**
 * The new id also means its own port, and its own names online: a copy can never touch the first app's data.
 * The chats' own copies belong to the first app, and so does git's list of them.
 * ponytail: one blocking copy, so nothing changes halfway; packages are left out, which keeps it small.
 */
export const copy = (from: ProjectRow) =>
  Effect.sync((): ProjectRow => {
    const name = `${from.name.slice(0, 55)} copy`;
    const path = newFolder(name);
    const worktrees = join(from.path, ".git", "worktrees");
    cpSync(from.path, path, { recursive: true, filter: (file) => file !== worktrees && !["node_modules", "dist"].includes(basename(file)) });
    const project = { ...from, id: randomUUID(), name, path, port: projects.nextPort(), pinned: false, archived: false, updatedAt: Date.now() };
    projects.insert(project);
    return project;
  }).pipe(copies.appLock(from.id).withPermit);

/** Make the whole app what it was at one version. */
export const restore = Effect.fnUntraced(function* (project: ProjectRow, chat: ChatRow, sha: string) {
  const target = (yield* git.versions(project.path)).find((v) => v.sha === sha);
  if (!target) return yield* new Refused({ message: "That version no longer exists." });
  // "Back to: Back to: x" helps nobody.
  const label = target.label.replace(/^Back to: /, "");
  const saved = yield* git.restore(project.path, sha, `Back to: ${label}`).pipe(copies.appLock(project.id).withPermit);
  if (!saved) return;
  post(chat.id, { kind: "restored", label });
  yield* work.refresh(project);
});

/** Take back one change, and leave what other chats did since. */
export const undo = Effect.fnUntraced(function* (project: ProjectRow, chat: ChatRow, sha: string) {
  const label = yield* git.labelOf(project.path, sha);
  const saved = yield* git.revert(project.path, sha, `Undid: ${label}`).pipe(copies.appLock(project.id).withPermit);
  if (!saved) {
    return yield* new Refused({ message: "Later changes build on this one, so it can’t be undone by itself. Ask in the chat to have it taken out, or go back in Versions." });
  }
  post(chat.id, { kind: "restored", label, undid: sha });
  yield* work.refresh(project);
});

/** Forget the project. The folder is the user's, so it stays exactly where it is. */
export const forget = Effect.fnUntraced(function* (project: ProjectRow) {
  if (yield* mayBeOnline(project)) {
    return yield* new Refused({ message: "This app may still have something in your Cloudflare account. Take it offline and delete what it uses first, or put the app away instead." });
  }
  yield* leave(project);
  yield* work.stopAll(project.id); // They still have things to say about this app.
  yield* work.hide(project.id);
  yield* copies.removeAll(project);
  projects.remove(project.id);
  yield* removeFolder(previewData(project.id));
  forgetPreview(project.id);
});
