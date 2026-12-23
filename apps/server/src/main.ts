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

if (process.send) {
  process.once("message", async (message: { token: string }) => {
    const { port } = await serve(message.token);
    process.send?.({ port });
  });
} else {
  const { port } = await serve(process.env.HEWR_TOKEN ?? "", Number(process.env.HEWR_PORT ?? 0));
  console.log(`Hewr server on ws://127.0.0.1:${port}`);
}
