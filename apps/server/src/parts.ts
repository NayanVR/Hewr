import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Part, PartsLogEntry, PartsPlan, PartsProblem, PartsView } from "@hewr/contracts";
import { Cause, Effect } from "effect";
import * as cloudflare from "./cloudflare.ts";
import { dataDir } from "./env.ts";
import { emit } from "./hub.ts";
import * as keeper from "./keeper.ts";
import { idOf, KEY, keyOf, KINDS, kindOf, type Need, nameOf, readNeeds } from "./needs.ts";
import { Problem, toProblem } from "./problem.ts";
import * as services from "./services.ts";
import * as signin from "./signin.ts";
import * as site from "./site.ts";

/**
 * What an app needs outside this computer. The AI can only edit the list of needs, `hewr.json`. This file compares it with what
 * exists and shows the difference. What is missing is made when the app goes online, after a yes; nothing that holds
 * people's information is ever deleted unless they chose it by name.
 */

type Target = site.Target;
const holdsData = (id: string) => KINDS[kindOf(id)].holdsData;

/* ---------- what exists ---------- */

const folder = (project: Target) => join(dataDir, "parts", project.id);
/** Our names are fixed per app, which is what makes an interrupted creation findable afterwards. */
const prefixOf = (project: Target) => `hewr-${site.nameFor(project)}-`;

/** What an app has in the account, whether it is online, and what the Keeper knows about it. */
const everything = Effect.fnUntraced(function* (project: Target, connection: cloudflare.Connection) {
  const prefix = prefixOf(project);
  const [found, scripts] = yield* Effect.all([cloudflare.list(connection, prefix), cloudflare.scripts(connection)], { concurrency: "unbounded" });
  const kept = keeper.isThere(scripts) ? yield* keeper.talk<keeper.Overview>(connection, site.nameFor(project), null, "overview") : keeper.NOTHING;
  const cloud: site.Cloud = new Map(kept.databases.map((key) => [idOf("database", key), site.IN_KEEPER]));
  for (const { kind, name, cloudId } of found) {
    const key = name.slice(prefix.length);
    if (KEY.test(key) && !cloud.has(idOf(kind, key))) cloud.set(idOf(kind, key), cloudId);
  }
  return { cloud, online: site.find(project, scripts), kept };
});

/** Another account must not look like everything was deleted. */
const sameAccount = (project: Target, connection: cloudflare.Connection) => {
  const account = site.recorded(project)?.account ?? connection.account;
  return account === connection.account ? Effect.void : Effect.fail(new Problem("This app is in a different Cloudflare account. Connect that one to see or change it.", `recorded in ${account}`));
};

/* ---------- history ---------- */

const logFile = (project: Target) => join(folder(project), "log.jsonl");
function log(project: Target, text: string, detail: string | null = null) {
  mkdirSync(folder(project), { recursive: true });
  appendFileSync(logFile(project), `${JSON.stringify({ at: Date.now(), text, detail } satisfies PartsLogEntry)}\n`);
}
export function history(project: Target): PartsLogEntry[] {
  if (!existsSync(logFile(project))) return [];
  return readFileSync(logFile(project), "utf8")
    .trimEnd()
    .split("\n")
    .slice(-30)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as PartsLogEntry];
      } catch {
        return []; // A line cut short by a crash.
      }
    })
    .reverse();
}

/* ---------- what the user sees and does ---------- */

/** Waiting for a yes. Only in memory: after a restart the user is shown a fresh one. */
type Waiting = { plan: PartsPlan; account: string; carryOut: (connection: cloudflare.Connection) => Effect.Effect<void, Problem> };
const plans = new Map<string, Waiting>();
const propose = (project: Target, account: string, plan: Omit<PartsPlan, "id">, carryOut: Waiting["carryOut"]) => {
  const next = { id: randomUUID(), ...plan };
  plans.set(project.id, { plan: next, account, carryOut });
  return next;
};
const busy = new Set<string>();

/** Anything that went wrong, expected or not, as something to show. */
const shown = (cause: Cause.Cause<Problem>) => toProblem(Cause.squash(cause));

/** Never fails: whatever goes wrong is part of what is shown. */
export const status = Effect.fnUntraced(function* (project: Target, earlier: PartsProblem | null = null) {
  let problem = earlier;
  let needs = new Map<string, Need>();
  let cloud: site.Cloud | null = null;
  let online: site.Online | null | undefined;
  let using: PartsView["services"] = [];
  let timed: PartsView["schedules"] = [];
  let moments: PartsView["moments"] = [];
  yield* Effect.gen(function* () {
    needs = yield* readNeeds(project.path);
    const record = site.recorded(project);
    const there = record && !record.offline ? undefined : null;
    using = yield* services.view(project, null, there);
    timed = yield* site.schedules(project, null, there, null);
    // An app that needs nothing costs nothing: no request is made for it.
    if (!cloudflare.connection() || !(needs.size || existsSync(folder(project)))) return;
    const connection = yield* cloudflare.current;
    if (connection) {
      yield* sameAccount(project, connection);
      const all = yield* everything(project, connection);
      ({ cloud, online } = all);
      if (online) moments = [...new Map(all.kept.moments.map(({ at, what }) => [at, { at, what }])).values()].filter(({ at }) => at > Date.now() - site.KEPT_FOR).reverse();
      if (using.length) using = yield* services.view(project, connection, online, all.kept);
      if (timed.length) timed = yield* site.schedules(project, connection, online, cloud);
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        problem ??= shown(cause);
      }),
    ),
  );
  const view: PartsView = { account: cloudflare.connection()?.name ?? null, parts: partsOf(project, needs, cloud, online), services: using, schedules: timed, moments, site: yield* site.view(project, online), busy: busy.has(project.id), plan: null, problem };
  return view;
});

function partsOf(project: Target, needs: Map<string, Need>, cloud: site.Cloud | null, online?: site.Online | null): Part[] {
  const stateOf = (id: string): Part["state"] => {
    if (!cloud) return site.recorded(project) ? "unknown" : "new";
    if (!cloud.has(id)) return online?.uses.has(id) ? "missing" : "new";
    if (needs.has(id)) return online || !holdsData(id) ? "working" : "resting";
    if (online?.uses.has(id)) return "online";
    return holdsData(id) ? "unused" : "leaving";
  };
  return [...new Set([...needs.keys(), ...(cloud?.keys() ?? [])])].map((id) => ({ id, kind: kindOf(id), name: nameOf(id, needs), state: stateOf(id) }));
}

const readOld = (project: Target) => {
  const file = join(folder(project), "terraform.tfstate");
  return existsSync(file) ? readFileSync(file, "utf8") : "";
};
/** Whether removing the app from Hewr could leave something in the user's account that nobody would find again. */
export const mayBeOnline = (project: Target) =>
  Effect.gen(function* () {
    if (!existsSync(folder(project))) return false; // Nothing was ever made for it.
    // Nobody can look, so go by what is noted here, or was by an older Hewr.
    if (!cloudflare.connection()) return site.recorded(project) !== null || /cloudflare_/.test(readOld(project));
    const { parts, problem, site: online } = yield* status(project);
    return problem !== null || (online !== null && online.state !== "missing") || parts.some(({ state }) => state !== "new" && state !== "missing");
  });

/** `long`: whoever leaves the page meanwhile and comes back is told that it is going on. */
const exclusive = (project: Target, work: Effect.Effect<PartsPlan | null, Problem>, long = false): Effect.Effect<PartsView> =>
  Effect.suspend(() => {
    if (busy.has(project.id)) return status(project, { text: "Hewr is already working on this.", detail: "" });
    busy.add(project.id);
    if (long) emit(project.id, { t: "parts" });
    const over = Effect.sync(() => {
      busy.delete(project.id);
      if (long) emit(project.id, { t: "parts" });
    });
    return work.pipe(
      Effect.ensuring(over),
      Effect.flatMap((plan) => Effect.map(status(project), (view) => ({ ...view, plan }))),
      Effect.catchCause((cause) => {
        const problem = shown(cause);
        log(project, problem.text, problem.detail || null);
        return status(project, problem);
      }),
    );
  });

/** Says what deleting these would do. Changes nothing. Whatever the app online uses is left out, however it was asked for. */
export const plan = (project: Target, remove: readonly string[]) =>
  exclusive(
    project,
    Effect.gen(function* () {
      plans.delete(project.id);
      const needs = yield* readNeeds(project.path);
      const connection = yield* cloudflare.current;
      if (!connection) return yield* new Problem("Connect your Cloudflare account first.");
      yield* sameAccount(project, connection);
      const { cloud, online } = yield* everything(project, connection);
      const chosen = [...new Set(remove)].filter((id) => cloud.has(id) && !online?.uses.has(id) && !(online && needs.has(id)));
      if (!chosen.length) return null;
      const changes = chosen.map((id) => ({
        id,
        title: holdsData(id) ? `Delete ${nameOf(id, needs)} for good` : `Remove ${nameOf(id, needs)}`,
        effect: holdsData(id) ? "Everything in it is deleted. This can’t be undone, not even by going back to an earlier version." : "Your app no longer uses it. Messages still waiting in it are lost.",
        cost: "Nothing more to pay for it.",
        danger: holdsData(id),
      }));
      const approve = changes.some((change) => change.danger) ? "Delete for good" : "Remove it";
      return propose(project, connection.account, { about: "parts", approve, changes }, Effect.fnUntraced(function* (to) {
        const now = yield* everything(project, to);
        for (const id of chosen) {
          const place = now.cloud.get(id);
          if (!place) continue; // Already gone.
          if (now.online?.uses.has(id)) return yield* new Problem("Hewr stopped, because your app online started using this. Nothing more was deleted.");
          if (place === site.IN_KEEPER) {
            yield* keeper.talk(to, site.nameFor(project), keyOf(id), "erase");
            yield* keeper.talk(to, site.nameFor(project), null, "has", keyOf(id), false);
          } else yield* cloudflare.unmake(to, kindOf(id), place);
        }
      }));
    }),
  );

/** Build the app as it is now and work out what putting it online means, or say what taking it offline does. Changes nothing. */
export const planSite = (project: Target, offline: boolean) =>
  exclusive(
    project,
    Effect.gen(function* () {
      plans.delete(project.id);
      const connection = yield* cloudflare.current;
      if (!connection) return yield* new Problem("Connect your Cloudflare account first.");
      mkdirSync(folder(project), { recursive: true });
      yield* sameAccount(project, connection);
      const { cloud, online, kept } = yield* everything(project, connection);
      if (offline) {
        if (!online) return yield* new Problem("Your app is not online.");
        // Connected before there was a Keeper: those keys are in the app itself, and go with it.
        const inApp = (yield* cloudflare.secrets(connection, online.script)).some((name) => !kept.services.some((one) => one.names.includes(name) || name in one.open));
        const change = {
          id: "site",
          title: "Take your app offline",
          effect: `The link stops working for everyone. What people saved in it is kept, and you can put it online again.${inApp ? " Services like WhatsApp then have to be connected again." : ""}`,
          cost: "Nothing more to pay for the app itself.",
          danger: true,
        };
        return propose(project, connection.account, { about: "site", approve: "Take it offline", changes: [change] }, (to) => site.takeDown(project, to, online, cloud));
      }
      const { ready, changes } = yield* site.prepare(project, connection, cloud, online);
      const approve = changes.some((change) => change.danger) ? "Go ahead anyway" : online ? "Update it" : "Put it online";
      return propose(project, connection.account, { about: "site", approve, changes }, (to) => site.release(project, to, ready, cloud));
    }),
  );

/** Say what going back to a moment means, for the app online and for what people saved in it. Changes nothing yet. */
export const planBack = (project: Target, at: number) =>
  exclusive(
    project,
    Effect.gen(function* () {
      plans.delete(project.id);
      const connection = yield* cloudflare.current;
      if (!connection) return yield* new Problem("Connect your Cloudflare account first.");
      yield* sameAccount(project, connection);
      const { cloud, online, kept } = yield* everything(project, connection);
      const back = kept.moments.filter((one) => one.at === at && at > Date.now() - site.KEPT_FOR && cloud.has(idOf("database", one.key)));
      if (!online || !back[0]) return yield* new Problem("Hewr can’t go back to that moment any more.");
      const { ready, changes } = yield* site.prepare(project, connection, cloud, online, back[0].sha);
      // What its steps do is of no interest: right after them, everything becomes what it was then.
      const others = changes.slice(1).filter(({ id }) => !back.some(({ key }) => id === `steps.${idOf("database", key)}`));
      const change = {
        id: "site",
        title: `Go back to ${new Date(at).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}`,
        effect: `The version from then is put back online. What people saved in ${back.map(({ key }) => nameOf(idOf("database", key), new Map())).join(" and ")} becomes what it was at that moment: anything added or changed since is taken out. If you change your mind, you can go forward again the same way, for 30 days. Your app here in Hewr stays as it is.`,
        cost: "No change in cost.",
        danger: true,
      };
      return propose(project, connection.account, { about: "site", approve: "Go back", changes: [change, ...others] }, (to) => site.release(project, to, ready, cloud, back));
    }),
  );

/** Do exactly what was approved: the saved plan, or the build that was made for it. */
export const apply = (project: Target, planId: string) =>
  exclusive(
    project,
    Effect.gen(function* () {
      const approved = plans.get(project.id);
      plans.delete(project.id);
      const connection = yield* cloudflare.current;
      if (approved?.plan.id !== planId || approved.account !== connection?.account) {
        return yield* new Problem("Things changed since you looked. Please check the changes again.");
      }
      const titles = approved.plan.changes.map((c) => c.title).join(", ");
      log(project, `Started: ${titles}`);
      yield* approved.carryOut(connection);
      log(project, `Done: ${titles}`);
      return null;
    }),
    true,
  );

type Where = services.Place["where"];
/** Give the app the keys of a service, or take them away. Works at once, also for the version that is online. `connectionsSince` reads what is noted. */
const change = (project: Target, where: Where, work: (place: services.Place) => Effect.Effect<string, Problem>) =>
  exclusive(
    project,
    Effect.gen(function* () {
      if (where === "preview") log(project, yield* work({ where }));
      else {
        const connection = yield* cloudflare.current;
        if (!connection) return yield* new Problem("Connect your Cloudflare account first.");
        yield* sameAccount(project, connection);
        const { online } = yield* everything(project, connection);
        if (!online) return yield* new Problem("Put your app online first, then connect this.");
        log(project, yield* work({ where, connection, online, app: site.nameFor(project) }));
      }
      return null;
    }),
  );
export const connectService = (project: Target, key: string, where: Where, values: { readonly [name: string]: string }) =>
  change(project, where, (place) => services.connect(project, key, values, place));
export const disconnectService = (project: Target, key: string, where: Where) => change(project, where, (place) => services.disconnect(project, key, place));

export const limitService = (project: Target, key: string, perDay: number) => change(project, "online", (place) => services.limit(project, key, perDay, place));

/** The app is leaving Hewr, and nothing it had is left in the account. The keys go too. */
export const leave = (project: Target) =>
  Effect.gen(function* () {
    const connection = yield* cloudflare.current;
    if (!connection || !existsSync(folder(project)) || site.recorded(project)?.account === undefined) return;
    if (keeper.isThere(yield* cloudflare.scripts(connection))) yield* keeper.talk(connection, site.nameFor(project), null, "erase");
  }).pipe(Effect.ignore);

/** Which services were connected or disconnected after a moment, for the AI. Not whose account it is: that is nobody's business. */
export const connectionsSince = (project: Target, moment: number) =>
  history(project)
    .filter(({ at, text }) => at > moment && /^(Connected|Disconnected) /.test(text))
    .reverse()
    .map(({ text }) => text.replace(/ \(.*\)/, ""));

/** Connecting may show another account's name, so the answer is a fresh look. */
export const connect = (project: Target, token: string) =>
  cloudflare.connect(token).pipe(
    Effect.andThen(status(project)),
    Effect.catchCause((cause) => status(project, shown(cause))),
  );

/** The same, on Cloudflare's own page in the browser. Stopping it is not a problem to report. */
export const signIn = (project: Target, open: (url: string) => void) =>
  signin.signIn(open).pipe(
    Effect.andThen(status(project)),
    Effect.catchCause((cause) => status(project, shown(cause))),
  );

export const disconnect = (project: Target) =>
  Effect.suspend(() => {
    // Signing out would cut off a change half way.
    if (busy.size) return status(project, { text: "Hewr is still making a change. Disconnect when that’s done.", detail: "" });
    signin.cancel();
    cloudflare.disconnect();
    return status(project);
  });
