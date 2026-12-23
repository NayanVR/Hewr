import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Part, type PartChange, type PartKind, partKind, type PartsLogEntry, type PartsPlan, type PartsProblem, type PartsView } from "@hewr/contracts";
import * as z from "zod";
import * as cloudflare from "./cloudflare.ts";
import type { ProjectRow } from "./db.ts";
import { dataDir } from "./env.ts";
import { Problem, toProblem } from "./problem.ts";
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
const needsFile = z.object({
  needs: z
    .record(z.string().regex(KEY), z.object({ type: partKind, label: z.string().trim().min(1).max(40).optional() }))
    .refine((needs) => Object.keys(needs).length <= 20, "At most 20 parts"),
});

type Need = { kind: PartKind; key: string; label?: string | undefined };
const idOf = (kind: PartKind, key: string) => `${kind}.${key}`;

/** No file means no needs. An unreadable file must never mean that: it would propose removing things. */
function readNeeds(path: string): Map<string, Need> {
  const file = join(path, "hewr.json");
  if (!existsSync(file)) return new Map();
  let detail: string;
  try {
    const parsed = needsFile.safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (parsed.success) {
      return new Map(Object.entries(parsed.data.needs).map(([key, n]) => [idOf(n.type, key), { kind: n.type, key, label: n.label }]));
    }
    detail = z.prettifyError(parsed.error);
  } catch (error) {
    detail = String(error);
  }
  throw new Problem("Hewr can’t read the list of what this app needs, so it won’t change anything.", `hewr.json: ${detail}`);
}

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
      const kind = partKind.options.find((k) => KINDS[k].type === resource.type);
      if (kind && resource.instances.length) recorded.set(idOf(kind, resource.name), { account: resource.instances[0].attributes.account_id });
    }
    return recorded;
  } catch {
    return null;
  }
}

async function look(project: Target, connection: cloudflare.Connection) {
  const prefix = prefixOf(project);
  const cloud = new Map<string, string>();
  for (const { kind, name, cloudId } of await cloudflare.list(connection, prefix)) {
    const key = name.slice(prefix.length);
    if (KEY.test(key) && !cloud.has(idOf(kind, key))) cloud.set(idOf(kind, key), cloudId);
  }
  return cloud;
}

function sameAccount(recorded: Recorded, connection: cloudflare.Connection) {
  for (const { account } of recorded.values()) {
    if (account !== connection.account) {
      throw new Problem("This app’s parts are in a different Cloudflare account. Connect that one to see or change them.", `recorded in ${account}`);
    }
  }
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
    const kind = partKind.options.find((k) => KINDS[k].type === type);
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

/** Never throws: whatever goes wrong is part of what is shown. */
export async function status(project: Target, earlier: PartsProblem | null = null): Promise<PartsView> {
  const connection = cloudflare.connection();
  const view: PartsView = { account: connection?.name ?? null, toolsReady: toolsReady(), parts: [], plan: null, problem: earlier };
  let needs = new Map<string, Need>();
  let recorded: Recorded = new Map();
  let cloud: Map<string, string> | null = null;
  try {
    recorded = readRecord(project) ?? recorded;
    needs = readNeeds(project.path);
    // An app that needs nothing costs nothing: no request is made for it.
    if (connection && (needs.size || existsSync(folder(project)))) {
      sameAccount(recorded, connection);
      cloud = await look(project, connection);
    }
  } catch (error) {
    view.problem ??= toProblem(error);
  }
  const stateOf = (id: string): Part["state"] => {
    if (!cloud) return recorded.has(id) ? "unknown" : "new";
    if (!needs.has(id)) return holdsData(id) ? "unused" : "leaving";
    if (cloud.has(id)) return recorded.has(id) ? "working" : "unfinished";
    return recorded.has(id) ? "missing" : "new";
  };
  for (const id of new Set([...needs.keys(), ...recorded.keys(), ...(cloud?.keys() ?? [])])) {
    if (cloud && !needs.has(id) && !cloud.has(id)) continue; // Not needed and already gone.
    view.parts.push({ id, kind: kindOf(id), name: nameOf(id, needs), state: stateOf(id) });
  }
  return view;
}

async function exclusive(project: Target, work: () => Promise<PartsPlan | null>): Promise<PartsView> {
  if (busy.has(project.id)) return status(project, { text: "Hewr is already working on this.", detail: "" });
  busy.add(project.id);
  try {
    const plan = await work();
    return { ...(await status(project)), plan };
  } catch (error) {
    const problem = toProblem(error);
    log(project, problem.text, problem.detail || null);
    return await status(project, problem);
  } finally {
    busy.delete(project.id);
  }
}

/** Work out what would change. Changes nothing. `remove` names unused parts whose data the user chose to delete. */
export const plan = (project: Target, remove: string[] = []) =>
  exclusive(project, async () => {
    plans.delete(project.id);
    const needs = readNeeds(project.path);
    const connection = cloudflare.connection();
    if (!connection) throw new Problem("Connect your Cloudflare account first.");
    await prepareTools();

    const cwd = folder(project);
    mkdirSync(cwd, { recursive: true });
    let recorded = readRecord(project);
    if (!recorded) {
      renameSync(stateFile(project), `${stateFile(project)}.unreadable-${Date.now()}`);
      recorded = new Map();
    }
    sameAccount(recorded, connection);
    const cloud = await look(project, connection);

    const deleting = new Set(remove.filter((id) => partKind.safeParse(kindOf(id)).success && !needs.has(id) && cloud.has(id) && recorded.has(id)));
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
    await tofu(cwd, connection.token, ["plan", "-no-color", "-out=plan.bin"], failed);
    const steps = checkPlan(JSON.parse(await tofu(cwd, connection.token, ["show", "-json", "plan.bin"], failed)), { keep, remove: deleting });
    if (!steps.length) return null;
    const next = { id: randomUUID(), changes: steps.map((step) => wording(step, nameOf(step.id, needs), recorded.has(step.id))) };
    plans.set(project.id, next);
    return next;
  });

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
  exclusive(project, async () => {
    const approved = plans.get(project.id);
    plans.delete(project.id);
    const connection = cloudflare.connection();
    if (approved?.id !== planId || !connection) throw new Problem("Things changed since you looked. Please check the changes again.");
    const cwd = folder(project);
    const titles = approved.changes.map((c) => c.title).join(", ");
    log(project, `Started: ${titles}`);
    try {
      await tofu(cwd, connection.token, ["apply", "-no-color", "plan.bin"], "The change didn’t finish. Check again to see where things stand and carry on.");
      log(project, `Done: ${titles}`);
    } finally {
      rmSync(join(cwd, "plan.bin"), { force: true });
    }
    return null;
  });

/** Connecting may show another account's name, so the answer is a fresh look. */
export async function connect(project: Target, token: string) {
  try {
    await cloudflare.connect(token);
  } catch (error) {
    return status(project, toProblem(error));
  }
  return status(project);
}
