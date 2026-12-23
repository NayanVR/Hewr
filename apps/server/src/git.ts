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
    ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "core.autocrlf=false", ...args],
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
  yield* save(cwd, "Unsaved changes");
  yield* must(cwd, "read-tree", "-u", "--reset", sha);
  return yield* save(cwd, label);
});

export const parentOf = (cwd: string, sha: string) => must(cwd, "rev-parse", `${sha}^`);
