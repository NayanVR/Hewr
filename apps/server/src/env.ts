import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const win = process.platform === "win32";

// A test that loads this before it has set its own folders would work on the person's real apps, and with their real AI. It has happened.
if (process.env.NODE_TEST_CONTEXT && !(process.env.HEWR_DATA_DIR && process.env.HEWR_PROJECTS_DIR)) throw new Error("A test must set HEWR_DATA_DIR and HEWR_PROJECTS_DIR first.");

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
    if (win) writeFileSync(join(dir, `${name}.cmd`), `@echo off\r\nset ELECTRON_RUN_AS_NODE=1\r\n${quoted} %*\r\n`);
    // On Windows too: Claude works in Git's own shell there, which does not know .cmd files.
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${quoted.replaceAll("\\", "/")} "$@"\n`);
    chmodSync(file, 0o755);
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
  // Where their installers put things. Added here because a program that is already running does not see a new PATH.
  ...(win
    ? [
        join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Programs", "OpenAI", "Codex", "bin"),
        join(process.env.ProgramFiles ?? "C:\\Program Files", "Git", "cmd"),
        join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "npm"),
      ]
    : ["/opt/homebrew/bin", "/usr/local/bin"]),
  fallbackDir,
].join(delimiter);

/**
 * Environment for everything we spawn. Inherited Anthropic and OpenAI variables are dropped on purpose: a stray
 * ANTHROPIC_API_KEY in someone's shell would silently bill their API account instead of using their plan. Cloud keys
 * go too.
 */
export function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(ANTHROPIC_|CLAUDE|OPENAI_|CODEX_|CLOUDFLARE_|TF_|HEWR_|ELECTRON_|NODE_OPTIONS$|NODE_CHANNEL_|PATH$)/i.test(key)) continue;
    env[key] = value;
  }
  // Where they keep their own sign-in, if the user moved it.
  for (const home of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"]) if (process.env[home]) env[home] = process.env[home];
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

/**
 * How to start a program: the file, and what goes before its arguments. On Windows, npm installs a `.cmd` that only starts
 * a script. Node will not run those, and going through cmd.exe would mangle long arguments, so the script is run directly.
 */
export function findCommand(name: string): [string, ...string[]] | null {
  const bin = findBin(name);
  if (!bin?.toLowerCase().endsWith(".cmd")) return bin ? [bin] : null;
  const script = /%(?:~dp0|dp0%)\\?([^"%]+\.[cm]?js)"/i.exec(readFileSync(bin, "utf8"))?.[1];
  const file = script && join(dirname(bin), script);
  return file && existsSync(file) ? [process.execPath, file] : null;
}

/** Run a script on our own runtime (Electron-as-Node when packaged, plain Node in tests). */
export const nodeEnv = (extra: Record<string, string> = {}) => childEnv({ ELECTRON_RUN_AS_NODE: "1", ...extra });
export const pnpmPath = pnpmEntry;
