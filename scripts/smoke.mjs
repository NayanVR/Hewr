// Opens the finished app the way a person would, and has the real Codex build something in it, with a pretend OpenAI.
//   node scripts/smoke.mjs <path to the Hewr program> [picture.png]
// Needs `codex` on the PATH. Everything goes in a temporary folder; no account, no cost.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fakeOpenAI } from "../apps/server/src/codex.fake.ts";

const [program, picture = "smoke.png"] = process.argv.slice(2);
const win = process.platform === "win32";
const home = realpathSync.native(mkdtempSync(join(win ? homedir() : tmpdir(), "hewr-smoke-")));
const env = { ...process.env, HEWR_DATA_DIR: join(home, "data"), HEWR_PROJECTS_DIR: join(home, "apps"), CODEX_HOME: join(home, "codex"), CLAUDE_CONFIG_DIR: join(home, "claude") };
for (const dir of [env.CODEX_HOME, env.CLAUDE_CONFIG_DIR]) mkdirSync(dir);
// Long enough for Hewr to have the AI look at a picture of it.
const lines = "\n+// A line.".repeat(30);
const openai = await fakeOpenAI([
  [{ text: "Making it now." }, { patch: "*** Begin Patch\n*** Add File: src/words.ts\n+export const words = 'SMOKE-WORDS';" + lines + "\n*** End Patch" }],
  [{ cmd: "pnpm add clsx", escalate: true }],
  [{ cmd: "pnpm run check" }],
  [{ text: "Your app is ready." }],
]);
const login = spawnSync("codex", ["login", "--with-api-key"], { env, input: "sk-pretend", shell: win, encoding: "utf8" });
if (login.status !== 0) throw new Error(`The pretend sign-in failed: ${login.stderr}`);
writeFileSync(join(env.CODEX_HOME, "config.toml"), `model_provider = "fake"\n[model_providers.fake]\nname = "fake"\nbase_url = "${openai.url}"\nwire_api = "responses"\nrequires_openai_auth = false\n`);

const started = Date.now();
const app = spawn(program, ["--remote-debugging-port=9333", `--user-data-dir=${join(home, "window")}`], { env, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
for (const out of [app.stdout, app.stderr]) out.on("data", (chunk) => (log += chunk));

async function connect() {
  for (let i = 0; i < 300; i++, await sleep(100)) {
    const pages = await fetch("http://127.0.0.1:9333/json").then((r) => r.json(), () => []);
    const page = pages.find(({ type, url }) => type === "page" && url.startsWith("hewr:"));
    if (!page) continue;
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve) => (socket.onopen = resolve));
    const waiting = new Map();
    socket.onmessage = ({ data }) => {
      const { id, result } = JSON.parse(data);
      waiting.get(id)?.(result);
    };
    let last = 0;
    return (method, params = {}) => new Promise((resolve) => (waiting.set(++last, resolve), socket.send(JSON.stringify({ id: last, method, params }))));
  }
  throw new Error("No window appeared");
}

let call;
const js = async (expression) => {
  const { result, exceptionDetails } = await call("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  return result.value;
};
const until = async (what, expression, seconds = 60) => {
  for (let i = 0; i < seconds * 5; i++, await sleep(200)) if (await js(expression)) return console.log(`✓ ${what} (${((Date.now() - started) / 1000).toFixed(1)} s)`);
  throw new Error(`Gave up waiting for: ${what}`);
};
const has = (text) => `!!document.body?.innerText.includes(${JSON.stringify(text)})`;
const button = (name) => `[...document.querySelectorAll("button")].find((b) => (b.ariaLabel ?? b.innerText).trim().startsWith(${JSON.stringify(name)}) && !b.disabled)`;

let failed = null;
try {
  call = await connect();
  // On a small screen the sidebar is a drawer, and then its buttons are not there to press.
  await call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await until("the home screen", has("What do you want to make?"));
  await until("the settings button", `!!(${button("Finish setting up")} ?? ${button("Settings")})`);
  await js(`(${button("Finish setting up")} ?? ${button("Settings")}).click()`);
  await until("Codex is found and signed in", `${has("ChatGPT plan")} || ${has("with your API key")} || !!${button("Allow Codex")}`);
  if (await js(`!!${button("Allow Codex")}`)) {
    await js(`${button("Allow Codex")}.click()`);
    await until("Windows allowed the fence", `!${button("Allow Codex")} && !${has("Waiting for Windows")}`, 180);
  }
  await until("ready to build", has("You’re ready to build"));
  // Otherwise the message would go to whoever is signed in to Claude here, and cost them.
  if (await js(has("on your Claude"))) throw new Error("Claude is signed in on this computer, so this stops here");
  await js(`document.querySelector("[data-slot=dialog-close]").click()`);
  await js(`(() => { const box = document.querySelector("textarea");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, "A list for my shop");
    box.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  await until("a wish was typed", `!!${button("Start building")}`);
  await js(`${button("Start building")}.click()`);
  await until("Codex answered", `${has("Your app is ready.")} || ${has("this wasn’t finished")}`, 240);
  if (await js(has("this wasn’t finished"))) {
    await js(`document.querySelectorAll("details").forEach((details) => (details.open = true))`);
    throw new Error("Codex could not do it");
  }
  await until("it became part of the app", has("Added to your app"));
  await until("the preview shows it", `!!document.querySelector("section[aria-label=Preview] iframe")`, 120);
  await sleep(2_000);
  const [folder] = readdirSync(env.HEWR_PROJECTS_DIR).filter((name) => !name.startsWith("."));
  const read = (file) => readFileSync(join(env.HEWR_PROJECTS_DIR, folder, file), "utf8");
  if (!read("src/words.ts").includes("SMOKE-WORDS")) throw new Error("The file is not in the app");
  if (!read("package.json").includes("clsx")) throw new Error("The package was not added");
  console.log("✓ the file and the package are in the app");
  if (JSON.stringify(openai.requests.at(-1)).split("data:image/").length !== 3) throw new Error("Codex did not get the two pictures of the app");
  console.log("✓ Codex saw the app, on a phone and on a computer");
} catch (error) {
  failed = error;
  console.log(`✗ ${error.message}\n--- on screen\n${await js("document.body?.innerText").catch(() => "")}\n--- the app said\n${log.slice(-4_000)}`);
  console.log("--- Codex was told\n", JSON.stringify(openai.requests.at(-1)?.input?.slice(-4), null, 1)?.slice(0, 6_000));
}
if (call) writeFileSync(picture, Buffer.from((await call("Page.captureScreenshot")).data, "base64"));
if (call) void call("Browser.close");
await Promise.race([new Promise((resolve) => app.once("exit", resolve)), sleep(10_000)]);
app.kill();
openai.close();
await sleep(1_000);
rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
process.exit(failed ? 1 : 0);
