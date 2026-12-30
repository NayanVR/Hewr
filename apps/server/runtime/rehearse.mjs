// Tries database steps on a copy, and compares everything that was in it with what is there afterwards. A process of its own: the steps
// are the AI's, so one that never ends can be stopped, and none of them can reach a file on this computer.
import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync("", { enableDoubleQuotedStringLiterals: true }); // A file without a name, which is gone as soon as this ends.
db.limits.attach = 0; // Also what VACUUM INTO needs. Without this limit nothing is tried at all.
const quote = (name) => `"${name.replaceAll('"', '""')}"`;
const all = (sql, ...values) => db.prepare(sql).all(...values);
const columnsOf = (table) => all("SELECT name, pk, \"notnull\" AS must, dflt_value AS otherwise FROM pragma_table_info(?)", table);
const value = (given) => (Array.isArray(given) ? new Uint8Array(given) : given?.base64 === undefined ? given : Buffer.from(given.base64, "base64"));

let schema;
const loaded = new Map(); // Table → its columns.
const work = {
  schema(given) {
    schema = given;
    db.exec("PRAGMA foreign_keys = OFF");
    // A search table brings some of its own, which are in the list as well.
    for (const { name, sql } of schema.tables) if (!columnsOf(name).length) db.exec(sql), loaded.set(name, columnsOf(name));
  },
  rows({ table, rows }) {
    const columns = loaded.get(table);
    if (!columns) return;
    const add = db.prepare(`INSERT INTO ${quote(table)} (${columns.map(({ name }) => quote(name))}) VALUES (${columns.map(() => "?")})`);
    db.exec("BEGIN");
    for (const row of rows) add.run(...columns.map(({ name }) => value(row[name])));
    db.exec("COMMIT");
  },
  steps(steps) {
    const before = [...loaded].map(([table, columns], at) => {
      const copy = `_hewr_before_${at}`;
      db.exec(`CREATE TABLE ${copy} AS SELECT * FROM ${quote(table)}`);
      return { table, columns, copy };
    });
    for (const { sql } of schema.rest) db.exec(sql);
    db.exec("PRAGMA foreign_keys = ON");
    for (const { name, sql } of steps) {
      try {
        db.exec(`BEGIN;${sql}\n;COMMIT`);
      } catch (error) {
        return { failed: `${name}: ${error.message}` };
      }
    }
    return { tables: before.map(compare) };
  },
};

function compare({ table, columns, copy }) {
  const now = new Map(columnsOf(table).map((column) => [column.name, column]));
  if (!now.size) return { table, gone: [table], lost: 0, changed: 0 };
  const gone = columns.filter(({ name }) => !now.has(name)).map(({ name }) => `${table}.${name}`);
  const known = new Set(columns.map(({ name }) => name));
  // The version that is online doesn't know about these, and could no longer save anything.
  const required = [...now.values()].filter(({ name, pk, must, otherwise }) => !known.has(name) && !pk && must && otherwise === null).map(({ name }) => `${table}.${name}`);
  const total = all(`SELECT count(*) AS n FROM ${copy}`)[0].n;
  if (gone.length || !total) return { table, gone, required, lost: 0, changed: 0 };
  const keys = columns.filter(({ pk }) => pk).map(({ name }) => quote(name));
  const same = (keys.length ? keys : ["rowid"]).map((name) => `b.${name} IS a.${name}`).join(" AND ");
  const other = columns.map(({ name }) => `b.${quote(name)} IS NOT a.${quote(name)}`).join(" OR ");
  const [{ found, changed }] = all(`SELECT count(DISTINCT b.rowid) AS found, count(DISTINCT CASE WHEN ${other} THEN b.rowid END) AS changed FROM ${copy} b JOIN ${quote(table)} a ON ${same}`);
  return { table, gone, required, lost: total - found, changed };
}

process.on("message", ({ does, given }) => {
  let answer;
  try {
    answer = work[does](given);
  } catch (error) {
    answer = { unsure: `${does}: ${error.message}` };
  }
  if (answer) process.send(answer);
});
process.on("disconnect", () => process.exit());
