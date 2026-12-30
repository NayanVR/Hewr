import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { Effect } from "effect";
import { cleanUp } from "./fake.ts";
import { ACCOUNT, fakeCloudflare } from "./cloudflare.fake.ts";

// What may be deleted, and by whom, and the Keeper itself, against a pretend Cloudflare that runs the Keeper's real code.
const home = realpathSync.native(mkdtempSync(join(tmpdir(), "hewr-parts-"))); // Windows gives a shortened name.
const data = join(home, "data");
mkdirSync(data);
const fake = await fakeCloudflare();
process.env.HEWR_DATA_DIR = data;
process.env.HEWR_PROJECTS_DIR = join(home, "apps");
process.env.HEWR_CLOUDFLARE_URL = fake.url;
const parts = await import("./parts.ts");
const keeper = await import("./keeper.ts");
const cloudflare = await import("./cloudflare.ts");
const site = await import("./site.ts");
const run = Effect.runPromise;
const TOKEN = "test-token-0123456789-abcdefghij";
const to = () => cloudflare.connection()!;

before(() => run(cloudflare.connect(TOKEN)));
after(() => {
  fake.close();
  cleanUp(home);
});

type Kind = "database" | "files" | "queue";
type Needs = Record<string, Kind>;
/** An app that already has these in the account, and may be online with some of them. */
async function app(needed: Needs, { has = {}, online = null }: { has?: Record<string, Kind>; online?: string[] | null } = {}) {
  const project = { id: randomUUID(), path: mkdtempSync(join(home, "app-")) };
  const short = site.nameFor(project);
  const needs = (list: Needs) => writeFileSync(join(project.path, "hewr.json"), JSON.stringify({ needs: Object.fromEntries(Object.entries(list).map(([k, type]) => [k, { type }])) }));
  needs(needed);
  mkdirSync(join(data, "parts", project.id), { recursive: true });
  for (const [key, kind] of Object.entries(has)) {
    const name = `hewr-${short}-${key}`;
    if (kind === "files" || kind === "queue") await run(cloudflare.make(to(), kind, name));
    else {
      await run(keeper.ensure(to()));
      await run(keeper.talk(to(), short, key, "apply", [{ name: "0001_a.sql", hash: "a", sql: "CREATE TABLE t (v); INSERT INTO t VALUES ('precious')" }]));
      await run(keeper.talk(to(), short, null, "has", key));
    }
  }
  const setOnline = (uses: string[] | null) => {
    if (!uses) return void fake.scripts.delete(`app-${short}`);
    fake.scripts.set(`app-${short}`, { id: `app-${short}`, tags: [`hewr-${short}`, "version-abc", `uses-${uses.join("+")}`], modified_on: "", metadata: {}, code: null, worker: null, files: {}, public: true, secrets: {}, timers: [] });
  };
  setOnline(online);
  return {
    project,
    short,
    needs,
    setOnline,
    left: async () => Object.keys(await this_states()).sort(),
    states: this_states,
    plan: async (...remove: string[]) => {
      const view = await run(parts.plan(project, remove));
      assert.equal(view.problem, null);
      return view.plan;
    },
    approve: (id: string) => run(parts.apply(project, id)),
  };
  async function this_states() {
    const view = await run(parts.status(project));
    assert.equal(view.problem, null, JSON.stringify(view.problem));
    return Object.fromEntries(view.parts.map((p) => [p.id, p.state]));
  }
}

test("what an app has, and what of it is needed", async () => {
  const a = await app({ orders: "database", photos: "files", msgs: "queue", later: "database" }, { has: { orders: "database", photos: "files", msgs: "queue", before: "database", sales: "database" }, online: ["database.orders", "queue.msgs", "database.gone"] });
  const states = { "database.orders": "working", "files.photos": "working", "queue.msgs": "working", "database.later": "new", "database.sales": "unused", "database.before": "unused" };
  assert.deepEqual(await a.states(), states);
  a.needs({ msgs: "queue", gone: "database" });
  assert.deepEqual(await a.states(), { "queue.msgs": "working", "database.gone": "missing", "database.orders": "online", "files.photos": "unused", "database.sales": "unused", "database.before": "unused" });
  a.setOnline(null);
  a.needs({ orders: "database" });
  assert.deepEqual([(await a.states())["database.orders"], (await a.states())["queue.msgs"]], ["resting", "leaving"]);
});

test("only what was chosen by name is deleted, and never what the app online uses", async () => {
  const a = await app({ orders: "database" }, { has: { orders: "database", sales: "database", before: "database", photos: "files", msgs: "queue" }, online: ["database.orders", "database.sales"] });
  assert.equal(await a.plan(), null);
  assert.equal(await a.plan("database.orders", "database.sales", "database.nothing"), null);
  a.setOnline(["database.orders"]);
  const chosen = (await a.plan("database.sales", "database.before", "files.photos", "queue.msgs", "database.orders"))!;
  assert.deepEqual(chosen.changes.map((c) => [c.id, c.danger]), [["database.sales", true], ["database.before", true], ["files.photos", true], ["queue.msgs", false]]);
  assert.equal((await a.approve(chosen.id)).problem, null);
  assert.deepEqual(await a.states(), { "database.orders": "working" });
  assert.deepEqual(await run(keeper.talk(to(), a.short, "sales", "schema")), { tables: [], rest: [] });
  assert.equal((await run(keeper.talk<any>(to(), a.short, "orders", "page", "t"))).rows[0].v, "precious");

  // Put online with it after looking, before saying yes.
  a.needs({});
  a.setOnline([]);
  const late = (await a.plan("database.orders"))!;
  a.setOnline(["database.orders"]);
  assert.match((await a.approve(late.id)).problem!.text, /Hewr stopped/);
  assert.equal((await run(keeper.talk<any>(to(), a.short, "orders", "page", "t"))).rows.length, 1);
});

test("an unreadable or hostile list, or an answer with something missing, deletes nothing", async () => {
  const a = await app({ orders: "database" }, { has: { orders: "database", before: "files" } });
  for (const text of ["{", '{"needs":{"x":{"type":"server"}}}', '{"needs":{"${file(1)}":{"type":"queue"}}}', "{}"]) {
    writeFileSync(join(a.project.path, "hewr.json"), text);
    const view = await run(parts.plan(a.project, ["database.orders"]));
    assert.match(view.problem!.text, /can’t read the list/);
    assert.equal(view.plan, null);
  }
  a.needs({});
  fake.hidden.add(`hewr-${a.short}-before`);
  assert.equal(await a.plan("files.before"), null);
  fake.hidden.clear();
  assert.equal((await a.states())["files.before"], "unused");
});

test("only the plan on screen can be applied, once", async () => {
  const a = await app({}, { has: { msgs: "queue" } });
  const plan = await a.plan("queue.msgs");
  assert.match((await a.approve(randomUUID())).problem!.text, /Things changed/);
  assert.match((await a.approve(plan!.id)).problem!.text, /Things changed/);
  assert.deepEqual(await a.states(), { "queue.msgs": "leaving" });
});

test("the Keeper is made once, replaced without losing anything, and lets another computer in", async () => {
  const a = await app({ orders: "database" }, { has: { orders: "database" } });
  const { id, secrets } = fake.scripts.get(keeper.NAME)!;
  const seal = secrets.SEAL;
  const made = () => fake.requests.filter((r) => r === `PUT /accounts/${ACCOUNT}/workers/scripts/${id}`).length;
  const before = made();
  await run(keeper.ensure(to()));
  assert.equal(made(), before);

  // An older one: its code is replaced, what it holds is not.
  const script = fake.scripts.get(id)!;
  script.tags = script.tags.map((tag) => (tag.startsWith("version-") ? "version-0" : tag));
  delete script.secrets[(JSON.parse(readFileSync(join(data, "keeper.json"), "utf8")) as { name: string }).name]; // And this computer's key is gone too.
  await run(keeper.ensure(to()));
  assert.equal(made(), before + 1);
  assert.equal(fake.scripts.get(id)!.secrets.SEAL, seal);
  assert.equal(fake.scripts.get(id)!.metadata.migrations, undefined);
  assert.equal((await run(keeper.talk<any>(to(), a.short, "orders", "page", "t"))).rows[0].v, "precious");

  // A computer without a key, one whose key was taken away, and links that aren't there yet.
  rmSync(join(data, "keeper.json"));
  assert.deepEqual(await a.states(), { "database.orders": "resting" });
  const mine = JSON.parse(readFileSync(join(data, "keeper.json"), "utf8"));
  delete fake.scripts.get(id)!.secrets[mine.name];
  assert.deepEqual(await a.states(), { "database.orders": "resting" });
  fake.blinks = 3;
  assert.deepEqual(await a.states(), { "database.orders": "resting" });
  assert.equal((await fetch(`${fake.url}/live/${id}/`, { method: "POST", headers: { "x-hewr": "guess" }, body: "{}" })).status, 403);

  // What was asked twice is done once, and what fails is not done at all.
  const step = { name: "0002_b.sql", hash: "b", sql: "INSERT INTO t VALUES ('two') -- done" };
  await run(keeper.talk(to(), a.short, "orders", "apply", [step]));
  await run(keeper.talk(to(), a.short, "orders", "apply", [step]));
  await assert.rejects(run(keeper.talk(to(), a.short, "orders", "apply", [{ name: "0003_c.sql", hash: "c", sql: "INSERT INTO t VALUES ('three'); INSERT INTO nowhere VALUES (1)" }])), /couldn’t be reached/);
  assert.equal((await run(keeper.talk<any>(to(), a.short, "orders", "page", "t"))).rows.length, 2);

  // Something of the person's own by that name is never replaced.
  script.tags = [];
  fake.scripts.set(id, { ...fake.scripts.get(id)!, tags: [] });
  await assert.rejects(run(keeper.ensure(to())), /already called/);
  fake.scripts.get(id)!.tags = ["hewr-the-keeper", "version-1"];
});

test("keys are kept locked, go to one company only, and are not in what the app gets", async () => {
  const a = await app({}, { has: { x: "database" } });
  const secret = "very-secret-value";
  await run(keeper.talk(to(), a.short, null, "give", "email", { host: "api.example.com", names: ["EMAIL_KEY"], values: { EMAIL_KEY: secret }, open: { EMAIL_ID: "7" }, whose: "Asha", perDay: 2 }));
  assert.ok(!JSON.stringify(await run(keeper.talk(to(), a.short, null, "overview"))).includes(secret));
  const held = fake.kept.getByName(a.short);
  assert.ok(!JSON.stringify(held.ctx.storage.kv.get("services")).includes(secret));
  const ask = (host: string, spends = true, names = ["EMAIL_KEY"]) => held.allow({ names, host, spends });
  assert.equal((await ask("evil.example")).status, 403);
  assert.equal((await ask("api.example.com", true, ["OTHER_KEY"])).status, 403);
  assert.deepEqual((await ask("api.example.com")).keys, { EMAIL_KEY: secret });
  assert.ok((await ask("api.example.com", false)).keys);
  assert.ok((await ask("api.example.com")).keys);
  assert.equal((await ask("api.example.com")).status, 429);
  await run(keeper.talk(to(), a.short, null, "limit", "email", 3));
  assert.ok((await ask("api.example.com")).keys);
});

test("problems are explained, with the raw error kept", async () => {
  const a = await app({ orders: "database" }, { has: { orders: "database" }, online: ["database.orders"] });
  writeFileSync(join(data, "parts", a.project.id, "site.json"), JSON.stringify({ account: ACCOUNT, url: null, sha: "abc", at: 1 }));
  fake.failWith = { status: 401, code: 10000, message: "Authentication error" };
  const refused = await run(parts.status(a.project));
  assert.match(refused.problem!.text, /didn’t let Hewr in/);
  assert.match(refused.problem!.detail, /Authentication error/);
  assert.equal(refused.parts[0]!.state, "unknown");
  assert.match((await run(parts.plan(a.project, []))).problem!.text, /didn’t let/);
  fake.failWith = { status: 400, code: 10021, message: "Uncaught Error: over the limit\n  at server.js:35:7" };
  assert.match((await run(parts.status(a.project))).problem!.text, /doesn’t start/);
  fake.failWith = null;
  assert.match((await run(parts.connect(a.project, "short"))).problem!.text, /whole key/);
  assert.match(JSON.stringify(parts.history(a.project)), /Authentication error/);

  // Same app, other account: must not look like everything was deleted.
  fake.account = "f".repeat(32);
  await run(cloudflare.connect(TOKEN));
  assert.match((await run(parts.plan(a.project, []))).problem!.text, /different Cloudflare account/);
  fake.account = ACCOUNT;
  await run(cloudflare.connect(TOKEN));
  assert.deepEqual(await a.states(), { "database.orders": "working" });
});

test("an app with no needs never contacts Cloudflare, and the sign-in is in no app's files", async () => {
  const a = await app({});
  rmSync(join(a.project.path, "hewr.json"));
  rmSync(join(data, "parts", a.project.id), { recursive: true });
  const before = fake.requests.length;
  assert.deepEqual((await run(parts.status(a.project))).parts, []);
  assert.equal(fake.requests.length, before);
  assert.ok(!existsSync(join(data, "parts", a.project.id)));
  for (const file of readdirSync(join(data, "parts"), { recursive: true, withFileTypes: true })) if (file.isFile()) assert.ok(!readFileSync(join(file.parentPath, file.name), "utf8").includes(TOKEN));
});
