import type { Version } from "@hewr/contracts";
import { childEnv, findBin } from "./env.ts";
import { run } from "./proc.ts";

// ponytail: uses the system git; ship a portable one (dugite) if the Apple/Windows git install loses people.
const git = (cwd: string, ...args: string[]) =>
  run(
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

async function must(cwd: string, ...args: string[]) {
  const { code, out } = await git(cwd, ...args);
  if (code !== 0) throw new Error(`git ${args[0]} failed: ${out.trim().slice(-500)}`);
  return out.trim();
}

/** macOS always has /usr/bin/git, but without the developer tools it only opens an install dialog. */
export async function hasGit() {
  const bin = findBin("git");
  if (bin !== "/usr/bin/git" || process.platform !== "darwin") return bin !== null;
  return (await run("xcode-select", ["-p"])).code === 0;
}

export async function init(cwd: string) {
  await must(cwd, "init", "-q", "-b", "main");
  await must(cwd, "add", "-A");
  await must(cwd, "commit", "-q", "-m", "Blank app");
}

function shorten(label: string) {
  const text = label.replace(/\s+/g, " ").trim() || "Changes";
  return text.length <= 72 ? text : `${text.slice(0, 72).replace(/\s+\S*$/, "")}…`;
}

/** Save everything as a version. Returns null when nothing changed. */
export async function save(cwd: string, label: string): Promise<{ sha: string; files: number } | null> {
  await must(cwd, "add", "-A");
  const changed = await must(cwd, "diff", "--cached", "--name-only");
  if (!changed) return null;
  await must(cwd, "commit", "-q", "-m", shorten(label));
  return { sha: await must(cwd, "rev-parse", "HEAD"), files: changed.split("\n").length };
}

export async function versions(cwd: string): Promise<Version[]> {
  const out = await must(cwd, "log", "-n", "100", "--format=%H%x09%ct%x09%s");
  return out.split("\n").map((line) => {
    const [sha = "", at = "0", ...label] = line.split("\t");
    return { sha, at: Number(at) * 1000, label: label.join("\t") };
  });
}

/** Make the files match an older version, as a new version on top. Nothing is ever lost, so undo can be undone. */
export async function restore(cwd: string, sha: string, label: string) {
  await must(cwd, "merge-base", "--is-ancestor", sha, "HEAD");
  await save(cwd, "Unsaved changes");
  await must(cwd, "read-tree", "-u", "--reset", sha);
  return save(cwd, label);
}

export const parentOf = (cwd: string, sha: string) => must(cwd, "rev-parse", `${sha}^`);
