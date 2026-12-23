import { Effect, Scope } from "effect";
import { killAll } from "./proc.ts";
import { serve } from "./serve.ts";

/** Started by the desktop app over IPC, or on its own with HEWR_TOKEN and HEWR_PORT for browser development. */

const shutdown = () => {
  killAll();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
// The desktop app is gone, however it went.
process.on("disconnect", shutdown);

/** The scope is never closed: the server lives exactly as long as the process. */
const start = (token: string, port?: number) => Effect.runPromise(serve(token, port).pipe(Scope.provide(Scope.makeUnsafe())));

if (process.send) {
  process.once("message", async (message: { token: string }) => {
    const { port } = await start(message.token);
    process.send?.({ port });
  });
} else {
  const { port } = await start(process.env.HEWR_TOKEN ?? "", Number(process.env.HEWR_PORT ?? 0));
  console.log(`Hewr server on ws://127.0.0.1:${port}`);
}
