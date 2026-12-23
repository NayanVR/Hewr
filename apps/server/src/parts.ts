import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Part, type PartChange, PartKind, type PartsLogEntry, type PartsPlan, type PartsProblem, type PartsView } from "@hewr/contracts";
import { Cause, Effect, Schema } from "effect";
import * as cloudflare from "./cloudflare.ts";
import type { ProjectRow } from "./db.ts";
import { dataDir } from "./env.ts";
import { explain, Problem, toProblem } from "./problem.ts";
import { CONFIG, prepareTools, tofu, toolsReady, writeLock } from "./tofu.ts";

/**
 * What an app needs outside this computer. Claude can only edit the list of needs, `hewr.json`. This file compares it
 * with what exists, has OpenTofu plan the difference, refuses any plan that touches data without the user's say, and
 * applies exactly the plan they approved.
 */

type Target = Pick<ProjectRow, "id" | "path">;

/* ---------- the list ---------- */

// Also keeps `${…}` out of OpenTofu's files, where it would be run as an expression.
const KEY = /^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const NeedsFile = Schema.fromJsonString(
  Schema.Struct({
    needs: Schema.Record(
      Schema.String,
      Schema.Struct({ type: PartKind, label: Schema.optional(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(40))) }),
    ).check(
      // Checked here and not as a key type, so a bad name is an error. Skipped, it would look like something no longer needed.
      Schema.makeFilter((needs) => {
        const bad = Object.keys(needs).find((key) => !KEY.test(key));
        if (bad !== undefined) return `"${bad}" is not a name Hewr can use`;
        return Object.keys(needs).length <= 20 || "At most 20 parts";
      }),
    ),
  }),
);

type Need = { kind: PartKind; key: string; label?: string | undefined };
const idOf = (kind: PartKind, key: string) => `${kind}.${key}`;

/** No file means no needs. An unreadable file must never mean that: it would propose removing things. */
const readNeeds = Effect.fnUntraced(function* (path: string) {
  const file = join(path, "hewr.json");
  if (!existsSync(file)) return new Map<string, Need>();
  const { needs } = yield* Effect.try({ try: () => Schema.decodeUnknownSync(NeedsFile)(readFileSync(file, "utf8")), catch: String }).pipe(
    Effect.mapError((detail) => new Problem("Hewr can’t read the list of what this app needs, so it won’t change anything.", `hewr.json: ${detail}`)),
  );
  return new Map(Object.entries(needs).map(([key, n]): [string, Need] => [idOf(n.type, key), { kind: n.type, key, label: n.label }]));
});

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
const kindOf = (id: string) => id.slice(0, id.indexOf(".")) as PartKind;
const keyOf = (id: string) => id.slice(id.indexOf(".") + 1);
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

function sameAccount(recorded: Recorded, connection: cloudflare.Connection) {
  for (const { account } of recorded.values()) {
    if (account !== connection.account) {
      return Effect.fail(
        new Problem("This app’s parts are in a different Cloudflare account. Connect that one to see or change them.", `recorded in ${account}`),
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

const nameOf = (id: string, needs: Map<string, Need>) => {
  const plain = needs.get(id)?.label ?? keyOf(id).replaceAll("-", " ");
  return plain.charAt(0).toUpperCase() + plain.slice(1);
};

/** Approved plans live only in memory: after a restart the user is shown a fresh one. */
const plans = new Map<string, PartsPlan>();
const busy = new Set<string>();

/** Anything that went wrong, expected or not, as something to show. */
const shown = (cause: Cause.Cause<Problem>) => toProblem(Cause.squash(cause));

/** Never fails: whatever goes wrong is part of what is shown. */
export const status = Effect.fnUntraced(function* (project: Target, earlier: PartsProblem | null = null) {
  const connection = cloudflare.connection();
  let problem = earlier;
  let needs = new Map<string, Need>();
  let recorded: Recorded = new Map();
  let cloud: Map<string, string> | null = null;
  yield* Effect.gen(function* () {
    recorded = readRecord(project) ?? recorded;
    needs = yield* readNeeds(project.path);
    // An app that needs nothing costs nothing: no request is made for it.
    if (connection && (needs.size || existsSync(folder(project)))) {
      yield* sameAccount(recorded, connection);
      cloud = yield* look(project, connection);
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        problem ??= shown(cause);
      }),
    ),
  );
  const view: PartsView = { account: connection?.name ?? null, toolsReady: toolsReady(), parts: partsOf(needs, recorded, cloud), plan: null, problem };
  return view;
});

function partsOf(needs: Map<string, Need>, recorded: Recorded, cloud: Map<string, string> | null): Part[] {
  const parts: Part[] = [];
  const stateOf = (id: string): Part["state"] => {
    if (!cloud) return recorded.has(id) ? "unknown" : "new";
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
      const connection = cloudflare.connection();
      if (!connection) return yield* new Problem("Connect your Cloudflare account first.");
      yield* prepareTools;

      const cwd = folder(project);
      mkdirSync(cwd, { recursive: true });
      let recorded = readRecord(project);
      if (!recorded) {
        renameSync(stateFile(project), `${stateFile(project)}.unreadable-${Date.now()}`);
        recorded = new Map();
      }
      yield* sameAccount(recorded, connection);
      const cloud = yield* look(project, connection);

      const deleting = new Set(remove.filter((id) => !needs.has(id) && cloud.has(id) && recorded.has(id)));
      // Everything needed, plus everything that exists and may not go yet: data nobody chose to delete, and things
      // that must be put on record before they can be removed.
      const keep = new Set(needs.keys());
      for (const id of cloud.keys()) if (!deleting.has(id) && (holdsData(id) || !recorded.has(id))) keep.add(id);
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
      const next = { id: randomUUID(), changes: steps.map((step) => wording(step, nameOf(step.id, needs), recorded.has(step.id))) };
      plans.set(project.id, next);
      return next;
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

/** Do exactly what was approved. If anything moved since, OpenTofu refuses the saved plan. */
export const apply = (project: Target, planId: string) =>
  exclusive(
    project,
    Effect.gen(function* () {
      const approved = plans.get(project.id);
      plans.delete(project.id);
      const connection = cloudflare.connection();
      if (approved?.id !== planId || !connection) return yield* new Problem("Things changed since you looked. Please check the changes again.");
      const cwd = folder(project);
      const titles = approved.changes.map((c) => c.title).join(", ");
      log(project, `Started: ${titles}`);
      yield* tofu(
        cwd,
        connection.token,
        ["apply", "-no-color", "plan.bin"],
        "The change didn’t finish. Check again to see where things stand and carry on.",
      ).pipe(Effect.ensuring(Effect.sync(() => rmSync(join(cwd, "plan.bin"), { force: true }))));
      log(project, `Done: ${titles}`);
      return null;
    }),
  );

/** Connecting may show another account's name, so the answer is a fresh look. */
export const connect = (project: Target, token: string) =>
  cloudflare.connect(token).pipe(
    Effect.andThen(status(project)),
    Effect.catchCause((cause) => status(project, shown(cause))),
  );
