import { timingSafeEqual } from "node:crypto";
import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import { Api, Authorized, Refused, TOKEN_HEADER } from "@hewr/contracts";
import { Effect, Layer } from "effect";
import { RpcSerialization, RpcServer } from "effect/rpc";
import { SocketServer } from "effect/socket";
import { handlers } from "./router.ts";

function sameToken(given: string | undefined, token: string) {
  if (given === undefined) return false;
  const [a, b] = [Buffer.from(given), Buffer.from(token)];
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Loopback only, and every request must present the token: any web page can reach a local port. Runs until its scope closes. */
export const serve = Effect.fnUntraced(function* (token: string, port = 0) {
  if (token.length < 32) return yield* Effect.die(new Error("Refusing to start without a strong token."));
  const sockets = yield* NodeSocketServer.makeWebSocket({ host: "127.0.0.1", port, maxPayload: 1024 * 1024 });
  const authorized = Layer.succeed(Authorized)((work, { headers }) =>
    sameToken(headers[TOKEN_HEADER], token) ? work : Effect.fail(new Refused({ message: "This window is no longer connected to Hewr." })),
  );
  yield* Layer.build(
    // A bug in one answer must not end the connection's other requests, which is the default.
    RpcServer.layer(Api, { disableFatalDefects: true, disableTracing: true }).pipe(
      Layer.provide([handlers, authorized]),
      Layer.provide(RpcServer.layerProtocolSocketServer),
      Layer.provide([Layer.succeed(SocketServer.SocketServer)(sockets), RpcSerialization.layerJson]),
    ),
  );
  return { port: "port" in sockets.address ? sockets.address.port : port };
});
