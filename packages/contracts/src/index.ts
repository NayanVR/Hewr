// Named imports, not destructured from `Schema`: that would put all of it in the UI's bundle.
import {
  Array, Boolean, Finite, Int, isGreaterThan, isMaxLength, isMinLength, isPattern, isStartingWith, isUUID, Literal, Literals, NullOr, optional,
  String, Struct, TaggedError, Trim, Union,
} from "effect/Schema";
import { Rpc, RpcGroup, RpcMiddleware } from "effect/rpc";

/** Everything that crosses the wire between the server and any client (desktop now, phone later). */

export const Project = Struct({
  id: String,
  name: String,
  path: String,
  /** The last thing the user asked for, so a project is recognisable in the list. */
  lastRequest: String,
  updatedAt: Finite,
});
export type Project = typeof Project.Type;

export const SetupStatus = Struct({
  claude: Literals(["missing", "signed-out", "ready"]),
  /** How Claude is being paid for: the user's plan, or their own API key. */
  via: NullOr(Literals(["subscription", "api-key"])),
  plan: NullOr(String),
  git: Boolean,
});
export type SetupStatus = typeof SetupStatus.Type;

const StepState = Literals(["running", "done", "failed", "stopped"]);
const StepAction = Literals(["create", "change", "read", "search", "install", "run", "web"]);
export type StepAction = typeof StepAction.Type;

const ProblemCode = Literals(["signed-out", "limit", "stopped", "failed"]);
export type ProblemCode = typeof ProblemCode.Type;

/** Fixed-size chat entries. Raw tool output is never in here; it is fetched with `chat.detail`. */
export const ChatItem = Union([
  Struct({ id: Finite, kind: Literal("user"), text: String, about: optional(String) }),
  Struct({ id: Finite, kind: Literal("text"), text: String }),
  Struct({ id: Finite, kind: Literal("step"), action: StepAction, label: String, state: StepState }),
  Struct({ id: Finite, kind: Literal("version"), sha: String, files: Finite }),
  Struct({ id: Finite, kind: Literal("restored"), label: String }),
  Struct({ id: Finite, kind: Literal("problem"), code: ProblemCode, text: String, resetsAt: optional(Finite) }),
]);
export type ChatItem = typeof ChatItem.Type;

export const PreviewState = Struct({
  phase: Literals(["idle", "installing", "starting", "ready", "failed"]),
  url: NullOr(String),
  error: NullOr(String),
});
export type PreviewState = typeof PreviewState.Type;

export const ProjectEvent = Union([
  Struct({ t: Literal("snapshot"), project: Project, items: Array(ChatItem), more: Boolean, running: Boolean, preview: PreviewState }),
  Struct({ t: Literal("item"), item: ChatItem }),
  Struct({ t: Literal("text"), id: Finite, delta: String }),
  Struct({ t: Literal("running"), running: Boolean }),
  Struct({ t: Literal("preview"), preview: PreviewState }),
]);
export type ProjectEvent = typeof ProjectEvent.Type;

export const Version = Struct({ sha: String, label: String, at: Finite });
export type Version = typeof Version.Type;

/* ---------- what an app uses in the cloud ---------- */

export const PartKind = Literals(["database", "files", "queue"]);
export type PartKind = typeof PartKind.Type;
export const Part = Struct({
  /** `kind.key`, for example `database.orders`. */
  id: String,
  kind: PartKind,
  name: String,
  /**
   * new: asked for, not made yet. working: it exists. unfinished: made, but Hewr was interrupted before noting it.
   * missing: deleted outside Hewr. unused: holds data the app no longer uses. leaving: no longer needed, holds nothing.
   * unknown: could not be checked.
   */
  state: Literals(["new", "working", "unfinished", "missing", "unused", "leaving", "unknown"]),
});
export type Part = typeof Part.Type;
export const PartChange = Struct({ id: String, title: String, effect: String, cost: String, danger: Boolean });
export type PartChange = typeof PartChange.Type;
export const PartsPlan = Struct({ id: String, changes: Array(PartChange) });
export type PartsPlan = typeof PartsPlan.Type;
/** `text` is for the user; `detail` is the raw error, for someone technical. */
export const PartsProblem = Struct({ text: String, detail: String });
export type PartsProblem = typeof PartsProblem.Type;
export const PartsView = Struct({
  account: NullOr(String),
  /** False until the first check has downloaded what it needs. */
  toolsReady: Boolean,
  parts: Array(Part),
  plan: NullOr(PartsPlan),
  problem: NullOr(PartsProblem),
});
export type PartsView = typeof PartsView.Type;
export const PartsLogEntry = Struct({ at: Finite, text: String, detail: NullOr(String) });
export type PartsLogEntry = typeof PartsLogEntry.Type;

/* ---------- what a client may ask ---------- */

/** A request that was understood and turned down. The message is written for the user. Anything else that fails is a bug. */
export class Refused extends TaggedError<Refused>()("Refused", { message: String }) {}

/** Every request carries the token; the server checks it before anything else runs. */
export class Authorized extends RpcMiddleware.Service<Authorized>()("hewr/Authorized", { error: Refused, requiredForClient: true }) {}
export const TOKEN_HEADER = "x-hewr-token";

/** Clients must send it trimmed; the server trims whatever arrives. */
const text = (max: number) => Trim.check(isMinLength(1), isMaxLength(max));
const short = (max: number) => String.check(isMaxLength(max));
const uuid = String.check(isUUID());
const positive = Int.check(isGreaterThan(0));

const project = { id: uuid };
const prompt = text(20_000);
/** Something the message refers to: a part of the preview, or an error from it. */
export const About = Struct({ label: short(120), context: short(5_000) });
export type About = typeof About.Type;
const version = { ...project, sha: String.check(isPattern(/^[0-9a-f]{40}$/)) };

export class Api extends RpcGroup.make(
  Rpc.make("setup.status", { success: SetupStatus, error: Refused }),
  Rpc.make("setup.install", { success: SetupStatus, error: Refused }),
  Rpc.make("setup.login", { success: Struct({ url: NullOr(String) }), error: Refused }),
  Rpc.make("setup.setApiKey", { payload: { key: NullOr(text(300).check(isStartingWith("sk-ant-"))) }, success: SetupStatus, error: Refused }),
  /** Opens the system's own installer for git. */
  Rpc.make("setup.installGit", { error: Refused }),

  Rpc.make("projects.list", { success: Array(Project), error: Refused }),
  Rpc.make("projects.create", { payload: { prompt }, success: Project, error: Refused }),
  Rpc.make("projects.rename", { payload: { ...project, name: text(60) }, error: Refused }),
  Rpc.make("projects.forget", { payload: project, error: Refused }),
  Rpc.make("projects.reveal", { payload: project, error: Refused }),
  /** Everything the builder shows: a bounded snapshot, then deltas. Opening it also starts the preview. */
  Rpc.make("projects.events", { payload: project, success: ProjectEvent, error: Refused, stream: true }),

  Rpc.make("chat.send", { payload: { ...project, text: prompt, about: optional(About) }, error: Refused }),
  Rpc.make("chat.stop", { payload: project, error: Refused }),
  Rpc.make("chat.history", { payload: { ...project, before: positive }, success: Struct({ items: Array(ChatItem), more: Boolean }), error: Refused }),
  /** Raw output is only sent when someone opens a step. */
  Rpc.make("chat.detail", { payload: { ...project, itemId: positive }, success: NullOr(String), error: Refused }),

  Rpc.make("versions.list", { payload: project, success: Array(Version), error: Refused }),
  Rpc.make("versions.restore", { payload: version, error: Refused }),
  /** Undo one change: go back to how things were just before it. */
  Rpc.make("versions.undo", { payload: version, error: Refused }),

  /** What the app uses in the user's own cloud account. Every answer is the whole picture, problems included. */
  Rpc.make("parts.status", { payload: project, success: PartsView, error: Refused }),
  /** `remove` lists parts holding data that the user explicitly chose to delete. */
  Rpc.make("parts.plan", { payload: { ...project, remove: Array(short(60)).check(isMaxLength(20)) }, success: PartsView, error: Refused }),
  Rpc.make("parts.approve", { payload: { ...project, planId: uuid }, success: PartsView, error: Refused }),
  Rpc.make("parts.history", { payload: project, success: Array(PartsLogEntry), error: Refused }),
  Rpc.make("parts.connect", { payload: { ...project, token: Trim.check(isMaxLength(500)) }, success: PartsView, error: Refused }),
  Rpc.make("parts.disconnect", { payload: project, success: PartsView, error: Refused }),

  Rpc.make("preview.restart", { payload: project, error: Refused }),
).middleware(Authorized) {}

/** Messages the preview iframe posts to the UI. The iframe runs the user's app, so this is untrusted. */
export const PreviewMessage = Union([
  Struct({ type: Literal("hewr:error"), message: short(4_000) }),
  Struct({ type: Literal("hewr:clear") }),
  Struct({ type: Literal("hewr:picked"), label: short(120), target: short(1_000) }),
  Struct({ type: Literal("hewr:cancel") }),
]);
