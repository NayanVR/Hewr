import type { ChildProcess } from "node:child_process";
import { join } from "node:path";
import { Effect } from "effect";
import type { Step } from "../runtime/server.mjs";
import * as cloudflare from "./cloudflare.ts";
import { nodeEnv, serverRoot } from "./env.ts";
import * as keeper from "./keeper.ts";
import { Problem } from "./problem.ts";
import { kill, start } from "./proc.ts";

/**
 * Before an update touches what people have saved, its steps are tried on a copy: here on this computer, so that it costs nothing
 * of what the person's account can do in a day. Nothing online is changed, and the copy is gone when this is over.
 */

type Table = { name: string; sql: string };
type Schema = { tables: Table[]; rest: { sql: string }[] };
type Page = { rows: object[]; next: number | null };
/** A database that can be read. */
export type Source = { schema: Effect.Effect<Schema, Problem>; page: (table: Table, from: number | null) => Effect.Effect<Page, Problem> };

export const inKeeper = (to: cloudflare.Connection, app: string, key: string): Source => ({
  schema: keeper.talk<Schema>(to, app, key, "schema"),
  page: ({ name }, from) => keeper.talk<Page>(to, app, key, "page", name, from),
});

const MANY = 2_000;
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
export const inD1 = (to: cloudflare.Connection, id: string): Source => ({
  schema: Effect.map(
    cloudflare.query(to, id, "SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name <> '_hewr_steps'"),
    (all) => ({ tables: all.filter(({ type }) => type === "table"), rest: all.filter(({ type }) => type !== "table") }),
  ),
  page: ({ name, sql }, from) => {
    const counted = /without\s+rowid/i.test(sql);
    const asked = counted
      ? `SELECT * FROM ${quote(name)} LIMIT ${MANY} OFFSET ${from ?? 0}`
      : `SELECT rowid AS _hewr_row, * FROM ${quote(name)} ${from === null ? "" : `WHERE rowid > ${from}`} ORDER BY rowid LIMIT ${MANY}`;
    return Effect.map(cloudflare.query(to, id, asked), (rows) => ({ rows, next: rows.length < MANY ? null : counted ? (from ?? 0) + MANY : rows.at(-1)._hewr_row }));
  },
});

/** Whether a step could remove, rename or overwrite what is saved. Texts, names and comments don't count, and "ON DELETE CASCADE" describes a link between tables. */
const RISKY = /\b(drop|delete|truncate|update|replace|rename)\b/i;
const LINK = /\bon\s+(?:delete|update)\b/gi;
const ASIDE = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\//g;
/** Only good enough to talk about it. What really happens is what the rehearsal finds. */
export const isRisky = ({ sql }: Step) => RISKY.test(sql.replace(ASIDE, " ").replace(LINK, " "));
/** Texts and comments count here: reading too much does no harm, and reading too little could miss something. */
export const isCareful = (steps: Step[]) => steps.some(({ sql }) => RISKY.test(sql.replace(LINK, " ")));

export const things = (many: number) => (many === 1 ? "one thing" : `${many.toLocaleString("en")} things`);

type Compared = { table: string; gone: string[]; required?: string[]; lost: number; changed: number };
type Answer = { failed?: string; unsure?: string; tables?: Compared[] };
const LONGEST = 2 * 60_000;

/** Gives back how many of the saved things get another value. Fails when anything would be lost, or when it can't be done with what is there. */
export const rehearse = Effect.fnUntraced(function* (name: string, steps: Step[], from: Source) {
  const schema = yield* from.schema;
  const careful = isCareful(steps);
  const said = steps.map(({ sql }) => sql.toLowerCase()).join("\n");
  const child = start(process.execPath, [join(serverRoot, "runtime/rehearse.mjs")], { env: nodeEnv(), stdio: ["ignore", "ignore", "pipe", "ipc"], serialization: "advanced" });
  const answer = yield* Effect.gen(function* () {
    let answered: (answer: Answer) => void;
    const answer = new Promise<Answer>((resolve) => (answered = resolve));
    let log = "";
    child.stderr!.on("data", (chunk) => (log = (log + chunk).slice(-2_000)));
    child.once("message", (message) => answered(message as Answer));
    child.once("error", (error) => answered({ unsure: error.message }));
    child.once("close", () => answered({ unsure: `Stopped. ${log}` }));
    yield* tell(child, "schema", schema);
    // Steps that only add can't touch a table they don't mention, so that one isn't fetched.
    // ponytail: everything is fetched again for each update that needs it. With millions of rows, look only at the tables that change.
    for (const table of schema.tables) {
      if (!careful && !said.includes(table.name.toLowerCase())) continue;
      for (let at: number | null = null; ; ) {
        const page: Page = yield* from.page(table, at);
        yield* tell(child, "rows", { table: table.name, rows: page.rows });
        if (page.next === null) break;
        at = page.next;
      }
    }
    yield* tell(child, "steps", steps);
    return yield* Effect.promise(() => answer).pipe(Effect.timeoutOrElse({ duration: LONGEST, orElse: () => Effect.succeed<Answer>({ failed: "It took more than two minutes." }) }));
  }).pipe(Effect.ensuring(Effect.sync(() => kill(child, "SIGKILL"))));

  const refuse = (text: string, detail: string) => new Problem(`${text} Your app online stays as it was. Ask in the chat to keep everything that’s saved and only add to it.`, detail);
  if (answer.failed) return yield* refuse(`Hewr tried this version on a copy of ${name}, and it doesn’t work with what people have already saved.`, answer.failed);
  if (!answer.tables) return yield* new Problem(`Hewr couldn’t try this version on a copy of ${name}, so it didn’t put it online. Your app online stays as it was. Try again, or ask in the chat for help.`, answer.unsure ?? "");
  const gone = answer.tables.flatMap((one) => one.gone);
  const lost = answer.tables.reduce((sum, one) => sum + one.lost, 0);
  if (gone.length || lost) {
    const what = lost ? `lose ${things(lost)} people have already saved in ${name}` : `remove something people have already saved in ${name}`;
    return yield* refuse(`This version would ${what}.`, [gone.length && `Gone: ${gone.join(", ")}`, ...answer.tables.filter((one) => one.lost).map((one) => `${one.table}: ${one.lost} rows lost`)].filter(Boolean).join("\n"));
  }
  const required = answer.tables.flatMap((one) => one.required ?? []);
  if (required.length) return yield* refuse(`The version that’s online couldn’t save anything in ${name} any more.`, `Must be allowed to be empty, or have a default: ${required.join(", ")}`);
  return answer.tables.reduce((sum, one) => sum + one.changed, 0);
});

const tell = (child: ChildProcess, does: string, given: object) =>
  Effect.promise(() => new Promise<void>((resolve) => (child.connected ? child.send({ does, given }, () => resolve()) : resolve()))); // If it is gone, its last answer says why.
