import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Effect } from "effect";
import { chats, connect, copyOf, follow, git, home, newProject, projects, readIn, run, sessions } from "./harness.ts";

/** Two chats with their windows, as if someone looks at both. */
async function twoChats(files?: Record<string, string>) {
  const app = await newProject(files);
  const window = await connect();
  const one = follow(window, app.id, app.chat);
  await one.until("the first snapshot", () => one.events.length > 0);
  chats.update(app.chat, { title: "One" }); // Or it would be taken for a new one.
  const chat = await run(window.api["chat.create"]({ id: app.id }));
  const two = follow(window, app.id, chat);
  await two.until("the second snapshot", () => two.events.length > 0);
  const send = (chat: string, text: string) => run(window.api["chat.send"]({ chat, text }));
  const done = (seen: typeof one, kind = "version", count = 1) =>
    seen.until(`${count} ${kind}`, () => !seen.isRunning() && seen.kinds().filter((k) => k === kind).length === count);
  return { ...app, window, one, two, first: app.chat, second: chat, send, done };
}
const versionsIn = (seen: ReturnType<typeof follow>) =>
  seen.events.flatMap((event) => (event.t === "item" && event.item.kind === "version" ? [event.item.sha] : []));

test("two chats work at the same time, and both changes reach the app", async () => {
  const { id, path, window, one, two, first, second, send, done } = await twoChats();
  await send(first, "steady file:a.txt");
  await send(second, "steady file:b.txt");
  await one.until("both at work", () => one.isRunning() && two.isRunning());
  assert.equal((await run(window.api["projects.list"]())).find((p) => p.id === id)!.chats.filter((c) => c.running).length, 2);
  await Promise.all([done(one), done(two)]);
  assert.equal(readIn(path, "a.txt"), "steady file:a.txt");
  assert.equal(readIn(path, "b.txt"), "steady file:b.txt");
  // One straight line of versions, one for each message.
  assert.equal((await run(window.api["versions.list"]({ id }))).length, 3);

  // The next message starts from the app as it is now, and says that it changed.
  const behind = (await run(window.api["versions.list"]({ id })))[0]!.sha === versionsIn(one)[0] ? second : first;
  await send(behind, "file:c.txt");
  await done(behind === first ? one : two, "version", 2);
  assert.ok(existsSync(join(copyOf(behind), "a.txt")) && existsSync(join(copyOf(behind), "b.txt")));
  assert.match(readIn(path, "c.txt"), /has changed since your last message[^]*- steady file:/);
  await window.close();
});

test("when two chats change the same thing, Claude fits them together before it reaches the app", async () => {
  const { id, path, window, one, two, first, second, send, done } = await twoChats({ "made.txt": "start\n" });
  await send(first, "steady one");
  await send(second, "steady two");
  await Promise.all([done(one), done(two)]);
  const made = readIn(path, "made.txt");
  assert.match(made, /steady one/);
  assert.match(made, /steady two/);
  assert.doesNotMatch(made, /<<<<|>>>>/);
  assert.equal((await run(window.api["versions.list"]({ id }))).length, 3);
  assert.equal(execFileSync("git", ["for-each-ref", "refs/hewr"], { cwd: path, encoding: "utf8" }), "");
  await window.close();
});

test("changes that cannot be combined leave the app alone, and are not lost", async () => {
  const { path, window, one, two, first, second, send, done } = await twoChats({ "made.txt": "start\n", stubborn: "" });
  await send(first, "one");
  await done(one);
  // The second starts from before the first: as if both had been at work.
  await one.until("the open copy to follow", () => existsSync(join(copyOf(second), "made.txt")) && readIn(copyOf(second), "made.txt") === "one");
  await run(git.follow(copyOf(second), "HEAD^"));
  writeFileSync(join(copyOf(second), "made.txt"), "two");
  chats.update(second, { unjoined: true });
  await run(window.api["chat.join"]({ chat: second }));
  await done(two, "failed");
  assert.equal(readIn(path, "made.txt"), "one");
  assert.equal(readIn(copyOf(second), "made.txt"), "two");
  assert.ok(chats.get(second)!.unjoined);
  assert.equal(execFileSync("git", ["status", "--short"], { cwd: path, encoding: "utf8" }), "");
  await window.close();
});

test("changes that only break the app together are repaired first", async () => {
  // Fine with either file, not with both, unless repaired.
  const check = `const has = require("fs").existsSync; process.exit(has("a.txt") && has("b.txt") && !has("fixed.txt") ? 1 : 0)`;
  const pkg = JSON.stringify({ dependencies: { vite: "link:./fake-vite" }, scripts: { check: "node check.cjs" } });
  const { path, window, one, two, first, second, send, done } = await twoChats({ "check.cjs": check, "package.json": pkg });
  await send(first, "steady file:a.txt");
  await send(second, "steady file:b.txt");
  await Promise.all([done(one), done(two)]);
  assert.ok(existsSync(join(path, "fixed.txt")));
  await window.close();
});

test("undoing one chat's change keeps what the other did since", async () => {
  const { path, window, one, two, first, second, send, done } = await twoChats();
  await send(first, "file:a.txt");
  await done(one);
  await send(second, "file:b.txt");
  await done(two);
  await run(window.api["versions.undo"]({ chat: first, sha: versionsIn(one)[0]! }));
  assert.ok(!existsSync(join(path, "a.txt")) && existsSync(join(path, "b.txt")));
  await two.until("the open copy to follow", () => !existsSync(join(copyOf(second), "a.txt")));

  // A change that others were built on is not taken out from under them.
  await send(first, "one");
  await done(one, "version", 2);
  await send(second, "two");
  await done(two, "version", 2);
  const refused = await run(Effect.flip(window.api["versions.undo"]({ chat: first, sha: versionsIn(one)[1]! })));
  assert.match((refused as Error).message, /Later changes/);
  assert.match(readIn(path, "made.txt"), /two/);
  await window.close();
});

test("what the user changes in the folder themselves is kept", async () => {
  const { path, window, one, first, send, done } = await twoChats();
  await send(first, "steady file:a.txt");
  await sleep(300);
  writeFileSync(join(path, "mine.txt"), "by hand");
  await done(one);
  assert.equal(readIn(path, "mine.txt"), "by hand");
  assert.equal(readIn(path, "a.txt"), "steady file:a.txt");
  await window.close();
});

test("a chat Claude no longer remembers goes on with a summary", async () => {
  const { path, window, one, first, send, done } = await twoChats();
  await send(first, "a blue page");
  await done(one);
  sessions.set(first, "claude", "lost");
  await send(first, "make it red");
  await done(one, "version", 2);
  assert.match(readIn(path, "made.txt"), /have no memory of this chat[^]*Them: a blue page\nYou: Making it now[^]*make it red/);
  assert.equal(sessions.of(first)[0]!.session, "s1");
  await window.close();
});

test("copies are cleaned up, except ones with work that is not in the app", async () => {
  const { id, window, one, first, send, done } = await twoChats();
  const others: string[] = [];
  for (let n = 0; n < 5; n++) {
    const chat = await run(window.api["chat.create"]({ id }));
    others.push(chat);
    await send(chat, `file:${n}.txt`);
    await one.until("it to finish", () => sessions.of(chat).length > 0 && !chats.get(chat)!.unjoined);
    if (n === 0) {
      writeFileSync(join(copyOf(chat), "half.txt"), "half done");
      chats.update(chat, { unjoined: true });
    }
  }
  await send(first, "file:last.txt");
  await done(one);
  await one.until("the clean-up", () => !existsSync(copyOf(others[1]!)) && !existsSync(copyOf(others[2]!)));
  assert.deepEqual(others.map((chat) => existsSync(copyOf(chat))), [true, false, false, true, true]);
  await window.close();
});

test("switching between Claude and Codex in one chat: each is told what it missed, and only that", async () => {
  const window = await connect();
  const { id, chat } = await newProject();
  const view = follow(window, id, chat);
  await view.until("the snapshot", () => view.events.length > 0);
  const say = async (text: string, model: string) => {
    await run(window.api["chat.update"]({ chat, model }));
    const before = view.kinds().filter((kind) => kind === "version").length;
    await run(window.api["chat.send"]({ chat, text }));
    await view.until(text, () => view.kinds().filter((kind) => kind === "version").length > before && !view.isRunning());
    return view.texts().at(-1)!;
  };
  await say("a shop for tea", "claude:opus");
  const second = await say("make it blue", "codex:gpt-test");
  assert.match(second, /no memory of this chat[^]*Them: a shop for tea\nYou: Making it now\)\n\nmake it blue$/);
  assert.equal(await say("bigger", "codex:gpt-test"), "Codex got: bigger"); // It was there for all of it.
  await say("and a cart", "claude:opus");
  const last = await say("done", "codex:gpt-test");
  assert.match(last, /went on without you[^]*Them: and a cart\nYou: Making it now\)/);
  assert.doesNotMatch(last, /tea|bigger/);
  assert.deepEqual(sessions.of(chat).map(({ provider, session }) => [provider, session]), [["codex", "t1"], ["claude", "s1"]]);
  // With nothing chosen, the one that was at work carries on.
  await run(window.api["chat.update"]({ chat, model: null }));
  await run(window.api["chat.send"]({ chat, text: "again" }));
  await view.until("Codex to answer", () => view.texts().at(-1) === "Codex got: again");
  await window.close();
});

test("a message that changes what the app needs leaves a card in its own chat, and only there", async () => {
  const { id, window, one, two, first, second, send, done } = await twoChats();
  const cards = (seen: typeof one) => seen.events.flatMap((event) => (event.t === "item" && event.item.kind === "needs" ? [event.item.changes.map((c) => `${c.id} ${c.change}: ${c.name}`)] : []));
  // The stand-in Claude writes its message to the file it names.
  const list = (needs: object, services: object) => JSON.stringify({ needs, services, by: "file:hewr.json now" });
  const orders = { orders: { type: "database", label: "Orders" } };
  await send(first, list(orders, { whatsapp: { for: "Says when it is ready." } }));
  await done(one, "needs");
  assert.deepEqual(cards(one), [["database.orders added: Orders", "service.whatsapp added: WhatsApp"]]);
  assert.deepEqual(one.kinds().slice(-2), ["version", "needs"]);

  await send(first, "file:other.txt"); // Nothing about needs, so no card.
  await done(one, "version", 2);
  assert.equal(cards(one).length, 1);

  // Steps only matter once people's information is online.
  const step = (name: string, sql: string) => `${sql}; -- file:server/migrations/orders/${name}`;
  await send(first, step("0001_a.sql", "CREATE TABLE a (b)"));
  await done(one, "version", 3);
  assert.equal(cards(one).length, 1);
  mkdirSync(join(home, "data/parts", id), { recursive: true });
  writeFileSync(join(home, "data/parts", id, "site.json"), JSON.stringify({ account: "a", url: null, sha: "x", at: 1 }));
  await send(first, step("0002_b.sql", "ALTER TABLE a ADD c"));
  await done(one, "needs", 2);
  await send(first, step("0003_c.sql", "DROP TABLE a"));
  await done(one, "needs", 3);
  assert.deepEqual(cards(one).slice(1), [["database.orders grown: Orders"], ["database.orders risky: Orders"]]);

  const timed = (at: string) => JSON.stringify({ needs: orders, schedules: { bills: { at, zone: "Asia/Kolkata" } }, by: "file:hewr.json now" });
  await send(first, timed("09:00"));
  await done(one, "needs", 4);
  await send(first, timed("10:00"));
  await done(one, "needs", 5);
  assert.deepEqual(cards(one).slice(3), [["service.whatsapp dropped: WhatsApp", "schedule.bills added: Bills"], ["schedule.bills changed: Bills"]]);

  // A list nobody can read announces nothing.
  await send(first, "not a list file:hewr.json now");
  await done(one, "version", 8);
  assert.equal(cards(one).length, 5);
  assert.equal(cards(two).length, 0);
  assert.ok(second);
  await window.close();
});

test("a question from the AI becomes a form in the chat, and never part of the app", async () => {
  const { id, path, window, one, first, send, done } = await twoChats();
  const asked = () => one.events.flatMap((event) => (event.t === "item" && event.item.kind === "ask" ? [event.item] : []));
  await send(first, JSON.stringify({ title: "Your shop", questions: [{ ask: "What is it called?" }], by: "file:hewr-ask.json now" }));
  await done(one, "ask");
  assert.deepEqual(asked().map(({ title, questions }) => [title, questions.map(({ ask }) => ask)]), [["Your shop", ["What is it called?"]]]);
  assert.equal(one.kinds().at(-1), "ask"); // Last, under the message and what it changed.
  assert.equal(existsSync(join(path, "hewr-ask.json")), false);
  assert.equal(existsSync(join(copyOf(first), "hewr-ask.json")), false);

  // Stopped halfway: nothing is asked, and the file does not stay behind as unfinished work.
  await send(first, '{"title":"Never","steps":["slow"],"by":"file:hewr-ask.json now"}');
  await one.until("the file", () => existsSync(join(copyOf(first), "hewr-ask.json")));
  await run(window.api["chat.stop"]({ chat: first }));
  await done(one, "stopped");
  assert.equal(existsSync(join(copyOf(first), "hewr-ask.json")), false);
  assert.equal(chats.get(first)?.unjoined, false);

  // What was connected since is told once, without whose account it is.
  mkdirSync(join(home, "data/parts", id), { recursive: true });
  writeFileSync(join(home, "data/parts", id, "log.jsonl"), `${JSON.stringify({ at: Date.now(), text: "Connected WhatsApp (Asha, +91 98)", detail: null })}\n`);
  await send(first, "file:b.txt");
  await done(one, "version", 2); // The first was the test app's list of packages.
  assert.match(readIn(path, "b.txt"), /the person did this\. Connected WhatsApp\.\)/);
  await send(first, "file:c.txt");
  await done(one, "version", 3);
  assert.doesNotMatch(readIn(path, "c.txt"), /WhatsApp/);
  assert.equal(asked().length, 1);
  assert.equal(existsSync(join(path, "hewr-ask.json")), false);
  await window.close();
});

test("the AI sees what it made, once, and making it nicer never costs the work itself", async () => {
  const { setCamera } = await import("./look.ts");
  const seenAt: string[] = [];
  setCamera(async ({ url, screens }) => (seenAt.push(url), screens.map(() => ({ pictures: [{ size: "phone", data: Buffer.from("A PICTURE").toString("base64") }], problems: ["nothing to press"] }))));
  const screen = `one\n${"line\n".repeat(30)}file:src/App.tsx`;
  const pkg = JSON.stringify({ dependencies: { vite: "link:./fake-vite" }, scripts: { check: "node check.cjs" } });
  const window = await connect();
  const ask = async (files: Record<string, string>, text = screen) => {
    const app = await newProject({ "package.json": pkg, "check.cjs": "", "src/App.tsx": "", ...files });
    const seen = follow(window, app.id, app.chat);
    await run(window.api["chat.send"]({ chat: app.chat, text }));
    await seen.until("it joined", () => !seen.isRunning() && seen.kinds().includes("version"));
    assert.ok(!seen.kinds().includes("failed"));
    return { ...app, looks: seen.events.filter((event) => event.t === "item" && event.item.kind === "step" && event.item.label === "Looking at how it turned out" && event.item.state === "done").length };
  };
  const mended = await ask({});
  assert.match(readIn(mended.path, "seen.txt"), /^A PICTURE[^]*- First screen: node_modules\/\.hewr-look\/1-phone\.jpg[^]*- First screen: nothing to press/);
  assert.deepEqual([mended.looks, seenAt.length], [1, 1]);
  assert.notEqual(seenAt[0], `http://127.0.0.1:${projects.get(mended.id)!.port}`, "never the preview the person uses");

  // It says itself what it wants to see, and that never becomes part of the app.
  const toured = await ask({}, `with a tour ${screen}`);
  assert.match(readIn(toured.path, "seen.txt"), /- Orders, also as Menu: node_modules\/\.hewr-look\/1-phone\.jpg\n/);
  assert.ok(!existsSync(join(toured.path, "hewr-look.json")) && !existsSync(join(toured.copy, "hewr-look.json")));

  // Good as it was: nothing more to check.
  assert.ok(!existsSync(join((await ask({ content: "" })).path, "seen.txt")));
  // What it changed after looking doesn't work, and it can't mend that. The person gets what did work.
  const broke = await ask({ "check.cjs": 'process.exit(require("fs").existsSync("seen.txt") ? 1 : 0)' });
  assert.match(readIn(broke.path, "src/App.tsx"), /^one/);
  assert.ok(!existsSync(join(broke.path, "seen.txt")) && !existsSync(join(broke.path, "fixed.txt")));
  // A small change goes without, and a camera that fails keeps nothing out.
  assert.equal((await ask({}, "two file:src/App.tsx")).looks, 0);
  assert.equal((await ask({}, "1\n2\n3\n4\n5\n6\n7 file:src/index.css")).looks, 1, "other colours change everything");
  setCamera(() => Promise.reject(new Error("no window")));
  assert.ok(!existsSync(join((await ask({})).path, "seen.txt")));
  await window.close();
});
