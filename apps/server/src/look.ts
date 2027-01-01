import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Semaphore } from "effect";
import { hasServer } from "../runtime/server.mjs";
import { nodeEnv, serverRoot } from "./env.ts";
import { prepareLocal } from "./local.ts";
import { portFree } from "./preview.ts";
import { removeFolder, start, stopped } from "./proc.ts";

/**
 * Takes pictures of an app, so that the AI sees what it made. Only a browser can, and the desktop app is one; without it there are no pictures.
 * Never of the preview the person uses: this runs the app once more, with nothing saved in it and without any keys, and throws that away.
 */
export type Camera = (url: string) => Promise<{ name: string; data: string }[]>;
let camera: Camera | null = null;
export const setCamera = (one: Camera) => void (camera = one);

/** Where git does not look, and both AIs can. */
const ALBUM = "node_modules/.hewr-look";

const freePort = Effect.promise(async () => {
  // Far from the ports of the apps themselves: an app that finds its own taken would seem to have lost what was saved.
  for (;;) {
    const port = 52_000 + Math.floor(Math.random() * 8_000);
    if (await portFree(port)) return port;
  }
});

const running = Effect.fnUntraced(function* (cwd: string, runtime: string | null) {
  const data = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "hewr-look-"))),
    (folder) => removeFolder(folder),
  );
  const port = yield* freePort;
  const child = yield* Effect.acquireRelease(
    Effect.sync(() => start(process.execPath, [join(serverRoot, "runtime/preview.mjs"), String(port), data, "", "apart"], { cwd, env: nodeEnv(), stdio: ["ignore", "ignore", "ignore", "ipc"] })),
    (child) => stopped(child),
  );
  yield* Effect.callback<void, string>((resume) => {
    child.on("message", (message) => {
      if (message === "server") child.send(runtime ? { path: runtime } : { error: "Not there." });
      else if (message === "ready") resume(Effect.void);
    });
    child.once("error", () => resume(Effect.fail("It did not start.")));
    child.once("close", () => resume(Effect.fail("It stopped.")));
  });
  return `http://127.0.0.1:${port}`;
});

/** One at a time: each is a browser page and a dev server, and chats work side by side. */
const one = Semaphore.makeUnsafe(1);

/** The files with the pictures, seen from the app's folder. None when it can't be done: that never keeps work from joining the app. */
export const lookAt = (cwd: string) =>
  Effect.gen(function* () {
    if (!camera) return [];
    const runtime = hasServer(cwd) ? yield* prepareLocal : null;
    const take = camera;
    const pictures = yield* Effect.flatMap(running(cwd, runtime), (url) => Effect.tryPromise(() => take(url))).pipe(Effect.scoped, Effect.timeout("45 seconds"));
    const album = join(cwd, ALBUM);
    rmSync(album, { recursive: true, force: true });
    mkdirSync(album, { recursive: true });
    return pictures.map(({ name, data }) => {
      writeFileSync(join(album, `${name}.jpg`), Buffer.from(data, "base64"));
      return `${ALBUM}/${name}.jpg`;
    });
  }).pipe(
    one.withPermit,
    Effect.catchCause((cause) => Effect.sync(() => (console.warn("No picture of the app:", cause), [] as string[]))),
  );
export const canLook = () => camera !== null;
