import { type ChildProcess, fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, ipcMain, nativeTheme, net, protocol, shell } from "electron";
import type { Shoot } from "../../server/src/look.ts";

const here = import.meta.dirname;
const rendererDir = join(here, "../renderer");
const devUrl = app.isPackaged ? undefined : process.env.ELECTRON_RENDERER_URL;
const appUrl = devUrl ?? "hewr://app/index.html";

// A real origin instead of file://. It never changes, so saved drafts and Chromium's compiled code survive restarts.
protocol.registerSchemesAsPrivileged([
  { scheme: "hewr", privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } },
]);

if (!app.requestSingleInstanceLock()) app.quit();

/* ---------- server ---------- */

type Connection = { url: string; token: string };
let server: ChildProcess | null = null;
let connection: Promise<Connection>;
let quitting = false;

function startServer() {
  const token = randomBytes(32).toString("base64url");
  connection = new Promise((resolve) => {
    const child = fork(join(here, "server.js"), [], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        HEWR_SERVER_ROOT: app.isPackaged ? join(process.resourcesPath, "server") : join(app.getAppPath(), "../server"),
        NODE_COMPILE_CACHE: join(app.getPath("userData"), "compile-cache"),
      },
    });
    server = child;
    // Over the private channel: environment variables and arguments are visible to other processes.
    child.send({ token });
    child.on("message", async (message: { port: number } | { look: string; what: Shoot }) => {
      if ("port" in message) return resolve({ url: `ws://127.0.0.1:${message.port}`, token });
      // Loaded late, like the updater: opening Hewr comes first.
      const shots = await import("./camera.ts").then(({ photograph }) => photograph(message.what)).catch((error) => void console.error("No picture:", error));
      if (child.connected) child.send({ look: message.look, shots });
    });
    child.once("exit", (code) => {
      if (quitting) return;
      console.error(`Server exited (${code}); restarting.`);
      setTimeout(startServer, 1_000);
    });
  });
}

/** Answers our own page only, never a frame inside it. */
const answer = (channel: string, give: () => unknown) =>
  ipcMain.handle(channel, ({ senderFrame: frame }) => {
    if (!frame || frame.parent || new URL(frame.url).origin !== new URL(appUrl).origin) throw new Error("Not allowed");
    return give();
  });

answer("connect", () => connection);

/* ---------- a newer Hewr ---------- */

/** Settles once a newer Hewr is on this computer. Until the user restarts, it goes in by itself when they close Hewr. */
const update = Promise.withResolvers<void>();
answer("update-ready", () => update.promise);
answer("update-restart", async () => (await updater()).quitAndInstall());

// Loaded late: it is of no use to the first screen.
const updater = async () => (await import("electron-updater")).default.autoUpdater;

// ponytail: Windows only. macOS refuses to replace an app that isn't signed; once it is, add it here and a `zip` target to the builder.
async function keepUpdated() {
  if (!app.isPackaged || process.platform !== "win32") return;
  const found = await updater();
  found.disableWebInstaller = true;
  // Otherwise it sends GitHub a number that is the same every time and different on each computer.
  found.requestHeaders = { "x-user-staging-id": "none" };
  found.once("update-downloaded", () => update.resolve());
  // No internet, or GitHub is down: nothing the user has to know, the next look will do.
  const look = () => void found.checkForUpdates().catch(() => {});
  look();
  setInterval(look, 4 * 3_600_000);
}

/* ---------- window ---------- */

type Bounds = { width: number; height: number; x?: number; y?: number };
const boundsFile = () => join(app.getPath("userData"), "window.json");
function savedBounds(): Bounds {
  try {
    return JSON.parse(readFileSync(boundsFile(), "utf8"));
  } catch {
    return { width: 1360, height: 860 };
  }
}

const openOutside = (url: string) => {
  if (/^https?:\/\//.test(url)) void shell.openExternal(url);
};

/** Hewr's own window. There may be another that nobody sees, which takes a picture of an app. */
let main: BrowserWindow | null = null;
function createWindow() {
  const dark = nativeTheme.shouldUseDarkColors;
  const window = new BrowserWindow({
    ...savedBounds(),
    minWidth: 860,
    minHeight: 560,
    show: false,
    title: "Hewr",
    backgroundColor: dark ? "#1b1b1b" : "#ededed",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
    trafficLightPosition: { x: 18, y: 21 },
    ...(process.platform === "darwin"
      ? {}
      : { titleBarOverlay: { color: "#00000000", symbolColor: dark ? "#f2f2f2" : "#141414", height: 47 } }),
    webPreferences: { preload: join(here, "../preload/preload.cjs"), sandbox: true, contextIsolation: true, spellcheck: true },
  });
  main = window;
  window.once("closed", () => {
    main = null;
    if (process.platform !== "darwin") app.quit();
  });
  window.once("ready-to-show", () => window.show());
  window.on("close", () => writeFileSync(boundsFile(), JSON.stringify(window.getNormalBounds())));
  window.webContents.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event) => {
    if (new URL(event.url).origin !== new URL(appUrl).origin) event.preventDefault();
  });
  window.webContents.session.setPermissionRequestHandler((_contents, permission, allow) =>
    allow(permission === "clipboard-sanitized-write"),
  );
  void window.loadURL(appUrl);
}

const CSP = [
  "default-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self' ws://127.0.0.1:*",
  "frame-src http://127.0.0.1:*",
  "object-src 'none'",
  "base-uri 'none'",
].join("; ");

async function serveRenderer(request: Request) {
  const file = normalize(join(rendererDir, decodeURIComponent(new URL(request.url).pathname)));
  if (!file.startsWith(rendererDir + sep)) return new Response(null, { status: 403 });
  const response = await net.fetch(pathToFileURL(file).href);
  const headers = new Headers(response.headers);
  headers.set("Content-Security-Policy", CSP);
  return new Response(response.body, { status: response.status, headers });
}

app.on("second-instance", () => {
  if (main?.isMinimized()) main.restore();
  main?.focus();
});
app.on("window-all-closed", () => {}); // Decided when Hewr's own window closes.
app.on("before-quit", () => {
  quitting = true;
  // Not kill(): on Windows that ends the server before it can end what it started, and those files must be free for an update.
  if (server?.connected) server.disconnect();
});

startServer(); // Does not wait for the window, nor the window for it.
// Not a top-level await: Electron is only ready once this file has finished running.
void app.whenReady().then(() => {
  protocol.handle("hewr", serveRenderer);
  createWindow();
  setTimeout(keepUpdated, 10_000); // Opening comes first.
  app.on("activate", () => {
    if (!main) createWindow();
  });
});
