import { type ChildProcess, fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, ipcMain, nativeTheme, net, protocol, shell } from "electron";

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
        ...(app.isPackaged ? { HEWR_PACKAGED: "1" } : {}),
        NODE_COMPILE_CACHE: join(app.getPath("userData"), "compile-cache"),
      },
    });
    server = child;
    // Over the private channel: environment variables and arguments are visible to other processes.
    child.send({ token });
    child.once("message", (message) => {
      resolve({ url: `ws://127.0.0.1:${(message as { port: number }).port}`, token });
    });
    child.once("exit", (code) => {
      if (quitting) return;
      console.error(`Server exited (${code}); restarting.`);
      setTimeout(startServer, 1_000);
    });
  });
}

ipcMain.handle("connect", (event) => {
  // Only our own page may have the token, never a frame inside it.
  const frame = event.senderFrame;
  if (!frame || frame.parent || new URL(frame.url).origin !== new URL(appUrl).origin) throw new Error("Not allowed");
  return connection;
});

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
  const [window] = BrowserWindow.getAllWindows();
  if (window?.isMinimized()) window.restore();
  window?.focus();
});
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
app.on("before-quit", () => {
  quitting = true;
  server?.kill();
});

startServer(); // Does not wait for the window, nor the window for it.
// Not a top-level await: Electron is only ready once this file has finished running.
void app.whenReady().then(() => {
  protocol.handle("hewr", serveRenderer);
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});
