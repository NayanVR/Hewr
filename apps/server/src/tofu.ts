import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Semaphore } from "effect";
import { apiUrl } from "./cloudflare.ts";
import { childEnv, dataDir, serverRoot } from "./env.ts";
import { explain, Problem } from "./problem.ts";
import { exec } from "./proc.ts";

/** OpenTofu works out and makes the changes. Downloaded on first use, pinned, and shared by every app. */

const TOFU = "1.13.13";
const CLOUDFLARE = "5.30.0";
/** From the release's own SHA256SUMS. The plugin is pinned the same way by runtime/cloudflare.lock.hcl. */
const SHA256: Record<string, string> = {
  darwin_amd64: "a6af28fad7da89039391e2b5f9b1fc98ea022c974f839f00b12caee41a102530",
  darwin_arm64: "adc367bc4250e6654d937750c45c9d07eab312ada42dabbb9c5d52faaa0e1268",
  linux_amd64: "a3abfbe70027d0fe860b3c47d8fb4cdc7c306a74cc7ffaf1761cd7a99234088f",
  linux_arm64: "379df860e3b0961bb78d25762a6ef2b670a461cf40df4da9684221b4d9625a8e",
  windows_amd64: "673b2b4ceb26ed53a72ff12f66deba083d0f67f6acedd37974111a44372173c4",
};

const tools = join(dataDir, "tools");
const engineDir = join(tools, `opentofu-${TOFU}`);
const pluginDir = join(tools, `cloudflare-${CLOUDFLARE}`);
const bin = join(engineDir, process.platform === "win32" ? "tofu.exe" : "tofu");
const settings = join(tools, "tofurc");

export const toolsReady = () => existsSync(bin) && existsSync(pluginDir);

/** The parts of every configuration that never change. The key is not here: it would end up in saved plans. */
export const CONFIG = {
  terraform: { required_providers: { cloudflare: { source: "cloudflare/cloudflare", version: CLOUDFLARE } } },
  provider: { cloudflare: {} },
};
export const writeLock = (cwd: string) => copyFileSync(join(serverRoot, "runtime/cloudflare.lock.hcl"), join(cwd, ".terraform.lock.hcl"));

const env = (plugins: string, token = "") =>
  childEnv({
    TF_DATA_DIR: plugins,
    TF_CLI_CONFIG_FILE: settings, // Not the user's own ~/.tofurc, which can swap plugins.
    TF_IN_AUTOMATION: "1",
    TF_INPUT: "0",
    CHECKPOINT_DISABLE: "1",
    ...(token ? { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_BASE_URL: apiUrl } : {}),
  });

const FAILED = "Hewr couldn’t download what it needs for this. Check your internet connection and try again.";

const fetchEngine = Effect.fnUntraced(function* (work: string) {
  const os = process.platform === "win32" ? "windows" : process.platform;
  const target = `${os}_${process.arch === "x64" ? "amd64" : process.arch}`;
  const expected = SHA256[target];
  if (!expected) return yield* new Problem("This isn’t available for this kind of computer yet.", target);
  const archive = yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(`https://github.com/opentofu/opentofu/releases/download/v${TOFU}/tofu_${TOFU}_${target}.tar.gz`, { signal });
      if (!response.ok) throw new Error(`OpenTofu: HTTP ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    },
    catch: (error) => new Problem(FAILED, String(error)),
  }).pipe(Effect.timeoutOrElse({ duration: "15 minutes", orElse: () => Effect.fail(new Problem(FAILED, "OpenTofu: timed out")) }));
  const actual = createHash("sha256").update(archive).digest("hex");
  if (actual !== expected) return yield* new Problem("The download was damaged, so Hewr threw it away. Try again.", `sha256 ${actual}`);
  writeFileSync(join(work, "tofu.tar.gz"), archive);
  const out = join(work, "engine");
  mkdirSync(out);
  const { code, out: log } = yield* exec("tar", ["-xzf", join(work, "tofu.tar.gz"), "-C", out], { env: childEnv() });
  if (code !== 0) return yield* new Problem(FAILED, log);
  if (process.platform !== "win32") chmodSync(join(out, "tofu"), 0o755);
  renameSync(out, engineDir);
});

const fetchPlugin = Effect.fnUntraced(function* (work: string) {
  const cwd = join(work, "init");
  const plugins = join(work, "plugins");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "main.tf.json"), JSON.stringify(CONFIG));
  writeLock(cwd);
  const { code, out } = yield* exec(bin, ["init", "-no-color", "-lockfile=readonly"], { cwd, env: env(plugins), timeout: 15 * 60_000 });
  if (code !== 0) return yield* new Problem(FAILED, out);
  renameSync(plugins, pluginDir);
});

const oneDownload = Semaphore.makeUnsafe(1);
/** Downloads what is missing. Someone who asks while it is under way waits for it, and then finds nothing left to do. */
export const prepareTools = Effect.gen(function* () {
  if (toolsReady()) return;
  mkdirSync(tools, { recursive: true });
  writeFileSync(settings, "");
  // Built aside and renamed into place, so a half-finished download is never mistaken for a whole one.
  const work = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tools, "part-"))),
    (work) => Effect.sync(() => rmSync(work, { recursive: true, force: true })),
  );
  if (!existsSync(bin)) yield* fetchEngine(work);
  if (!existsSync(pluginDir)) yield* fetchPlugin(work);
}).pipe(Effect.scoped, oneDownload.withPermit);

/**
 * Runs one command in an app's folder. Fails with a Problem holding the raw output. Never interrupted: cut short, it
 * could make something in the user's account without noting it down.
 */
export const tofu = Effect.fnUntraced(function* (cwd: string, token: string, args: string[], fallback: string) {
  const { code, out } = yield* exec(bin, args, {
    cwd,
    env: env(pluginDir, token),
    timeout: 10 * 60_000,
    killSignal: "SIGINT", // Lets it write down what it has done so far.
  });
  if (code === 0) return out;
  return yield* explain((out || "It stopped without saying why.").replaceAll(token, "•••"), fallback);
}, Effect.uninterruptible);
