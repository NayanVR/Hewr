import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PartKind } from "@hewr/contracts";
import { Effect, Schema } from "effect";
import { bindingOf, schedulesOf, type Timed } from "../runtime/server.mjs";
import { Problem } from "./problem.ts";

/**
 * What an app needs outside this computer: `hewr.json`, the one file with which the AI can ask for something. `needs` are
 * made in the user's Cloudflare account; `schedules` is what it does by itself; `services` are other companies', where the user has an account of their own.
 */

// Also part of names at Cloudflare and in the Keeper.
export const KEY = /^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
/** What the server knows a key by. */
const KEY_NAME = /^[A-Z][A-Z0-9_]{2,59}$/;
const words = (max: number) => Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(max));
const Wanted = Schema.Struct({
  label: Schema.optional(words(40)),
  for: Schema.optional(words(200)),
  cost: Schema.optional(words(300)),
  /** The one address its keys may go to. Without it they go nowhere. */
  site: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/))),
  /** `open`: the app gets the key itself and not a stand-in, because it isn't secret or because something is checked with it. */
  keys: Schema.optional(Schema.Record(Schema.String, Schema.Struct({ label: words(60), help: Schema.optional(words(200)), open: Schema.optional(Schema.Boolean) }))),
});
export type Wanted = typeof Wanted.Type;
const NeedsFile = Schema.fromJsonString(
  Schema.Struct({
    /** Checked by `schedulesOf`, which the preview and the app itself use too. */
    schedules: Schema.optional(Schema.Unknown),
    services: Schema.optional(
      Schema.Record(Schema.String, Wanted).check(
        Schema.makeFilter((services) => {
          const names = Object.values(services).flatMap(({ keys = {} }) => Object.keys(keys));
          const bad = Object.keys(services).find((key) => !KEY.test(key)) ?? names.find((name) => !KEY_NAME.test(name));
          if (bad !== undefined) return `"${bad}" is not a name Hewr can use`;
          if (new Set(names).size !== names.length) return "Two services use the same key name";
          return (Object.keys(services).length <= 20 && names.length <= 40) || "At most 20 services";
        }),
      ),
    ),
    /** What people do in it, by the request that does it, in words for the person whose app it is. */
    actions: Schema.optional(
      Schema.Record(Schema.String, words(60)).check(
        Schema.makeFilter((actions) => {
          const bad = Object.keys(actions).find((asked) => !/^(GET|POST|PUT|PATCH|DELETE) \/api(\/([\w-]+|\*))+$/.test(asked));
          if (bad !== undefined) return `"${bad}" is not like "POST /api/orders/*/paid"`;
          return Object.keys(actions).length <= 30 || "At most 30 actions";
        }),
      ),
    ),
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

// Prices checked 2026-12-30 on developers.cloudflare.com (durable objects, r2 and queues pricing).
export const KINDS: Record<PartKind, { holdsData: boolean; what: string; cost: string }> = {
  database: {
    holdsData: true,
    what: "Keeps what people save, in your own Cloudflare account.",
    cost: "Free up to 5 GB and 100,000 saves a day. On Cloudflare’s free plan it then pauses instead of billing you.",
  },
  files: {
    holdsData: true,
    what: "Keeps photos and files, in your own Cloudflare account.",
    cost: "Free up to 10 GB, then about $0.02 a month for each extra GB. Cloudflare asks for a card first.",
  },
  queue: {
    holdsData: false,
    what: "A waiting line, for when your app is busy.",
    cost: "Free for about 3,000 messages a day. More needs Cloudflare’s paid plan, from $5 a month.",
  },
};

export type Need = { kind: PartKind; key: string; label?: string | undefined };
export const idOf = (kind: PartKind, key: string) => `${kind}.${key}`;

/** No file means no needs. An unreadable file must never mean that: it would propose removing things. */
const read = (path: string) => {
  const file = join(path, "hewr.json");
  if (!existsSync(file)) return Effect.succeed<typeof NeedsFile.Type>({ needs: {} });
  return Effect.try({
    try: () => {
      const all = Schema.decodeUnknownSync(NeedsFile)(readFileSync(file, "utf8"));
      const parts = new Set(Object.keys(all.needs).map(bindingOf));
      const twice = Object.values(all.services ?? {}).flatMap(({ keys = {} }) => Object.keys(keys)).find((name) => parts.has(name));
      if (twice) throw new Error(`"${twice}" is both a key and a part`);
      schedulesOf(all);
      return all;
    },
    catch: String,
  }).pipe(Effect.mapError((detail) => new Problem("Hewr can’t read the list of what this app needs, so it won’t change anything.", `hewr.json: ${detail}`)));
};
export const readServices = (path: string) => Effect.map(read(path), ({ services = {} }) => new Map(Object.entries(services)));
export const readActions = (path: string) => Effect.map(read(path), ({ actions = {} }) => actions);
export const readNeeds = Effect.fnUntraced(function* (path: string) {
  const { needs } = yield* read(path);
  return new Map(Object.entries(needs).map(([key, n]): [string, Need] => [idOf(n.type, key), { kind: n.type, key, label: n.label }]));
});

/** What it does by itself, and the part where it notes how that went. */
export const readSchedules = (path: string) =>
  Effect.map(read(path), (list): { all: Timed[]; database: string } => {
    const { all, database } = schedulesOf(list);
    return { all, database: idOf("database", database ?? "") };
  });

export const nameOf = (id: string, needs: Map<string, Need>) => {
  const plain = needs.get(id)?.label ?? keyOf(id).replaceAll("-", " ");
  return plain.charAt(0).toUpperCase() + plain.slice(1);
};
export const kindOf = (id: string) => id.slice(0, id.indexOf(".")) as PartKind;
export const keyOf = (id: string) => id.slice(id.indexOf(".") + 1);
