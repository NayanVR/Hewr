import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { findings, questionsIn } from "../runtime/queries.mjs";
import { connect, follow, newProject, readIn, run } from "./harness.ts"; // First: it sets the temporary folders.
import { weigh } from "./advice.ts";

const STEPS = `CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, hidden INTEGER);
CREATE TABLE orders (id TEXT PRIMARY KEY, product INTEGER, customer TEXT, status TEXT, created_at INTEGER);
CREATE INDEX by_customer ON orders (customer, created_at); -- done`;
const LIST = JSON.stringify({ needs: { shop: { type: "database" } } });
const asks = (...all: string[]) => all.map((sql) => `await env.SHOP.prepare(${JSON.stringify(sql)}).all();`).join("\n");

function look(code: string, steps = STEPS) {
  const root = mkdtempSync(join(tmpdir(), "hewr-queries-"));
  try {
    mkdirSync(join(root, "server/migrations/shop"), { recursive: true });
    writeFileSync(join(root, "hewr.json"), LIST);
    writeFileSync(join(root, "server/migrations/shop/0001_start.sql"), steps);
    writeFileSync(join(root, "server/index.ts"), code);
    return findings(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("questions that would read a whole table to find a few rows are found", () => {
  for (const sql of [
    "SELECT * FROM orders WHERE product = ?",
    "SELECT * FROM orders o WHERE o.created_at >= ?1 ORDER BY o.created_at",
    "UPDATE orders SET status = ? WHERE product = ?",
    "DELETE FROM orders WHERE created_at < ?",
    "SELECT * FROM orders ORDER BY created_at DESC LIMIT 50",
    "SELECT p.name, count(o.id) FROM products p LEFT JOIN orders o ON o.product = p.id GROUP BY p.id",
  ]) assert.match(look(asks(sql)).join(), /^Slow: [^,]*/, sql);
});

test("what is fine, or can't be helped, is left alone", () => {
  assert.deepEqual(
    look(
      asks(
        "SELECT * FROM orders WHERE customer = ? ORDER BY created_at DESC LIMIT 50",
        "SELECT * FROM orders WHERE id = ?",
        "SELECT * FROM products ORDER BY name",
        "SELECT count(*) FROM orders",
        "SELECT * FROM products WHERE hidden = 0",
        "SELECT * FROM orders WHERE customer LIKE ?",
        "UPDATE orders SET status = ?",
        "INSERT INTO orders (id, customer) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET customer = excluded.customer",
        "SELECT value FROM json_each(?) WHERE value > ?",
        "WITH recent AS (SELECT * FROM orders WHERE customer = ? LIMIT 5) SELECT * FROM recent WHERE status = ?",
        "SELECT o.id, p.name FROM orders o JOIN products p ON p.id = o.product WHERE o.customer = ?",
        "SELECT state FROM _hewr_runs",
      ) + `\n// it's "SELECT * FROM orders WHERE product = ?"\nconst say = "Select a day first"; const list = env.SHOP.prepare(\`SELECT * FROM \${table} WHERE x = ?\`);`,
    ),
    [],
  );
});

test("questions and steps that can't work are found before anyone tries them", () => {
  assert.match(look(asks("SELECT * FROM orders WHERE custmer = ?")).join(), /^Can't work: no such column: custmer/);
  assert.match(look("", "CREATE TABLE a (id INTEGER); CREATE INDEX b ON a (nothing);").join(), /^Can't work: server\/migrations\/shop\/0001_start\.sql: /);
  assert.match(look("", "ATTACH 'elsewhere.db' AS other;").join(), /^Can't work/);
  assert.ok(!existsSync("elsewhere.db"));
});

test("a question is read as it is asked, over several lines too", () => {
  assert.deepEqual(questionsIn("db.prepare(\n  `SELECT 'it''s'\n   FROM a`).all(); const X = 'SELECT \\'b\\''; db.prepare('SELECT a ' + more)"), [
    { sql: "SELECT 'it''s'\n   FROM a", sure: true },
    { sql: "SELECT 'b'", sure: false },
  ]);
});

test("what a browser gets before the first screen is weighed, and not what comes later", async () => {
  const root = mkdtempSync(join(tmpdir(), "hewr-weight-"));
  mkdirSync(join(root, "dist/assets"), { recursive: true });
  writeFileSync(join(root, "dist/index.html"), '<script type="module" src="/assets/a.js"></script><link rel="stylesheet" href="./assets/b.css"><link rel="icon" href="/x.svg">');
  for (const [name, size] of [["a.js", 5_000], ["b.css", 1_000], ["later.js", 90_000]] as const) writeFileSync(join(root, "dist/assets", name), randomBytes(size));
  const weight = await weigh(root);
  assert.ok(weight > 6_000 && weight < 6_100, String(weight));
  rmSync(root, { recursive: true });
});

test("an app that doesn't pass its check goes back to the AI, and stays out when that doesn't help", async () => {
  const pkg = JSON.stringify({ dependencies: { vite: "link:./fake-vite" }, scripts: { check: "node check.cjs" } });
  const check = `const has = require("fs").existsSync; if (has("made.txt") && (has("never") || !has("fixed.txt"))) { console.log("made.txt is wrong"); process.exit(1); }`;
  const window = await connect();
  for (const helps of [true, false]) {
    const app = await newProject({ "package.json": pkg, "check.cjs": check, ...(helps ? {} : { never: "" }) });
    const seen = follow(window, app.id, app.chat);
    await run(window.api["chat.send"]({ chat: app.chat, text: "hello" }));
    await seen.until("the end", () => !seen.isRunning() && seen.kinds().includes(helps ? "version" : "failed"));
    assert.equal(existsSync(join(app.path, "made.txt")), helps);
    if (helps) continue;
    // Nothing is lost, and the person can still have it as it is.
    await run(window.api["chat.join"]({ chat: app.chat }));
    await seen.until("it joined after all", () => !seen.isRunning() && seen.kinds().includes("version"));
    assert.ok(existsSync(join(app.path, "made.txt")));
  }
  await window.close();
});

test("the AI hears it once, before its work joins, and only about what is new", async () => {
  const old = asks("SELECT * FROM orders WHERE product = ?");
  const app = await newProject({ "hewr.json": LIST, "server/migrations/shop/0001_start.sql": STEPS, "server/index.ts": `import "./more.ts";\n${old}`, "server/more.ts": "" });
  const window = await connect();
  const seen = follow(window, app.id, app.chat);
  const send = async (text: string, versions: number) => {
    await run(window.api["chat.send"]({ chat: app.chat, text }));
    await seen.until("it joined", () => !seen.isRunning() && seen.kinds().filter((kind) => kind === "version").length === versions);
  };
  await send("file:other.txt", 1);
  assert.ok(!existsSync(join(app.path, "server/told.txt")));
  // The stand-in writes its message to the file, so this one becomes code.
  await send(`${asks("SELECT id FROM orders WHERE status = ?")} // file:server/more.ts`, 2);
  const told = readIn(app.path, "server/told.txt");
  assert.match(told, /Slow: has no index for what it looks for\. server\/more\.ts: SELECT id FROM orders WHERE status = \?/);
  assert.doesNotMatch(told, /product = \?/);
  await window.close();
});
