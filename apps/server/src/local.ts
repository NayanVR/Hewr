import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Semaphore } from "effect";
import { dataDir, nodeEnv, pnpmPath, serverRoot } from "./env.ts";
import { Problem } from "./problem.ts";
import { exec } from "./proc.ts";

/**
 * Cloudflare's own runtime, for previews of apps that have a server. Downloaded when the first such app is opened, pinned
 * by runtime/miniflare/pnpm-lock.yaml, and shared by every app.
 */
const folder = join(dataDir, "tools/miniflare-5.20261217.1");
const done = join(folder, "node_modules/.hewr");
export const localReady = () => existsSync(done);

const one = Semaphore.makeUnsafe(1);
/** Gives back the folder it is installed in. */
export const prepareLocal = Effect.gen(function* () {
  if (localReady()) return folder;
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  cpSync(join(serverRoot, "runtime/miniflare"), folder, { recursive: true, filter: (file) => !file.includes("node_modules") });
  const { code, out } = yield* exec(process.execPath, [pnpmPath ?? "", "install", "--frozen-lockfile", "--prod", "--ignore-workspace"], {
    cwd: folder,
    env: nodeEnv({ CI: "1" }),
    timeout: 15 * 60_000,
  });
  if (code !== 0) return yield* new Problem("Hewr couldn’t download what this app’s preview needs. Check your internet connection and try again.", out.trim().slice(-1_500));
  writeFileSync(done, "");
  return folder;
}).pipe(one.withPermit);
