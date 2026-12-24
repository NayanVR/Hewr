import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Effect } from "effect";
import { cleanUp } from "./fake.ts";
import { ACCOUNT, fakeCloudflare } from "./cloudflare.fake.ts";

// The real OpenTofu and the real Cloudflare plugin, against a pretend Cloudflare. The first run downloads about 75 MB.
const home = realpathSync.native(mkdtempSync(join(tmpdir(), "hewr-parts-"))); // Windows gives a shortened name.
const data = join(home, "data");
const cache = fileURLToPath(new URL("../../../node_modules/.cache/hewr-tools", import.meta.url));
mkdirSync(data);
mkdirSync(cache, { recursive: true });
symlinkSync(cache, join(data, "tools"), "junction");
const fake = await fakeCloudflare();
process.env.HEWR_DATA_DIR = data;
process.env.HEWR_PROJECTS_DIR = join(home, "apps");
process.env.HEWR_CLOUDFLARE_URL = fake.url;
process.env.CLOUDFLARE_API_TOKEN = "a-key-from-the-users-shell";
const parts = await import("./parts.ts");
const cloudflare = await import("./cloudflare.ts");
const { prepareTools } = await import("./tofu.ts");
const { killAll } = await import("./proc.ts");
const run = Effect.runPromise;
const TOKEN = "test-token-0123456789-abcdefghij";

before(async () => {
  // Signing in gives longer tokens than a key, with dots in them. OpenTofu and its plugin have to take those too.
  await run(cloudflare.connect(`signed-in_${"a1B2".repeat(12)}.${"c3D4".repeat(12)}`, {}));
  await run(prepareTools);
});
after(() => {
  fake.close();
  cleanUp(home); // Removes the link to the tools, not the tools.
});

type Needs = Record<string, "database" | "files" | "queue">;
function app(first: Needs) {
  const project = { id: randomUUID(), path: mkdtempSync(join(home, "app-")) };
  const needs = (list: Needs) =>
    writeFileSync(join(project.path, "hewr.json"), JSON.stringify({ needs: Object.fromEntries(Object.entries(list).map(([k, type]) => [k, { type }])) }));
  needs(first);
  const mine = (kind: keyof typeof fake.things) =>
    [...fake.things[kind].values()].map((t) => t.name).filter((n) => n.includes(project.id.replaceAll("-", "").slice(0, 12))).map((n) => n.slice(18)).sort();
  return {
    project,
    needs,
    mine,
    dir: join(data, "parts", project.id),
    states: async () => Object.fromEntries((await run(parts.status(project))).parts.map((p) => [p.id, p.state])),
    plan: async (remove?: string[]) => {
      const view = await run(parts.plan(project, remove));
      assert.equal(view.problem, null);
      return view.plan;
    },
    async sync(remove?: string[]) {
      const plan = await this.plan(remove);
      assert.ok(plan, "expected something to change");
      const view = await run(parts.apply(project, plan.id));
      assert.equal(view.problem, null);
      return plan.changes;
    },
  };
}

test("the gate refuses every way of losing data", () => {
  const plan = (type: string, actions: string[], extra = {}) => ({ format_version: "1.2", resource_changes: [{ type, name: "orders", change: { actions, ...extra } }] });
  const db = "cloudflare_d1_database";
  const none = { keep: new Set<string>(), remove: new Set<string>() };
  const kept = { keep: new Set(["database.orders"]), remove: new Set<string>() };
  const chosen = { keep: new Set<string>(), remove: new Set(["database.orders"]) };
  for (const actions of [["delete"], ["delete", "create"], ["create", "delete"], ["forget"]]) {
    assert.throws(() => parts.checkPlan(plan(db, actions), kept), /Hewr stopped/);
    assert.throws(() => parts.checkPlan(plan(db, actions), none), /Hewr stopped/);
  }
  assert.throws(() => parts.checkPlan(plan(db, ["delete", "create"]), chosen), /Hewr stopped/);
  assert.throws(() => parts.checkPlan(plan("cloudflare_zone", ["create"]), kept), /Hewr stopped/);
  assert.throws(() => parts.checkPlan({}, kept), /Hewr stopped/);
  assert.deepEqual(parts.checkPlan(plan(db, ["delete"]), chosen), [{ id: "database.orders", action: "delete" }]);
  assert.deepEqual(parts.checkPlan(plan(db, ["no-op"], { importing: {} }), kept), [{ id: "database.orders", action: "finish" }]);
});

// These use separate apps in one account, so they can run together.
const together = { concurrency: 4 };
test("a changing app", together, async (t) => {
  const cases: [string, () => Promise<void>][] = [
    ["adds, then has nothing more to do, and keeps the key off the disk", async () => {
      const a = app({ orders: "database", photos: "files", "order-msgs": "queue" });
      assert.equal((await a.sync()).length, 3);
      assert.deepEqual([a.mine("database"), a.mine("buckets"), a.mine("queues")], [["orders"], ["photos"], ["order-msgs"]]);
      assert.deepEqual(await a.states(), { "database.orders": "working", "files.photos": "working", "queue.order-msgs": "working" });
      assert.equal(await a.plan(), null);
      for (const file of readdirSync(a.dir)) assert.ok(!readFileSync(join(a.dir, file)).includes(TOKEN), file);
    }],
    ["removes a queue, but keeps a database the app stopped using until told otherwise", async () => {
      const a = app({ orders: "database", msgs: "queue" });
      await a.sync();
      a.needs({});
      const changes = await a.sync();
      assert.deepEqual(changes.map((c) => [c.id, c.danger]), [["queue.msgs", false]]);
      assert.deepEqual([a.mine("database"), a.mine("queues")], [["orders"], []]);
      assert.deepEqual(await a.states(), { "database.orders": "unused" });
      assert.equal(await a.plan(), null);
      assert.deepEqual((await a.sync(["database.orders"])).map((c) => c.danger), [true]);
      assert.deepEqual(a.mine("database"), []);
      assert.deepEqual(await a.states(), {});
    }],
    ["never deletes a needed database, even when asked", async () => {
      const a = app({ orders: "database" });
      await a.sync();
      assert.equal(await a.plan(["database.orders"]), null);
    }],
    ["a rename keeps the old data", async () => {
      const a = app({ orders: "database" });
      await a.sync();
      a.needs({ sales: "database" });
      await a.sync();
      assert.deepEqual(a.mine("database"), ["orders", "sales"]);
      assert.deepEqual(await a.states(), { "database.sales": "working", "database.orders": "unused" });
    }],
    ["notices things deleted elsewhere, and says a new database starts empty", async () => {
      const a = app({ orders: "database", msgs: "queue" });
      await a.sync();
      for (const kind of ["database", "queues"] as const) for (const [id, t] of fake.things[kind]) if (a.mine(kind).some((n) => t.name.endsWith(`${a.project.id.replaceAll("-", "").slice(0, 12)}-${n}`))) fake.things[kind].delete(id);
      assert.deepEqual(await a.states(), { "database.orders": "missing", "queue.msgs": "missing" });
      const changes = await a.sync();
      assert.match(changes.find((c) => c.id === "database.orders")!.title, /empty/);
      assert.deepEqual([a.mine("database"), a.mine("queues")], [["orders"], ["msgs"]]);
    }],
    ["finds everything again after its record is lost or damaged", async () => {
      const a = app({ orders: "database", photos: "files", msgs: "queue" });
      await a.sync();
      writeFileSync(join(a.dir, "terraform.tfstate"), '{"version": 4, "resou');
      const changes = await a.sync();
      assert.ok(changes.every((c) => c.title.startsWith("Finish")));
      assert.deepEqual([a.mine("database"), a.mine("buckets"), a.mine("queues")], [["orders"], ["photos"], ["msgs"]]);
      assert.equal(await a.plan(), null);
    }],
    ["an unreadable or hostile list changes nothing", async () => {
      const a = app({ orders: "database" });
      await a.sync();
      for (const text of ["{", '{"needs":{"x":{"type":"server"}}}', '{"needs":{"${file(1)}":{"type":"queue"}}}', "{}"]) {
        writeFileSync(join(a.project.path, "hewr.json"), text);
        const view = await run(parts.plan(a.project));
        assert.match(view.problem!.text, /can’t read the list/);
        assert.equal(view.plan, null);
      }
      assert.deepEqual(a.mine("database"), ["orders"]);
    }],
    ["an incomplete answer from Cloudflare cannot cause a deletion", async () => {
      const a = app({ orders: "database" });
      await a.sync();
      a.needs({});
      const [name] = [...fake.things.database.values()].map((t) => t.name).filter((n) => n.includes(a.project.id.replaceAll("-", "").slice(0, 12)));
      fake.hidden.add(name!);
      const view = await run(parts.plan(a.project));
      assert.match(view.problem!.text, /Hewr stopped/);
      assert.deepEqual(a.mine("database"), ["orders"]);
    }],
    ["only the plan on screen can be applied, once", async () => {
      const a = app({ msgs: "queue" });
      const plan = await a.plan();
      assert.match((await run(parts.apply(a.project, randomUUID()))).problem!.text, /Things changed/);
      assert.match((await run(parts.apply(a.project, plan!.id))).problem!.text, /Things changed/);
      assert.deepEqual(a.mine("queues"), []);
    }],
  ];
  await Promise.all(cases.map(([name, check]) => t.test(name, check)));
});

test("a crash right after something is made does not make a second one", async () => {
  const a = app({ orders: "database", msgs: "queue" });
  const plan = await a.plan();
  let made = 0;
  fake.onCreated = async () => {
    if (++made < 2) return new Promise((resolve) => setTimeout(resolve, 2_000)); // Neither answer gets back.
    killAll("SIGKILL");
  };
  const view = await run(parts.apply(a.project, plan!.id));
  fake.onCreated = null;
  assert.match(view.problem!.text, /didn’t finish/);
  assert.deepEqual(Object.values(await a.states()), ["unfinished", "unfinished"]);
  const changes = await a.sync();
  assert.ok(changes.every((c) => c.title.startsWith("Finish")));
  assert.deepEqual([a.mine("database"), a.mine("queues")], [["orders"], ["msgs"]]);
  assert.equal(await a.plan(), null);
});

test("problems are explained, with the raw error kept", async () => {
  const a = app({ orders: "database" });
  await a.sync();
  fake.failWith = { status: 401, code: 10000, message: "Authentication error" };
  const refused = await run(parts.status(a.project));
  assert.match(refused.problem!.text, /didn’t let Hewr in/);
  assert.match(refused.problem!.detail, /Authentication error/);
  assert.equal(refused.parts[0]!.state, "unknown");
  assert.match((await run(parts.plan(a.project))).problem!.text, /didn’t let/);
  fake.failWith = null;
  assert.match((await run(parts.connect(a.project, "short"))).problem!.text, /whole key/);
  assert.match(JSON.stringify(parts.history(a.project)), /Authentication error/);

  // Same key file, other account: must not look like everything was deleted.
  fake.account = "f".repeat(32);
  await run(cloudflare.connect(TOKEN));
  assert.match((await run(parts.plan(a.project))).problem!.text, /different Cloudflare account/);
  fake.account = ACCOUNT;
  await run(cloudflare.connect(TOKEN));
  assert.deepEqual(await a.states(), { "database.orders": "working" });
});

test("an app with no needs never contacts Cloudflare", async () => {
  const a = app({});
  rmSync(join(a.project.path, "hewr.json"));
  const before = fake.requests.length;
  assert.deepEqual((await run(parts.status(a.project))).parts, []);
  assert.equal(fake.requests.length, before);
});
