import type { ChatItem, ProjectEvent } from "@hewr/contracts";
import { Effect, PubSub, Stream } from "effect";
import { items, type NewItem } from "./db.ts";

/** Everything that happens in any app or chat, under its id. Clients get a snapshot of theirs, then only deltas. */
const hub = Effect.runSync(PubSub.unbounded<{ about: string; event: ProjectEvent }>());

/** For what concerns every open app. */
export const EVERYONE = "everyone";

export const emit = (about: string, event: ProjectEvent) => void PubSub.publishUnsafe(hub, { about, event });

/** Listening starts when this effect runs, not when the stream is first read, so a snapshot can be taken in between. */
export const listen = (...ids: string[]) =>
  PubSub.subscribe(hub).pipe(
    Effect.map((subscription) =>
      Stream.fromSubscription(subscription).pipe(
        Stream.filter((message) => ids.includes(message.about)),
        Stream.map((message) => message.event),
      ),
    ),
  );

/** Store a chat item and tell whoever is watching. */
export function post(chat: string, item: NewItem, detail?: string | null): ChatItem {
  const saved = items.add(chat, item, detail ?? null);
  emit(chat, { t: "item", item: saved });
  return saved;
}

export function update(chat: string, item: ChatItem, detail?: string | null) {
  items.set(item, detail ?? null);
  emit(chat, { t: "item", item });
}
