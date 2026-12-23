import * as z from "zod";

// Zod otherwise probes for eval at load, which the window's security policy blocks and logs.
z.config({ jitless: true });

/** Everything that crosses the wire between the server and any client (desktop now, phone later). */

export type Project = {
  id: string;
  name: string;
  path: string;
  /** The last thing the user asked for, so a project is recognisable in the list. */
  lastRequest: string;
  updatedAt: number;
};

export type SetupStatus = {
  claude: "missing" | "signed-out" | "ready";
  /** How Claude is being paid for: the user's plan, or their own API key. */
  via: "subscription" | "api-key" | null;
  plan: string | null;
  git: boolean;
};

export type StepState = "running" | "done" | "failed" | "stopped";
export type StepAction = "create" | "change" | "read" | "search" | "install" | "run" | "web";

export type ProblemCode = "signed-out" | "limit" | "stopped" | "failed";

/** Fixed-size chat entries. Raw tool output is never in here; it is fetched with `chat.detail`. */
export type ChatItem =
  | { id: number; kind: "user"; text: string; about?: string | undefined }
  | { id: number; kind: "text"; text: string }
  | { id: number; kind: "step"; action: StepAction; label: string; state: StepState }
  | { id: number; kind: "version"; sha: string; files: number }
  | { id: number; kind: "restored"; label: string }
  | { id: number; kind: "problem"; code: ProblemCode; text: string; resetsAt?: number | undefined };

export type PreviewState = {
  phase: "idle" | "installing" | "starting" | "ready" | "failed";
  url: string | null;
  error: string | null;
};

export type ProjectEvent =
  | { t: "snapshot"; project: Project; items: ChatItem[]; more: boolean; running: boolean; preview: PreviewState }
  | { t: "item"; item: ChatItem }
  | { t: "text"; id: number; delta: string }
  | { t: "running"; running: boolean }
  | { t: "preview"; preview: PreviewState };

export type Version = { sha: string; label: string; at: number };

/** Things an app needs outside this computer. They live in the user's own Cloudflare account. */
export const partKind = z.enum(["database", "files", "queue"]);
export type PartKind = z.infer<typeof partKind>;
export type Part = {
  /** `kind.key`, for example `database.orders`. */
  id: string;
  kind: PartKind;
  name: string;
  /**
   * new: asked for, not made yet. working: it exists. unfinished: made, but Hewr was interrupted before noting it.
   * missing: deleted outside Hewr. unused: holds data the app no longer uses. leaving: no longer needed, holds nothing.
   * unknown: could not be checked.
   */
  state: "new" | "working" | "unfinished" | "missing" | "unused" | "leaving" | "unknown";
};
export type PartChange = { id: string; title: string; effect: string; cost: string; danger: boolean };
export type PartsPlan = { id: string; changes: PartChange[] };
/** `text` is for the user; `detail` is the raw error, for someone technical. */
export type PartsProblem = { text: string; detail: string };
export type PartsView = {
  account: string | null;
  /** False until the first check has downloaded what it needs. */
  toolsReady: boolean;
  parts: Part[];
  plan: PartsPlan | null;
  problem: PartsProblem | null;
};
export type PartsLogEntry = { at: number; text: string; detail: string | null };

export const projectId = z.object({ id: z.string().uuid() });
export const prompt = z.string().trim().min(1).max(20_000);
export const createProject = z.object({ prompt });
export const renameProject = projectId.extend({ name: z.string().trim().min(1).max(60) });
export const sendMessage = projectId.extend({
  text: prompt,
  /** Something the message refers to: a part of the preview, or an error from it. */
  about: z.object({ label: z.string().max(120), context: z.string().max(5_000) }).optional(),
});
export type About = NonNullable<z.infer<typeof sendMessage>["about"]>;
export const historyPage = projectId.extend({ before: z.number().int().positive() });
export const itemRef = projectId.extend({ itemId: z.number().int().positive() });
export const versionRef = projectId.extend({ sha: z.string().regex(/^[0-9a-f]{40}$/) });
export const apiKey = z.object({ key: z.string().trim().startsWith("sk-ant-").max(300).nullable() });

export const planParts = projectId.extend({
  /** Parts holding data that the user explicitly chose to delete. */
  remove: z.array(z.string().max(60)).max(20).default([]),
});
export const applyParts = projectId.extend({ planId: z.string().uuid() });
export const connectCloud = projectId.extend({ token: z.string().trim().max(500) });

/** Messages the preview iframe posts to the UI. The iframe runs the user's app, so this is untrusted. */
export const previewMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hewr:error"), message: z.string().max(4_000) }),
  z.object({ type: z.literal("hewr:clear") }),
  z.object({ type: z.literal("hewr:picked"), label: z.string().max(120), target: z.string().max(1_000) }),
  z.object({ type: z.literal("hewr:cancel") }),
]);
