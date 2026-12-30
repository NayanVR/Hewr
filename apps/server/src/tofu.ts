import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Semaphore } from "effect";
import { apiUrl } from "./cloudflare.ts";
import { download } from "./download.ts";
import { childEnv, dataDir, serverRoot } from "./env.ts";
import { emit, EVERYONE } from "./hub.ts";
import { explain, Problem } from "./problem.ts";
import { exec } from "./proc.ts";

/** OpenTofu works out and makes the changes. Downloaded on first use, pinned, and shared by every app. */

const TOFU = "1.13.13";
const CLOUDFLARE = "5.30.0";
/** From the releases' own SHA256SUMS: the engine and the plugin. OpenTofu checks the plugin once more, by runtime/cloudflare.lock.hcl. */
const SHA256: Record<string, [string, string]> = {
  darwin_amd64: ["a6af28fad7da89039391e2b5f9b1fc98ea022c974f839f00b12caee41a102530", "873edc434aca74b7ff6e8fa4176f11b0c7524c7aa33b3cc663d62de59c48bf75"],
  darwin_arm64: ["adc367bc4250e6654d937750c45c9d07eab312ada42dabbb9c5d52faaa0e1268", "eb54bc62f198588d0b03c671395e03fdc6500b706b9b9f25b5a535e9c6c65941"],
  linux_amd64: ["a3abfbe70027d0fe860b3c47d8fb4cdc7c306a74cc7ffaf1761cd7a99234088f", "e6396e475cb58c23f1069328251c73435cc61af3d592201024eb66bc54831e88"],
  linux_arm64: ["379df860e3b0961bb78d25762a6ef2b670a461cf40df4da9684221b4d9625a8e", "b746bc5455cff876a5609ddfa79cb55c79fa2532fa7c3b073b7df1146716946e"],
  windows_amd64: ["673b2b4ceb26ed53a72ff12f66deba083d0f67f6acedd37974111a44372173c4", "84755faf99bb35c55081f570d80abd737aa6ebdadc9ee98d509c7bf61b405a78"],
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

const env = (plugins: string, token = "", config = settings) =>
  childEnv({
    TF_DATA_DIR: plugins,
    TF_CLI_CONFIG_FILE: config, // Not the user's own ~/.tofurc, which can swap plugins.
    TF_IN_AUTOMATION: "1",
    TF_INPUT: "0",
    CHECKPOINT_DISABLE: "1",
    ...(token ? { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_BASE_URL: apiUrl } : {}),
  });

const FAILED = "Hewr couldn’t download what it needs for this. Check your internet connection and try again.";

const HOUR = 3_600_000;
const MB = 1e6;

/** Both files at once, telling every window how far they are. */
const fetchBoth = Effect.fnUntraced(function* (target: string, [engineSum, pluginSum]: [string, string]) {
  const at: Record<string, [done: number, total: number]> = {};
  let told = -1;
  const get = (name: string, url: string, sum: string) =>
    Effect.tryPromise({
      try: (signal) =>
        download(url, sum, signal, (done, total) => {
          at[name] = [done, total];
          if (Object.keys(at).length < 2) return; // How much it is in all isn't known yet.
          const sums = Object.values(at).reduce(([a, b], [c, d]) => [a + c, b + d], [0, 0]).map((bytes) => Math.round(bytes / MB)) as [number, number];
          if (sums[0] <= told) return;
          told = sums[0];
          emit(EVERYONE, { t: "download", progress: { done: sums[0], total: sums[1] } });
        }),
      catch: (error) => new Problem(FAILED, `${name}: ${error instanceof Error ? `${error.message} ${error.cause ?? ""}` : error}`),
    });
  return yield* Effect.all(
    [
      get("OpenTofu", `https://github.com/opentofu/opentofu/releases/download/v${TOFU}/tofu_${TOFU}_${target}.tar.gz`, engineSum),
      get("plugin", `https://github.com/cloudflare/terraform-provider-cloudflare/releases/download/v${CLOUDFLARE}/${pluginFile(target)}`, pluginSum),
    ],
    { concurrency: "unbounded" },
  ).pipe(Effect.ensuring(Effect.sync(() => emit(EVERYONE, { t: "download", progress: null }))));
});
const pluginFile = (target: string) => `terraform-provider-cloudflare_${CLOUDFLARE}_${target}.zip`;

const unpackEngine = Effect.fnUntraced(function* (work: string, archive: Buffer) {
  writeFileSync(join(work, "tofu.tar.gz"), archive);
  const out = join(work, "engine");
  mkdirSync(out);
  const { code, out: log } = yield* exec("tar", ["-xzf", join(work, "tofu.tar.gz"), "-C", out], { env: childEnv() });
  if (code !== 0) return yield* new Problem(FAILED, log);
  if (process.platform !== "win32") chmodSync(join(out, "tofu"), 0o755);
  renameSync(out, engineDir);
});

/** OpenTofu installs it from a folder on this computer, so it has nothing left to download without saying so. */
const unpackPlugin = Effect.fnUntraced(function* (work: string, target: string, archive: Buffer) {
  const cwd = join(work, "init");
  const plugins = join(work, "plugins");
  const mirror = join(work, "mirror");
  const config = join(work, "tofurc");
  const place = join(mirror, "registry.opentofu.org/cloudflare/cloudflare");
  mkdirSync(cwd);
  mkdirSync(place, { recursive: true });
  writeFileSync(join(place, pluginFile(target)), archive);
  writeFileSync(config, `provider_installation {\n  filesystem_mirror {\n    path = ${JSON.stringify(mirror)}\n  }\n}\n`);
  writeFileSync(join(cwd, "main.tf.json"), JSON.stringify(CONFIG));
  writeLock(cwd);
  const { code, out } = yield* exec(bin, ["init", "-no-color", "-lockfile=readonly"], { cwd, env: env(plugins, "", config), timeout: 5 * 60_000 });
  if (code !== 0) return yield* new Problem(FAILED, out);
  renameSync(plugins, pluginDir);
});

const oneDownload = Semaphore.makeUnsafe(1);
/** Downloads what is missing. Someone who asks while it is under way waits for it, and then finds nothing left to do. */
export const prepareTools = Effect.gen(function* () {
  if (toolsReady()) return;
  const target = `${process.platform === "win32" ? "windows" : process.platform}_${process.arch === "x64" ? "amd64" : process.arch}`;
  const sums = SHA256[target];
  if (!sums) return yield* new Problem("This isn’t available for this kind of computer yet.", target);
  mkdirSync(tools, { recursive: true });
  writeFileSync(settings, "");
  // Left by a Hewr that was closed halfway. Newer ones may belong to someone else who is busy with them.
  for (const name of readdirSync(tools).filter((name) => name.startsWith("part-")).map((name) => join(tools, name)))
    if (statSync(name).mtimeMs < Date.now() - HOUR) rmSync(name, { recursive: true, force: true });
  // Built aside and renamed into place, so a half-finished download is never mistaken for a whole one.
  const work = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tools, "part-"))),
    (work) => Effect.sync(() => rmSync(work, { recursive: true, force: true })),
  );
  const [engine, plugin] = yield* fetchBoth(target, sums);
  if (!existsSync(bin)) yield* unpackEngine(work, engine);
  if (!existsSync(pluginDir)) yield* unpackPlugin(work, target, plugin);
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
