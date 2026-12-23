import type { ChatItem, PartsView, PreviewState, Project, ProjectEvent, SetupStatus } from "@hewr/contracts";
import { create } from "zustand";
import { api, attempt } from "./api.ts";

export type OpenProject = {
  project: Project;
  items: ChatItem[];
  more: boolean;
  running: boolean;
  preview: PreviewState;
};

type State = {
  online: boolean;
  notice: string | null;
  setup: SetupStatus | null;
  setupOpen: boolean;
  projects: Project[] | null;
  /** The app on screen, or null for home. */
  current: string | null;
  open: OpenProject | null;
  /** What the open app uses in the cloud. Null until first looked at. */
  parts: PartsView | null;
};

export const useApp = create<State>(() => ({
  online: true,
  notice: null,
  setup: null,
  setupOpen: false,
  projects: null,
  current: null,
  open: null,
  parts: null,
}));

const { setState: set, getState: get } = useApp;

export const isReady = (setup: SetupStatus | null) => setup?.claude === "ready" && setup.git;

/** Newest at the end, so changes are nearly always at the last position. */
function upsert(items: ChatItem[], item: ChatItem): ChatItem[] {
  const at = items.findLastIndex((i) => i.id === item.id);
  if (at < 0) return [...items, item];
  return items.with(at, item);
}

export function applyEvent(open: OpenProject | null, event: ProjectEvent): OpenProject | null {
  if (event.t === "snapshot") {
    const { t: _, ...snapshot } = event;
    return snapshot;
  }
  if (!open) return open;
  switch (event.t) {
    case "item":
      return { ...open, items: upsert(open.items, event.item) };
    case "text": {
      const item = open.items.findLast((i) => i.id === event.id);
      if (item?.kind !== "text") return open;
      return { ...open, items: upsert(open.items, { ...item, text: item.text + event.delta }) };
    }
    case "running":
      return { ...open, running: event.running };
    case "preview":
      return { ...open, preview: event.preview };
  }
}

let subscription: { unsubscribe: () => void } | null = null;

export function openProject(project: Project) {
  subscription?.unsubscribe();
  set({
    current: project.id,
    parts: null,
    // Drawn at once from what the list already knows; the snapshot fills in the rest.
    open: { project, items: [], more: false, running: false, preview: { phase: "idle", url: null, error: null } },
  });
  subscription = api.projects.events.subscribe(
    { id: project.id },
    {
      onData: (event) => {
        if (get().current === project.id) set((s) => ({ open: applyEvent(s.open, event) }));
      },
      onError: () => {
        set({ notice: "This app couldn’t be opened." });
        goHome();
      },
    },
  );
}

export function goHome() {
  subscription?.unsubscribe();
  subscription = null;
  set({ current: null, open: null, parts: null });
  void refreshProjects();
}

export async function refreshProjects() {
  const projects = await attempt(api.projects.list.query());
  if (projects) set({ projects });
}

export async function refreshSetup() {
  const setup = await attempt(api.setup.status.query());
  if (setup) set({ setup });
  return setup;
}

export async function refreshParts(id: string) {
  const parts = await attempt(api.parts.status.query({ id }));
  // A plan on screen is being read; a background look must not take it away.
  if (parts) set((s) => (s.current === id && !s.parts?.plan ? { parts } : s));
}

export async function loadOlder() {
  const open = get().open;
  const first = open?.items[0];
  if (!open?.more || !first) return;
  const page = await attempt(api.chat.history.query({ id: open.project.id, before: first.id }));
  if (page) {
    set((s) =>
      s.open?.items[0]?.id === first.id
        ? { open: { ...s.open, items: [...page.items, ...s.open.items], more: page.more } }
        : s,
    );
  }
}

export async function renameProject(name: string) {
  const project = get().open?.project;
  if (!project || !name.trim() || name === project.name) return;
  set((s) => (s.open ? { open: { ...s.open, project: { ...project, name } } } : s));
  await attempt(api.projects.rename.mutate({ id: project.id, name }));
}
