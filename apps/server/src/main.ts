import { randomUUID } from "node:crypto";
import { Effect, Scope } from "effect";
import { type Camera, setCamera } from "./look.ts";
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

/** The desktop app has the browser, so it takes the pictures. */
const camera: Camera = (url) =>
  new Promise((resolve, reject) => {
    const id = randomUUID();
    const heard = (message: { look?: string; pictures?: Awaited<ReturnType<Camera>> }) => {
      if (message.look !== id) return;
      process.off("message", heard);
      if (message.pictures) resolve(message.pictures);
      else reject(new Error("The window could not take a picture."));
    };
    process.on("message", heard);
    process.send?.({ look: id, url });
  });

if (process.send) {
  setCamera(camera);
  process.once("message", async (message: { token: string }) => {
    const { port } = await start(message.token);
    process.send?.({ port });
  });
} else {
  const { port } = await start(process.env.HEWR_TOKEN ?? "", Number(process.env.HEWR_PORT ?? 0));
  console.log(`Hewr server on ws://127.0.0.1:${port}`);
}
