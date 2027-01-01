import { BrowserWindow, session } from "electron";

/** The sizes the AI gets to see. The names become the names of the files. */
const SIZES = [
  { name: "phone", width: 390, height: 844 },
  { name: "computer", width: 1280, height: 800 },
];
/** As far down as a picture goes: what comes after that is rarely where the look is decided, and pictures use up the person's plan. */
const DEEPEST = 1_800;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fills in the form for becoming the owner, or for signing in, when that is all there is to see. Runs inside the page. Only ever for a copy of an
 * app with nothing in it, that is thrown away right after.
 */
const signIn = `(() => {
  const password = [...document.querySelectorAll("input[type=password]")].find((one) => one.offsetParent);
  if (!password) return false;
  const form = password.form ?? document;
  for (const input of form.querySelectorAll("input")) {
    if (!input.offsetParent || !["text", "email", "password"].includes(input.type)) continue;
    const value = input.type === "password" ? "only-for-a-picture-1" : input.type === "email" ? "asha@example.com" : "Asha";
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  setTimeout(() => (password.form ? password.form.requestSubmit() : document.querySelector("button")?.click()), 50);
  return true;
})()`;

/** Opens an app's preview where nobody sees it, and takes its picture. It shares nothing with Hewr's own window or with the preview in it. */
export async function photograph(url: string): Promise<{ name: string; data: string }[]> {
  const apart = session.fromPartition(`look-${crypto.randomUUID()}`); // Without "persist:", so only in memory.
  apart.setPermissionRequestHandler((_contents, _permission, allow) => allow(false));
  apart.on("will-download", (event) => event.preventDefault());
  const loading = new Set<number>();
  apart.webRequest.onBeforeRequest(({ id, url }, go) => {
    if (url.startsWith("http")) loading.add(id);
    go({});
  });
  apart.webRequest.onCompleted(({ id }) => void loading.delete(id));
  apart.webRequest.onErrorOccurred(({ id }) => void loading.delete(id));

  const window = new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: { session: apart, offscreen: true, sandbox: true, contextIsolation: true } });
  const { webContents } = window;
  webContents.setAudioMuted(true);
  webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  webContents.on("will-navigate", (event) => {
    if (new URL(event.url).origin !== new URL(url).origin) event.preventDefault();
  });
  /** Until nothing is being fetched and the words stay the same, or for as long as it is worth waiting. */
  const settle = async () => {
    let last = "";
    for (let quiet = 0, i = 0; quiet < 4 && i < 160; i++) {
      await sleep(50);
      const now: string = await webContents.executeJavaScript("document.body?.innerText ?? ''").catch(() => "");
      quiet = loading.size || now !== last ? 0 : quiet + 1;
      last = now;
    }
  };
  /** Whatever was still fading or sliding in is there, and it is drawn. */
  const drawn = `(async () => {
    for (const one of document.getAnimations()) try { one.finish(); } catch {} // One without an end has no finish.
    for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
  })()`;
  try {
    await window.loadURL(url);
    await settle();
    // Becoming the owner may be followed by signing in.
    for (let i = 0; i < 2 && (await webContents.executeJavaScript(signIn)); i++) {
      await sleep(100);
      await settle();
    }
    const page = webContents.debugger;
    page.attach();
    const pictures = [];
    for (const { name, width, height } of SIZES) {
      await page.sendCommand("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: name === "phone" });
      await webContents.executeJavaScript(drawn);
      if (loading.size) await settle(); // Another size may want other pictures.
      const { cssContentSize } = await page.sendCommand("Page.getLayoutMetrics");
      const clip = { x: 0, y: 0, width, height: Math.min(DEEPEST, Math.max(height, Math.ceil(cssContentSize.height))), scale: 1 };
      const { data } = await page.sendCommand("Page.captureScreenshot", { format: "jpeg", quality: 80, clip, captureBeyondViewport: true });
      pictures.push({ name, data });
    }
    return pictures;
  } finally {
    window.destroy();
  }
}
