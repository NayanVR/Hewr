import { BrowserWindow, session } from "electron";
import type { Shoot, Shot } from "../../server/src/look.ts";

/**
 * The sizes the AI gets to see. `deepest` is how far down a picture goes: what comes after that is rarely where the look is decided, and pictures use
 * up the person's plan.
 */
const SIZES = [
  { size: "phone", width: 390, height: 844, deepest: 1_800 },
  { size: "computer", width: 1280, height: 800, deepest: 1_400 },
];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fills in the form for becoming the owner, or for signing in, when that is all there is to see. Runs inside the page. Only ever for a copy of an
 * app that is thrown away right after.
 */
const signIn = ({ name, password: secret }: Shoot["person"]) => `(() => {
  const password = [...document.querySelectorAll("input[type=password]")].find((one) => one.offsetParent);
  if (!password) return false;
  const form = password.form ?? document;
  for (const input of form.querySelectorAll("input")) {
    if (!input.offsetParent || !["text", "email", "password"].includes(input.type)) continue;
    const value = input.type === "password" ? ${JSON.stringify(secret)} : input.type === "email" ? "asha@example.com" : ${JSON.stringify(name)};
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  setTimeout(() => (password.form ? password.form.requestSubmit() : document.querySelector("button")?.click()), 50);
  return true;
})()`;

/** Presses what has these words on it: exactly, or else at the beginning, or else somewhere. What is seen goes before what is hidden, like a menu on a phone. */
const press = (words: string) => `(() => {
  const wanted = ${JSON.stringify(words.toLowerCase())};
  const all = [...document.querySelectorAll("button, a, summary, label, [role=button], [role=tab], [role=link], [role=menuitem]")];
  const told = (one) => [one.innerText || one.textContent, one.ariaLabel].map((text) => (text ?? "").replace(/\\s+/g, " ").trim().toLowerCase());
  for (const fits of [(text) => text === wanted, (text) => text.startsWith(wanted), (text) => text.includes(wanted)]) {
    const found = all.filter((one) => told(one).some(fits));
    const one = found.find((one) => one.offsetParent) ?? found[0];
    if (one) return one.click(), true;
  }
  return false;
})()`;

/** Everything is there, also what waits until someone scrolls to it or was still fading in, and it is drawn. */
const drawn = (screen: number) => `(async () => {
  const from = scrollY;
  for (let y = 0, i = 0; i < 12 && y < document.documentElement.scrollHeight; i++, y += ${screen}) {
    scrollTo({ top: y, behavior: "instant" });
    await new Promise(requestAnimationFrame);
  }
  scrollTo({ top: from, behavior: "instant" });
  for (const one of document.getAnimations()) try { one.finish(); } catch {} // One without an end has no finish.
  for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
})()`;

/**
 * From where the picture is taken and how high it gets, and the page made ready for that. An address like "#classes" means that part of a long page.
 * A picture is taller than the screen: what sticks to the bottom of the screen would be halfway down it, and a background that stays put would end there.
 * With a dialog open there is only the screen: the page behind it is out of reach.
 */
const spread = (screen: number, deepest: number) => `(() => {
  if ([...document.querySelectorAll("dialog:modal, [role=dialog], [role=alertdialog], [aria-modal=true]")].some((one) => one.getClientRects().length)) return { y: scrollY, height: ${screen} };
  scrollTo({ top: 0, behavior: "instant" });
  const all = Math.max(${screen}, document.documentElement.scrollHeight);
  const part = document.getElementById(decodeURIComponent(location.hash.slice(1)));
  const y = Math.max(0, Math.min(part ? part.getBoundingClientRect().top : 0, all - ${screen}));
  const height = Math.min(${deepest}, all - y);
  const behind = [];
  for (const one of document.querySelectorAll("body, body *")) {
    for (const part of ["", "::before", "::after"]) {
      const style = getComputedStyle(one, part);
      if (style.position !== "fixed" || style.content === "none" || parseFloat(style.top) > 0 || parseFloat(style.height) < ${screen}) continue;
      one.dataset.hewrBehind = (one.dataset.hewrBehind ?? "") + " at" + part;
      behind.push('[data-hewr-behind~="at' + part + '"]' + part);
    }
    if (getComputedStyle(one).backgroundAttachment.includes("fixed")) one.dataset.hewrBehind = (one.dataset.hewrBehind ?? "") + " still";
  }
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(behind.map((one) => one + "{top:0!important;bottom:auto!important;height:" + (y + height) + "px!important;max-height:none!important}").join("") + "[data-hewr-behind~=still]{background-attachment:scroll!important}");
  document.adoptedStyleSheets.push(window.hewrSheet = sheet);
  window.hewrMoved = [];
  for (const one of document.querySelectorAll("body :not([data-hewr-behind~=at])")) {
    const { position, bottom } = getComputedStyle(one);
    if (bottom === "auto" || (position !== "fixed" && position !== "sticky")) continue;
    const box = one.getBoundingClientRect();
    if (position === "fixed" && (box.top < ${screen} / 2 || one.parentElement.closest("[data-hewr-moved]"))) continue;
    window.hewrMoved.push([one, one.getAttribute("style")]);
    one.dataset.hewrMoved = "";
    if (position === "fixed") one.style.translate = "0 " + (y + height - ${screen}) + "px";
    else one.style.bottom = "auto";
  }
  return { y, height };
})()`;
const gather = `document.adoptedStyleSheets = document.adoptedStyleSheets.filter((one) => one !== window.hewrSheet); for (const one of document.querySelectorAll("[data-hewr-behind]")) delete one.dataset.hewrBehind; for (const [one, style] of window.hewrMoved ?? []) { delete one.dataset.hewrMoved; if (style === null) one.removeAttribute("style"); else one.setAttribute("style", style); } window.hewrMoved = []; 0`;

/** Opens an app's preview where nobody sees it, and takes pictures of its screens. It shares nothing with Hewr's own window or with the preview in it. */
export async function photograph({ url, screens, saved, person }: Shoot): Promise<Shot[]> {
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
  /** Until nothing is being fetched and the words stay the same, or for as long as it is worth waiting. React keeps what has loaded back for 300 ms after it said "Loading…". */
  const settle = async () => {
    let last = "";
    for (let quiet = 0, i = 0; quiet < 8 && i < 160; i++) {
      await sleep(50);
      const now: string = await webContents.executeJavaScript("document.body?.innerText ?? ''").catch(() => "");
      quiet = loading.size || now !== last ? 0 : quiet + 1;
      last = now;
    }
  };
  let problems: string[] = [];
  webContents.on("console-message", ({ level, message }) => {
    if (level === "error" && message.startsWith("Uncaught") && !problems.includes(message)) problems.push(message.slice(0, 300));
  });
  const page = webContents.debugger;
  const resize = ({ size, width, height }: (typeof SIZES)[number]) =>
    page.sendCommand("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: size === "phone" });
  const open = async (at: string) => {
    await window.loadURL("about:blank"); // Otherwise an address that only differs after the # is not opened anew.
    await window.loadURL(new URL(at, url).href);
    await settle();
  };
  try {
    await window.loadURL("about:blank");
    page.attach();
    if (Object.keys(saved).length) {
      await open("/");
      await webContents.executeJavaScript(`for (const [key, value] of Object.entries(${JSON.stringify(saved)})) localStorage.setItem(key, JSON.stringify(value)); 0`);
    }
    const shots: Shot[] = [];
    for (const screen of screens) {
      problems = [];
      await resize(SIZES[0]!);
      await open(screen.at);
      // Becoming the owner may be followed by signing in.
      for (let i = 0; i < 2 && (await webContents.executeJavaScript(signIn(person))); i++) {
        await sleep(100);
        await settle();
      }
      for (const words of screen.press) {
        if (await webContents.executeJavaScript(press(words))) await settle();
        else problems.push(`there was nothing to press with "${words}" on it.`);
      }
      const pictures = [];
      for (const size of SIZES) {
        await resize(size);
        await webContents.executeJavaScript(drawn(size.height));
        if (loading.size) await settle(); // Another size may want other pictures.
        const { y, height }: { y: number; height: number } = await webContents.executeJavaScript(spread(size.height, size.deepest));
        const clip = { x: 0, y, width: size.width, height, scale: 1 };
        const { data } = await page.sendCommand("Page.captureScreenshot", { format: "jpeg", quality: 80, clip, captureBeyondViewport: true });
        pictures.push({ size: size.size, data });
        await webContents.executeJavaScript(gather);
      }
      shots.push({ pictures, problems: problems.slice(0, 5) });
    }
    return shots;
  } finally {
    window.destroy();
  }
}
