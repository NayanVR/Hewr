import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { after } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { Api, Authorized, type ChatItem, type ProjectEvent, TOKEN_HEADER } from "@hewr/contracts";
import { Cause, Effect, Exit, Fiber, Layer, Scope, Stream } from "effect";
import { Headers } from "effect/http";
import { RpcClient, RpcMiddleware, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { cleanUp, fakeApp, fakeClaude, fakeCodex, freePort } from "./fake.ts";

/** A real server with a stand-in Claude, and windows that talk to it. Importing this starts one. */

export const home = realpathSync.native(mkdtempSync(join(tmpdir(), "hewr-test-"))); // Windows gives a shortened name.
process.env.HEWR_DATA_DIR = join(home, "data");
process.env.HEWR_PROJECTS_DIR = join(home, "apps");
process.env.ANTHROPIC_API_KEY = "sk-ant-from-the-shell";
fakeClaude(join(home, "bin"));
fakeCodex(join(home, "bin"));
// A database from before apps had settings or many chats, which every test then runs on.
mkdirSync(join(home, "data"));
const old = new DatabaseSync(join(home, "data/hewr.db"));
old.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, port INTEGER NOT NULL, session TEXT, note TEXT, last_request TEXT NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, json TEXT NOT NULL, detail TEXT);
  CREATE INDEX items_by_project ON items(project, id);
  INSERT INTO projects VALUES ('old', 'Old app', '/nowhere', 43100, 's0', NULL, 'an old wish', 5), ('blank', 'Blank app', '/nowhere', 43101, NULL, NULL, '', 4);
  INSERT INTO items VALUES (7, 'old', '{"kind":"user","text":"the first wish"}', NULL), (9, 'old', '{"kind":"step","action":"run","label":"Checking","state":"running"}', 'raw')`);
old.close();
process.env.PATH = join(home, "bin") + delimiter + process.env.PATH;
export const git = await import("./git.ts");
export const { childEnv } = await import("./env.ts");
export const { chats, items: stored, projects, sessions } = await import("./db.ts");
const { create: newChat } = await import("./chats.ts");
const { killAll } = await import("./proc.ts");
const { serve } = await import("./serve.ts");
export const run = Effect.runPromise;
export const TOKEN = "t".repeat(43);
const scope = Scope.makeUnsafe();
export const server = await run(serve(TOKEN).pipe(Scope.provide(scope)));
after(async () => {
  await run(Scope.close(scope, Exit.void));
  killAll("SIGKILL");
  cleanUp(home);
  setImmediate(() => process.exit()); // Previews linger for a minute after their last viewer.
});

/** A client on its own connection, like a window. */
export async function connect(token = TOKEN) {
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

export async function newProject(files: Record<string, string> = {}) {
  const id = randomUUID();
  const path = join(home, "apps", id);
  mkdirSync(path, { recursive: true });
  fakeApp(path);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(path, name)), { recursive: true });
    writeFileSync(join(path, name), content);
  }
  await run(git.init(path));
  projects.insert({ id, name: "App", path, port: await freePort(), lastRequest: "", updatedAt: 0, instructions: "", model: null, pinned: false, archived: false });
  const chat = newChat(projects.get(id)!);
  return { id, path, chat, copy: copyOf(chat) };
}

export const copyOf = (chat: string) => join(home, "apps/.chats", chat);
export const readIn = (folder: string, file: string) => readFileSync(join(folder, file), "utf8");

/** What a window would show: the snapshot with every event applied. */
export function follow({ api }: Awaited<ReturnType<typeof connect>>, id: string, chat?: string) {
  const events: ProjectEvent[] = [];
  const items = new Map<number, ChatItem>();
  let running = false;
  Effect.runFork(
    Stream.runForEach(api["projects.events"]({ id, ...(chat ? { chat } : {}) }), (event) =>
      Effect.sync(() => {
        events.push(event);
        if (event.t === "snapshot") {
          for (const item of event.items) items.set(item.id, item);
          chat = event.chat;
        }
        if (event.t === "snapshot" || event.t === "chats") running = event.chats.find((c) => c.id === chat)!.running;
        if (event.t === "item") items.set(event.item.id, event.item);
        if (event.t === "text") {
          const item = items.get(event.id);
          if (item?.kind === "text") items.set(event.id, { ...item, text: item.text + event.delta });
        }
      }),
    ),
  );
  const until = async (what: string, met: () => boolean) => {
    for (let waited = 0; !met(); waited += 20) {
      assert.ok(waited < 30_000, `gave up waiting for: ${what}. Seen: ${kinds().join(", ")}${running ? ", still running" : ""}`);
      await sleep(20);
    }
  };
  const texts = () => [...items.values()].flatMap((i) => (i.kind === "text" ? [i.text] : []));
  const kinds = () => [...items.values()].map((i) => (i.kind === "problem" ? i.code : i.kind));
  return { events, texts, kinds, until, isRunning: () => running };
}

