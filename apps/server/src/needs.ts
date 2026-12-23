import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PartKind } from "@hewr/contracts";
import { Effect, Schema } from "effect";
import { Problem } from "./problem.ts";

/** What an app needs outside this computer: `hewr.json`, the one file with which Claude can ask for something. */

// Also keeps `${…}` out of OpenTofu's files, where it would be run as an expression.
export const KEY = /^[a-z](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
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

export type Need = { kind: PartKind; key: string; label?: string | undefined };
export const idOf = (kind: PartKind, key: string) => `${kind}.${key}`;

/** No file means no needs. An unreadable file must never mean that: it would propose removing things. */
export const readNeeds = Effect.fnUntraced(function* (path: string) {
  const file = join(path, "hewr.json");
  if (!existsSync(file)) return new Map<string, Need>();
  const { needs } = yield* Effect.try({ try: () => Schema.decodeUnknownSync(NeedsFile)(readFileSync(file, "utf8")), catch: String }).pipe(
    Effect.mapError((detail) => new Problem("Hewr can’t read the list of what this app needs, so it won’t change anything.", `hewr.json: ${detail}`)),
  );
  return new Map(Object.entries(needs).map(([key, n]): [string, Need] => [idOf(n.type, key), { kind: n.type, key, label: n.label }]));
});

export const nameOf = (id: string, needs: Map<string, Need>) => {
  const plain = needs.get(id)?.label ?? keyOf(id).replaceAll("-", " ");
  return plain.charAt(0).toUpperCase() + plain.slice(1);
};
export const kindOf = (id: string) => id.slice(0, id.indexOf(".")) as PartKind;
export const keyOf = (id: string) => id.slice(id.indexOf(".") + 1);
