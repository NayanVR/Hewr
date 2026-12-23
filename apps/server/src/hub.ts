import type { ChatItem, ProjectEvent } from "@hewr/contracts";
import { Effect, PubSub, Stream } from "effect";
import { items, type NewItem } from "./db.ts";

/** Everything that happens in any project. Clients get a snapshot of theirs, then only deltas. */
const hub = Effect.runSync(PubSub.unbounded<{ project: string; event: ProjectEvent }>());

export const emit = (project: string, event: ProjectEvent) => void PubSub.publishUnsafe(hub, { project, event });

/** Listening starts when this effect runs, not when the stream is first read, so a snapshot can be taken in between. */
export const listen = (project: string) =>
  PubSub.subscribe(hub).pipe(
    Effect.map((subscription) =>
      Stream.fromSubscription(subscription).pipe(
        Stream.filter((message) => message.project === project),
        Stream.map((message) => message.event),
      ),
    ),
  );

/** Store a chat item and tell whoever is watching. */
export function post(project: string, item: NewItem, detail?: string | null): ChatItem {
  const saved = items.add(project, item, detail ?? null);
  emit(project, { t: "item", item: saved });
  return saved;
}

export function update(project: string, item: ChatItem, detail?: string | null) {
  items.set(item, detail ?? null);
  emit(project, { t: "item", item });
}
