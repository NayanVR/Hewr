import assert from "node:assert/strict";
import type { Shoot } from "./look.ts";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Effect, Stream } from "effect";
import { fakeCloudflare } from "./cloudflare.fake.ts";
import { findings } from "../runtime/queries.mjs";
import { cleanUp, freePort } from "./fake.ts";

// A real app made from the starter, built by the real Vite, with its server on Cloudflare's real runtime. Only the account
// is pretend. The first run downloads that runtime, about 60 MB.
const home = realpathSync.native(mkdtempSync(join(tmpdir(), "hewr-site-"))); // Windows gives a shortened name.
const data = join(home, "data");
const cache = fileURLToPath(new URL("../../../node_modules/.cache/hewr-tools", import.meta.url));
mkdirSync(data);
mkdirSync(cache, { recursive: true });
symlinkSync(cache, join(data, "tools"), "junction");
const fake = await fakeCloudflare();
process.env.HEWR_DATA_DIR = data;
process.env.HEWR_PROJECTS_DIR = join(home, "apps");
process.env.HEWR_CLOUDFLARE_URL = fake.url;
const SECRET = "EAAG-made-up-token";
/** Stands in for WhatsApp: knows one number and one token, and repeats what it was sent when it refuses. */
const meta = createServer((request, response) => {
  if (request.url!.startsWith("/razorpay/")) {
    const known = [`rzp_test_madeup12:${SECRET}`, `rzp_live_madeup12:${SECRET}`].some((pair) => request.headers.authorization === `Basic ${Buffer.from(pair).toString("base64")}`);
    return void response.writeHead(known ? 200 : 401, { "content-type": "application/json" }).end(JSON.stringify(known ? { payment_links: [] } : { error: { description: "Authentication failed" } }));
  }
  const { authorization = "" } = request.headers;
  const good = authorization === `Bearer ${SECRET}` && request.url!.startsWith("/123456?");
  response.writeHead(good ? 200 : 400, { "content-type": "application/json" });
  response.end(JSON.stringify(good ? { display_phone_number: "+91 98765 43210", verified_name: "Asha Repairs" } : { error: { message: `Bad token ${authorization}` } }));
});
await new Promise<void>((resolve) => meta.listen(0, "127.0.0.1", resolve));
process.env.HEWR_META_URL = `http://127.0.0.1:${(meta.address() as AddressInfo).port}`;
process.env.HEWR_RAZORPAY_URL = `${process.env.HEWR_META_URL}/razorpay`;
const parts = await import("./parts.ts");
const site = await import("./site.ts");
const git = await import("./git.ts");
const copies = await import("./copies.ts");
const { strangersIn } = await import("./advice.ts");
const { lookAt, setCamera } = await import("./look.ts");
const { toTour } = await import("./tour.ts");
const cloudflare = await import("./cloudflare.ts");
const keeper = await import("./keeper.ts");
const { isRisky, rehearse } = await import("./rehearse.ts");
const { openPreview, closePreview, previewState, restartPreview, tryNow } = await import("./preview.ts");
const { listen } = await import("./hub.ts");
const { killAll } = await import("./proc.ts");
const run = Effect.runPromise;
const KEY = "test-token-0123456789-abcdefghij";

// Every app is really built, but the very same files only once: that is most of the time these tests take.
const { build } = site.workshop;
const built = new Map<string, Promise<{ dir: string; done: Effect.Success<ReturnType<typeof build>> }>>();
site.workshop.build = Effect.fnUntraced(function* (cwd: string, out: string) {
  const files = execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd, encoding: "utf8" });
  if (!built.has(files)) {
    const dir = mkdtempSync(join(home, "built-"));
    built.set(files, run(build(cwd, dir)).then((done) => ({ dir, done })));
  }
  const { dir, done } = yield* Effect.promise(() => built.get(files)!);
  cpSync(dir, out, { recursive: true });
  return done;
});

before(() => run(cloudflare.connect(KEY)));
after(() => {
  fake.close();
  meta.close();
  killAll("SIGKILL");
  cleanUp(home);
  setImmediate(() => process.exit());
});

const SERVER = `export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/broken") throw new Error("it broke");
    if (request.method === "POST") {
      const { item } = await request.json();
      await env.SHOP_ORDERS.prepare("INSERT INTO orders (item) VALUES (?)").bind(item).run();
      await env.MSGS.send(item);
    }
    return Response.json((await env.SHOP_ORDERS.prepare("SELECT * FROM orders ORDER BY id").all()).results);
  },
  async queue(batch, env) {
    for (const { body } of batch.messages) await env.SHOP_ORDERS.prepare("UPDATE orders SET seen = 1 WHERE item = ?").bind(body).run();
  },
};`;
const FIRST = "CREATE TABLE orders (id INTEGER PRIMARY KEY, item TEXT NOT NULL, seen INTEGER);\n-- the first step";
const STEPS = "server/migrations/shop-orders";
const NEEDS = { "shop-orders": "database", msgs: "queue" } as const;

async function app(files: Record<string, string>) {
  const path = join(home, "apps", randomUUID());
  cpSync(fileURLToPath(new URL("../templates/starter", import.meta.url)), path, { recursive: true, filter: (file) => !file.includes("node_modules") });
  const project = { id: randomUUID(), path, name: "Priya’s Bakery!" };
  const short = project.id.replaceAll("-", "").slice(0, 12);
  const change = async (label: string, changed: Record<string, string>) => {
    for (const [file, content] of Object.entries(changed)) {
      mkdirSync(dirname(join(path, file)), { recursive: true });
      writeFileSync(join(path, file), content);
    }
    await run(git.save(path, label));
  };
  const needs = (list: Record<string, string>) => JSON.stringify({ needs: Object.fromEntries(Object.entries(list).map(([key, type]) => [key, { type }])) });
  await run(git.init(path));
  await change("First version", files);
  return {
    project,
    change,
    needs,
    script: () => [...fake.scripts.values()].find((s) => s.tags.includes(`hewr-${short}`)),
    async plan(offline = false) {
      const view = await run(parts.planSite(project, offline));
      assert.equal(view.problem, null, JSON.stringify(view.problem));
      return view.plan!;
    },
    async publish(offline = false) {
      const plan = await this.plan(offline);
      const view = await run(parts.apply(project, plan.id));
      assert.equal(view.problem, null, JSON.stringify(view.problem));
      return { plan, site: view.site };
    },
  };
}

// Separate apps in one account, so they can run together.
test("apps", { concurrency: true }, (t) => Promise.all([
  t.test("a plain app goes online, is updated, and comes off again", async () => {
    const a = await app({});
    const { plan, site: online } = await a.publish();
    assert.match(plan.changes[0]!.cost, /^Free, however many/);
    const script = a.script()!;
    assert.match(script.id, /^priya-?s-bakery-[0-9a-f]{4}$/);
    assert.equal(online?.url, `https://${script.id}.${fake.subdomain}.workers.dev`);
    assert.equal(online?.state, "current");
    assert.ok(script.public);
    assert.doesNotMatch(script.code!, /it broke/); // Only what counts the visits.
    const page = fake.files.get(script.files["/index.html"]!)!;
    assert.match(page.type, /^text\/html/);
    assert.match(page.content.toString(), /id="root"/);
  
    await a.change("Bigger buttons", { "public/robots.txt": "User-agent: *" });
    assert.equal((await run(parts.status(a.project))).site?.state, "behind");
    const update = await a.publish();
    assert.match(update.plan.changes[0]!.effect, /Bigger buttons/);
    assert.equal(update.site?.state, "current");
    assert.ok(a.script()!.files["/robots.txt"]);
    assert.equal(a.script()!.id, script.id);
  
    assert.equal(await run(parts.mayBeOnline(a.project)), true);
    const off = await a.publish(true);
    assert.equal(off.plan.changes[0]!.danger, true);
    assert.equal(off.site, null);
    assert.equal(a.script(), undefined);
    assert.equal(await run(parts.mayBeOnline(a.project)), false);
  }),
  t.test("a new app with a server: one yes, and the Keeper holds what people save", async () => {
    const services = { email: { site: "api.example.com", keys: { EMAIL_KEY: { label: "API key" } } } };
    const files = (needs: object) => ({ "hewr.json": JSON.stringify({ needs, services }) });
    const needs = { "shop-orders": { type: "database" }, msgs: { type: "queue" } };
    const a = await app({ "server/index.ts": SERVER, [`${STEPS}/0001_orders.sql`]: FIRST, ...files(needs) });
    const orders = async (item?: string) => {
      const answer = await fetch(`${fake.url}/live/${a.script()!.id}/api/orders`, item ? { method: "POST", body: JSON.stringify({ item }) } : {});
      return ((await answer.json()) as { item: string }[]).map((order) => order.item);
    };
    fake.blinks = 2; // A new link.
    const { plan, site: online } = await a.publish();
    assert.deepEqual(plan.changes.map((c) => c.title), ["Put your app online", "Add Shop orders", "Add Msgs"]);
    assert.ok(plan.changes.every((c) => c.cost.startsWith("Free")));
    assert.deepEqual([online?.state, online?.steady], ["current", true]);
    assert.deepEqual((await run(parts.status(a.project))).parts.map((p) => p.state), ["working", "working"]);
    // Which app it is comes from us, and the app has no way to another one.
    const { bindings } = a.script()!.metadata;
    assert.deepEqual(bindings.find((b: any) => b.name === "KEEPER").props, { app: a.project.id.replaceAll("-", "").slice(0, 12) });
    assert.ok(!bindings.some((b: any) => b.type === "d1" || b.type === "durable_object_namespace"));
    assert.deepEqual(await orders("cake"), ["cake"]);

    // An update keeps what is saved, and a queue that is no longer used goes.
    await a.change("Note", { [`${STEPS}/0002_note.sql`]: "ALTER TABLE orders ADD COLUMN note TEXT", "server/index.ts": SERVER.replace(/\n.*MSGS.*/, ""), ...files({ "shop-orders": needs["shop-orders"] }) });
    const update = await a.publish();
    assert.deepEqual(update.plan.changes.map((c) => c.title), ["Update your app online", "Get Shop orders ready", "Remove Msgs"]);
    assert.deepEqual(await orders("bread"), ["cake", "bread"]);
    assert.deepEqual((await run(parts.status(a.project))).parts.map((p) => p.id), ["database.shop-orders"]);

    // Taken offline it is all kept, connected services too, and it is there when the app comes back.
    assert.equal((await run(parts.connectService(a.project, "email", "online", { EMAIL_KEY: SECRET }))).problem, null);
    await a.publish(true);
    const kept = await run(parts.status(a.project));
    assert.deepEqual([kept.site, kept.parts[0]!.state], [null, "resting"]);
    assert.equal(await run(parts.mayBeOnline(a.project)), true);
    assert.equal((await a.publish()).plan.changes.length, 1);
    assert.deepEqual(await orders(), ["cake", "bread"]);
    assert.equal((await run(parts.status(a.project))).services[0]!.online, "connected");
    assert.equal(a.script()!.secrets.EMAIL_KEY, "hewr.EMAIL_KEY.key");
  }),
  t.test("what must not be lost isn't, and what the app online uses stays", async () => {
    const a = await app({ "server/index.ts": SERVER, [`${STEPS}/0001_orders.sql`]: FIRST, "hewr.json": JSON.stringify({ needs: { "shop-orders": { type: "database" }, msgs: { type: "queue" } } }) });
    const first = await a.publish();
    assert.ok(first.plan.changes.every((c) => !c.danger));
    const { metadata, code } = a.script()!;
    assert.deepEqual(metadata.bindings.map((b: any) => [b.type, b.name]), [["json", "HEWR"], ["service", "KEEPER"], ["queue", "MSGS"]]);
    assert.deepEqual(metadata.assets.config.run_worker_first, ["/api/*"]);
    assert.match(code!, /it broke/);
    const queue = [...fake.things.queues.entries()].find(([, { name }]) => name === `hewr-${site.nameFor(a.project)}-msgs`)![0];
    assert.equal(fake.consumers.get(queue)!.length, 1);
    const db = (does: string, ...args: unknown[]) => run(keeper.talk<any>(cloudflare.connection()!, site.nameFor(a.project), "shop-orders", does, ...args));
    const rows = async () => (await db("page", "orders")).rows;
    await db("load", { tables: [], rest: [], rows: { orders: [{ item: "cake" }] } });

    // A step that could lose something is refused before anything happens.
    const before = a.script();
    for (const sql of ["DROP TABLE orders", "ALTER TABLE orders RENAME COLUMN item TO cake", "DELETE FROM orders", "ALTER TABLE orders ADD COLUMN lost TEXT; INSERT INTO nowhere VALUES (1);"]) {
      await a.change("Drop", { [`${STEPS}/0002_drop.sql`]: sql });
      assert.match((await run(parts.planSite(a.project, false))).problem!.text, /already saved.* stays as it was/s, sql);
    }
    assert.equal(a.script(), before);
    assert.deepEqual(await rows(), [{ id: 1, item: "cake", seen: null }]);

    // Files that don't arrive: nothing has been done to the database yet.
    await a.change("Cut off", { [`${STEPS}/0002_drop.sql`]: "ALTER TABLE orders ADD COLUMN note TEXT", "public/new.txt": randomUUID() });
    const cutOff = await a.plan();
    fake.refuse = new RegExp(`${before!.id}/assets-upload-session$`);
    const unsent = await run(parts.apply(a.project, cutOff.id));
    fake.refuse = null;
    assert.ok(unsent.problem);
    assert.equal(a.script(), before);
    assert.ok(!("note" in (await rows())[0]));

    // Repaired, it goes through, and is not done twice.
    await a.publish();
    assert.equal((await a.plan()).changes.length, 1);
    await a.change("Rewrite", { [`${STEPS}/0001_orders.sql`]: `${FIRST}!` });
    assert.match((await run(parts.planSite(a.project, false))).problem!.text, /rewritten after it went online/);

    // What the version online still uses stays until another one has taken its place.
    await a.change("Simpler", { [`${STEPS}/0001_orders.sql`]: FIRST, "hewr.json": a.needs({ "shop-orders": "database" }), "server/index.ts": SERVER.replace(/\n.*MSGS.*/, "") });
    assert.equal((await run(parts.status(a.project))).parts.find((p) => p.id === "queue.msgs")?.state, "online");
    await a.publish();
    assert.equal((await run(parts.status(a.project))).parts.length, 1);
    assert.equal(fake.consumers.get(queue)!.length, 0);
    assert.equal((await rows()).length, 1);
  }),
  t.test("how an app is used: who came, what they did and what went wrong, and nobody can be recognised", async () => {
    const code = `export default { async fetch(request, env) {
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("broken")) throw new Error("no luck with " + env.EMAIL_KEY);
      return new Response(null, { status: pathname.endsWith("bad") ? 400 : pathname.includes("/down") ? 503 : 200 });
    } }`;
    const actions = { "POST /api/orders": "Placed an order", "POST /api/orders/*/paid": "Marked as paid" };
    const services = { email: { site: "api.example.com", keys: { EMAIL_KEY: { label: "API key" } } } };
    const a = await app({ "server/index.ts": code, "hewr.json": JSON.stringify({ needs: {}, services, actions }) });
    assert.equal(await run(parts.used(a.project)), null);
    await a.publish();
    await run(parts.connectService(a.project, "email", "online", { EMAIL_KEY: SECRET }));
    const script = a.script()!;
    assert.match(fake.files.get(script.files["/index.html"]!)!.content.toString(), /sendBeacon.*<\/body>/s);
    const open = (ip: string, agent: string, from = "", origin = `https://${script.id}.test`) =>
      script.worker!("/api/_hewr", { method: "POST", headers: { origin, "cf-connecting-ip": ip, "user-agent": agent }, body: JSON.stringify({ from }) });
    assert.equal((await open("1.1.1.1", "iPhone Mobile", "https://www.instagram.com/p/asha")).status, 204);
    await open("1.1.1.1", "iPhone Mobile");
    await open("2.2.2.2", "Macintosh");
    await open("3.3.3.3", "Macintosh", "", "https://evil.example"); // Another website, pretending.
    await open("4.4.4.4", "Macintosh", "not an address");
    const post = (path: string) => script.worker!(path, { method: "POST" });
    for (const path of ["/api/orders", "/api/orders", "/api/orders/ravi@example.com/paid", "/api/orders/bad", "/api/other", "/api/down/ravi"]) await post(path);
    await assert.rejects(post("/api/broken"));
    await sleep(2_300);
    const used = (await run(parts.used(a.project)))!;
    assert.equal(used.days.length, 30);
    assert.deepEqual([used.days.at(-1)!.people, used.days.at(-1)!.visits], [2, 3]);
    assert.deepEqual([used.did, used.on, used.from], [[{ name: "Placed an order", n: 2 }, { name: "Marked as paid", n: 1 }], [{ name: "phone", n: 2 }, { name: "computer", n: 1 }], [{ name: "instagram.com", n: 1 }]]);
    assert.deepEqual(used.wrong.map(({ what, said, n }) => [what, said, n]).sort(), [["POST /api/broken", "no luck with •••", 1], ["POST /api/down", "Answered 503", 1]]);
    const { sql } = fake.kept.getByName(site.nameFor(a.project)).ctx.storage;
    const all = JSON.stringify(["used", "seen", "wrong"].map((table) => sql.exec(`SELECT * FROM ${table}`).toArray()));
    for (const secret of ["1.1.1.1", "ravi", "Macintosh", "/p/asha"]) assert.ok(!all.includes(secret), secret);
    // The same person once more is not another one, and tomorrow's secret is a new one.
    await run(Effect.promise(() => fake.kept.getByName(site.nameFor(a.project)).note({ day: "9999-01-01", counts: { visits: 1 }, people: ["1.1.1.1 iPhone Mobile"], wrong: [] })));
    assert.equal(sql.exec("SELECT * FROM seen").toArray().length, 1);
    for (const bad of [{ "/api/orders": "x" }, { "POST /api/orders?id=1": "x" }, { "POST /api/x": "" }]) {
      await a.change("Bad", { "hewr.json": JSON.stringify({ needs: {}, actions: bad }) });
      assert.match((await run(parts.status(a.project))).problem?.text ?? "", /can’t read the list/);
    }
  }),
  t.test("a service's keys go to the app online, survive an update, and show up nowhere else", async () => {
    const services = { whatsapp: { for: "Says when a repair is ready." }, email: { site: "api.example.com", keys: { EMAIL_KEY: { label: "API key" } } } };
    const a = await app({ "server/index.ts": "export default { fetch: () => new Response('hi') }", "hewr.json": JSON.stringify({ needs: {}, services }) });
    const { id } = a.project;
    const states = async () => (await run(parts.status(a.project))).services.map((s) => [s.key, s.known, s.online, s.preview]);
    const good = { WHATSAPP_PHONE_ID: "123456", WHATSAPP_TOKEN: ` ${SECRET} ` };
    assert.deepEqual(await states(), [["whatsapp", true, "offline", false], ["email", false, "offline", false]]);
    assert.match((await run(parts.connectService(a.project, "whatsapp", "online", good))).problem!.text, /online first/);

    await a.publish();
    assert.deepEqual((await states()).map((s) => s[2]), ["needed", "needed"]);
    const wrong = `${SECRET}-wrong`;
    const refused = (await run(parts.connectService(a.project, "whatsapp", "online", { ...good, WHATSAPP_TOKEN: wrong }))).problem!;
    assert.match(refused.text, /didn’t accept/);
    assert.ok(!JSON.stringify(refused).includes(SECRET));
    assert.match((await run(parts.connectService(a.project, "email", "online", {}))).problem!.text, /API key is empty/);
    assert.deepEqual(a.script()!.secrets, {});

    const view = await run(parts.connectService(a.project, "whatsapp", "online", { ...good, SOMETHING_ELSE: "x" }));
    assert.equal(view.problem, null);
    assert.deepEqual(a.script()!.secrets, { WHATSAPP_PHONE_ID: "123456", WHATSAPP_TOKEN: "hewr.WHATSAPP_TOKEN.key" }); // The app never has the key itself.
    assert.deepEqual(view.services[0]!.limit, { perDay: 100, today: 0 });
    assert.equal((await run(parts.limitService(a.project, "whatsapp", 30))).services[0]!.limit!.perDay, 30);
    assert.ok(!JSON.stringify(view).includes(SECRET));
    const kept = join(data, "parts", id);
    for (const file of readdirSync(kept, { withFileTypes: true })) if (file.isFile()) assert.ok(!readFileSync(join(kept, file.name), "utf8").includes(SECRET), file.name);

    await a.change("Something new", { "public/robots.txt": "User-agent: *" });
    await a.publish();
    assert.deepEqual((await states()).map((s) => s[2]), ["connected", "needed"]);
    assert.doesNotMatch((await a.plan(true)).changes[0]!.effect, /connected again/);
    await run(parts.disconnectService(a.project, "whatsapp", "online"));
    assert.deepEqual(a.script()!.secrets, {});

    // Payments: which keys are for real is said, and those are kept out of the preview.
    await a.change("Payments", { "hewr.json": JSON.stringify({ needs: {}, services: { razorpay: { for: "Takes payments." } } }) });
    await a.publish();
    const pay = (kind: string, where: "online" | "preview", secret = SECRET) =>
      run(parts.connectService(a.project, "razorpay", where, { RAZORPAY_KEY_ID: `rzp_${kind}_madeup12`, RAZORPAY_KEY_SECRET: secret }));
    assert.match((await pay("live", "preview")).problem!.text, /take real money/);
    assert.match((await pay("live", "online", "wrong")).problem!.text, /didn’t accept/);
    assert.match((await pay("other", "online")).problem!.text, /starts with rzp_live_/);
    assert.equal((await pay("test", "preview")).services[0]!.preview, true);
    assert.match((await pay("test", "online")).services[0]!.whose, /nobody really pays/);
    assert.equal((await pay("live", "online")).services[0]!.whose, "real payments");
    assert.deepEqual(a.script()!.secrets, { RAZORPAY_KEY_ID: "rzp_live_madeup12", RAZORPAY_KEY_SECRET: "hewr.RAZORPAY_KEY_SECRET.key" });
    for (const file of readdirSync(kept, { withFileTypes: true })) if (file.isFile()) assert.ok(!readFileSync(join(kept, file.name), "utf8").includes(SECRET), file.name);

    // A list that can't be right is refused, never taken to mean "nothing".
    for (const bad of [{ email: { keys: { path: { label: "x" } } } }, { a: { keys: { SAME_KEY: { label: "x" } } }, b: { keys: { SAME_KEY: { label: "x" } } } }]) {
      await a.change("Bad", { "hewr.json": JSON.stringify({ needs: {}, services: bad }) });
      assert.match((await run(parts.status(a.project))).problem?.text ?? "", /can’t read the list/);
    }
    await a.change("Clash", { "hewr.json": JSON.stringify({ needs: { "email-key": { type: "database" } }, services }) });
    assert.match((await run(parts.status(a.project))).problem?.detail ?? "", /both a key and a part/);
  }),
  t.test("the preview shows what would be sent, sends it only with keys of its own, and keeps those out of the app", async () => {
    // Another company: remembers what reached it.
    const reached: string[] = [];
    const company = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += chunk)).on("end", () => (reached.push(`${request.url} ${request.headers.authorization} ${body}`), response.end('{"real":true}')));
    }).listen(0, "127.0.0.1");
    await new Promise((resolve) => company.once("listening", resolve));
    const site = `127.0.0.1:${(company.address() as AddressInfo).port}`;
    const list = (site: string) => JSON.stringify({ needs: {}, services: { email: { label: "Email", site, keys: { EMAIL_KEY: { label: "API key" }, EMAIL_ID: { label: "Account", open: true } } } } });
    const code = `export default { async fetch(request, env) {
      const kind = new URL(request.url).pathname.split("/").pop();
      if (kind === "key") return Response.json([env.EMAIL_KEY, env.EMAIL_ID, "KEEPER" in env]);
      if (kind === "broken") throw new Error("no " + env.EMAIL_ID);
      const url = kind === "other" ? "http://127.0.0.1:1/x" : "http://${site}/send?key=" + env.EMAIL_KEY;
      const answer = await fetch(url, { method: "POST", headers: { authorization: "Basic " + btoa(env.EMAIL_ID + ":" + env.EMAIL_KEY), "content-type": "application/json" }, body: JSON.stringify({ to: "asha@example.com", subject: "Your bill" }) });
      return Response.json([answer.status, await answer.json()]);
    } }`;
    const a = await app({ "server/index.ts": code, "hewr.json": list(site) });
    const target = { ...a.project, port: await freePort() };
    const url = `http://127.0.0.1:${target.port}/api/`;
    const ask = async (what: string) => (await (await fetch(url + what)).json()) as any[];
    const told: any[] = [];
    const listening = await run(Effect.scoped(Effect.gen(function* () {
      const events = yield* listen(a.project.id);
      yield* openPreview(target);
      assert.deepEqual(yield* Effect.promise(() => ask("key")), ["hewr.EMAIL_KEY.key", "preview", false]);
      const [status, answer] = yield* Effect.promise(() => ask("send"));
      assert.equal(status, 200);
      assert.match(answer.id, /^preview_/);
      yield* events.pipe(Stream.filter((event) => event.t === "shown"), Stream.take(1), Stream.runForEach((event) => Effect.sync(() => told.push(event))));
      return true;
    })));
    assert.ok(listening);
    assert.deepEqual(told, [{ t: "shown", shown: { label: "Email", to: "asha@example.com", text: "Your bill" } }]);
    assert.equal(reached.length, 0);

    // With keys: the app still only has the stand-in, and the company gets the real one. No other address does.
    const values = { EMAIL_KEY: SECRET, EMAIL_ID: "shop-7-account" };
    assert.equal((await run(parts.connectService(a.project, "email", "preview", values))).services[0]!.preview, true);
    await run(restartPreview(target));
    assert.deepEqual(await ask("key"), ["hewr.EMAIL_KEY.key", "shop-7-account", false]);
    assert.deepEqual(await ask("send"), [200, { real: true }]);
    assert.deepEqual(reached, [`/send?key=${SECRET} Basic ${Buffer.from(`shop-7-account:${SECRET}`).toString("base64")} {"to":"asha@example.com","subject":"Your bill"}`]);
    assert.equal((await ask("other"))[0], 403);
    for (let sent = 1; sent < 20; sent++) assert.equal((await ask("send"))[0], 200);
    assert.equal((await ask("send"))[0], 429);
    assert.equal(reached.length, 20);
    company.close();

    const socket = new WebSocket(`ws://127.0.0.1:${target.port}`, "vite-hmr");
    const heard = new Promise<string>((resolve) => (socket.onmessage = ({ data: text }) => /"error"/.test(String(text)) && resolve(String(text))));
    await new Promise((resolve, reject) => ((socket.onopen = resolve), (socket.onerror = reject)));
    await fetch(`${url}broken`);
    assert.match(await heard, /no •••/);
    // Something the server uses and nobody was told about is a mistake to repair, not a key that is silently missing.
    const missed = new Promise<string>((resolve) => (socket.onmessage = ({ data: text }) => /does not list/.test(String(text)) && resolve(String(text))));
    await a.change("Unlisted", { "server/index.ts": `${code} // env.SMS_KEY` });
    assert.match(await missed, /env\.SMS_KEY/);
    socket.close();

    await run(parts.disconnectService(a.project, "email", "preview"));
    closePreview(a.project.id);
  }),
  t.test("an app does things by itself: what is due, once, and how it went", async () => {
    const code = `export default {
      fetch: () => new Response("hi"),
      async scheduled({ cron }, env) {
        if (cron === "bills") throw new Error("no " + (env.EMAIL_KEY ?? "key"));
        await env.SHOP_ORDERS.prepare("INSERT INTO orders (item) VALUES (?)").bind(cron).run();
        return "1 sent";
      },
    };`;
    const list = (schedules: object) => JSON.stringify({ needs: { "shop-orders": { type: "database" } }, schedules, services: { email: { keys: { EMAIL_KEY: { label: "Key" } } } } });
    const both = { reminders: { at: "18:00", zone: "Asia/Kolkata" }, bills: { label: "Monthly bills", at: "09:15", date: 1, zone: "America/New_York" } };
    const a = await app({ "server/index.ts": code, [`${STEPS}/0001_orders.sql`]: FIRST, "hewr.json": list(both) });
    const seen = async () => (await run(parts.status(a.project))).schedules.map((s) => [s.key, s.online, s.last?.state ?? null]);
    assert.deepEqual(await seen(), [["reminders", "offline", null], ["bills", "offline", null]]);

    // No timer left in the account: the app is online, the page says what is missing, and updating again finishes it.
    fake.timersLeft = 0;
    const plan = await a.plan();
    assert.match(plan.changes.find((c) => c.id === "schedules")!.effect, /Reminders, Monthly bills/);
    const full = await run(parts.apply(a.project, plan.id));
    fake.timersLeft = 5;
    assert.match(full.problem!.text, /room for five/);
    assert.equal(full.site?.state, "behind");
    assert.ok(full.site?.url);
    assert.deepEqual((await seen()).map((s) => s[1]), ["waiting", "waiting"]);
    await a.publish();
    assert.deepEqual(a.script()!.timers, ["*/15 * * * *"]);
    assert.deepEqual(await seen(), [["reminders", "on", null], ["bills", "on", null]]);

    // The very code that went online, woken at different moments.
    const wake = (time: string) => a.script()!.wake!(Date.parse(time));
    const made = async () => (await run(keeper.talk<any>(cloudflare.connection()!, a.project.id.replaceAll("-", "").slice(0, 12), "shop-orders", "page", "orders"))).rows.length;
    await wake("2026-12-29T18:00:00Z"); // Six in the evening, but in London.
    assert.equal(await made(), 0);
    await wake("2026-12-29T12:30:00Z");
    await wake("2026-12-29T12:30:00Z"); // Cloudflare does this now and then.
    assert.equal(await made(), 1);
    await wake("2027-07-01T13:15:00Z"); // Summer time in New York.
    const { schedules } = await run(parts.status(a.project));
    assert.deepEqual(schedules.map((s) => [s.last?.state, s.last?.said]), [["done", "1 sent"], ["failed", "no key"]]);
    await wake("2027-01-01T13:15:00Z"); // An hour early in winter.
    assert.equal((await run(parts.status(a.project))).schedules[1]!.last?.at, Date.parse("2027-07-01T13:15:00Z"));

    await a.change("Not any more", { "hewr.json": list({}) });
    await a.publish();
    assert.deepEqual(a.script()!.timers, []);
    for (const bad of [{ x: { at: "09:07" } }, { x: { at: "09:00", zone: "Mars/Base" } }, { x: { at: "09:00", days: ["Mon"] } }, { X: { at: "09:00" } }]) {
      await a.change("Bad", { "hewr.json": list(bad) });
      assert.match((await run(parts.status(a.project))).problem?.detail ?? "", /schedules\./);
    }
  }),
  t.test("the preview runs the server too, and follows it as it changes", async () => {
    const a = await app({});
    const target = { ...a.project, port: await freePort() };
    const { id } = a.project;
    const url = `http://127.0.0.1:${target.port}/api/orders`;
    const ask = async (init?: RequestInit) => {
      const answer = await fetch(url, init);
      return answer.ok ? ((await answer.json()) as any[]) : answer.status;
    };
    const until = async (what: string, met: () => Promise<boolean>) => {
      for (let tries = 0; !(await met().catch(() => false)); tries++) {
        assert.ok(tries < 1_200, // The first time, Cloudflare's runtime is downloaded meanwhile.
          `gave up waiting for: ${what}`);
        await sleep(100);
      }
    };
    await run(openPreview(target));
    assert.equal(previewState(id).phase, "ready", previewState(id).error ?? "");
    assert.match(await (await fetch(url)).text(), /<html/); // No server yet, so the app itself answers, as it would online.
  
    // Claude adds one while the app is on screen.
    await a.change("Server", { "hewr.json": a.needs(NEEDS), [`${STEPS}/0001_orders.sql`]: FIRST, "server/index.ts": SERVER });
    await until("the server", async () => Array.isArray(await ask()));
    assert.equal((await ask({ method: "POST", body: '{"item":"cake"}' }) as any[]).length, 1);
    await until("the queue", async () => (await ask() as any[])[0].seen === 1);
    assert.equal((await fetch(url.replace("orders", "broken"))).status, 500);
  
    // A further step keeps what is there; a rewritten one starts over.
    await a.change("More", { [`${STEPS}/0002_note.sql`]: "ALTER TABLE orders ADD COLUMN note TEXT" });
    await until("the new column", async () => "note" in (await ask() as any[])[0]);
    await a.change("Rewritten", { [`${STEPS}/0001_orders.sql`]: FIRST.replace("item TEXT", "colour TEXT, item TEXT") });
    await until("a fresh start", async () => (await ask() as any[]).length === 0);
  
    // And it is all still there after a restart.
    await ask({ method: "POST", body: '{"item":"bread"}' });
    closePreview(id);
    await run(openPreview(target));
    assert.deepEqual((await ask() as any[]).map((o) => o.item), ["bread"]);
    closePreview(id);
  }),
]).then(() => {}));

// Not among the others: only two previews stay open at once, and those use both.
test("in the preview, it does what it would do by itself when asked", async () => {
  const code = `export default { fetch: async (r, env) => Response.json((await env.SHOP_ORDERS.prepare("SELECT item FROM orders").all()).results), async scheduled({ cron }, env) {
    if (cron === "bills") throw new Error("it broke");
    await env.SHOP_ORDERS.prepare("INSERT INTO orders (item) VALUES (?)").bind(cron).run();
    return "1 sent";
  } };`;
  const a = await app({ "server/index.ts": code, [`${STEPS}/0001_orders.sql`]: FIRST, "hewr.json": JSON.stringify({ needs: { "shop-orders": { type: "database" } }, schedules: { reminders: { at: "18:00" }, bills: { at: "hourly" } } }) });
  const target = { ...a.project, port: await freePort() };
  await assert.rejects(run(tryNow(a.project.id, "reminders")), /isn’t running yet/);
  await run(openPreview(target));
  assert.deepEqual(await run(tryNow(a.project.id, "reminders")), { worked: true, said: "1 sent" });
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${target.port}/api/`)).json(), [{ item: "reminders" }]);
  assert.deepEqual(await run(tryNow(a.project.id, "bills")), { worked: false, said: "it broke" });
  assert.equal((await run(tryNow(a.project.id, "nothing"))).worked, false);
  closePreview(a.project.id);
});

test("a domain bought elsewhere: email comes along, nothing changes until the user has moved it, and there is a way back", async () => {
  const a = await app({});
  await a.publish();
  const main = "asha-repairs.co.in";
  Object.assign(fake.dns, {
    "co.in NS": ["ns1.registry.in."],
    [`${main} NS`]: ["ns1.dns-parking.com.", "ns2.dns-parking.com."],
    [`${main} A`]: ["192.0.2.7"],
    [`${main} MX`]: ["10 mx1.hostinger.com.", "20 mx2.hostinger.com."],
    [`${main} TXT`]: ['"v=spf1 include:_spf.mail.hostinger.com ~all"'],
    [`${main} DS`]: ["2371 13 2 ABCD"],
    [`www.${main} CNAME`]: [`${main}.`],
    [`hostingermail-a._domainkey.${main} CNAME`]: ["hostingermail-a.dkim.mail.hostinger.com."],
  });
  // Allowed only by someone who brings a domain.
  assert.match((await run(parts.planAddress(a.project, main, true))).problem!.text, /permission/);
  const file = join(data, "cloudflare.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), domains: true }));
  assert.match((await run(parts.planAddress(a.project, "not a domain", true))).problem!.text, /doesn’t look like/);
  assert.match((await run(parts.planAddress(a.project, "nobody-has-this.com", true))).problem!.text, /can’t find/);

  const { plan } = await run(parts.planAddress(a.project, `https://www.${main}/shop`, true));
  assert.deepEqual(plan!.changes.map(({ id, danger }) => [id, danger]), [["address", false], ["settings", false], ["replace", true]]);
  assert.match(plan!.changes[1]!.effect, /email at Hostinger.*two lines at Hostinger/);
  // Bought at one, hosted at another: the register knows.
  fake.sold[main] = "GoDaddy.com, LLC";
  assert.match((await run(parts.planAddress(a.project, main, true))).plan!.changes[1]!.effect, /email at Hostinger.*two lines at GoDaddy/);
  fake.sold[main] = "NameCheap, Inc.";
  assert.match((await run(parts.planAddress(a.project, main, true))).plan!.changes[1]!.effect, /two lines at NameCheap,/);
  assert.equal(fake.zones.size, 0); // Only looked.

  const agreed = await run(parts.planAddress(a.project, main, true));
  const waiting = await run(parts.apply(a.project, agreed.plan!.id));
  assert.equal(waiting.problem, null);
  const zone = [...fake.zones.values()][0]!;
  assert.equal(zone.name, main);
  const lines = () => zone.records.map(({ type, name, content }) => `${type} ${name.replace(main, "@")} ${content}`).sort();
  const before = lines();
  assert.deepEqual(before, ["A @ 192.0.2.7", "CNAME hostingermail-a._domainkey.@ hostingermail-a.dkim.mail.hostinger.com", "CNAME www.@ asha-repairs.co.in", "MX @ mx1.hostinger.com", "MX @ mx2.hostinger.com", 'TXT @ "v=spf1 include:_spf.mail.hostinger.com ~all"']);
  assert.ok(zone.records.every(({ proxied }) => !proxied));
  assert.deepEqual([waiting.address!.state, waiting.address!.name, waiting.address!.seller!.name, waiting.address!.seller!.steps.length, waiting.address!.secured, waiting.address!.arrived], ["waiting", main, "NameCheap", 3, true, false]);
  assert.match(waiting.site!.url!, /workers\.dev$/);

  // Seen, but Cloudflare isn't ready. Then it is, and the app takes over.
  fake.dns[`${main} NS`] = zone.name_servers.map((name) => `${name}.`);
  assert.deepEqual((({ address }) => [address!.state, address!.arrived])(await run(parts.checkAddress(a.project))), ["waiting", true]);
  assert.equal(fake.domains.length, 0);
  zone.status = "active";
  const there = await run(parts.checkAddress(a.project));
  assert.deepEqual([there.problem, there.address!.state, there.site!.url], [null, "online", `https://${main}`]);
  assert.deepEqual(fake.domains.map(({ hostname }) => hostname), [main, `www.${main}`]);
  assert.deepEqual(lines(), before.filter((line) => !/^(A @|CNAME www)/.test(line)));

  // Another app can't take it.
  const b = await app({});
  await b.publish();
  assert.match((await run(parts.planAddress(b.project, main, true))).problem!.text, /already uses/);

  // Offline and back, it has its address again.
  await a.publish(true);
  assert.equal(fake.domains.length, 0);
  assert.equal((await run(parts.status(a.project))).address!.state, "resting");
  assert.equal((await a.publish()).site!.url, `https://${main}`);

  // Removed outside Hewr is noticed. Leaving puts back what was there, and the domain itself stays.
  const kept = fake.domains;
  fake.domains = [];
  assert.equal((await run(parts.status(a.project))).address!.state, "lost");
  fake.domains = kept;
  const left = await run(parts.leaveAddress(a.project));
  assert.deepEqual([left.problem, left.address], [null, null]);
  assert.match(left.site!.url!, /workers\.dev$/);
  assert.deepEqual(lines(), before);
  assert.equal(fake.zones.size, 1);
});

test("a domain whose settings can't all be read is left alone, and a refused address gets its website back", async () => {
  const a = await app({});
  await a.publish();
  Object.assign(fake.dns, { "mine.example NS": ["ns01.domaincontrol.com."], "app.mine.example A": ["192.0.2.9"] });
  const { fetch: real } = globalThis;
  globalThis.fetch = (async (input: string, init?: RequestInit) =>
    String(input).includes("/dns-query") && String(input).includes("type=MX") ? Response.json({ Status: 2 }) : real(input, init)) as typeof fetch;
  const failed = await run(parts.planAddress(a.project, "app.mine.example", true)).finally(() => (globalThis.fetch = real));
  assert.match(failed.problem!.text, /changed nothing/);

  // Already looked after by this account: nothing to do elsewhere.
  const record = { id: "old", type: "A", name: "app.mine.example", content: "192.0.2.9", proxied: true };
  fake.zones.set("z", { id: "z", name: "mine.example", status: "active", name_servers: [], original_registrar: "GoDaddy.com, LLC", records: [record] });
  const { plan } = await run(parts.planAddress(a.project, "app.mine.example", true));
  assert.deepEqual(plan!.changes.map(({ id }) => id), ["address", "replace"]);
  globalThis.fetch = (async (input: string, init?: RequestInit) =>
    init?.method === "PUT" && String(input).endsWith("/workers/domains") ? Response.json({ success: false, errors: [{ code: 1, message: "no" }] }, { status: 500 }) : real(input, init)) as typeof fetch;
  const refused = await run(parts.apply(a.project, plan!.id)).finally(() => (globalThis.fetch = real));
  assert.ok(refused.problem);
  assert.deepEqual(fake.zones.get("z")!.records.map(({ content, proxied }) => [content, proxied]), [["192.0.2.9", true]]);
  // Trying again is enough.
  assert.equal((await run(parts.checkAddress(a.project))).site!.url, "https://app.mine.example");
});

test("only a subdomain: one line to add, the domain stays where it is, and nothing is left behind", async () => {
  const a = await app({});
  await a.publish();
  const name = "app.stays.example";
  Object.assign(fake.dns, { "stays.example NS": ["ns1.dns-parking.com."], "stays.example MX": ["10 mx1.hostinger.com."], "mail.stays.example MX": ["10 mx1.hostinger.com."] });
  const file = join(data, "cloudflare.json");
  const allow = (extra: object) => writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...extra }));
  allow({ domains: false, pages: false });
  const plan = (typed: string) => run(parts.planAddress(a.project, typed, false));
  assert.match((await plan(name)).problem!.text, /permission/);
  allow({ pages: true });
  assert.match((await plan("stays.example")).problem!.text, /like app\.stays\.example/);
  assert.match((await plan("mail.stays.example")).problem!.text, /something else/);
  fake.dns[`${name} A`] = ["192.0.2.5"];
  assert.deepEqual((await plan(name)).plan!.changes.map(({ id, danger }) => [id, danger]), [["address", false], ["replace", true]]);
  assert.equal(fake.pages.size, 0); // Only looked.

  const zones = fake.zones.size;
  const waiting = await run(parts.apply(a.project, (await plan(name)).plan!.id));
  assert.equal(waiting.problem, null);
  const { target } = waiting.address!.line!;
  assert.deepEqual([waiting.address!.state, waiting.address!.line!.name, waiting.address!.seller!.name], ["waiting", "app", "Hostinger"]);
  assert.match(waiting.site!.url!, /workers\.dev$/);
  assert.equal((await run(parts.checkAddress(a.project))).address!.arrived, false);

  // Another app can't have it.
  const b = await app({});
  await b.publish();
  const other = await run(parts.planAddress(b.project, name, false));
  assert.match((await run(parts.apply(b.project, other.plan!.id))).problem!.text, /already uses/);

  delete fake.dns[`${name} A`];
  fake.dns[`${name} CNAME`] = [`${target}.`];
  const there = await run(parts.checkAddress(a.project));
  assert.deepEqual([there.problem, there.address!.state, there.site!.url], [null, "online", `https://${name}`]);
  assert.equal(fake.zones.size, zones);

  // Offline it says so, and it comes back by itself.
  await a.publish(true);
  assert.equal((await fetch(`${fake.url}/live/${name}/`)).status, 503);
  assert.equal((await run(parts.status(a.project))).address!.state, "resting");
  assert.equal((await a.publish()).site!.url, `https://${name}`);

  // Removed outside Hewr is noticed.
  const [, kept] = [...fake.pages].find(([, one]) => one.domains.includes(name))!;
  kept.domains = kept.domains.filter((one) => one !== name);
  assert.equal((await run(parts.status(a.project))).address!.state, "lost");
  kept.domains.push(name);
  const left = await run(parts.leaveAddress(a.project));
  assert.deepEqual([left.problem, left.address], [null, null]);
  assert.match(parts.history(a.project)[0]!.detail!, /192\.0\.2\.5/); // The way back to what was there.
  assert.ok(![...fake.pages.values()].includes(kept));
});

test("a subdomain of a domain that is in the account already needs nothing from the user", async () => {
  const a = await app({});
  await a.publish();
  const file = join(data, "cloudflare.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), domains: true, pages: true }));
  fake.zones.set("here", { id: "here", name: "here.example", status: "active", name_servers: [], original_registrar: null, records: [] });
  const { plan } = await run(parts.planAddress(a.project, "app.here.example", false));
  const there = await run(parts.apply(a.project, plan!.id));
  assert.deepEqual([there.problem, there.address!.line, there.site!.url], [null, undefined, "https://app.here.example"]);
});

test("an app that doesn't build leaves what is online alone, and cut-off publishing is noticed", async () => {
  const a = await app({});
  await a.change("Broken", { "src/App.tsx": "export default (" });
  const { problem, plan } = await run(parts.planSite(a.project, false));
  assert.match(problem!.text, /couldn’t be made ready/);
  assert.match(problem!.detail, /App\.tsx/);
  assert.equal(plan, null);
  assert.ok(!existsSync(join(home, "apps/.chats", `online-${a.project.id}`)));

  await a.change("Fixed", { "src/App.tsx": "export default () => <p>Hi</p>;" });
  const ready = await a.plan();
  // Whatever happens after the app is there: the answer never arrives.
  const { subdomain } = fake;
  fake.subdomain = null;
  const failing = setInterval(() => a.script() && (fake.failWith = { status: 500, code: 1, message: "gone" }), 1);
  const cut = await run(parts.apply(a.project, ready.id));
  clearInterval(failing);
  fake.failWith = null;
  fake.subdomain = subdomain;
  assert.ok(cut.problem);
  assert.equal(await run(parts.mayBeOnline(a.project)), true);
  assert.equal((await run(parts.status(a.project))).site?.state, "behind");
  assert.equal((await a.publish()).site?.state, "current");
});

test("the server a new app is told to make: it works as written, and a stranger who is let in is noticed", async () => {
  const told = readFileSync(new URL("../templates/starter/CLAUDE.md", import.meta.url), "utf8").replaceAll("\r\n", "\n"); // As Git has it on Windows.
  const block = (kind: string) => new RegExp(`\\n\`\`\`${kind}\\n([\\s\\S]*?)\`\`\``).exec(told)![1]!;
  const code = block("ts");
  const tables = `${block("sql")}CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, paise INTEGER); CREATE TABLE orders (id INTEGER PRIMARY KEY, customer TEXT); INSERT INTO orders (customer) VALUES ('Asha');`;
  const more = `.get("/broken", () => { throw new Error("it broke"); }).get("/menu"`;
  const a = await app({ "hewr.json": JSON.stringify({ needs: { shop: { type: "database" } } }), "server/migrations/shop/0001_start.sql": tables, "server/index.ts": code.replace('.get("/menu"', more) });
  await run(copies.install(a.project.path));
  assert.equal(await run(copies.check(a.project.path)), null);
  assert.deepEqual(findings(a.project.path), []);
  assert.deepEqual(await run(strangersIn(a.project.path)), []);

  // The AI's examples go in as from the owner, before the pictures are taken, and what the server refuses is told.
  let shown = null as Shoot | null;
  setCamera(async (what) => ((shown = what), [{ pictures: [{ size: "phone", data: (await (await fetch(`${what.url}/api/open/setup`)).text()) }], problems: [] }]));
  const look = await run(lookAt(a.project.path, toTour({ examples: [{ call: "POST /api/staff", body: { role: "staff" } }, { call: "POST /api/open/sign-in", body: {} }] })));
  assert.deepEqual(look.screens, [{ name: "First screen", files: ["node_modules/.hewr-look/1-phone.jpg"] }]);
  assert.match(look.problems.join("\n"), /^POST \/api\/staff with \{"role":"staff"\} answered 404 .*\nPOST \/api\/open\/sign-in with \{\} answered 401 /, "the owner was let in, and there is no such address");
  assert.equal(shown!.person.name, "Asha");
  await assert.rejects(fetch(shown!.url), "it is gone afterwards");

  await a.publish();
  const ask = async (path: string, body?: object, token?: string, ip = "1.2.3.4") => {
    const answer = await fetch(`${fake.url}/live/${a.script()!.id}/api${path}`, { method: body ? "POST" : "GET", headers: { "cf-connecting-ip": ip, ...(token && { authorization: `Bearer ${token}` }) }, ...(body && { body: JSON.stringify(body) }) });
    return [answer.status, await answer.json().catch(() => null)] as [number, any];
  };
  const owner = { name: "Priya", password: "correct horse" };
  assert.deepEqual(await ask("/open/menu"), [200, []]);
  assert.deepEqual(await ask("/open/setup"), [200, { needed: true }]);
  assert.equal((await ask("/open/sign-in", owner))[0], 401);
  // Only with the link from Hewr, and only until there is an owner.
  const link = async () => (await run(parts.status(a.project))).site!.owner;
  const linked = /^https:.*\/#owner=(\w{32})$/.exec((await link())!)![1]!;
  for (const code of [undefined, "", "0".repeat(32)]) assert.equal((await ask("/open/setup", { ...owner, code }))[0], 403);
  Object.assign(owner, { code: linked });
  assert.equal((await ask("/open/setup", { ...owner, password: "short" }))[0], 400);
  // Two at once: there is one owner.
  const both = await Promise.all([ask("/open/setup", owner), ask("/open/setup", { ...owner, name: "Someone else" })]);
  assert.deepEqual(both.map(([status]) => status).sort(), [200, 409]);
  const { person } = both.find(([status]) => status === 200)![1];
  assert.deepEqual(await ask("/open/setup"), [200, { needed: false }]);
  assert.equal((await ask("/open/sign-in", { name: person.name, password: "wrong horse" }))[0], 401);
  const [, { token }] = await ask("/open/sign-in", { ...owner, name: person.name.toUpperCase() });
  assert.deepEqual(await ask("/orders", undefined, token), [200, [{ id: 1, customer: "Asha" }]]);
  assert.equal((await ask("/orders"))[0], 401);
  assert.equal((await ask("/orders", undefined, "0".repeat(64)))[0], 401);
  assert.deepEqual(await ask("/open/sign-out", {}, token), [200, { ok: true }]);
  assert.equal((await ask("/orders", undefined, token))[0], 401);
  assert.equal((await ask("/open/broken"))[0], 500);

  assert.equal(await link(), null);

  // Guessing: also many at once, and no name or place is told apart. Nobody else is kept out, and the right password costs nothing.
  const signIn = async (name: string, password: string, ip: string) => (await ask("/open/sign-in", { name, password }, undefined, ip))[0];
  for (let n = 0; n < 11; n++) assert.equal(await signIn(person.name, owner.password, "9.9.9.9"), 200);
  const tries = await Promise.all([...Array(14)].map((_, n) => signIn(person.name, `wrong horse ${n}`, `2001:db8:1:2:${n}::1`)));
  assert.equal(tries.filter((status) => status === 401).length, 10);
  assert.equal(tries.filter((status) => status === 429).length, 4);
  assert.equal(await signIn(person.name.toUpperCase(), owner.password, "2001:db8:1:2::7"), 429);
  assert.equal(await signIn(person.name, owner.password, "2001:db8:1:3::7"), 200);
  const names = await Promise.all([...Array(52)].map((_, n) => signIn(`Nobody ${n}`, "wrong horse", "7.7.7.7")));
  assert.equal(names.filter((status) => status === 429).length, 2);

  // Signed in is not enough where it is only for the owner.
  await a.change("Staff", { "server/index.ts": code.replace('only("owner")', 'only("boss")') });
  await a.publish();
  const [, again] = await ask("/open/sign-in", { ...owner, name: person.name });
  assert.equal((await ask("/orders", undefined, again.token))[0], 403);

  // Every way we could think of to forget the check.
  const last = 'route("/api", closed)';
  const wrong: [string, string, RegExp][] = [
    ["  .use(only(\"owner\"))", "", /^GET \/api\/orders answers 200 to someone who isn't signed in/],
    [last, `get("/api/customers/:id", (c) => c.json([])).${last}`, /^GET \/api\/customers\/:id answers 200/],
    [last, `all("/api/files/*", (c) => c.text("hi")).${last}`, /^ALL \/api\/files\/\* answers 200/],
    [last, `all("*", (c) => c.text("hi")).${last}`, /^ALL \/(api\/)?\* answers 200/],
    ['only("owner")', '(c, next) => c.req.header("authorization") ? next() : c.json({}, 401)', /someone with a made-up sign-in/],
    [last, `post("/api/orders", async (c) => c.json((await c.req.json()).items.length)).${last}`, /^POST \/api\/orders answers 500/],
    ["const { routes", 'if (Date) throw new Error("no start");\nconst { routes', /^Can't work: the server doesn't start[\s\S]*no start/],
    ["export default new Hono", "const app = new Hono", /^server\/index\.ts doesn't give Hono's app/],
  ];
  await Promise.all(wrong.map(async ([from, to, expected]) => {
    assert.ok(code.includes(from), from);
    const path = join(home, randomUUID());
    cpSync(a.project.path, path, { recursive: true, filter: (file) => !/node_modules|\.git$/.test(file) });
    symlinkSync(join(a.project.path, "node_modules"), join(path, "node_modules"), "junction");
    writeFileSync(join(path, "server/index.ts"), code.replace(from, to) + (to.startsWith("const app") ? "export default { fetch: app.fetch };" : ""));
    assert.match((await run(strangersIn(path)))[0] ?? "", expected, to);
  }));
});

test("browsers may keep the files, and a page that was open during an update still finds its own", async () => {
  const screen = (text: string) => ({ "src/App.tsx": `export default () => <p>${text}</p>;`, "public/assets/logo.svg": "<svg/>" });
  const a = await app(screen("One"));
  const files = () => Object.keys(a.script()!.files).filter((file) => file.startsWith("/_hewr/"));
  await a.publish();
  const first = files();
  assert.ok(first.length);
  assert.ok("/assets/logo.svg" in a.script()!.files); // The app's own, whose name stays the same, is not kept.
  assert.match(a.script()!.metadata.assets.config._headers, /^\/_hewr\/\*\n {2}Cache-Control: .*immutable\n$/);
  await a.change("Two", screen("Two"));
  await a.publish();
  const second = files();
  assert.ok(first.every((file) => second.includes(file)) && second.length > first.length);
  // A month after it was replaced it is gone, however long it had been online.
  const noted = join(home, "data/parts", a.project.id, "live/kept.json");
  const kept = JSON.parse(readFileSync(noted, "utf8"));
  assert.ok(Object.values(kept).every((at) => Date.now() - (at as number) < 60_000));
  writeFileSync(noted, JSON.stringify(Object.fromEntries(Object.keys(kept).map((file) => [file, Date.now() - 31 * 86_400_000]))));
  await a.change("Three", screen("Three"));
  await a.publish();
  assert.ok(!files().includes(first.find((file) => file.endsWith(".js"))!));
});

test("an update that changes what is saved needs a yes, can be undone, and one that doesn't work puts the old one back", async () => {
  const a = await app({ "server/index.ts": SERVER.replace(/\n.*MSGS.*/, ""), [`${STEPS}/0001_orders.sql`]: FIRST, "hewr.json": JSON.stringify({ needs: { "shop-orders": { type: "database" } } }) });
  const orders = async (item?: string) => {
    const answer = await fetch(`${fake.url}/live/${a.script()!.id}/api/orders`, item ? { method: "POST", body: JSON.stringify({ item }) } : {});
    return ((await answer.json()) as { item: string }[]).map((order) => order.item);
  };
  const live = () => a.script()!.tags.find((tag) => tag.startsWith("version-"));
  await a.publish();
  const first = live();
  await orders("cake");
  await orders("bread");
  assert.deepEqual((await run(parts.status(a.project))).moments, []);

  await a.change("Loud", { [`${STEPS}/0002_loud.sql`]: "UPDATE orders SET item = upper(item) WHERE item = 'cake'" });
  const plan = await a.plan();
  assert.deepEqual([plan.approve, plan.changes[1]!.title, plan.changes[1]!.danger], ["Go ahead anyway", "Change one thing saved in Shop orders", true]);
  assert.deepEqual(await orders(), ["cake", "bread"]); // Only tried on a copy.
  await run(parts.apply(a.project, plan.id));
  assert.deepEqual(await orders("tea"), ["CAKE", "bread", "tea"]);

  // Back to before it: the version from then, and what was saved then. And forward again.
  const back = async (at: number) => {
    const { plan, problem } = await run(parts.planBack(a.project, at));
    assert.equal(problem, null, JSON.stringify(problem));
    assert.deepEqual([plan!.approve, plan!.changes.length, plan!.changes[0]!.danger], ["Go back", 1, true]);
    const view = await run(parts.apply(a.project, plan!.id));
    assert.equal(view.problem, null, JSON.stringify(view.problem));
    await sleep(100); // The Keeper starts over with it.
    return view;
  };
  const { at } = (await run(parts.status(a.project))).moments[0]!;
  const second = live();
  const { site: older, moments } = await back(at);
  assert.equal(older?.state, "behind");
  assert.equal(live(), first);
  assert.deepEqual(await orders(), ["cake", "bread"]);
  assert.deepEqual(moments.map(({ what }) => what), ["Before you went back", "Before an update"]);
  await back(moments[0]!.at);
  assert.equal(live(), second);
  assert.deepEqual(await orders(), ["CAKE", "bread", "tea"]);
  assert.match((await run(parts.planBack(a.project, 1))).problem!.text, /can’t go back/);

  // A new version that only gives errors: the one before is back by itself, and nothing saved is gone.
  fake.ill = "made-to-fail";
  await a.change("Ill", { "server/index.ts": `${SERVER.replace(/\n.*MSGS.*/, "")}\nconsole.log("made-to-fail");`, [`${STEPS}/0003_note.sql`]: "ALTER TABLE orders ADD COLUMN note TEXT" });
  const ill = await run(parts.apply(a.project, (await a.plan()).id));
  fake.ill = null;
  assert.match(ill.problem!.text, /put the one from before back/);
  assert.equal(ill.site?.state, "behind");
  assert.equal(live(), second);
  assert.deepEqual(await orders("soup"), ["CAKE", "bread", "tea", "soup"]);
  assert.equal((await a.publish()).site?.state, "current");
});

test("the rehearsal: what it lets through, what it counts, and what it refuses", async () => {
  const tables = [
    { name: "customers", sql: "CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT, code TEXT UNIQUE)" },
    { name: "orders", sql: "CREATE TABLE orders (id INTEGER PRIMARY KEY, customer INTEGER REFERENCES customers(id) ON DELETE CASCADE, total REAL, photo BLOB)" },
    { name: "tags", sql: "CREATE TABLE tags (word TEXT PRIMARY KEY, n INTEGER) WITHOUT ROWID" },
    { name: "log", sql: "CREATE TABLE log (said TEXT, size INTEGER GENERATED ALWAYS AS (length(said)))" },
  ];
  const rows: Record<string, object[]> = {
    customers: [{ id: 1, name: "Asha", code: "a" }, { id: 7, name: "Ravi", code: null }, { id: 9, name: "Ravi", code: "c" }],
    orders: [{ id: 1, customer: 1, total: 10, photo: { base64: "AAEC" } }, { id: 2, customer: 7, total: 2.5, photo: null }],
    tags: [{ word: "x", n: 1 }, { word: "y", n: null }],
    log: [{ said: "hi", size: 2 }, { said: "hi", size: 2 }],
  };
  const read: string[] = [];
  const source = {
    schema: Effect.succeed({ tables, rest: [{ sql: "CREATE INDEX by_customer ON orders (customer)" }] }),
    page: ({ name }: { name: string }, from: number | null) => Effect.sync(() => (read.push(name), { rows: rows[name]!.slice(from ?? 0, (from ?? 0) + 1), next: (from ?? 0) + 1 < rows[name]!.length ? (from ?? 0) + 1 : null })),
  };
  const attempt = (...sql: string[]) => run(rehearse("Orders", sql.map((sql, at) => ({ name: `000${at}_x.sql`, sql, hash: "" })), source).pipe(Effect.catch(({ message, detail }) => Effect.succeed(`${message} ${detail}`))));
  const outside = join(home, "outside.sqlite");
  const [plain, added, rebuilt, changed, ...refused] = await Promise.all([
    attempt("CREATE TABLE notes (id INTEGER PRIMARY KEY) -- the end"),
    attempt("ALTER TABLE orders ADD COLUMN note TEXT NOT NULL DEFAULT ''", "INSERT INTO customers (name) VALUES ('Mia')"),
    attempt("CREATE TABLE o2 (id INTEGER PRIMARY KEY, customer INTEGER, total REAL, photo BLOB, paid INTEGER); INSERT INTO o2 SELECT *, 0 FROM orders; DROP TABLE orders; ALTER TABLE o2 RENAME TO orders"),
    attempt("UPDATE customers SET name = 'R' WHERE name = 'Ravi'", "UPDATE tags SET n = 0 WHERE n IS NULL"),
    attempt("DELETE FROM customers WHERE id = 1"), // Takes the order along.
    attempt("PRAGMA defer_foreign_keys = ON; CREATE TABLE c2 (id INTEGER PRIMARY KEY, name TEXT, code TEXT); INSERT INTO c2 SELECT * FROM customers; DROP TABLE customers; ALTER TABLE c2 RENAME TO customers"),
    attempt("ALTER TABLE orders DROP COLUMN total"),
    attempt("CREATE UNIQUE INDEX one ON customers (name)"),
    attempt("CREATE TABLE l2 (said TEXT, kind TEXT NOT NULL); INSERT INTO l2 SELECT said, 'x' FROM log; DROP TABLE log; ALTER TABLE l2 RENAME TO log"),
    attempt(`ATTACH '${outside}' AS o; CREATE TABLE o.x (y)`),
    attempt(`UPDATE tags SET n = 1; COMMIT; VACUUM INTO '${outside}'`),
  ]);
  assert.deepEqual([plain, added, rebuilt, changed], [0, 0, 0, 3]);
  const [cascade, emptied, dropped, twice, required, ...files] = refused as string[];
  assert.match(cascade!, /lose 2 things .*orders: 1 rows lost/s);
  assert.match(emptied!, /orders: 2 rows lost/); // Dropping a table takes along what hangs on it.
  assert.match(dropped!, /Gone: orders\.total/);
  assert.match(twice!, /doesn’t work with what people have already saved.*UNIQUE/s);
  assert.match(required!, /log\.kind|Gone: log/);
  for (const said of files) assert.match(said, /attach/i);
  assert.ok(!existsSync(outside));
  read.length = 0;
  await attempt("ALTER TABLE orders ADD COLUMN note TEXT");
  assert.deepEqual([...new Set(read)], ["orders"]);
});

test("only what can lose something counts as risky", () => {
  const risky = (sql: string) => isRisky({ name: "", hash: "", sql });
  for (const sql of ["DROP TABLE a", "delete from a", "UPDATE a SET b = 1", "INSERT OR REPLACE INTO a VALUES (1)", "ALTER TABLE a DROP COLUMN b", "alter table a rename to b", "ALTER TABLE a RENAME COLUMN b TO c"]) assert.ok(risky(sql), sql);
  for (const sql of ["CREATE TABLE a (b REFERENCES c ON DELETE CASCADE ON UPDATE SET NULL)", "ALTER TABLE a ADD COLUMN b", "INSERT INTO a VALUES (1)", "INSERT INTO a VALUES ('Please update it''s address') -- replace later"]) assert.ok(!risky(sql), sql);
});

