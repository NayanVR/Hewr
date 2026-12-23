import type { ProjectEvent } from "@hewr/contracts";
import { toast } from "sonner";

/** How the UI talks to the server. Promises and callbacks for React; everything behind them is Effect, in wire.ts. */
const wire = import("./wire.ts");

/** Ask the server for something. */
export const api: typeof import("./wire.ts").api = async (tag, payload) => (await wire).api(tag, payload);

/** Follow one chat of a project, or the latest one, until the returned function is called. */
export function watchProject(id: string, chat: () => string | null, onEvent: (event: ProjectEvent) => void, onRefused: () => void): () => void {
  let stop: (() => void) | null = null;
  let stopped = false;
  void wire.then((w) => {
    if (!stopped) stop = w.watchProject(id, chat, onEvent, onRefused);
  });
  return () => {
    stopped = true;
    stop?.();
  };
}

/** Run something the user asked for; if it fails, say so where they can see it. */
export async function attempt<T>(work: Promise<T>): Promise<T | undefined> {
  try {
    return await work;
  } catch (error) {
    toast((error as { _tag?: string })._tag === "Refused" ? (error as Error).message : "That didn’t work. Please try again.");
    return undefined;
  }
}
