import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Schedule, Semaphore } from "effect";
import { RUNTIME } from "../runtime/server.mjs";
import { KEEPER as VERSION } from "../runtime/standin.mjs";
import * as cloudflare from "./cloudflare.ts";
import { dataDir, serverRoot } from "./env.ts";
import { explain, Problem } from "./problem.ts";

/**
 * Hewr's side of the Keeper: puts it in the person's Cloudflare account, once for all their apps, keeps it up to date, and talks to
 * it. It holds everything their apps have saved, so nothing in Hewr ever deletes it.
 */

export const NAME = "hewr-keeper";
const TAG = "hewr-the-keeper";
type Connection = cloudflare.Connection;

/** How this computer gets in. Losing it is harmless: whoever is connected to the Cloudflare account can make another. */
type Door = { account: string; name: string; key: string; url: string };
const file = join(dataDir, "keeper.json");
function known(to: Connection): Door | null {
  try {
    const door = JSON.parse(readFileSync(file, "utf8")) as Door;
    return door.account === to.account ? door : null;
  } catch {
    return null;
  }
}
function save(door: Door) {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(file, JSON.stringify(door), { mode: 0o600 });
}
const newDoor = () => ({ name: `DOOR_${randomUUID().slice(0, 8).toUpperCase()}`, key: randomBytes(32).toString("base64url") });

const find = Effect.fnUntraced(function* (to: Connection, all?: cloudflare.Script[]) {
  const script = (all ?? (yield* cloudflare.scripts(to))).find(({ id }) => id === NAME);
  if (!script) return null;
  if (!script.tags.includes(TAG)) return yield* new Problem(`Something else in your Cloudflare account is already called “${NAME}”. Rename that one, then try again.`);
  return { version: Number(script.tags.find((tag) => tag.startsWith("version-"))?.slice(8)) || 0 };
});
/** Whether there is one, from a list of what is in the account. */
export const isThere = (all: cloudflare.Script[]) => all.some(({ id, tags }) => id === NAME && tags.includes(TAG));

const code = () => ["keeper.mjs", "standin.mjs"].map((name) => [name, readFileSync(join(serverRoot, "runtime", name), "utf8")] as const);

const one = Semaphore.makeUnsafe(1);
/** Makes sure it is there, answers, and is not older than this Hewr. Changes nothing in what it holds. */
export const ensure = Effect.fnUntraced(function* (to: Connection) {
  const there = yield* find(to);
  let door = known(to);
  if (there && door && there.version >= VERSION) return;
  const metadata = {
    compatibility_date: RUNTIME.date,
    compatibility_flags: RUNTIME.flags,
    tags: [TAG, `version-${VERSION}`],
  };
  const objects = { type: "durable_object_namespace", name: "KEEPER", class_name: "Keeper" };
  if (!there) {
    const fresh = newDoor();
    const secret = (name: string, text: string) => ({ type: "secret_text", name, text });
    yield* cloudflare.putScript(
      to,
      NAME,
      { ...metadata, migrations: { new_tag: "v1", new_sqlite_classes: ["Keeper"] }, bindings: [objects, secret("SEAL", randomBytes(32).toString("base64")), secret(fresh.name, fresh.key)] },
      code(),
    );
    door = { account: to.account, ...fresh, url: yield* cloudflare.makePublic(to, NAME) };
    save(door);
  } else if (there.version < VERSION) {
    yield* cloudflare.putScript(to, NAME, { ...metadata, keep_bindings: ["secret_text"], bindings: [objects] }, code());
  }
  if (!door) yield* enter(to);
  yield* steady(to);
}, one.withPermit);

/** A new key to the door, for a computer that has none that works. */
const enter = Effect.fnUntraced(function* (to: Connection) {
  const door = { account: to.account, ...newDoor(), url: yield* cloudflare.makePublic(to, NAME) };
  yield* cloudflare.putSecret(to, NAME, door.name, door.key);
  save(door);
  return door;
});

/** What it takes for a new link to work everywhere. Until then Cloudflare says now and then that there is nothing there. */
const steady = (to: Connection) => {
  let good = 0;
  const get = letIn(to, knock<number>(to, { does: "version" }));
  return Effect.gen(function* () {
    const version = yield* get;
    good = version >= VERSION ? good + 1 : 0;
    if (good < 5) return yield* new Problem("", "Not steady yet");
  }).pipe(
    Effect.tapError(({ detail }) => Effect.sync(() => void (detail === "Not steady yet" || (good = 0)))),
    Effect.retry({ schedule: Schedule.spaced(cloudflare.PACE), times: 12 * 60_000 / cloudflare.PACE }),
    Effect.mapError(({ detail }) => new Problem("Cloudflare is still getting a place ready for your app. That can take a few minutes in a new account. Nothing is lost: try again soon.", detail)),
  );
};

const FAILED = "Your app’s information couldn’t be reached. It’s safe. Try again in a minute.";
type Question = { app?: string; key?: string | undefined; does: string; args?: unknown[] };
/** Said by the Keeper itself, and not by the way there. */
class Refusal {
  readonly message: string;
  constructor(message: string) {
    this.message = message;
  }
}

const knock = <A>(to: Connection, question: Question): Effect.Effect<A, Problem> =>
  Effect.tryPromise({
    try: async (signal) => {
      const door = known(to);
      if (!door) throw new Problem(FAILED, "No key to the Keeper on this computer.");
      const response = await fetch(cloudflare.reach(door.url), { method: "POST", headers: { "x-hewr": door.key, "content-type": "application/json" }, body: JSON.stringify(question), signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) });
      const raw = await response.text();
      if (!response.ok) throw new Problem(FAILED, `${question.does}: ${response.status} ${raw.slice(0, 300)}`);
      const { ok, error } = JSON.parse(raw) as { ok?: A; error?: string };
      if (error !== undefined) throw new Refusal(error);
      return ok as A;
    },
    catch: (error) =>
      error instanceof Problem
        ? error
        : error instanceof Refusal
          ? new Problem(FAILED, `${REFUSED}${error.message}`)
          : explain(error instanceof Error && error.cause ? `${error}: ${error.cause}` : String(error), FAILED),
  });
const REFUSED = "Keeper: ";

/** Makes a new key, once, when someone took this computer's away or it was made for another Keeper. */
const letIn = <A>(to: Connection, ask: Effect.Effect<A, Problem>) => {
  let entered = false;
  return ask.pipe(
    Effect.tapError(({ detail }) => {
      if (entered || !/: 403 /.test(detail)) return Effect.void;
      entered = true;
      return enter(to);
    }),
  );
};

/** Asks the Keeper something about an app, or about one of its databases. Everything it can be asked may be asked twice. */
export const talk = Effect.fnUntraced(function* <A = null>(to: Connection, app: string, key: string | null, does: string, ...args: unknown[]) {
  if (!known(to)) yield* enter(to);
  return yield* letIn(to, knock<A>(to, { app, key: key ?? undefined, does, args })).pipe(
    Effect.retry({ schedule: Schedule.spaced(cloudflare.PACE), times: 20, while: ({ detail }) => !detail.startsWith(REFUSED) }),
  );
});

export type Overview = {
  databases: string[];
  services: { key: string; names: string[]; open: { [name: string]: string }; whose: string; perDay: number; today: number }[];
  /** To go back to. `sha` is the version that was online then. */
  moments: { at: number; key: string; moment: string; what: string; sha: string }[];
};
export type State = { steps: { name: string; hash: string }[]; runs: { name: string; at: number; state: "running" | "done" | "failed"; said: string }[] };
export type Used = { counts: { day: string; what: string; n: number }[]; wrong: { what: string; said: string; n: number; at: number }[] };
export const NOTHING: Overview = { databases: [], services: [], moments: [] };
