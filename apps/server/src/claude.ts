import { randomUUID } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type ProviderStatus, Refused } from "@hewr/contracts";
import { Effect, Queue, Semaphore, Stream } from "effect";
import { childEnv, dataDir, findBin, findCommand } from "./env.ts";
import { exec, kill, start, stopped } from "./proc.ts";
import type { Run } from "./providers.ts";
import { type AgentEvent, createTranslator } from "./translate.ts";
import { VOICE } from "./voice.ts";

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
  // The second is for a Claude that npm installed, on Windows: it runs on our own runtime.
  return childEnv({ ...(key ? { ANTHROPIC_API_KEY: key } : {}), ...(process.platform === "win32" ? { ELECTRON_RUN_AS_NODE: "1" } : {}) });
}

const MODELS = [
  { id: "claude:opus", label: "Opus", about: "The most capable. Uses up your plan fastest." },
  { id: "claude:sonnet", label: "Sonnet", about: "Capable, and lighter on your plan." },
  { id: "claude:haiku", label: "Haiku", about: "The quickest and lightest, for small changes." },
];

export const status = Effect.gen(function* () {
  const bin = findCommand("claude");
  const answer = (rest: Pick<ProviderStatus, "state" | "via" | "plan">): ProviderStatus => ({ id: "claude", models: MODELS, ...rest });
  if (!bin) return answer({ state: "missing", via: null, plan: null });
  if (apiKey()) return answer({ state: "ready", via: "api-key", plan: null });
  const { out } = yield* exec(bin[0], [...bin.slice(1), "auth", "status"], { env: claudeEnv() });
  let auth: { loggedIn?: boolean; subscriptionType?: string } = {};
  try {
    auth = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
  } catch {
    // An unreadable answer is treated as signed out: signing in again is safe.
  }
  return answer({
    state: auth.loggedIn ? "ready" : "signed-out",
    via: auth.loggedIn ? "subscription" : null,
    plan: auth.subscriptionType ?? null,
  });
});

const oneInstall = Semaphore.makeUnsafe(1);
export const install = Effect.gen(function* () {
  if (findBin("claude")) return; // Someone else's install finished while this one waited.
  const { code } =
    process.platform === "win32"
      ? yield* exec("powershell", ["-NoProfile", "-Command", "irm https://claude.ai/install.ps1 | iex"], { env: childEnv() })
      : yield* exec("bash", ["-c", "set -o pipefail; curl -fsSL https://claude.ai/install.sh | bash"], { env: childEnv() });
  if (code !== 0 || !findBin("claude")) {
    return yield* new Refused({ message: "Claude couldn’t be installed. Check your internet connection and try again." });
  }
}).pipe(oneInstall.withPermit);

let signIn: ReturnType<typeof start> | null = null;
/** Starts Claude's own sign-in, which opens the browser. Returns its link in case the browser stays shut. */
export const login = Effect.suspend(() => {
  const bin = findCommand("claude");
  if (!bin) return Effect.fail(new Refused({ message: "Claude is not installed yet." }));
  if (signIn) kill(signIn);
  // Not tied to this request: it has to stay up until the user is done in the browser.
  const child = start(bin[0], [...bin.slice(1), "auth", "login", "--claudeai"], { env: claudeEnv(), stdio: ["ignore", "pipe", "pipe"] });
  signIn = child;
  child.once("close", () => {
    if (signIn === child) signIn = null;
  });
  return Effect.callback<{ url: string | null }>((resume) => {
    let out = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      out += chunk;
      const url = /https:\/\/\S+(?=\s)/.exec(out)?.[0];
      if (url) resume(Effect.succeed({ url }));
    });
    child.once("error", () => resume(Effect.succeed({ url: null })));
  }).pipe(Effect.timeoutOrElse({ duration: "8 seconds", orElse: () => Effect.succeed({ url: null }) }));
});

const HANDS = `Use the file tools to read, search, write and edit. The shell only runs \`pnpm add\`, \`pnpm remove\` and
\`pnpm run check\`, alone, never chained or piped; everything else is refused.`;

// Enough to build, nothing that reaches outside the project. Anything else is refused without a prompt.
const TOOLS = "Bash,Read,Edit,Write,Glob,Grep,WebSearch,WebFetch";
const ALLOWED = ["Bash(pnpm add *)", "Bash(pnpm remove *)", "Bash(pnpm install)", "Bash(pnpm run check)", "WebSearch", "WebFetch"];
// Pages on the internet, for how other companies' services work. Not what else runs on this computer.
// ponytail: names can't have wildcards here, so other devices on the network can be asked for a page. Close those too once Claude can.
const CLOSED = ["localhost", "127.0.0.1", "[::1]", "0.0.0.0"].map((name) => `WebFetch(domain:${name})`);

/** Hewr's own folder holds the user's keys. `//` is how Claude writes an absolute path, with `c/` for the C: drive. */
export const keysOf = (dir: string) => `//${dir.replace(/^([a-z]):/i, (_, drive: string) => drive.toLowerCase()).replaceAll("\\", "/").replace(/^\//, "")}/**`;

/**
 * Claude keeps the instructions a chat began with, so an older chat would never hear about what Hewr learned since, or what the
 * person changed in Settings. This has it read them again. A Claude that is too old to know the switch doesn't need it.
 */
const FRESH = "--system-prompt-snapshot";
let knowsFresh: boolean | null = null;
const freshRules = Effect.fnUntraced(function* (bin: string[]) {
  if (knowsFresh === null) {
    const { code, out } = yield* exec(bin[0]!, [...bin.slice(1), "--help"], { env: claudeEnv() });
    if (code === 0) knowsFresh = out.includes(FRESH);
  }
  return knowsFresh ? [FRESH, "off"] : [];
});

// ponytail: one process per message, about a second of start-up each; keep one open with
// --input-format stream-json if that second turns out to matter.
/** One message to Claude, as events that always finish with an `end`. Interrupting it stops Claude and everything Claude started. */
export const run = (options: Run): Stream.Stream<AgentEvent> =>
  Stream.callback<AgentEvent>(
    Effect.fnUntraced(function* (queue) {
      const end = (event: Extract<AgentEvent, { t: "end" }>) => {
        Queue.offerUnsafe(queue, event);
        Queue.endUnsafe(queue);
      };
      const bin = findCommand("claude");
      if (!bin) return end({ t: "end", problem: { code: "signed-out", text: "" } });
      // In a file: Windows refuses a long command, and other programs can see what a command says.
      const rules = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const file = join(dataDir, `rules-${randomUUID()}.md`);
          writeFileSync(file, [VOICE, HANDS, options.wishes].filter(Boolean).join("\n\n"), { mode: 0o600 });
          return file;
        }),
        (file) => Effect.sync(() => rmSync(file, { force: true })),
      );
      const args = [
        "-p",
        "--output-format", "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-mode", "acceptEdits",
        "--permission-prompts", "none",
        "--tools", TOOLS,
        "--allowed-tools", ALLOWED.join(","),
        "--disallowed-tools", [`Read(${keysOf(dataDir)})`, `Edit(${keysOf(dataDir)})`, ...CLOSED].join(","),
        // The user's personal hooks, plugins and servers are for their terminal, not for this.
        "--setting-sources", "project",
        "--strict-mcp-config",
        "--disable-slash-commands",
        "--append-system-prompt-file", rules,
        ...(options.model ? ["--model", options.model] : []),
        ...(options.session ? ["--resume", options.session, ...(yield* freshRules(bin))] : []),
      ];
      const child = yield* Effect.acquireRelease(
        Effect.sync(() => start(bin[0], [...bin.slice(1), ...args], { cwd: options.cwd, env: claudeEnv(), stdio: ["pipe", "pipe", "pipe"] })),
        (child) => stopped(child, "SIGINT"),
      );
      let stderr = "";
      child.stdin?.on("error", () => {});
      const { pictures = [] } = options;
      child.stdin?.end(pictures.length ? `${options.prompt}\n\nLook at these pictures first, with Read:\n${pictures.map((file) => `- ${file}`).join("\n")}` : options.prompt);
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk).slice(-2_000);
      });

      const translate = createTranslator(options.cwd);
      let final: Extract<AgentEvent, { t: "end" }> | null = null;
      createInterface({ input: child.stdout! }).on("line", (line) => {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        for (const event of translate(parsed)) {
          if (event.t === "end") final = event;
          else Queue.offerUnsafe(queue, event);
        }
      });
      // Wait for the process to close, not just the result line, so its last file writes are included in the version.
      child.once("close", () => end(final ?? { t: "end", problem: { code: "failed", text: stderr.trim() } }));
      child.once("error", (error) => end({ t: "end", problem: { code: "failed", text: error.message } }));
    }),
  );
