import type { NeedChange } from "@hewr/contracts";
import { Effect } from "effect";
import { readSteps, type Step, type Timed } from "../runtime/server.mjs";
import type { ProjectRow } from "./db.ts";
import { keyOf, kindOf, nameOf, type Need, readNeeds, readSchedules, readServices } from "./needs.ts";
import { isRisky } from "./rehearse.ts";
import { labelOf } from "./services.ts";
import { recorded } from "./site.ts";

/**
 * What a finished message changed about what the app needs, for a card in the chat that caused it. Hewr works it out from the
 * app itself, so it does not depend on the AI saying so. How things stand now is not in here: the screen looks that up.
 */

type Wants = { needs: Map<string, Need>; services: Map<string, string>; schedules: Map<string, Timed>; steps: Map<string, Step[]> };

/** Null when the list can't be read: the Online page says so, and guessing here would announce things that aren't true. */
export const wantsOf = (path: string): Effect.Effect<Wants | null> =>
  Effect.gen(function* () {
    const needs = yield* readNeeds(path);
    const services = new Map([...(yield* readServices(path))].map(([key, wanted]) => [key, labelOf(key, wanted)]));
    const schedules = new Map((yield* readSchedules(path)).all.map((one) => [one.key, one]));
    const databases = [...needs.keys()].filter((id) => kindOf(id) === "database");
    const steps = yield* Effect.try(() => new Map(databases.map((id) => [id, readSteps(path, keyOf(id))])));
    return { needs, services, schedules, steps };
  }).pipe(Effect.orElseSucceed(() => null));

export function changesBetween(project: ProjectRow, before: Wants | null, after: Wants | null): NeedChange[] {
  if (!before || !after) return [];
  const changes: NeedChange[] = [];
  for (const id of after.needs.keys()) if (!before.needs.has(id)) changes.push({ id, name: nameOf(id, after.needs), change: "added" });
  for (const id of before.needs.keys()) if (!after.needs.has(id)) changes.push({ id, name: nameOf(id, before.needs), change: "dropped" });
  for (const [key, name] of after.services) if (!before.services.has(key)) changes.push({ id: `service.${key}`, name, change: "added" });
  for (const [key, name] of before.services) if (!after.services.has(key)) changes.push({ id: `service.${key}`, name, change: "dropped" });
  for (const [key, one] of after.schedules) {
    const old = before.schedules.get(key);
    const change = !old ? "added" : JSON.stringify(old) === JSON.stringify(one) ? null : "changed";
    if (change) changes.push({ id: `schedule.${key}`, name: one.label, change });
  }
  for (const [key, { label }] of before.schedules) if (!after.schedules.has(key)) changes.push({ id: `schedule.${key}`, name: label, change: "dropped" });
  // Until the app has been online, a database only holds what was typed in to try things out.
  const record = recorded(project);
  if (!record?.sha && !record?.offline) return changes;
  for (const [id, steps] of after.steps) {
    const known = new Set(before.steps.get(id)?.map(({ name }) => name));
    const fresh = steps.filter(({ name }) => !known.has(name));
    if (known.size && fresh.length) changes.push({ id, name: nameOf(id, after.needs), change: fresh.some(isRisky) ? "risky" : "grown" });
  }
  return changes;
}
