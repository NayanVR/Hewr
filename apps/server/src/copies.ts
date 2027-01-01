import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Semaphore } from "effect";
import { chats, type ChatRow, type ProjectRow } from "./db.ts";
import { nodeEnv, pnpmPath, projectsDir } from "./env.ts";
import * as git from "./git.ts";
import { installPackages } from "./preview.ts";
import { exec, removeFolder } from "./proc.ts";

/**
 * Every chat works in its own copy of the app, so chats never trip over each other. A copy lives beside the apps, where
 * the AI may work, and always at the same place: Claude keeps its memory of a chat by folder.
 */
const pathOf = (chat: string) => join(projectsDir, ".chats", chat);

/** One thing at a time per copy, and per app. `appLock` is only ever held for a moment, while the app's own folder changes. */
const locks = new Map<string, Semaphore.Semaphore>();
const lockOf = (id: string) => {
  let lock = locks.get(id);
  if (!lock) locks.set(id, (lock = Semaphore.makeUnsafe(1)));
  return lock;
};
export const appLock = (project: string) => lockOf(project);

const read = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : "");
const packagesOf = (cwd: string) =>
  createHash("sha256").update(read(join(cwd, "package.json"))).update(read(join(cwd, "pnpm-lock.yaml"))).digest("hex");
const stamp = (cwd: string) => join(cwd, "node_modules/.hewr");

/** Get the packages, unless the ones that are there are right. */
export const install = Effect.fnUntraced(function* (cwd: string, before: () => void = () => {}) {
  if (existsSync(join(cwd, "node_modules/.modules.yaml")) && read(stamp(cwd)) === packagesOf(cwd)) return;
  before();
  yield* installPackages(cwd);
  if (existsSync(join(cwd, "node_modules"))) writeFileSync(stamp(cwd), packagesOf(cwd));
});

/**
 * The chat's copy, ready to work in or look at. It matches the app, except when the chat has work that is not part of
 * the app yet: that is left as it was. `busy` is asked once it is this one's turn; a copy the AI is working in is not touched.
 */
export const ready = (project: ProjectRow, chat: string, busy: () => boolean, onInstall?: () => void) =>
  Effect.gen(function* () {
    const cwd = pathOf(chat);
    if (busy()) return cwd;
    if (!existsSync(join(cwd, ".git"))) {
      rmSync(cwd, { recursive: true, force: true });
      yield* git.addCopy(project.path, cwd);
    }
    if (chats.get(chat)?.unjoined) yield* git.recover(cwd, chat);
    else {
      yield* appLock(project.id).withPermit(git.save(project.path, git.OUTSIDE));
      yield* git.follow(cwd, yield* git.head(project.path));
    }
    yield* install(cwd, onInstall);
    return cwd;
  }).pipe(lockOf(chat).withPermit);

const KEEP = 3;
/** Copies cost disk space, and one is back in a second. Work that is not in the app yet is never cleaned up. */
export const prune = Effect.fnUntraced(function* (project: ProjectRow, inUse: (chat: ChatRow) => boolean) {
  const idle = chats
    .of(project.id)
    .filter((chat) => existsSync(pathOf(chat.id)) && !chat.unjoined && !inUse(chat))
    .sort((a, b) => Number(a.archived) - Number(b.archived) || b.updatedAt - a.updatedAt);
  const extra = idle.filter((chat, index) => chat.archived || index >= KEEP);
  for (const { id } of extra) {
    yield* Effect.suspend(() => {
      const now = chats.get(id);
      return !now || now.unjoined || inUse(now) ? Effect.void : remove(project, id);
    }).pipe(lockOf(id).withPermit);
  }
});

const remove = Effect.fnUntraced(function* (project: ProjectRow, chat: string) {
  const cwd = pathOf(chat);
  if (!existsSync(cwd)) return;
  yield* git.removeCopy(project.path, cwd);
  yield* removeFolder(cwd);
});

/** The app leaves Hewr. Unfinished work stays findable in the app's own folder, under `refs/hewr`. */
export const removeAll = Effect.fnUntraced(function* (project: ProjectRow) {
  for (const { id, unjoined } of chats.of(project.id)) {
    if (unjoined && existsSync(pathOf(id))) yield* Effect.ignore(git.keep(pathOf(id), id));
    yield* remove(project, id).pipe(lockOf(id).withPermit);
  }
});

export function hasCheck(cwd: string) {
  try {
    return Boolean(pnpmPath && JSON.parse(read(join(cwd, "package.json")) || "{}").scripts?.check);
  } catch {
    return true; // The AI broke the file, and the check will say so.
  }
}
/** Runs the app's own check. Null when all is well, or when there is nothing to check with. */
export const check = Effect.fnUntraced(function* (cwd: string) {
  if (!pnpmPath || !hasCheck(cwd)) return null;
  const { code, out } = yield* exec(process.execPath, [pnpmPath, "run", "check"], { cwd, env: nodeEnv({ CI: "1" }) });
  return code === 0 ? null : out.trim().slice(-4_000);
});
