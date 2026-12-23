import { mkdirSync, writeFileSync } from "node:fs";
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
  writeFileSync(join(path, "package.json"), "{}");
  writeFileSync(join(path, ".gitignore"), "node_modules\n");
}

export const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });

// Says hello and writes a file. Asked to be "slow", it stays busy until it is stopped, noting what happens to it.
const CLAUDE = `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
if (process.argv[2] === "auth") { console.log('{"loggedIn":true,"subscriptionType":"max"}'); process.exit(); }
const say = (line) => console.log(JSON.stringify(line));
const stream = (event) => say({ type: "stream_event", event });
const prompt = readFileSync(0, "utf8");
say({ type: "system", subtype: "init", session_id: "s1" });
stream({ type: "message_start", message: { id: "m1" } });
stream({ type: "content_block_start", index: 0, content_block: { type: "text" } });
for (const word of ["Making", " it", " now"]) stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: word } });
writeFileSync("made.txt", prompt);
if (prompt.includes("slow")) {
  process.on("SIGINT", () => { appendFileSync("made.txt", " (stopped)"); setTimeout(() => process.exit(1), 300); });
  setInterval(() => {}, 1000);
} else {
  setTimeout(() => {
    stream({ type: "content_block_stop", index: 0 });
    say({ type: "result", subtype: "success", is_error: false });
  }, prompt.includes("steady") ? 700 : 0);
}
`;
export function fakeClaude(dir: string) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "claude"), CLAUDE, { mode: 0o755 });
}
