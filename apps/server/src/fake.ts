import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

/** Stand-ins for the programs Hewr runs, so tests need no network, no account and no real Vite. */

// Slow to start, and slow to let go of its port when asked to stop.
const VITE = `import { existsSync } from "node:fs";
import { createServer as http } from "node:http";
process.on("SIGTERM", () => setTimeout(() => process.exit(0), 300));
export const createServer = async ({ server }) => ({
  listen: async () => {
    await new Promise((r) => setTimeout(r, 300));
    await new Promise((r) => http().listen(server.port, server.host, r));
    if (existsSync("crash")) setTimeout(() => process.exit(1), 100);
  },
});`;

/** An app folder whose packages look installed. */
export function fakeApp(path: string) {
  mkdirSync(join(path, "node_modules/vite"), { recursive: true });
  writeFileSync(join(path, "node_modules/.modules.yaml"), "");
  writeFileSync(join(path, "node_modules/vite/package.json"), '{"name":"vite","type":"module","exports":"./index.js"}');
  writeFileSync(join(path, "node_modules/vite/index.js"), VITE);
  // Found again by the real pnpm, when a chat gets its own copy of the app.
  mkdirSync(join(path, "fake-vite"));
  writeFileSync(join(path, "fake-vite/package.json"), '{"name":"vite","version":"1.0.0","type":"module","exports":"./index.js"}');
  writeFileSync(join(path, "fake-vite/index.js"), VITE);
  writeFileSync(join(path, "package.json"), '{"dependencies":{"vite":"link:./fake-vite"}}');
  writeFileSync(join(path, ".gitignore"), "node_modules\n");
}

export const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

// Says hello and writes its message to made.txt, or to x with "file:x". Asked by Hewr to combine two versions it keeps both,
// unless the app has a file called "stubborn"; asked to repair an app that fails its check it writes fixed.txt.
// It has never heard of the session "lost". Asked to be "slow", it stays busy until it is stopped, noting what happens to it.
const CLAUDE = `const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { dirname } = require("node:path");
if (process.argv[2] === "auth") { console.log('{"loggedIn":true,"subscriptionType":"max"}'); process.exit(); }
if (process.argv[2] === "--help") { console.log("--system-prompt-snapshot <on|off>"); process.exit(); }
const say = (line) => console.log(JSON.stringify(line));
const stream = (event) => say({ type: "stream_event", event });
const prompt = readFileSync(0, "utf8");
const slow = prompt.includes("slow") && !prompt.includes("Hewr looked at it before"); // Hewr has a word for it too.
if (process.argv.includes("lost")) {
  say({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["No conversation found with session ID: lost"] });
  process.exit(1);
}
const file = /file:(\\S+)/.exec(prompt.split("\\n").at(-1))?.[1] ?? "made.txt"; // The last line: news about the app comes first.
say({ type: "system", subtype: "init", session_id: "s1" });
stream({ type: "message_start", message: { id: "m1" } });
stream({ type: "content_block_start", index: 0, content_block: { type: "text" } });
for (const word of ["Making", " it", " now"]) stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: word } });
// Before anything is written: tests stop it as soon as they see the file.
if (slow) process.on("SIGINT", () => { appendFileSync(file, " (stopped)"); setTimeout(() => process.exit(1), 300); });
if (prompt.includes("conflict markers")) {
  for (const [, clash] of prompt.matchAll(/^- (.+)$/gm))
    if (!existsSync("stubborn")) writeFileSync(clash, readFileSync(clash, "utf8").replace(/^(<{7}|={7}|>{7}).*\\n/gm, ""));
} else if (/do not work together|does not pass its check/.test(prompt)) writeFileSync("fixed.txt", "");
else if (prompt.includes("With this come pictures")) {
  const [picture] = /node_modules\\/\\.hewr-look\\/[^\\s,]+/.exec(prompt);
  if (!existsSync("content")) writeFileSync("seen.txt", readFileSync(picture, "utf8") + prompt);
} else if (prompt.includes("Hewr looked at it before")) writeFileSync("server/told.txt", prompt);
else {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, prompt);
  if (prompt.includes("with a tour")) writeFileSync("hewr-look.json", '{"screens":[{"name":"Orders","at":"#owner"},{"name":"Menu"}]}');
}
writeFileSync("node_modules/claude-args.json", JSON.stringify(process.argv)); // Where git does not look.
writeFileSync("node_modules/claude-rules.md", readFileSync(process.argv[process.argv.indexOf("--append-system-prompt-file") + 1]));
if (slow) {
  setInterval(() => {}, 1000);
} else {
  setTimeout(() => {
    stream({ type: "content_block_stop", index: 0 });
    say({ type: "result", subtype: "success", is_error: false });
  }, prompt.includes("steady") ? 700 : 0);
}
`;
// Speaks just enough of the app-server protocol. Repeats the message it got, so a test can see what it was told.
const CODEX = `const { createInterface } = require("node:readline");
const { writeFileSync } = require("node:fs");
let cwd;
if (process.argv[2] === "login") process.exit();
const say = (line) => console.log(JSON.stringify(line));
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  const answer = (result) => say({ id, result });
  if (method === "initialize" || method === "config/read") answer({});
  if (method === "windowsSandbox/readiness") answer({ status: "ready" });
  if (method === "model/list") answer({ data: [{ id: "gpt-test", displayName: "GPT Test", description: "For tests." }, { id: "old", hidden: true }] });
  if (params?.cwd) cwd = params.cwd;
  if (method === "thread/start" || method === "thread/resume") answer({ thread: { id: "t1" }, activePermissionProfile: { id: "hewr" } });
  if (method === "turn/start") {
    answer({});
    const text = params.input[0].text;
    writeFileSync(cwd + "/made.txt", text);
    say({ method: "item/started", params: { threadId: "t1", item: { type: "agentMessage", id: "m" } } });
    say({ method: "item/agentMessage/delta", params: { threadId: "t1", itemId: "m", delta: "Codex got: " + text } });
    say({ method: "item/completed", params: { threadId: "t1", item: { type: "agentMessage", id: "m" } } });
    say({ method: "turn/completed", params: { threadId: "t1", turn: { status: "completed" } } });
  }
});
`;

/** On Windows the way npm does it: a .cmd that starts a script. */
function program(dir: string, name: string, script: string) {
  mkdirSync(dir, { recursive: true });
  if (process.platform !== "win32") return writeFileSync(join(dir, name), `#!${process.execPath}\n${script}`, { mode: 0o755 });
  writeFileSync(join(dir, `${name}.cjs`), script);
  writeFileSync(join(dir, `${name}.cmd`), `@ECHO off\r\n"%_prog%"  "%dp0%\\${name}.cjs" %*\r\n`);
}
export const fakeClaude = (dir: string) => program(dir, "claude", CLAUDE);
export const fakeCodex = (dir: string) => program(dir, "codex", CODEX);

/** Removes a test's folder. On Windows our own open database holds it, and the machine is thrown away anyway. */
export function cleanUp(home: string) {
  try {
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  } catch (error) {
    if (process.platform !== "win32") throw error;
  }
}
