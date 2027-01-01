import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { TOKEN_HEADER } from "@hewr/contracts";
import { Cause, Effect, Exit, Fiber, Stream } from "effect";
import { chats, childEnv, connect, follow, git, home, newProject, projects, readIn, run, sessions, server, stored, TOKEN } from "./harness.ts";

test("undo restores files, and can itself be undone", async () => {
  const cwd = mkdtempSync(join(home, "repo-"));
  const file = join(cwd, "a.txt");
  writeFileSync(file, "one");
  await run(git.init(cwd));
  writeFileSync(file, "two");
  writeFileSync(join(cwd, "b.txt"), "new");
  const second = await run(git.save(cwd, "Second"));
  assert.equal(second?.files, 2);
  assert.equal(await run(git.save(cwd, "Nothing")), null);

  writeFileSync(file, "unsaved");
  await run(git.restore(cwd, `${second!.sha}^`, "Back"));
  assert.equal(readFileSync(file, "utf8"), "one");
  assert.throws(() => readFileSync(join(cwd, "b.txt")));

  const all = await run(git.versions(cwd));
  assert.deepEqual(all.map((v) => v.label), ["Back", "Changed outside Hewr", "Second", "Blank app"]);
  await run(git.restore(cwd, all[1]!.sha, "Forward"));
  assert.equal(readFileSync(file, "utf8"), "unsaved");
});

test("a key in the user's shell never reaches Claude", () => {
  assert.equal(childEnv().ANTHROPIC_API_KEY, undefined);
});

test("only a client with the token gets answers", async () => {
  const { id } = await newProject();
  for (const token of ["wrong", "", "x".repeat(43)]) {
    const stranger = await connect(token);
    const refused = await run(Effect.flip(stranger.api["projects.list"]()));
    assert.equal(refused._tag, "Refused");
    const events = await run(Effect.flip(Stream.runDrain(stranger.api["projects.events"]({ id }))));
    assert.equal(events._tag, "Refused");
    await stranger.close();
  }
  const { api, close } = await connect();
  assert.ok((await run(api["projects.list"]())).some((p) => p.id === id));
  await close();
});

test("a request that makes no sense is refused, and the connection carries on", async () => {
  const window = await connect();
  const { id, chat } = await newProject();
  // Past the client's own check, as another program could.
  const raw = await new Promise<any>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
    ws.onerror = reject;
    ws.onopen = () => {
      for (const [n, payload] of [{ id: "../../etc" }, { id }].entries()) {
        ws.send(JSON.stringify({ _tag: "Request", id: String(n + 1), tag: "versions.list", payload, headers: [[TOKEN_HEADER, TOKEN]] }));
      }
    };
    const answers: Record<string, string> = {};
    ws.onmessage = ({ data }) => {
      for (const message of [JSON.parse(data)].flat()) if (message._tag === "Exit") answers[message.requestId] = message.exit._tag;
      if (Object.keys(answers).length < 2) return;
      resolve(answers);
      ws.close();
    };
  });
  assert.deepEqual(raw, { 1: "Failure", 2: "Success" });

  const gone = await run(Effect.flip(window.api["versions.list"]({ id: randomUUID() })));
  assert.equal(gone.message, "This app is no longer in Hewr.");
  // A failing git is our problem: no jargon reaches the user, and the window's other requests go on.
  const other = Effect.runFork(Stream.runDrain(window.api["projects.events"]({ id })));
  const failed = await run(Effect.exit(window.api["versions.undo"]({ chat, sha: "0".repeat(40) })));
  assert.equal(await run(window.api.busy()), false); // What failed is over too.
  assert.ok(Exit.isFailure(failed) && Cause.hasDies(failed.cause));
  await sleep(100);
  assert.equal(other.pollUnsafe(), undefined);
  await run(Fiber.interrupt(other));
  await window.close();
});

test("a message becomes text, a saved version, and a free project", async () => {
  const { id, path, chat, copy } = await newProject();
  const window = await connect();
  const seen = follow(window, id);
  await seen.until("the snapshot", () => seen.events.length > 0);
  await run(window.api["chat.send"]({ chat, text: "an app" }));
  const again = await run(Effect.flip(window.api["chat.send"]({ chat, text: "another" })));
  assert.match(again.message, /still working/);
  assert.equal(await run(window.api.busy()), true);
  await seen.until("the version", () => seen.kinds().includes("version"));
  await seen.until("the end", () => !seen.isRunning());
  assert.equal(await run(window.api.busy()), false);
  assert.deepEqual(seen.kinds(), ["user", "text", "version"]);
  assert.deepEqual(seen.texts(), ["Making it now"]);
  assert.equal(readFileSync(join(path, "made.txt"), "utf8"), "an app");
  assert.equal((await run(window.api["versions.list"]({ id })))[0]!.label, "an app");
  assert.equal(sessions.of(chat)[0]!.session, "s1");
  assert.equal(chats.get(chat)!.title, "App");
  // What was sent bit by bit is also what was stored.
  const stored = await run(window.api["chat.history"]({ chat, before: Number.MAX_SAFE_INTEGER }));
  assert.ok(stored.items.some((i) => i.kind === "text" && i.text === "Making it now"));
  await window.close();
});

/** Claude gets to finish up when it is stopped, except on Windows, where a program can only be ended. */
const STOPPED = process.platform === "win32" ? "" : " (stopped)";

test("stopped work stays out of the app, until the user says what to do with it", async () => {
  const { id, path, chat, copy } = await newProject();
  const window = await connect();
  const seen = follow(window, id);
  await seen.until("the snapshot", () => seen.events.length > 0);
  const stopIt = async (text: string) => {
    await run(window.api["chat.send"]({ chat, text }));
    await seen.until("Claude at work", () => seen.texts().at(-1) === "Making it now" && existsSync(join(copy, "made.txt")) && readIn(copy, "made.txt") === text);
    await run(window.api["chat.stop"]({ chat }));
    await seen.until("the end", () => !seen.isRunning());
    assert.equal(readIn(copy, "made.txt"), `${text}${STOPPED}`);
    assert.ok(chats.get(chat)!.unjoined);
  };
  await stopIt("slow app");
  assert.deepEqual(seen.kinds(), ["user", "text", "stopped"]);
  assert.ok(!existsSync(join(path, "made.txt")));

  await run(window.api["chat.discard"]({ chat }));
  assert.ok(!existsSync(join(copy, "made.txt")) && !chats.get(chat)!.unjoined);

  await stopIt("slow again");
  await run(window.api["chat.join"]({ chat }));
  await seen.until("the version", () => seen.kinds().includes("version") && !seen.isRunning());
  assert.equal(readIn(path, "made.txt"), `slow again${STOPPED}`);
  assert.equal((await run(window.api["versions.list"]({ id })))[0]!.label, "slow again");
  await window.close();
});

/** Claude has said something, and had a moment to write its file. */
const atWork = async (window: Awaited<ReturnType<typeof connect>>, id: string) => {
  const seen = follow(window, id);
  await seen.until("Claude at work", () => seen.texts().length > 0);
  await sleep(300);
};

test("work goes on when the window closes or reloads", async () => {
  const { id, chat } = await newProject();
  const first = await connect();
  await run(first.api["chat.send"]({ chat, text: "steady app" }));
  await atWork(first, id);
  await first.close();
  const second = await connect();
  const seen = follow(second, id);
  await seen.until("the snapshot", () => seen.events.length > 0);
  assert.ok(seen.isRunning());
  assert.deepEqual(seen.texts(), ["Making it now"]); // Still being written, and already all there.
  await seen.until("the end", () => !seen.isRunning());
  assert.deepEqual(seen.kinds(), ["user", "text", "version"]);
  assert.deepEqual(seen.texts(), ["Making it now"]);
  await second.close();
});

test("an app can be forgotten while Claude is working on it", async () => {
  const { id, path, chat, copy } = await newProject();
  const window = await connect();
  await run(window.api["chat.send"]({ chat, text: "slow app" }));
  await atWork(window, id);
  await run(window.api["projects.forget"]({ id }));
  assert.ok(!(await run(window.api["projects.list"]())).some((p) => p.id === id));
  // What was not finished can still be found in the folder, and nothing else is left behind.
  assert.equal(execFileSync("git", ["show", `refs/hewr/${chat}:made.txt`], { cwd: path, encoding: "utf8" }), `slow app${STOPPED}`);
  assert.equal(execFileSync("git", ["worktree", "list"], { cwd: path, encoding: "utf8" }).trim().split("\n").length, 1);
  assert.deepEqual(existsSync(copy) ? readdirSync(copy, { recursive: true }).slice(0, 40) : [], []);
  assert.ok(!existsSync(copy));
  await window.close();
});

test("closing the window does not cut a change in half", async () => {
  const { id, chat } = await newProject();
  const window = await connect();
  await run(window.api["chat.send"]({ chat, text: "slow app" }));
  await atWork(window, id);
  Effect.runFork(window.api["projects.forget"]({ id })); // Waits for Claude to finish up, then removes the app.
  await sleep(100);
  assert.ok(projects.get(id));
  await window.close();
  for (let waited = 0; projects.get(id) && waited < 15_000; waited += 50) await sleep(50);
  assert.equal(projects.get(id), undefined);
});

test("apps from an older Hewr keep everything", () => {
  assert.deepEqual(projects.get("old"), {
    id: "old", name: "Old app", path: "/nowhere", port: 43100, lastRequest: "an old wish", updatedAt: 5,
    instructions: "", model: null, pinned: false, archived: false,
  });
  // Its one chat became the first of many.
  const [chat, ...none] = chats.of("old");
  assert.equal(none.length, 0);
  assert.match(chat!.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.deepEqual([chat!.title, sessions.of(chat!.id)[0]!.session, chat!.unjoined, chat!.updatedAt], ["the first wish", "s0", false, 5]);
  assert.deepEqual(stored.page(chat!.id).items, [
    { id: 7, kind: "user", text: "the first wish" },
    { id: 9, kind: "step", action: "run", label: "Checking", state: "stopped" },
  ]);
  assert.equal(stored.detail(chat!.id, 9), "raw");
  assert.equal(chats.of("blank")[0]!.title, "First chat");
});

test("settings reach Claude, and an app's own come first", async () => {
  const { id, path, chat, copy } = await newProject();
  const window = await connect();
  const seen = follow(window, id);
  await seen.until("the snapshot", () => seen.events.length > 0);
  const argsFor = async (text: string) => {
    const before = seen.kinds().filter((kind) => kind === "version").length;
    await run(window.api["chat.send"]({ chat, text }));
    await seen.until("the version", () => seen.kinds().filter((kind) => kind === "version").length > before && !seen.isRunning());
    const args: string[] = JSON.parse(readFileSync(join(copy, "node_modules/claude-args.json"), "utf8"));
    const after = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1]! : null);
    return { model: after("--model"), prompt: readIn(copy, "node_modules/claude-rules.md"), snapshot: after("--system-prompt-snapshot") };
  };
  const plain = await argsFor("one");
  assert.equal(plain.model, null);
  assert.doesNotMatch(plain.prompt, /this person wants/);
  assert.match(plain.prompt, /the builder inside Hewr/);
  assert.ok(readIn(copy, "node_modules/claude-args.json").length < 4_000, "a long command does not start on Windows");
  assert.deepEqual(readdirSync(join(home, "data")).filter((name) => name.startsWith("rules-")), []);

  await run(window.api["settings.update"]({ instructions: "Write in Gujarati", model: "claude:haiku" }));
  assert.equal((await argsFor("two")).model, "haiku");
  await run(window.api["projects.update"]({ id, instructions: "Prices in rupees", model: "claude:opus" }));
  await run(window.api["projects.update"]({ id, name: "Tiffin", archived: true })); // Leaves the rest alone.
  const both = await argsFor("three");
  assert.equal(both.model, "opus");
  assert.match(both.prompt, /Write in Gujarati[^]*Prices in rupees/);
  assert.equal(both.snapshot, "off", "a chat that goes on hears about it too");

  // The window was told, and working on an app that was put away brought it back.
  const latest = seen.events.findLast((event) => event.t === "project")!;
  assert.deepEqual([latest.project.name, latest.project.archived], ["Tiffin", false]);
  await run(window.api["settings.update"]({ instructions: "", model: null }));
  await window.close();
});

test("a copy has the files and versions, and shares nothing", async () => {
  const { id, path } = await newProject();
  const window = await connect();
  writeFileSync(join(path, "page.txt"), "first");
  await run(git.save(path, "First page"));
  await run(window.api["projects.update"]({ id, pinned: true, instructions: "Prices in rupees" }));
  const copy = await run(window.api["projects.copy"]({ id }));
  assert.deepEqual([copy.name, copy.instructions, copy.pinned], ["App copy", "Prices in rupees", false]);
  assert.ok(copy.id !== id && copy.path !== path && projects.get(copy.id)!.port !== projects.get(id)!.port);
  assert.ok(!existsSync(join(copy.path, "node_modules")));
  assert.equal((await run(window.api["versions.list"]({ id: copy.id })))[0]!.label, "First page");
  writeFileSync(join(copy.path, "page.txt"), "changed");
  assert.equal(readFileSync(join(path, "page.txt"), "utf8"), "first");
  assert.equal((await run(window.api["projects.list"]()))[0]!.id, id); // Pinned, so first, though the copy is newer.
  await window.close();
});

test("an app with something online is not removed", async () => {
  const { id, chat } = await newProject();
  const window = await connect();
  const folder = join(home, "data/parts", id);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "site.json"), JSON.stringify({ account: "a", url: "x", sha: "b", at: 1 }));
  const refused = await run(Effect.flip(window.api["projects.forget"]({ id })));
  assert.match(refused.message, /Cloudflare/);
  // Offline now, but what people saved in it is still there.
  writeFileSync(join(folder, "site.json"), JSON.stringify({ account: "a", url: null, sha: null, at: 1, offline: true }));
  assert.match((await run(Effect.flip(window.api["projects.forget"]({ id })))).message, /Cloudflare/);
  assert.ok(projects.get(id));
  rmSync(join(folder, "site.json"));
  await run(window.api["projects.forget"]({ id }));
  assert.equal(projects.get(id), undefined);
  await window.close();
});
