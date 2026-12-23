import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { SetupStatus } from "@hewr/contracts";
import { childEnv, dataDir, findBin } from "./env.ts";
import { hasGit } from "./git.ts";
import { kill, run, start } from "./proc.ts";
import { type AgentEvent, createTranslator } from "./translate.ts";

/**
 * We only ever run the user's own installed `claude`. It signs itself in and keeps its own credentials;
 * nothing here reads, stores or forwards a subscription token.
 */

// ponytail: a file only this user can read; move to the OS keychain before a public release.
const keyFile = join(dataDir, "anthropic-key");
function apiKey(): string | null {
  try {
    return readFileSync(keyFile, "utf8").trim() || null;
  } catch {
    return null;
  }
}
export function setApiKey(key: string | null) {
  if (key) writeFileSync(keyFile, key, { mode: 0o600 });
  else rmSync(keyFile, { force: true });
}

function claudeEnv() {
  const key = apiKey();
  return childEnv(key ? { ANTHROPIC_API_KEY: key } : {});
}

export async function status(): Promise<SetupStatus> {
  const bin = findBin("claude");
  const git = hasGit();
  if (!bin) return { claude: "missing", via: null, plan: null, git: await git };
  if (apiKey()) return { claude: "ready", via: "api-key", plan: null, git: await git };
  const { out } = await run(bin, ["auth", "status"], { env: claudeEnv() });
  let auth: { loggedIn?: boolean; subscriptionType?: string } = {};
  try {
    auth = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
  } catch {
    // An unreadable answer is treated as signed out: signing in again is safe.
  }
  return {
    claude: auth.loggedIn ? "ready" : "signed-out",
    via: auth.loggedIn ? "subscription" : null,
    plan: auth.subscriptionType ?? null,
    git: await git,
  };
}

let installing: Promise<void> | null = null;
export function install() {
  installing ??= (async () => {
    const { code, out } =
      process.platform === "win32"
        ? await run("powershell", ["-NoProfile", "-Command", "irm https://claude.ai/install.ps1 | iex"], { env: childEnv() })
        : await run("bash", ["-c", "set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash"], { env: childEnv() });
    if (code !== 0 || !findBin("claude")) throw new Error(out.trim().slice(-400) || "The installer did not finish.");
  })().finally(() => {
    installing = null;
  });
  return installing;
}

let signIn: ReturnType<typeof start> | null = null;
/** Starts Claude's own sign-in, which opens the browser. Returns its link in case the browser stays shut. */
export function login(): Promise<{ url: string | null }> {
  const bin = findBin("claude");
  if (!bin) throw new Error("Claude is not installed yet.");
  if (signIn) kill(signIn);
  const child = start(bin, ["auth", "login", "--claudeai"], { env: claudeEnv(), stdio: ["ignore", "pipe", "pipe"] });
  signIn = child;
  return new Promise((resolve) => {
    let out = "";
    const timer = setTimeout(() => resolve({ url: null }), 8_000);
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk;
      const url = /https:\/\/\S+(?=\s)/.exec(out)?.[0];
      if (url) {
        clearTimeout(timer);
        resolve({ url });
      }
    });
    child.once("error", () => resolve({ url: null }));
    child.once("close", () => {
      if (signIn === child) signIn = null;
    });
  });
}

const VOICE = `You are the builder inside Hewr, an app that lets people with no coding experience make real apps.
The person sees only your messages and a live preview of the app next to them, which updates as you save files.
- Talk about what they will see and do. Never mention files, code, commands, components, frameworks or errors by name.
- Before building, say in one sentence what you are about to make. When finished, say in one to three short sentences what
  changed and suggest one useful next step. No headings, no long lists.
- Do not ask questions you can answer with a sensible default. Decide, build, and say what you chose.
- Never tell them to run or install anything. You do everything; the preview is already running.
- Finish the job: before you say it is done, run \`pnpm run check\` and fix whatever it reports.
- They are watching the preview. Get a first, simple version of the main screen showing early, then build it up in
  small saves that each leave the app working. Never leave the big reveal to the end.
- There is no shared database, sign-in or publishing in Hewr yet. Say so if it matters, but do not offer to set them up.
Use the file tools to read, search, write and edit. The shell only runs \`pnpm add\`, \`pnpm remove\` and
\`pnpm run check\`, alone, never chained or piped; everything else is refused.
Read CLAUDE.md in the project for how the app is put together.`;

// Enough to build, nothing that reaches outside the project. Anything else is refused without a prompt.
const TOOLS = "Bash,Read,Edit,Write,Glob,Grep,WebSearch,WebFetch";
const ALLOWED = ["Bash(pnpm add *)", "Bash(pnpm remove *)", "Bash(pnpm install)", "Bash(pnpm run check)", "WebSearch"];

export type Run = { stop: () => void };

// ponytail: one process per message, about a second of start-up each; keep one open with
// --input-format stream-json if that second turns out to matter.
export function runClaude(
  options: { cwd: string; session: string | null; prompt: string },
  onEvent: (event: AgentEvent) => void,
): Run {
  const bin = findBin("claude");
  if (!bin) {
    queueMicrotask(() => onEvent({ t: "end", problem: { code: "signed-out", text: "" } }));
    return { stop() {} };
  }
  const args = [
    "-p",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--permission-mode", "acceptEdits",
    "--permission-prompts", "none",
    "--tools", TOOLS,
    "--allowed-tools", ALLOWED.join(","),
    // Hewr's own folder holds the user's keys. (`//` is how Claude writes an absolute path.)
    "--disallowed-tools", `Read(/${dataDir}/**),Edit(/${dataDir}/**)`,
    // The user's personal hooks, plugins and servers are for their terminal, not for this.
    "--setting-sources", "project",
    "--strict-mcp-config",
    "--disable-slash-commands",
    "--append-system-prompt", VOICE,
    ...(options.session ? ["--resume", options.session] : []),
  ];
  const child = start(bin, args, { cwd: options.cwd, env: claudeEnv(), stdio: ["pipe", "pipe", "pipe"] });
  let ended = false;
  let stopped = false;
  let stderr = "";
  const end = (event: Extract<AgentEvent, { t: "end" }>) => {
    if (ended) return;
    ended = true;
    onEvent(event);
  };

  child.stdin?.on("error", () => {});
  child.stdin?.end(options.prompt);
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk).slice(-2_000);
  });

  const translate = createTranslator(options.cwd);
  let final: Extract<AgentEvent, { t: "end" }> | null = null;
  const lines = createInterface({ input: child.stdout! });
  lines.on("line", (line) => {
    if (stopped) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    for (const event of translate(parsed)) {
      if (event.t === "end") final = event;
      else onEvent(event);
    }
  });
  // Wait for the process to close, not just the result line, so its last file writes are included in the version.
  child.once("close", () => {
    if (stopped) end({ t: "end", problem: { code: "stopped", text: "" } });
    else end(final ?? { t: "end", problem: { code: "failed", text: stderr.trim() } });
  });
  child.once("error", (error) => end({ t: "end", problem: { code: "failed", text: error.message } }));

  return {
    stop() {
      stopped = true;
      kill(child, "SIGINT");
      setTimeout(() => !ended && kill(child, "SIGKILL"), 3_000).unref();
    },
  };
}
