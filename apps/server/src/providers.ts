import { type Model, type Provider, type ProviderStatus, Refused, type SetupStatus } from "@hewr/contracts";
import { Effect, type Stream } from "effect";
import * as claude from "./claude.ts";
import * as codex from "./codex.ts";
import { hasGit } from "./git.ts";
import type { AgentEvent } from "./translate.ts";

/** One message for an AI tool. `session` is its own name for the conversation, null for a new one. */
export type Run = {
  cwd: string;
  session: string | null;
  prompt: string;
  /** The tool's own name for a model, or null for the one it would pick itself. */
  model: string | null;
  /** What the person always wants, on top of our own rules. */
  wishes: string;
  /** Pictures to look at with it: files, seen from `cwd`. */
  pictures?: string[];
};

/**
 * An AI tool that can build. Everything that is particular to one stays in its own file; the rest of Hewr only knows this.
 * To add one: a file with these, a line in `ADAPTERS`, and its name in contracts.
 */
type Adapter = {
  /** Never opens a window, starts a sign-in or spends anything: it is asked often. */
  status: Effect.Effect<ProviderStatus>;
  install: Effect.Effect<void, Refused>;
  /** Its own sign-in, in the browser. Returns the link in case the browser stays shut. */
  login: Effect.Effect<{ url: string | null }, Refused>;
  /** Have the computer fence it in, where that takes the user's permission. */
  guard?: Effect.Effect<void, Refused>;
  /** Always finishes with an `end`. Interrupting it stops the tool and everything it started. */
  run: (run: Run) => Stream.Stream<AgentEvent>;
};
/** When nothing was chosen, the first one that is ready does the work. */
const ADAPTERS: Record<Provider, Adapter> = { claude, codex };
const ALL = Object.keys(ADAPTERS) as Provider[];

/** What was found last, so that sending a message does not have to look again. */
let known: readonly ProviderStatus[] | null = null;
const look = Effect.forEach(ALL, (id) => ADAPTERS[id].status, { concurrency: "unbounded" }).pipe(
  Effect.tap((found) => Effect.sync(() => (known = found))),
);
export const status: Effect.Effect<SetupStatus> = Effect.all({ providers: look, git: hasGit }, { concurrency: "unbounded" });

export const install = (id: Provider) => ADAPTERS[id].install;
export const login = (id: Provider) => ADAPTERS[id].login;
export const guard = (id: Provider) => ADAPTERS[id].guard ?? Effect.void;
export const run = (id: Provider, options: Run) => ADAPTERS[id].run(options);

export type Choice = { provider: Provider; model: string | null };
/** Who does the work: what was chosen, or else whoever did it before in this chat, or else the first that is ready. */
export const choose = Effect.fnUntraced(function* (chosen: Model | null, before?: Provider) {
  const found = known ?? (yield* look);
  if (chosen) {
    const provider = chosen.slice(0, chosen.indexOf(":")) as Provider;
    const models = found.find(({ id }) => id === provider)?.models ?? [];
    // Models come and go. One that is no longer offered would only fail.
    const model = models.length && !models.some(({ id }) => id === chosen) ? null : chosen.slice(provider.length + 1);
    return { provider, model } satisfies Choice;
  }
  const ready = found.filter(({ state }) => state === "ready").map(({ id }) => id);
  return { provider: before && ready.includes(before) ? before : (ready[0] ?? before ?? "claude"), model: null } satisfies Choice;
});
