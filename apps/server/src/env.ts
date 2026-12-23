import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const win = process.platform === "win32";

/** Hewr's own state. */
export const dataDir = process.env.HEWR_DATA_DIR ?? join(homedir(), ".hewr");
/** The user's apps. Not in Documents: that is often synced by iCloud or OneDrive, which chokes on node_modules. */
export const projectsDir = process.env.HEWR_PROJECTS_DIR ?? join(homedir(), "Hewr");
/** Holds templates/, runtime/ and pnpm. The desktop app sets it, because it bundles this code elsewhere. */
export const serverRoot = process.env.HEWR_SERVER_ROOT ?? fileURLToPath(new URL("..", import.meta.url));

const pnpmEntry = [join(serverRoot, "node_modules/pnpm/bin/pnpm.cjs"), join(serverRoot, "pnpm/bin/pnpm.cjs")].find(
  existsSync,
);

const binDir = join(dataDir, "bin");
const fallbackDir = join(dataDir, "fallback-bin");

/**
 * Users have no Node or pnpm. These shims run both on the runtime we already ship.
 * Our pnpm goes first so lockfiles never flip between versions; our node goes last, only if there is no other.
 */
function writeShims() {
  const shim = (dir: string, name: string, args: string[]) => {
    const quoted = [process.execPath, ...args].map((a) => `"${a}"`).join(" ");
    const file = join(dir, win ? `${name}.cmd` : name);
    writeFileSync(
      file,
      win
        ? `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n${quoted} %*\r\n`
        : `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${quoted} "$@"\n`,
    );
    if (!win) chmodSync(file, 0o755);
  };
  if (pnpmEntry) shim(binDir, "pnpm", [pnpmEntry]);
  shim(fallbackDir, "node", []);
}

export function prepareDirs() {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  for (const dir of [projectsDir, binDir, fallbackDir]) mkdirSync(dir, { recursive: true });
  writeShims();
}

/** Apps opened from the Dock get a bare PATH, so add the places CLIs are normally installed. */
const searchPath = [
  binDir,
  process.env.PATH ?? "",
  join(homedir(), ".local", "bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  fallbackDir,
].join(delimiter);

/**
 * Environment for everything we spawn. Inherited Anthropic/Claude variables are dropped on purpose: a stray
 * ANTHROPIC_API_KEY in someone's shell would silently bill their API account instead of using their plan. Cloud keys
 * and OpenTofu settings go too: only tofu.ts hands those out.
 */
export function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(ANTHROPIC_|CLAUDE|CLOUDFLARE_|TF_|HEWR_|ELECTRON_|NODE_OPTIONS$|NODE_CHANNEL_|PATH$)/i.test(key)) continue;
    env[key] = value;
  }
  if (process.env.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;
  return { ...env, PATH: searchPath, ...extra };
}

export function findBin(name: string): string | null {
  for (const dir of searchPath.split(delimiter)) {
    for (const ext of win ? [".exe", ".cmd"] : [""]) {
      const file = join(dir, name + ext);
      if (dir && existsSync(file)) return file;
    }
  }
  return null;
}

/** Run a script on our own runtime (Electron-as-Node when packaged, plain Node in tests). */
export const nodeEnv = (extra: Record<string, string> = {}) => childEnv({ ELECTRON_RUN_AS_NODE: "1", ...extra });
export const pnpmPath = pnpmEntry;
