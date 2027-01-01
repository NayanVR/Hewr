import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress } from "node:zlib";
import { Effect } from "effect";
import { nodeEnv, serverRoot } from "./env.ts";
import { prepareLocal } from "./local.ts";
import { exec } from "./proc.ts";

/**
 * What would make the AI's work slow, or not work at all, whichever AI it was. It is advice, so when it can't be told there is none. Only what
 * is new: an older app is not turned over because of a small message. Needs the build that the app's own check has just made.
 */
export const adviceOn = Effect.fnUntraced(function* (project: { id: string; path: string }, cwd: string) {
  const [questions, weight] = yield* Effect.all([newFindings(project.path, cwd), Effect.promise(() => weigh(cwd).catch(() => 0))], { concurrency: 2 });
  if (weight <= LIGHT || weight <= (told.get(project.id) ?? 0) * 1.1) return questions;
  told.set(project.id, weight);
  return [
    ...questions,
    `Slow: opening the app takes ${Math.round(weight / 1000)} kB, and more than ${LIGHT / 1000} kB is slow on a phone. Load every screen but the first with lazy(() => import(…)), above all those with charts, maps or other big packages.`,
  ];
});

/** Compressed, as it travels. The starter is 61 kB, and an app with a few screens about 75. */
const LIGHT = 120_000;
// ponytail: forgotten when Hewr closes, so an app that has to be heavy hears it once more after that. Keep it with the app if that annoys.
const told = new Map<string, number>();

/** All that a browser gets before it can show the first screen. */
export async function weigh(cwd: string) {
  const page = readFileSync(join(cwd, "dist/index.html"), "utf8");
  const files = [...new Set([...page.matchAll(/(?:src|href)="\.?\/([^"]+\.(?:js|css))"/g)].map(([, file]) => join(cwd, "dist", file!)))];
  const sizes = await Promise.all(files.filter((file) => existsSync(file)).map(async (file) => (await promisify(brotliCompress)(readFileSync(file))).length));
  return sizes.reduce((sum, size) => sum + size, 0);
}

const newFindings = Effect.fnUntraced(function* (before: string, now: string) {
  if (!existsSync(join(now, "server"))) return [];
  const [old, fresh] = yield* Effect.all([look(before), look(now)], { concurrency: 2 });
  return fresh.filter((one) => !old.includes(one)).slice(0, 20);
});

const look = (root: string) => ask("queries.mjs", 10, root);

/** One of our own programs that look at an app. The last line it says is the list of what it found. When it can't tell, there is nothing. */
const ask = (program: string, seconds: number, ...args: string[]) =>
  exec(process.execPath, ["--no-warnings", join(serverRoot, "runtime", program), ...args], { env: nodeEnv() }).pipe(
    Effect.timeout(`${seconds} seconds`),
    Effect.flatMap(({ out }) => Effect.try(() => JSON.parse(out.trim().split("\n").at(-1)!) as string[])),
    Effect.orElseSucceed((): string[] => []),
  );

/** Which of its addresses let someone in who isn't signed in. Unlike advice this has to be mended, even when it was there before. */
export const strangersIn = Effect.fnUntraced(function* (cwd: string) {
  // An app from before Hono has no list of its addresses, and stays as it is.
  if (!existsSync(join(cwd, "server/index.ts")) || !/"hono"/.test(readFileSync(join(cwd, "package.json"), "utf8"))) return [];
  const runtime = yield* Effect.orElseSucceed(prepareLocal, () => null);
  return runtime ? (yield* ask("stranger.mjs", 60, cwd, runtime)).slice(0, 20) : [];
});
