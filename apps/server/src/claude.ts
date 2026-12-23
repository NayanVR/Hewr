import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { type Model, Refused, type SetupStatus } from "@hewr/contracts";
import { Effect, Queue, Semaphore, Stream } from "effect";
import { childEnv, dataDir, findBin } from "./env.ts";
import { hasGit } from "./git.ts";
import { exec, kill, start, stopped } from "./proc.ts";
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

export const status = Effect.gen(function* () {
  const bin = findBin("claude");
  const git = yield* hasGit;
  const answer = (rest: Omit<SetupStatus, "git">): SetupStatus => ({ ...rest, git });
  if (!bin) return answer({ claude: "missing", via: null, plan: null });
  if (apiKey()) return answer({ claude: "ready", via: "api-key", plan: null });
  const { out } = yield* exec(bin, ["auth", "status"], { env: claudeEnv() });
  let auth: { loggedIn?: boolean; subscriptionType?: string } = {};
  try {
    auth = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
  } catch {
    // An unreadable answer is treated as signed out: signing in again is safe.
  }
  return answer({
    claude: auth.loggedIn ? "ready" : "signed-out",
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
  const bin = findBin("claude");
  if (!bin) return Effect.fail(new Refused({ message: "Claude is not installed yet." }));
  if (signIn) kill(signIn);
  // Not tied to this request: it has to stay up until the user is done in the browser.
  const child = start(bin, ["auth", "login", "--claudeai"], { env: claudeEnv(), stdio: ["ignore", "pipe", "pipe"] });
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
- Information that several people or devices must share needs the app's own server and database, described below. Use them
  when the app is no use without them, and say in one sentence that you did; otherwise keep things on the person's device.
- You cannot put the app online or add what it uses. The person does both on the Online page, where they see what it costs.
  Point them there when it matters. What is typed into the preview is only for trying things out and stays on this computer.
Use the file tools to read, search, write and edit. The shell only runs \`pnpm add\`, \`pnpm remove\` and
\`pnpm run check\`, alone, never chained or piped; everything else is refused.
Read CLAUDE.md in the project for how the app is put together.

# The app's own server
It runs on Cloudflare Workers, in the person's own account, and the preview runs it too. Never mention that by name.
- \`hewr.json\` lists what the app needs: \`{"needs":{"orders":{"type":"database","label":"Orders"}}}\`. Types: \`database\`
  (D1, SQLite), \`files\` (R2, for photos and uploads; Cloudflare asks for a card first, so only if the app needs uploads) and
  \`queue\` (work that may wait; rarely needed). Keys are lowercase letters, digits and dashes. One database is nearly always enough.
- \`server/index.ts\` is \`export default { async fetch(request: Request, env: Env) { … } }\`. Only paths under \`/api/\` reach it;
  the screens call them with \`fetch("/api/…")\`. A key is on \`env\` in capitals: \`order-photos\` is \`env.ORDER_PHOTOS\`. A queue
  also needs \`async queue(batch, env)\`. Import packages normally. No Node servers, no other files at runtime.
- Types: \`pnpm add -D @cloudflare/workers-types\`, then \`import type { D1Database } from "@cloudflare/workers-types"\`. Have
  \`"server"\` in \`include\` in tsconfig.json, so that the check covers it.
- Tables are made in \`server/migrations/<key>/0001_create_orders.sql\`, then 0002 and so on. Hewr runs each file once, in
  order, here and online. Never change or remove one from an earlier message: add the next. No BEGIN or COMMIT. Avoid
  steps that remove or overwrite information; if one is needed, tell the person what would be lost.
- Once online, anyone can call \`/api/\`. Check every input on the server, always use \`.bind()\` for values, and never send
  back what a visitor should not see. If anything is private or only some people may change it, build sign-in first:
  passwords hashed with PBKDF2 through \`crypto.subtle\` with a salt each, random session tokens of which the database only
  keeps a hash, sent in the \`Authorization\` header (cookies do not work in the preview), and checked on the server for every
  request. Never put a password or key in the code. If the person wants something open that looks private, say so plainly.
- Show loading, empty and failed states for everything that comes from the server.`;

// Enough to build, nothing that reaches outside the project. Anything else is refused without a prompt.
const TOOLS = "Bash,Read,Edit,Write,Glob,Grep,WebSearch,WebFetch";
const ALLOWED = ["Bash(pnpm add *)", "Bash(pnpm remove *)", "Bash(pnpm install)", "Bash(pnpm run check)", "WebSearch"];

// ponytail: one process per message, about a second of start-up each; keep one open with
// --input-format stream-json if that second turns out to matter.
/**
 * One message to Claude, as events that always finish with an `end`. Interrupting it stops Claude and everything Claude
 * started. Another provider is another function of this shape: nothing past here knows whose CLI it was.
 */
type Run = { cwd: string; session: string | null; prompt: string; model: Model | null; /** What the person always wants, on top of our own rules. */ wishes: string };
export const runClaude = (options: Run): Stream.Stream<AgentEvent> =>
  Stream.callback<AgentEvent>(
    Effect.fnUntraced(function* (queue) {
      const end = (event: Extract<AgentEvent, { t: "end" }>) => {
        Queue.offerUnsafe(queue, event);
        Queue.endUnsafe(queue);
      };
      const bin = findBin("claude");
      if (!bin) return end({ t: "end", problem: { code: "signed-out", text: "" } });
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
        "--append-system-prompt", [VOICE, options.wishes].filter(Boolean).join("\n\n"),
        ...(options.model ? ["--model", options.model] : []),
        ...(options.session ? ["--resume", options.session] : []),
      ];
      const child = yield* Effect.acquireRelease(
        Effect.sync(() => start(bin, args, { cwd: options.cwd, env: claudeEnv(), stdio: ["pipe", "pipe", "pipe"] })),
        (child) => stopped(child, "SIGINT"),
      );
      let stderr = "";
      child.stdin?.on("error", () => {});
      child.stdin?.end(options.prompt);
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
