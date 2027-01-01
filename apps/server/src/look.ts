import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Semaphore } from "effect";
import { hasServer } from "../runtime/server.mjs";
import { nodeEnv, serverRoot } from "./env.ts";
import { prepareLocal } from "./local.ts";
import { portFree } from "./preview.ts";
import { removeFolder, start, stopped } from "./proc.ts";
import type { Call, Screen, Tour } from "./tour.ts";

/**
 * Takes pictures of an app, so that the AI sees what it made. Only a browser can, and the desktop app is one; without it there are no pictures.
 * Never of the preview the person uses: this runs the app once more, with only the AI's own examples in it and without any keys, and throws that away.
 */
export type Shoot = { url: string; screens: Screen[]; saved: Tour["saved"]; /** Who to sign in as. */ person: typeof PERSON };
export type Shot = { /** One for each size, such as "phone". */ pictures: { size: string; data: string }[]; problems: string[] };
/** Gives back one shot for each screen. */
export type Camera = (what: Shoot) => Promise<Shot[]>;
const PERSON = { name: "Asha", password: "only-for-a-picture-1" };
/** What the AI is shown. `problems`: what went wrong on the way, in words for the AI. */
export type Look = { screens: { name: string; files: string[] }[]; problems: string[] };
export const NOTHING: Look = { screens: [], problems: [] };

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

/** Puts the AI's examples in the way the app itself would, as its owner. That also shows whether its server takes them. */
async function fill(url: string, calls: Call[]) {
  if (!calls.length) return [];
  const ask = (method: string, path: string, body: unknown, token?: string) =>
    fetch(new URL(path, url), {
      method,
      headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  const owner = await ask("POST", "/api/open/setup", { ...PERSON, code: "" }).then((answer) => answer.json()).catch(() => null);
  const problems = [];
  for (const { method, path, body } of calls) {
    const said = await ask(method, path, body, owner?.token).then(
      async (answer) => (answer.ok ? null : `${answer.status} ${(await answer.text()).slice(0, 200)}`),
      () => "nothing",
    );
    if (said) problems.push(`${method} ${path} with ${JSON.stringify(body).slice(0, 200)} answered ${said}`);
  }
  return problems.slice(0, 5);
}

/** One at a time: each is a browser page and a dev server, and chats work side by side. */
const one = Semaphore.makeUnsafe(1);

/** The files with the pictures, seen from the app's folder. None when it can't be done: that never keeps work from joining the app. */
export const lookAt = (cwd: string, { screens, calls, saved }: Tour) =>
  Effect.gen(function* () {
    if (!camera) return NOTHING;
    const runtime = hasServer(cwd) ? yield* prepareLocal : null;
    const take = camera;
    const { shots, refused } = yield* Effect.flatMap(running(cwd, runtime), (url) =>
      Effect.tryPromise(async () => {
        const refused = await fill(url, calls);
        return { refused, shots: await take({ url, screens, saved, person: PERSON }) };
      }),
    ).pipe(Effect.scoped, Effect.timeout("75 seconds"));
    const album = join(cwd, ALBUM);
    rmSync(album, { recursive: true, force: true });
    mkdirSync(album, { recursive: true });
    // Two addresses can show the same thing. One picture of it is enough, and it is not taken for another screen.
    const seen = shots.map(({ pictures }) => pictures.map(({ data }) => data).join());
    const names = (index: number) => screens.filter((_, other) => seen[other] === seen[index]).map(({ name }) => name).join(", also as ");
    return {
      screens: shots.flatMap(({ pictures }, index) => seen.indexOf(seen[index]!) < index ? [] : [{
        name: names(index),
        files: pictures.map(({ size, data }) => {
          const file = `${ALBUM}/${index + 1}-${size}.jpg`;
          writeFileSync(join(cwd, file), Buffer.from(data, "base64"));
          return file;
        }),
      }]),
      problems: [...refused, ...shots.flatMap(({ problems }, index) => problems.map((one) => `${screens[index]!.name}: ${one}`))],
    } satisfies Look;
  }).pipe(
    one.withPermit,
    Effect.catchCause((cause) => Effect.sync(() => (console.warn("No picture of the app:", cause), NOTHING))),
  );
export const canLook = () => camera !== null;
