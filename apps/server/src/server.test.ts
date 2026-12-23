import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Api, Authorized, type ChatItem, type ProjectEvent, TOKEN_HEADER } from "@hewr/contracts";
import { Cause, Effect, Exit, Fiber, Layer, Scope, Stream } from "effect";
import { Headers } from "effect/http";
import { RpcClient, RpcMiddleware, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { fakeApp, fakeClaude, freePort } from "./fake.ts";

const home = mkdtempSync(join(tmpdir(), "hewr-test-"));
process.env.HEWR_DATA_DIR = join(home, "data");
process.env.HEWR_PROJECTS_DIR = join(home, "apps");
process.env.ANTHROPIC_API_KEY = "sk-ant-from-the-shell";
fakeClaude(join(home, "bin"));
process.env.PATH = join(home, "bin") + delimiter + process.env.PATH;
const git = await import("./git.ts");
const { childEnv } = await import("./env.ts");
const { projects } = await import("./db.ts");
const { killAll } = await import("./proc.ts");
const { serve } = await import("./serve.ts");
const run = Effect.runPromise;
const TOKEN = "t".repeat(43);
const scope = Scope.makeUnsafe();
const server = await run(serve(TOKEN).pipe(Scope.provide(scope)));
after(async () => {
  await run(Scope.close(scope, Exit.void));
  killAll("SIGKILL");
  rmSync(home, { recursive: true, force: true });
  setImmediate(() => process.exit()); // Previews linger for a minute after their last viewer.
});

/** A client on its own connection, like a window. */
async function connect(token = TOKEN) {
  const window = Scope.makeUnsafe();
  const transport = RpcClient.layerProtocolSocket().pipe(
    Layer.provide([Socket.layerWebSocket(`ws://127.0.0.1:${server.port}`), RpcSerialization.layerJson]),
    Layer.provide(Socket.layerWebSocketConstructorGlobal),
  );
  const signed = RpcMiddleware.layerClient(Authorized, ({ request, next }) =>
    next({ ...request, headers: Headers.set(request.headers, TOKEN_HEADER, token) }),
  );
  const api = await run(
    Layer.build(Layer.merge(transport, signed)).pipe(
      Effect.flatMap((services) => RpcClient.make(Api).pipe(Effect.provide(services))),
      Scope.provide(window),
    ),
  );
  return { api, close: () => run(Scope.close(window, Exit.void)) };
}

async function newProject() {
  const id = randomUUID();
  const path = join(home, "apps", id);
  mkdirSync(path, { recursive: true });
  fakeApp(path);
  await run(git.init(path));
  projects.insert({ id, name: "App", path, port: await freePort(), session: null, note: null, lastRequest: "", updatedAt: 0 });
  return { id, path };
}

/** What a window would show: the snapshot with every event applied. */
function follow({ api }: Awaited<ReturnType<typeof connect>>, id: string) {
  const events: ProjectEvent[] = [];
  const items = new Map<number, ChatItem>();
  let running = false;
  Effect.runFork(
    Stream.runForEach(api["projects.events"]({ id }), (event) =>
      Effect.sync(() => {
        events.push(event);
        if (event.t === "snapshot") {
          for (const item of event.items) items.set(item.id, item);
          running = event.running;
        }
        if (event.t === "item") items.set(event.item.id, event.item);
        if (event.t === "running") running = event.running;
        if (event.t === "text") {
          const item = items.get(event.id);
          if (item?.kind === "text") items.set(event.id, { ...item, text: item.text + event.delta });
        }
      }),
    ),
  );
  const until = async (what: string, met: () => boolean) => {
    for (let waited = 0; !met(); waited += 20) {
      assert.ok(waited < 8_000, `gave up waiting for: ${what}`);
      await sleep(20);
    }
  };
  const texts = () => [...items.values()].flatMap((i) => (i.kind === "text" ? [i.text] : []));
  const kinds = () => [...items.values()].map((i) => (i.kind === "problem" ? i.code : i.kind));
  return { events, texts, kinds, until, isRunning: () => running };
}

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
  await run(git.restore(cwd, await run(git.parentOf(cwd, second!.sha)), "Back"));
  assert.equal(readFileSync(file, "utf8"), "one");
  assert.throws(() => readFileSync(join(cwd, "b.txt")));

  const all = await run(git.versions(cwd));
  assert.deepEqual(all.map((v) => v.label), ["Back", "Unsaved changes", "Second", "Blank app"]);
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
  const { id } = await newProject();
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
  const failed = await run(Effect.exit(window.api["versions.undo"]({ id, sha: "0".repeat(40) })));
  assert.ok(Exit.isFailure(failed) && Cause.hasDies(failed.cause));
  await sleep(100);
  assert.equal(other.pollUnsafe(), undefined);
  await run(Fiber.interrupt(other));
  await window.close();
});

test("a message becomes text, a saved version, and a free project", async () => {
  const { id, path } = await newProject();
  const window = await connect();
  const seen = follow(window, id);
  await seen.until("the snapshot", () => seen.events.length > 0);
  await run(window.api["chat.send"]({ id, text: "an app" }));
  const again = await run(Effect.flip(window.api["chat.send"]({ id, text: "another" })));
  assert.match(again.message, /still working/);
  await seen.until("the version", () => seen.kinds().includes("version"));
  await seen.until("the end", () => !seen.isRunning());
  assert.deepEqual(seen.kinds(), ["user", "text", "version"]);
  assert.deepEqual(seen.texts(), ["Making it now"]);
  assert.equal(readFileSync(join(path, "made.txt"), "utf8"), "an app");
  assert.equal((await run(window.api["versions.list"]({ id })))[0]!.label, "an app");
  assert.equal(projects.get(id)!.session, "s1");
  // What was sent bit by bit is also what was stored.
  const stored = await run(window.api["chat.history"]({ id, before: Number.MAX_SAFE_INTEGER }));
  assert.ok(stored.items.some((i) => i.kind === "text" && i.text === "Making it now"));
  await window.close();
});

test("stopping waits for Claude to finish up, and keeps what it made", async () => {
  const { id, path } = await newProject();
  const window = await connect();
  const seen = follow(window, id);
  await seen.until("the snapshot", () => seen.events.length > 0);
  await run(window.api["chat.send"]({ id, text: "slow app" }));
  await seen.until("the text", () => seen.texts()[0] === "Making it now");
  await run(window.api["chat.stop"]({ id }));
  await seen.until("the end", () => !seen.isRunning());
  assert.deepEqual(seen.kinds(), ["user", "text", "version", "stopped"]);
  assert.equal(readFileSync(join(path, "made.txt"), "utf8"), "slow app (stopped)");
  const [latest] = await run(window.api["versions.list"]({ id }));
  assert.equal(latest!.label, "slow app");
  await window.close();
});

test("work goes on when the window closes or reloads", async () => {
  const { id } = await newProject();
  const first = await connect();
  await run(first.api["chat.send"]({ id, text: "steady app" }));
  await sleep(700); // The preview is up and Claude is at work.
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
  const { id, path } = await newProject();
  const window = await connect();
  await run(window.api["chat.send"]({ id, text: "slow app" }));
  await sleep(700);
  await run(window.api["projects.forget"]({ id }));
  assert.ok(!(await run(window.api["projects.list"]())).some((p) => p.id === id));
  assert.equal(readFileSync(join(path, "made.txt"), "utf8"), "slow app (stopped)");
  await window.close();
});

test("closing the window does not cut a change in half", async () => {
  const { id } = await newProject();
  const window = await connect();
  await run(window.api["chat.send"]({ id, text: "slow app" }));
  await sleep(700);
  Effect.runFork(window.api["projects.forget"]({ id })); // Waits for Claude to finish up, then removes the app.
  await sleep(100);
  assert.ok(projects.get(id));
  await window.close();
  await sleep(1_000);
  assert.equal(projects.get(id), undefined);
});
