import type { Version } from "@hewr/contracts";
import { Data, Effect } from "effect";
import { childEnv, findBin } from "./env.ts";
import { exec } from "./proc.ts";

export class GitFailed extends Data.TaggedError("GitFailed")<{ message: string }> {}

// ponytail: uses the system git; ship a portable one (dugite) if the Apple/Windows git install loses people.
const git = (cwd: string, ...args: string[]) =>
  exec(
    "git",
    // The user's signing keys and hooks must never block or change an automatic save.
    ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", "-c", "core.longpaths=true", ...args],
    {
      cwd,
      env: childEnv({
        GIT_AUTHOR_NAME: "Hewr",
        GIT_AUTHOR_EMAIL: "app@hewr.local",
        GIT_COMMITTER_NAME: "Hewr",
        GIT_COMMITTER_EMAIL: "app@hewr.local",
        GIT_TERMINAL_PROMPT: "0",
      }),
    },
  );

const must = Effect.fnUntraced(function* (cwd: string, ...args: string[]) {
  const { code, out } = yield* git(cwd, ...args);
  if (code !== 0) return yield* new GitFailed({ message: `git ${args[0]} failed: ${out.trim().slice(-500)}` });
  return out.trim();
});

/** macOS always has /usr/bin/git, but without the developer tools it only opens an install dialog. */
export const hasGit = Effect.suspend(() => {
  const bin = findBin("git");
  if (bin !== "/usr/bin/git" || process.platform !== "darwin") return Effect.succeed(bin !== null);
  return Effect.map(exec("xcode-select", ["-p"]), ({ code }) => code === 0);
});

export const init = Effect.fnUntraced(function* (cwd: string) {
  yield* must(cwd, "init", "-q", "-b", "main");
  yield* must(cwd, "add", "-A");
  yield* must(cwd, "commit", "-q", "-m", "Blank app");
});

function shorten(label: string) {
  const text = label.replace(/\s+/g, " ").trim() || "Changes";
  return text.length <= 72 ? text : `${text.slice(0, 72).replace(/\s+\S*$/, "")}…`;
}

/** Save everything as a version. Null when nothing changed. */
export const save = Effect.fnUntraced(function* (cwd: string, label: string) {
  yield* must(cwd, "add", "-A");
  const changed = yield* must(cwd, "diff", "--cached", "--name-only");
  if (!changed) return null;
  yield* must(cwd, "commit", "-q", "-m", shorten(label));
  return { sha: yield* must(cwd, "rev-parse", "HEAD"), files: changed.split("\n").length };
});

export const versions = (cwd: string) =>
  Effect.map(must(cwd, "log", "-n", "100", "--format=%H%x09%ct%x09%s"), (out) =>
    out.split("\n").map((line): Version => {
      const [sha = "", at = "0", ...label] = line.split("\t");
      return { sha, at: Number(at) * 1000, label: label.join("\t") };
    }),
  );

/** Make the files match an older version, as a new version on top. Nothing is ever lost, so undo can be undone. */
export const restore = Effect.fnUntraced(function* (cwd: string, sha: string, label: string) {
  yield* must(cwd, "merge-base", "--is-ancestor", sha, "HEAD");
  yield* save(cwd, OUTSIDE);
  yield* must(cwd, "read-tree", "-u", "--reset", sha);
  return yield* save(cwd, label);
});

export const LOCKFILE = "pnpm-lock.yaml";
const conflictsIn = (cwd: string) =>
  Effect.map(must(cwd, "diff", "--name-only", "-z", "--diff-filter=U"), (out) => out.split("\0").filter(Boolean));

/** Take back one version and keep everything since. Null when later versions touched the same things. */
export const revert = Effect.fnUntraced(function* (cwd: string, sha: string, label: string) {
  yield* must(cwd, "merge-base", "--is-ancestor", sha, "HEAD");
  yield* save(cwd, OUTSIDE);
  const { code } = yield* git(cwd, "revert", "--no-commit", sha);
  // The list of exact packages is worked out again from package.json, so it is no reason to refuse.
  const clashes = yield* conflictsIn(cwd);
  if (clashes.every((file) => file === LOCKFILE) && (code === 0 || clashes.length > 0)) {
    if (clashes.length > 0) yield* takeApps(cwd, LOCKFILE);
    return yield* save(cwd, label);
  }
  yield* must(cwd, "reset", "-q", "--hard", "HEAD");
  return null;
});

/* ---------- the private copy each chat works in: a git worktree, on no branch ---------- */

/** What someone changed in the folder themselves, between Hewr's own versions. */
export const OUTSIDE = "Changed outside Hewr";

export const head = (cwd: string) => must(cwd, "rev-parse", "HEAD");
export const labelOf = (cwd: string, sha: string) => must(cwd, "log", "-1", "--format=%s", sha);
export const labelsSince = (cwd: string, sha: string) => must(cwd, "log", "-n", "20", "--format=- %s", `${sha}..HEAD`);

export const addCopy = Effect.fnUntraced(function* (cwd: string, path: string) {
  yield* must(cwd, "worktree", "prune");
  yield* must(cwd, "worktree", "add", "-q", "--detach", path, "HEAD");
});
export const removeCopy = (cwd: string, path: string) => git(cwd, "worktree", "remove", "--force", path);

/** Make a copy match a version exactly. Whatever else was in it is gone. */
export const follow = Effect.fnUntraced(function* (cwd: string, sha: string) {
  yield* must(cwd, "reset", "-q", "--hard", sha);
  yield* must(cwd, "clean", "-fdq");
});

/** Has this copy changed anything since it last matched the app? Installing can touch up the lockfile; that is not work. */
export const hasWork = Effect.fnUntraced(function* (cwd: string, main: string) {
  yield* must(cwd, "add", "-A");
  return (yield* must(cwd, "diff", "--cached", "--name-only", yield* must(cwd, "merge-base", "HEAD", main), "--", ".", `:(exclude)${LOCKFILE}`)) !== "";
});

/** How many lines of what people see are new in this copy. Those with the colours and the type count four times: few of them change every screen. */
export const newOnScreen = Effect.fnUntraced(function* (cwd: string, main: string) {
  yield* must(cwd, "add", "-A");
  const out = yield* must(cwd, "diff", "--cached", "--numstat", yield* must(cwd, "merge-base", "HEAD", main), "--", "src", "index.html");
  return out.split("\n").reduce((sum, line) => sum + (Number.parseInt(line, 10) || 0) * (line.endsWith("src/index.css") ? 4 : 1), 0);
});
/** A name for everything in this copy as it is now. The same files have the same name. */
export const stateOf = (cwd: string) => Effect.andThen(must(cwd, "add", "-A"), must(cwd, "write-tree"));
export const putBack = (cwd: string, state: string) => Effect.andThen(must(cwd, "add", "-A"), must(cwd, "read-tree", "-u", "--reset", state));

/** Work that is being put on top of the app is kept here meanwhile, so it can be got back whatever happens. */
const keptAs = (chat: string) => `refs/hewr/${chat}`;
export const keep = Effect.fnUntraced(function* (cwd: string, chat: string) {
  yield* save(cwd, "Unfinished work");
  yield* must(cwd, "update-ref", keptAs(chat), "HEAD");
});
export const letGo = (cwd: string, chat: string) => git(cwd, "update-ref", "-d", keptAs(chat));
/** Back to the kept work, if there is any. */
export const recover = Effect.fnUntraced(function* (cwd: string, chat: string) {
  const { code, out } = yield* git(cwd, "rev-parse", "-q", "--verify", keptAs(chat));
  if (code !== 0) return;
  yield* follow(cwd, out.trim());
  yield* letGo(cwd, chat);
});

/**
 * Put everything a copy changed on top of `main`, the app as it is now. Null when it changed nothing. `moved`: the app
 * had changed too, so the two have never been seen together. `conflicts`: files where both changed the same lines; those
 * now hold both, between git's markers. When moved, nothing is saved yet: the caller looks first.
 */
export const onto = Effect.fnUntraced(function* (cwd: string, main: string, chat: string, label: string) {
  const base = yield* must(cwd, "merge-base", "HEAD", main);
  yield* must(cwd, "add", "-A");
  yield* must(cwd, "reset", "-q", "--soft", base); // Everything since then becomes one version.
  const mine = yield* save(cwd, label);
  if (!mine) return null;
  if (base === main) return { ...mine, moved: false, conflicts: [] };
  yield* must(cwd, "update-ref", keptAs(chat), mine.sha);
  yield* must(cwd, "checkout", "-q", "--detach", main);
  const { code, out } = yield* git(cwd, "cherry-pick", "--no-commit", mine.sha);
  const conflicts = yield* conflictsIn(cwd);
  if (code !== 0 && conflicts.length === 0) return yield* new GitFailed({ message: out.trim().slice(-500) });
  return { ...mine, moved: true, conflicts };
});
/** In a conflict, keep the app's side of a file. */
export const takeApps = (cwd: string, file: string) => git(cwd, "checkout", "--ours", "--", file);
/** The app becomes what the copy is. Only possible when the copy has everything the app has. */
export const advance = (cwd: string, sha: string) => must(cwd, "merge", "-q", "--ff-only", sha);
