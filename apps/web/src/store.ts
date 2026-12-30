import type { Chat, ChatItem, ListedProject, PartsView, PreviewState, Project, ProjectEvent, SetupStatus, Shown } from "@hewr/contracts";
import { toast } from "sonner";
import { create } from "zustand";
import { api, attempt, watchProject } from "./api.ts";

export type OpenProject = {
  project: Project;
  chats: readonly Chat[];
  /** The chat on screen. Null for the moment until the server has said which one is the latest. */
  chat: string | null;
  items: readonly ChatItem[];
  more: boolean;
  preview: PreviewState;
  /** What the preview would have sent, newest last. */
  shown?: readonly Shown[];
  /** The one-time download before anything can go online, in MB. */
  download?: { done: number; total: number } | null;
};

/** What the open app shows beside the sidebar. */
export type Page = "build" | "online" | "versions" | "settings";

type State = {
  online: boolean;
  setup: SetupStatus | null;
  setupOpen: boolean;
  projects: readonly ListedProject[] | null;
  /** The app on screen, or null for home. */
  current: string | null;
  open: OpenProject | null;
  /** What the open app uses in the cloud. Null until first looked at. */
  parts: PartsView | null;
  page: Page;
  /** In a narrow window the sidebar is a drawer. */
  drawer: boolean;
};

export const useApp = create<State>(() => ({
  online: true,
  setup: null,
  setupOpen: false,
  projects: null,
  current: null,
  open: null,
  parts: null,
  page: "build",
  drawer: false,
}));

const { setState: set, getState: get } = useApp;

/** The chat on screen. */
export const chatOf = ({ open }: State) => open?.chats.find((chat) => chat.id === open.chat);
export const isRunning = (s: State) => chatOf(s)?.running ?? false;

export const workingIn = (project: ListedProject) => project.chats.filter((chat) => chat.running).length;
/** A chat finished, or needs a decision, and nobody has looked yet. */
export const hasNews = (project: ListedProject) => project.chats.some((c) => !c.running && !c.archived && (c.unread || c.unjoined));

/** Apps take these in turn, so neighbours are easy to tell apart. Nothing from yellow to teal (70 to 240): as a window tint those turn muddy. */
const HUES = [20, 300, 255, 345, 50, 275];
export const hueOf = (order: number) => HUES[order % HUES.length] ?? HUES[0]!;

export const isReady = (setup: SetupStatus | null) => setup !== null && setup.git && setup.providers.some(({ state }) => state === "ready");

/** Newest at the end, so changes are nearly always at the last position. */
function upsert(items: readonly ChatItem[], item: ChatItem): readonly ChatItem[] {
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
    case "project":
      return { ...open, project: event.project };
    case "chats":
      return { ...open, chats: event.chats };
    case "preview":
      return { ...open, preview: event.preview, ...(event.preview.phase === "ready" ? {} : { shown: [] }) };
    case "shown":
      return { ...open, shown: [...(open.shown ?? []), event.shown].slice(-3) };
    case "download":
      return { ...open, download: event.progress };
  }
}

let unsubscribe: (() => void) | null = null;

const NOTHING_YET = { items: [], more: false, preview: { phase: "idle", url: null, error: null } } as const;

export function openProject(project: Project, page: Page = "build") {
  const known = get().projects?.find((p) => p.id === project.id);
  set({
    current: project.id,
    parts: null,
    page,
    // Drawn at once from what the list already knows; the snapshot fills in the rest.
    open: { project, chats: known?.chats ?? [], chat: null, ...NOTHING_YET },
    // A new app gets its place in the sidebar right away.
    ...(known ? {} : { projects: [...(get().projects ?? []), { ...project, order: Infinity, chats: [] }] }),
  });
  if (!known) void refreshProjects();
  follow(project.id);
}

export function openChat(chat: string) {
  const { open } = get();
  set({ page: "build" });
  if (!open || open.chat === chat) return;
  set({ open: { ...open, chat, ...NOTHING_YET } });
  follow(open.project.id);
}

export async function newChat() {
  const { open } = get();
  const chat = open && (await attempt(api("chat.create", { id: open.project.id })));
  if (chat && get().current === open.project.id) openChat(chat);
}

/** Listen to the chat on screen, instead of whatever was listened to before. */
function follow(id: string) {
  const before = unsubscribe;
  let ended = false;
  const stop = watchProject(
    id,
    () => get().open?.chat ?? null,
    (event) => {
      if (ended) return;
      set((s) => ({ open: applyEvent(s.open, event) }));
      // The sidebar draws every app from the list, so the open one is kept up to date there too.
      if (event.t !== "item" && event.t !== "text" && event.t !== "preview" && event.t !== "download")
        set(({ open, projects }) => ({ projects: projects?.map((p) => (p.id === open?.project.id ? { ...p, ...open.project, chats: open.chats } : p)) ?? null }));
    },
    () => {
      if (ended) return;
      toast("This app couldn’t be opened.");
      goHome();
    },
  );
  unsubscribe = () => {
    ended = true;
    stop();
  };
  before?.();
}

export function goHome() {
  unsubscribe?.();
  unsubscribe = null;
  set({ current: null, open: null, parts: null, page: "build" });
  void refreshProjects();
}

export async function refreshProjects() {
  const projects = await attempt(api("projects.list", undefined));
  if (projects) set({ projects });
}

export async function refreshSetup() {
  const setup = await attempt(api("setup.status", undefined));
  if (setup) set({ setup });
  return setup;
}

export async function refreshParts(id: string) {
  const parts = await attempt(api("parts.status", { id }));
  // A plan on screen is being read; a background look must not take it away.
  if (parts) set((s) => (s.current === id && !s.parts?.plan ? { parts } : s));
}

export async function loadOlder() {
  const open = get().open;
  const first = open?.items[0];
  if (!open?.more || !open.chat || !first) return;
  const page = await attempt(api("chat.history", { chat: open.chat, before: first.id }));
  if (page) {
    set((s) =>
      s.open?.items[0]?.id === first.id
        ? { open: { ...s.open, items: [...page.items, ...s.open.items], more: page.more } }
        : s,
    );
  }
}

type Patch = Partial<Pick<Project, "name" | "instructions" | "model" | "pinned" | "archived">>;
/** The open app hears back through its events; the list on the home screen is read again. */
export async function updateProject({ id }: Project, patch: Patch) {
  await attempt(api("projects.update", { id, ...patch }));
  if (!get().current) await refreshProjects();
}

export async function copyProject(id: string) {
  const copy = await attempt(api("projects.copy", { id }));
  if (copy) openProject(copy);
}
