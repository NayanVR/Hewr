/** The connection to the server. Loaded by api.ts beside the first screen, which can be drawn without it. */

import { Api, Authorized, type ProjectEvent, Refused, TOKEN_HEADER } from "@hewr/contracts";
import { Cause, Effect, Fiber, Latch, Layer, Schedule, Scope, Stream } from "effect";
import { Headers } from "effect/http";
import { type Rpc, RpcClient, type RpcGroup, RpcMiddleware, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
import { useApp } from "./store.ts";

type Connection = { url: string; token: string };
declare global {
  interface Window {
    /** Present in the desktop app only. The UI must work without it. */
    hewr?: {
      platform: string;
      connect: () => Promise<Connection>;
      /** Settles once a newer Hewr is on this computer, which may be never. */
      updateReady: () => Promise<void>;
      updateRestart: () => Promise<void>;
    };
  }
}

// In a browser the address comes in the URL fragment, which is never sent anywhere.
const params = new URLSearchParams(location.hash.slice(1));
const fromUrl = { url: params.get("server") ?? "", token: params.get("token") ?? "" };
const connect = () => window.hewr?.connect() ?? Promise.resolve(fromUrl);

/** Open while there is a connection. Requests made before that, or while reconnecting, wait here instead of failing. */
const online = Latch.makeUnsafe(false);
let token = "";

const connected = Layer.succeed(RpcClient.ConnectionHooks)({
  onConnect: Effect.sync(() => {
    online.openUnsafe();
    useApp.setState({ online: true });
  }),
  onDisconnect: Effect.sync(() => {
    online.closeUnsafe();
    useApp.setState({ online: false });
  }),
});

// Asked again on every reconnect: a restarted server has a new port and token.
const address = Effect.promise(async () => {
  const connection = await connect();
  token = connection.token;
  return connection.url;
});

const transport = RpcClient.layerProtocolSocket({
  retryTransientErrors: true,
  retryPolicy: Schedule.spaced("500 millis"), // The server is on this computer: nothing to be gentle with.
  pingInterval: "20 seconds",
  pingTimeout: "5 seconds",
}).pipe(
  Layer.provide([Socket.layerWebSocket(address), RpcSerialization.layerJson, connected]),
  Layer.provide(Socket.layerWebSocketConstructorGlobal),
);
const signed = RpcMiddleware.layerClient(Authorized, ({ request, next }) =>
  next({ ...request, headers: Headers.set(request.headers, TOKEN_HEADER, token) }),
);

/** The scope is never closed: the connection lives as long as the page. */
const client = Effect.runPromise(
  Effect.gen(function* () {
    const services = yield* Layer.build(Layer.merge(transport, signed));
    return yield* RpcClient.make(Api, { flatten: true, disableTracing: true }).pipe(Effect.provide(services));
  }).pipe(Scope.provide(Scope.makeUnsafe())),
);

type Rpcs = RpcGroup.Rpcs<typeof Api>;
type Streams = "projects.events";
type Call<Tag extends string> = Rpc.ExtractTag<Rpcs, Tag>;

/** Ask the server for something. */
export const api = async <const Tag extends Exclude<Rpcs["_tag"], Streams>>(
  tag: Tag,
  payload: Rpc.PayloadConstructor<Call<Tag>>,
): Promise<Rpc.Success<Call<Tag>>> => {
  const call = (await client) as unknown as (tag: Tag, payload: unknown) => Effect.Effect<Rpc.Success<Call<Tag>>, unknown>;
  return Effect.runPromise(online.await.pipe(Effect.andThen(call(tag, payload))));
};

/** Follow one chat of a project until the returned function is called. A lost connection starts over, with a fresh snapshot. */
export function watchProject(id: string, chat: () => string | null, onEvent: (event: ProjectEvent) => void, onRefused: () => void): () => void {
  const following = Effect.promise(() => client).pipe(
    Effect.tap(() => online.await),
    Effect.flatMap((call) => {
      const wanted = chat();
      return Stream.runForEach(call("projects.events", { id, ...(wanted ? { chat: wanted } : {}) }), (event) => Effect.sync(() => onEvent(event)));
    }),
    Effect.retry({ while: (error) => error._tag === "RpcClientError", schedule: Schedule.spaced("250 millis") }),
    Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.sync(onRefused))),
    Effect.runFork,
  );
  return () => void Effect.runFork(Fiber.interrupt(following));
}
