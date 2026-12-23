import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PartKind } from "@hewr/contracts";
import { Effect, Option, Schema } from "effect";
import { dataDir } from "./env.ts";
import { explain, Problem } from "./problem.ts";

/** The user's own Cloudflare account. Read-only here: only OpenTofu, through a checked plan, changes anything. */

const Connection = Schema.Struct({ token: Schema.String, account: Schema.String, name: Schema.String });
export type Connection = typeof Connection.Type;
/** Tests point this at a fake. */
export const apiUrl = process.env.HEWR_CLOUDFLARE_URL ?? "https://api.cloudflare.com/client/v4";

// ponytail: a file only this user can read, like the Anthropic key; move both to the OS keychain before a release.
const file = join(dataDir, "cloudflare.json");

export function connection(): Connection | null {
  try {
    return Option.getOrNull(Schema.decodeUnknownOption(Schema.fromJsonString(Connection))(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}
export const disconnect = () => rmSync(file, { force: true });

type Answer = { success?: boolean; result?: any; result_info?: { cursor?: string; total_count?: number } };

const ODD = "Cloudflare gave an answer Hewr didn’t understand.";

const get = (token: string, path: string): Effect.Effect<Answer, Problem> =>
  Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(apiUrl + path, { headers: { authorization: `Bearer ${token}` }, signal });
      return { ok: response.ok, raw: await response.text() };
    },
    catch: (error) => explain(String(error), ODD),
  }).pipe(
    Effect.timeoutOrElse({ duration: "15 seconds", orElse: () => Effect.fail(explain("Request timed out", ODD)) }),
    Effect.flatMap(({ ok, raw }) => {
      try {
        const answer = JSON.parse(raw) as Answer;
        if (ok && answer.success) return Effect.succeed(answer);
      } catch {
        // Not JSON: explained from the raw text, like any other refusal.
      }
      return Effect.fail(explain(raw, ODD));
    }),
  );

export const connect = Effect.fnUntraced(function* (token: string) {
  if (!/^[\w-]{20,200}$/.test(token)) return yield* new Problem("That doesn’t look like a Cloudflare key. Copy the whole key and try again.");
  const accounts = (yield* get(token, "/accounts")).result as { id: string; name: string }[];
  if (accounts.length !== 1) {
    return yield* new Problem(
      accounts.length ? "This key opens several Cloudflare accounts. Make one for a single account." : "This key doesn’t open any Cloudflare account.",
    );
  }
  const [account] = accounts;
  const found = { token, account: account!.id, name: account!.name };
  yield* list(found, "hewr-"); // Fails now, rather than mid-change, if a permission is missing.
  writeFileSync(file, JSON.stringify(found), { mode: 0o600 });
});

const PER_PAGE = 500;
/** Every page. A short list would make existing things look deleted, so anything odd fails instead. */
const paged = Effect.fnUntraced(function* (token: string, path: string) {
  const all: any[] = [];
  for (let page = 1; ; page++) {
    const { result } = yield* get(token, `${path}?per_page=${PER_PAGE}&page=${page}`);
    if (!Array.isArray(result)) return yield* new Problem(ODD, `${path}: no list`);
    all.push(...result);
    if (result.length < PER_PAGE) return all;
  }
});

const buckets = Effect.fnUntraced(
  function* (token: string, path: string, prefix: string) {
    const all: any[] = [];
    let cursor = "";
    do {
      const query = new URLSearchParams({ per_page: "1000", name_contains: prefix, ...(cursor ? { cursor } : {}) });
      const answer: Answer = yield* get(token, `${path}?${query}`);
      if (!Array.isArray(answer.result?.buckets)) return yield* new Problem(ODD, `${path}: no list`);
      all.push(...answer.result.buckets);
      cursor = answer.result_info?.cursor ?? "";
    } while (cursor);
    return all;
  },
  // File storage was never switched on, so there is none.
  Effect.catch((problem) => (/\b10042\b/.test(problem.detail) ? Effect.succeed([]) : Effect.fail(problem))),
);

export type Found = { kind: PartKind; name: string; cloudId: string };

/** What really exists, by name. */
export const list = Effect.fnUntraced(function* ({ token, account }: Connection, prefix: string) {
  const root = `/accounts/${account}`;
  const [databases, queues, files] = yield* Effect.all(
    [paged(token, `${root}/d1/database`), paged(token, `${root}/queues`), buckets(token, `${root}/r2/buckets`, prefix)],
    { concurrency: "unbounded" },
  );
  const found: Found[] = [
    ...databases.map((d) => ({ kind: "database" as const, name: d.name, cloudId: d.uuid })),
    ...queues.map((q) => ({ kind: "queue" as const, name: q.queue_name, cloudId: q.queue_id })),
    ...files.map((b) => ({ kind: "files" as const, name: b.name, cloudId: b.name })),
  ];
  return found.filter((f) => typeof f.name === "string" && f.name.startsWith(prefix));
});
