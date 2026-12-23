import { type ChildProcess, spawn, type SpawnOptions } from "node:child_process";
import { Effect } from "effect";

const live = new Set<ChildProcess>();

/** Every child goes through here so none outlives the app. */
export function start(cmd: string, args: string[], options: SpawnOptions): ChildProcess {
  // Own process group on POSIX, so stopping an agent also stops the commands it started.
  const child = spawn(cmd, args, { ...options, detached: process.platform !== "win32", windowsHide: true });
  live.add(child);
  child.once("close", () => live.delete(child));
  child.once("error", () => live.delete(child));
  return child;
}

export function kill(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
    else process.kill(-child.pid, signal);
  } catch {
    // Already gone.
  }
}

export function killAll(signal?: NodeJS.Signals) {
  for (const child of live) kill(child, signal);
}

export type Result = { code: number; out: string };

/** Stop a process and wait until it is gone. One that ignores the request for 3 seconds is forced. */
export const stopped = (child: ChildProcess) =>
  Effect.callback<void>((resume) => {
    if (!live.has(child)) return resume(Effect.void);
    kill(child);
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return resume(Effect.void);
    const force = setTimeout(() => kill(child, "SIGKILL"), 3_000);
    child.once("exit", () => {
      clearTimeout(force);
      resume(Effect.void);
    });
  });

/** Run to completion. Never fails: a command that cannot start is just a failed command. Interrupting it stops the process. */
export const exec = (cmd: string, args: string[], options: SpawnOptions = {}) =>
  Effect.callback<Result>((resume) => {
    let out = "";
    const child = start(cmd, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    const collect = (chunk: Buffer) => {
      out = (out + chunk.toString()).slice(-200_000);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.once("error", (error) => resume(Effect.succeed({ code: -1, out: error.message })));
    child.once("close", (code) => resume(Effect.succeed({ code: code ?? -1, out })));
    return stopped(child); // Only used when interrupted.
  });

/** `exec` for code that is not Effect yet. */
export const run = (cmd: string, args: string[], options?: SpawnOptions): Promise<Result> =>
  Effect.runPromise(exec(cmd, args, options));
