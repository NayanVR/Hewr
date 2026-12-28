import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Part, type PartChange, PartKind, type PartsLogEntry, type PartsPlan, type PartsProblem, type PartsView } from "@hewr/contracts";
import { Cause, Effect } from "effect";
import * as cloudflare from "./cloudflare.ts";
import { dataDir } from "./env.ts";
import { idOf, KEY, keyOf, kindOf, type Need, nameOf, readNeeds } from "./needs.ts";
import { explain, Problem, toProblem } from "./problem.ts";
import * as services from "./services.ts";
import * as signin from "./signin.ts";
import * as site from "./site.ts";
import { CONFIG, prepareTools, tofu, toolsReady, writeLock } from "./tofu.ts";

/**
 * What an app needs outside this computer. The AI can only edit the list of needs, `hewr.json`. This file compares it
 * with what exists, has OpenTofu plan the difference, refuses any plan that touches data without the user's say, and
 * applies exactly the plan they approved.
 */

type Target = site.Target;

/* ---------- what each kind is ---------- */

// Prices checked 2026-12-23 on developers.cloudflare.com (d1, r2 and queues pricing).
const KINDS: Record<PartKind, { type: string; nameField: string; holdsData: boolean; importId: (account: string, id: string) => string; what: string; cost: string }> = {
  database: {
    type: "cloudflare_d1_database",
    nameField: "name",
    holdsData: true,
    importId: (account, id) => `${account}/${id}`,
    what: "A place in your Cloudflare account to keep your app’s information.",
    cost: "Free up to 5 GB and 100,000 saves a day. On Cloudflare’s free plan it stops there instead of billing you. The paid plan has more room, from $5 a month.",
  },
  files: {
    type: "cloudflare_r2_bucket",
    nameField: "name",
    holdsData: true,
    importId: (account, id) => `${account}/${id}/default`,
    what: "A place in your Cloudflare account to keep photos and files.",
    cost: "Free up to 10 GB, then about $0.02 a month for each extra GB. Cloudflare asks for a card first.",
  },
  queue: {
    type: "cloudflare_queue",
    nameField: "queue_name",
    holdsData: false,
    importId: (account, id) => `${account}/${id}`,
    what: "A waiting line, so nothing gets lost when your app is busy.",
    cost: "Free for about 3,000 messages a day. More needs Cloudflare’s paid plan, from $5 a month.",
  },
};
const kindOfType = (type: string) => PartKind.literals.find((kind) => KINDS[kind].type === type);
const addressOf = (id: string) => `${KINDS[kindOf(id)].type}.${keyOf(id)}`;
const holdsData = (id: string) => KINDS[kindOf(id)].holdsData;

/* ---------- what exists ---------- */

const folder = (project: Target) => join(dataDir, "parts", project.id);
/** Our names are fixed per app, which is what makes an interrupted creation findable afterwards. */
const prefixOf = (project: Target) => `hewr-${project.id.replaceAll("-", "").slice(0, 12)}-`;

type Recorded = Map<string, { account: string }>;
const stateFile = (project: Target) => join(folder(project), "terraform.tfstate");

/** OpenTofu's own record. Losing it is survivable, because everything can be found again by name. */
function readRecord(project: Target): Recorded | null {
  const file = stateFile(project);
  if (!existsSync(file)) return new Map();
  try {
    // ponytail: reads the state file directly (format 4, engine version pinned); `tofu show -json` is 0.3 s slower.
    const state = JSON.parse(readFileSync(file, "utf8"));
    const recorded: Recorded = new Map();
    for (const resource of state.resources) {
      const kind = kindOfType(resource.type);
      if (kind && resource.instances.length) recorded.set(idOf(kind, resource.name), { account: resource.instances[0].attributes.account_id });
    }
    return recorded;
  } catch {
    return null;
  }
}

const look = Effect.fnUntraced(function* (project: Target, connection: cloudflare.Connection) {
  const prefix = prefixOf(project);
  const cloud = new Map<string, string>();
  for (const { kind, name, cloudId } of yield* cloudflare.list(connection, prefix)) {
    const key = name.slice(prefix.length);
    if (KEY.test(key) && !cloud.has(idOf(kind, key))) cloud.set(idOf(kind, key), cloudId);
  }
  return cloud;
});

/** The parts, and the app itself. */
const everything = (project: Target, connection: cloudflare.Connection) =>
  Effect.all([look(project, connection), existsSync(folder(project)) ? site.find(project, connection) : Effect.succeed(null)], { concurrency: "unbounded" });

function sameAccount(project: Target, recorded: Recorded, connection: cloudflare.Connection) {
  const online = site.recorded(project);
  for (const { account } of [...recorded.values(), ...(online ? [online] : [])]) {
    if (account !== connection.account) {
      return Effect.fail(
        new Problem("This app is in a different Cloudflare account. Connect that one to see or change it.", `recorded in ${account}`),
      );
    }
  }
  return Effect.void;
}

/* ---------- the check on every plan ---------- */

type Action = "add" | "finish" | "adjust" | "delete";

/**
 * The one gate between a plan and someone's data. Allows only what was asked for, by name; anything else, including
 * every "replace", stops the whole plan. OpenTofu's own prevent_destroy is not enough: it vanishes with the entry.
 */
export function checkPlan(plan: any, allowed: { keep: Set<string>; remove: Set<string> }): { id: string; action: Action }[] {
  if (!String(plan?.format_version).startsWith("1.") || plan.errored === true) throw new Problem(REFUSED, "The plan is not in a form Hewr knows.");
  const steps: { id: string; action: Action }[] = [];
  for (const { type, name, change } of plan.resource_changes ?? []) {
    const kind = kindOfType(type);
    const id = kind && idOf(kind, name);
    const does = [...(change?.actions ?? [])].join("+");
    if (id && allowed.keep.has(id)) {
      if (change.importing && (does === "no-op" || does === "update")) steps.push({ id, action: "finish" });
      else if (does === "create") steps.push({ id, action: "add" });
      else if (does === "update") steps.push({ id, action: "adjust" });
      else if (does !== "no-op" && does !== "read") throw new Problem(REFUSED, `${type}.${name}: ${does}`);
    } else if (id && allowed.remove.has(id) && does === "delete") steps.push({ id, action: "delete" });
    else throw new Problem(REFUSED, `${type}.${name}: ${does}`);
  }
  return steps;
}
const REFUSED = "Hewr stopped, because this change could have deleted something you didn’t ask to delete. Nothing was changed.";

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
  let recorded: Recorded = new Map();
  let cloud: Map<string, string> | null = null;
  let online: site.Online | null | undefined;
  let using: PartsView["services"] = [];
  let timed: PartsView["schedules"] = [];
  yield* Effect.gen(function* () {
    recorded = readRecord(project) ?? recorded;
    needs = yield* readNeeds(project.path);
    const there = site.recorded(project) ? undefined : null;
    using = yield* services.view(project, null, there);
    timed = yield* site.schedules(project, null, there, null);
    // An app that needs nothing costs nothing: no request is made for it.
    if (!cloudflare.connection() || !(needs.size || existsSync(folder(project)))) return;
    const connection = yield* cloudflare.current;
    if (connection) {
      yield* sameAccount(project, recorded, connection);
      [cloud, online] = yield* everything(project, connection);
      if (using.length) using = yield* services.view(project, connection, online);
      if (timed.length) timed = yield* site.schedules(project, connection, online, cloud);
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        problem ??= shown(cause);
      }),
    ),
  );
  const view: PartsView = { account: cloudflare.connection()?.name ?? null, toolsReady: toolsReady(), parts: partsOf(needs, recorded, cloud, online), services: using, schedules: timed, site: yield* site.view(project, online), plan: null, problem };
  return view;
});

function partsOf(needs: Map<string, Need>, recorded: Recorded, cloud: Map<string, string> | null, online?: site.Online | null): Part[] {
  const parts: Part[] = [];
  const stateOf = (id: string): Part["state"] => {
    if (!cloud) return recorded.has(id) ? "unknown" : "new";
    if (!needs.has(id) && online?.uses.has(id)) return "online";
    if (!needs.has(id)) return holdsData(id) ? "unused" : "leaving";
    if (cloud.has(id)) return recorded.has(id) ? "working" : "unfinished";
    return recorded.has(id) ? "missing" : "new";
  };
  for (const id of new Set([...needs.keys(), ...recorded.keys(), ...(cloud?.keys() ?? [])])) {
    if (cloud && !needs.has(id) && !cloud.has(id)) continue; // Not needed and already gone.
    parts.push({ id, kind: kindOf(id), name: nameOf(id, needs), state: stateOf(id) });
  }
  return parts;
}

/** Whether removing the app from Hewr could leave something in the user's account that nobody would find again. */
export const mayBeOnline = (project: Target) =>
  Effect.gen(function* () {
    if (!existsSync(folder(project))) return false; // Nothing was ever made for it.
    if (!readRecord(project)) return true;
    const { parts, problem, site: online } = yield* status(project);
    return problem !== null || (online !== null && online.state !== "missing") || parts.some(({ state }) => state !== "new" && state !== "missing");
  });

const exclusive = (project: Target, work: Effect.Effect<PartsPlan | null, Problem>): Effect.Effect<PartsView> =>
  Effect.suspend(() => {
    if (busy.has(project.id)) return status(project, { text: "Hewr is already working on this.", detail: "" });
    busy.add(project.id);
    return work.pipe(
      Effect.flatMap((plan) => Effect.map(status(project), (view) => ({ ...view, plan }))),
      Effect.catchCause((cause) => {
        const problem = shown(cause);
        log(project, problem.text, problem.detail || null);
        return status(project, problem);
      }),
      Effect.ensuring(Effect.sync(() => busy.delete(project.id))),
    );
  });

/** Work out what would change. Changes nothing. `remove` names unused parts whose data the user chose to delete. */
export const plan = (project: Target, remove: readonly string[] = []) =>
  exclusive(
    project,
    Effect.gen(function* () {
      plans.delete(project.id);
      const needs = yield* readNeeds(project.path);
      const connection = yield* cloudflare.current;
      if (!connection) return yield* new Problem("Connect your Cloudflare account first.");
      yield* prepareTools;

      const cwd = folder(project);
      mkdirSync(cwd, { recursive: true });
      let recorded = readRecord(project);
      if (!recorded) {
        renameSync(stateFile(project), `${stateFile(project)}.unreadable-${Date.now()}`);
        recorded = new Map();
      }
      yield* sameAccount(project, recorded, connection);
      const [cloud, online] = yield* everything(project, connection);

      // What the version online uses stays until a version that doesn't has taken its place.
      const deleting = new Set(remove.filter((id) => !needs.has(id) && !online?.uses.has(id) && cloud.has(id) && recorded.has(id)));
      // Everything needed, plus everything that exists and may not go yet: data nobody chose to delete, and things
      // that must be put on record before they can be removed.
      const keep = new Set(needs.keys());
      for (const id of cloud.keys()) if (!deleting.has(id) && (holdsData(id) || !recorded.has(id) || online?.uses.has(id))) keep.add(id);
      for (const id of recorded.keys()) if (!keep.has(id) && !holdsData(id)) deleting.add(id);

      const resource: Record<string, Record<string, unknown>> = {};
      for (const id of keep) {
        const { type, nameField } = KINDS[kindOf(id)];
        (resource[type] ??= {})[keyOf(id)] = {
          account_id: connection.account,
          [nameField]: prefixOf(project) + keyOf(id),
          ...(holdsData(id) ? { lifecycle: { prevent_destroy: true } } : {}),
        };
      }
      const adopt = [...keep].filter((id) => cloud.has(id) && !recorded.has(id));
      writeLock(cwd);
      writeFileSync(
        join(cwd, "main.tf.json"),
        JSON.stringify({
          ...CONFIG,
          ...(keep.size ? { resource } : {}),
          ...(adopt.length
            ? { import: adopt.map((id) => ({ to: addressOf(id), id: KINDS[kindOf(id)].importId(connection.account, cloud.get(id)!) })) }
            : {}),
        }),
      );

      const failed = "Hewr couldn’t work out the change. Nothing was changed.";
      yield* tofu(cwd, connection.token, ["plan", "-no-color", "-out=plan.bin"], failed);
      const planned = yield* tofu(cwd, connection.token, ["show", "-json", "plan.bin"], failed);
      const steps = yield* Effect.try({
        try: () => checkPlan(JSON.parse(planned), { keep, remove: deleting }),
        catch: (error) => (error instanceof Problem ? error : explain(String(error), failed)),
      });
      if (!steps.length) return null;
      const changes = steps.map((step) => wording(step, nameOf(step.id, needs), recorded.has(step.id)));
      const approve = changes.some((change) => change.danger) ? "Delete for good" : "Make these changes";
      return propose(project, connection.account, { about: "parts", approve, changes }, ({ token }) =>
        tofu(cwd, token, ["apply", "-no-color", "plan.bin"], "The change didn’t finish. Check again to see where things stand and carry on.").pipe(
          Effect.ensuring(Effect.sync(() => rmSync(join(cwd, "plan.bin"), { force: true }))),
          Effect.asVoid,
        ),
      );
    }),
  );

function wording({ id, action }: { id: string; action: Action }, name: string, existed: boolean): PartChange {
  const { what, cost } = KINDS[kindOf(id)];
  const change = (title: string, effect: string, price: string, danger = false) => ({ id, title, effect, cost: price, danger });
  switch (action) {
    case "add":
      if (existed && holdsData(id)) {
        return change(`Add ${name} again, empty`, "The old one was deleted outside Hewr, along with everything in it. This adds a new one with nothing in it.", cost);
      }
      return change(existed ? `Add ${name} again` : `Add ${name}`, what, cost);
    case "finish":
      return change(`Finish adding ${name}`, "This was interrupted earlier. Hewr picks up the one already made instead of making a second.", cost);
    case "adjust":
      return change(`Correct ${name}`, "Its settings were changed outside Hewr. What’s in it stays.", "No change in cost.");
    case "delete":
      return holdsData(id)
        ? change(`Delete ${name} for good`, "Everything in it is deleted. This can’t be undone, not even by going back to an earlier version.", "Nothing more to pay for it.", true)
        : change(`Remove ${name}`, "Your app no longer uses it. Messages still waiting in it are lost.", "Nothing more to pay for it.");
  }
}

/** Build the app as it is now and work out what putting it online means, or say what taking it offline does. Changes nothing. */
export const planSite = (project: Target, offline: boolean) =>
  exclusive(
    project,
    Effect.gen(function* () {
      plans.delete(project.id);
      const connection = yield* cloudflare.current;
      if (!connection) return yield* new Problem("Connect your Cloudflare account first.");
      mkdirSync(folder(project), { recursive: true });
      yield* sameAccount(project, readRecord(project) ?? new Map(), connection);
      const [cloud, online] = yield* everything(project, connection);
      if (offline) {
        if (!online) return yield* new Problem("Your app is not online.");
        const keys = yield* cloudflare.secrets(connection, online.script);
        const change = {
          id: "site",
          title: "Take your app offline",
          effect: `The link stops working for everyone. What people saved in it is kept, and you can put it online again.${keys.length ? " Services like WhatsApp then have to be connected again." : ""}`,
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
        yield* sameAccount(project, readRecord(project) ?? new Map(), connection);
        const online = yield* site.find(project, connection);
        if (!online) return yield* new Problem("Put your app online first, then connect this.");
        log(project, yield* work({ where, connection, script: online.script }));
      }
      return null;
    }),
  );
export const connectService = (project: Target, key: string, where: Where, values: { readonly [name: string]: string }) =>
  change(project, where, (place) => services.connect(project, key, values, place));
export const disconnectService = (project: Target, key: string, where: Where) => change(project, where, (place) => services.disconnect(project, key, place));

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
