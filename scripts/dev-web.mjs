// The UI in a normal browser, against a real server. Proof that it needs nothing from Electron.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

const token = randomBytes(32).toString("base64url");
const port = process.env.HEWR_PORT ?? "4790";
const options = { stdio: "inherit" };
const server = spawn(process.execPath, ["--watch", "apps/server/src/main.ts"], {
  ...options,
  env: { ...process.env, HEWR_TOKEN: token, HEWR_PORT: port },
});
const web = spawn("pnpm", ["--filter", "@hewr/web", "exec", "vite", "--port", "4791", "--strictPort"], options);
console.log(`\n  Open http://127.0.0.1:4791/#server=ws://127.0.0.1:${port}&token=${token}\n`);

const stop = () => {
  server.kill();
  web.kill();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
server.on("exit", stop);
web.on("exit", stop);
