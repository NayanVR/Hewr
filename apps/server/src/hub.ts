import { EventEmitter } from "node:events";
import type { ChatItem, ProjectEvent } from "@hewr/contracts";
import { items, type NewItem } from "./db.ts";

/** One channel per project. Clients get a snapshot, then only deltas. */
export const hub = new EventEmitter<Record<string, [ProjectEvent]>>().setMaxListeners(0);

export const emit = (project: string, event: ProjectEvent) => hub.emit(project, event);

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
