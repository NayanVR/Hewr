// Named imports, not destructured from `Schema`: that would put all of it in the UI's bundle.
import {
  Array, Boolean, Finite, Int, isBetween, isGreaterThan, isMaxLength, isMinLength, isPattern, isStartingWith, isUUID, Literal, Literals, NullOr, optional, Record,
  String, Struct, TaggedError, Trim, Union,
} from "effect/Schema";
import { Rpc, RpcGroup, RpcMiddleware } from "effect/rpc";

/** Everything that crosses the wire between the server and any client (desktop now, phone later). */

/** The AI tools that can build. Each is the person's own, on their own plan. */
export const Provider = Literals(["claude", "codex"]);
export type Provider = typeof Provider.Type;
export const PROVIDERS = { claude: { name: "Claude", plan: "Claude" }, codex: { name: "Codex", plan: "ChatGPT" } } as const;
/** `provider:model`. Which models there are comes from the tools themselves. Null anywhere means "not chosen here". */
export const Model = String.check(isPattern(/^(claude|codex):[\w.-]{1,80}$/));
export type Model = typeof Model.Type;
/** How the AI should work: `instructions` go along with every message. Set for all apps, and again for each app. */
const guidance = { instructions: String, model: NullOr(Model) };
export const Settings = Struct(guidance);
export type Settings = typeof Settings.Type;

export const Project = Struct({
  /** The app itself. Once teams exist, `id`, `name` and `guidance` are what everyone shares. */
  id: String,
  name: String,
  ...guidance,
  /** This person, on this computer. Never shared. */
  path: String,
  pinned: Boolean,
  /** Put away: out of the way on the home screen, otherwise untouched. */
  archived: Boolean,
  /** The last thing the user asked for, so a project is recognisable in the list. */
  lastRequest: String,
  updatedAt: Finite,
});
export type Project = typeof Project.Type;
/** An app has many chats, each with its own work. What one finishes becomes part of the app, and so of every other chat. */
export const Chat = Struct({
  id: String,
  /** Empty until the first message. */
  title: String,
  model: NullOr(Model),
  pinned: Boolean,
  archived: Boolean,
  /** It finished while nobody was looking. */
  unread: Boolean,
  running: Boolean,
  /** It holds changes that are not in the app: the AI is at work on them, or was cut off. */
  unjoined: Boolean,
  updatedAt: Finite,
});
export type Chat = typeof Chat.Type;
/** `order`: older apps come first. It never changes, so an app keeps its place in the sidebar. */
export const ListedProject = Struct({ ...Project.fields, order: Finite, chats: Array(Chat) });
export type ListedProject = typeof ListedProject.Type;

export const ProviderStatus = Struct({
  id: Provider,
  /** unguarded: Windows still has to be allowed to fence it in, so that it cannot leave the app's folder. */
  state: Literals(["missing", "signed-out", "unguarded", "ready"]),
  /** How it is being paid for: the user's plan, or their own API key. */
  via: NullOr(Literals(["subscription", "api-key"])),
  plan: NullOr(String),
  models: Array(Struct({ id: Model, label: String, about: String })),
});
export type ProviderStatus = typeof ProviderStatus.Type;
export const SetupStatus = Struct({ providers: Array(ProviderStatus), git: Boolean });
export type SetupStatus = typeof SetupStatus.Type;

const StepState = Literals(["running", "done", "failed", "stopped"]);
const StepAction = Literals(["create", "change", "read", "search", "install", "run", "web"]);
export type StepAction = typeof StepAction.Type;

const ProblemCode = Literals(["signed-out", "limit", "stopped", "failed"]);
export type ProblemCode = typeof ProblemCode.Type;

/**
 * Something the app needs that a message changed. `id` is a part's, or `service.` or `schedule.` and a key. changed: when or how. grown: a database got
 * room for more. risky: one was changed in a way that could lose what is saved.
 */
export const NeedChange = Struct({ id: String, name: String, change: Literals(["added", "dropped", "changed", "grown", "risky"]) });
export type NeedChange = typeof NeedChange.Type;

/** `one` and `many` have options to choose from. Every question may be left open. */
export const Question = Struct({ ask: String, hint: String, type: Literals(["text", "long", "number", "date", "one", "many"]), options: Array(String) });
export type Question = typeof Question.Type;
/** What the AI wants to know or have done. It chooses the words; how it looks is up to the client. */
export const Ask = Struct({ title: String, why: String, steps: Array(String), questions: Array(Question) });
export type Ask = typeof Ask.Type;

/** Fixed-size chat entries. Raw tool output is never in here; it is fetched with `chat.detail`. */
export const ChatItem = Union([
  Struct({ id: Finite, kind: Literal("user"), text: String, about: optional(String) }),
  Struct({ id: Finite, kind: Literal("text"), text: String }),
  Struct({ id: Finite, kind: Literal("step"), action: StepAction, label: String, state: StepState }),
  Struct({ id: Finite, kind: Literal("version"), sha: String, files: Finite }),
  /** The app went back: to a whole earlier version, or, with `undid`, to how it was without that one change. */
  Struct({ id: Finite, kind: Literal("restored"), label: String, undid: optional(String) }),
  Struct({ id: Finite, kind: Literal("needs"), changes: Array(NeedChange) }),
  Struct({ id: Finite, kind: Literal("ask"), ...Ask.fields }),
  Struct({ id: Finite, kind: Literal("problem"), code: ProblemCode, text: String, resetsAt: optional(Finite), provider: optional(Provider) }),
]);
export type ChatItem = typeof ChatItem.Type;

export const PreviewState = Struct({
  phase: Literals(["idle", "installing", "starting", "ready", "failed"]),
  url: NullOr(String),
  error: NullOr(String),
});
export type PreviewState = typeof PreviewState.Type;

export const Shown = Struct({ label: String, to: String, text: String });
export type Shown = typeof Shown.Type;

export const ProjectEvent = Union([
  Struct({ t: Literal("snapshot"), project: Project, chats: Array(Chat), chat: String, items: Array(ChatItem), more: Boolean, preview: PreviewState }),
  Struct({ t: Literal("project"), project: Project }),
  Struct({ t: Literal("chats"), chats: Array(Chat) }),
  Struct({ t: Literal("item"), item: ChatItem }),
  Struct({ t: Literal("text"), id: Finite, delta: String }),
  Struct({ t: Literal("preview"), preview: PreviewState }),
  /** What the app has online is being changed, or was. `parts.status` has the news. */
  Struct({ t: Literal("parts") }),
  /** The app in the preview wanted to send something to another company. It was shown instead. */
  Struct({ t: Literal("shown"), shown: Shown }),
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
   * new: made when the app goes online. working: it exists. resting: the same, but the app isn't online. missing: deleted outside
   * Hewr. unused: holds data the app no longer uses. leaving: no longer needed, holds nothing.
   * online: no longer needed, but the version that is online still uses it. unknown: could not be checked.
   */
  state: Literals(["new", "working", "resting", "missing", "unused", "leaving", "online", "unknown"]),
});
export type Part = typeof Part.Type;
export const PartChange = Struct({ id: String, title: String, effect: String, cost: String, danger: Boolean });
export type PartChange = typeof PartChange.Type;
/** `about`: what the app uses, or the app itself. `approve` is what saying yes to it is called. */
export const PartsPlan = Struct({ id: String, about: Literals(["parts", "site"]), approve: String, changes: Array(PartChange) });
export type PartsPlan = typeof PartsPlan.Type;
/** `text` is for the user; `detail` is the raw error, for someone technical. */
export const PartsProblem = Struct({ text: String, detail: String });
export type PartsProblem = typeof PartsProblem.Type;
/** Another company's service the app works with, through an account of the user's own. Keys only ever travel towards the server. */
export const Service = Struct({
  key: String,
  label: String,
  /** What the app does with it. */
  about: String,
  cost: String,
  /** The company's own page with its prices. */
  prices: optional(String),
  /** What to know before deciding to use it: what it takes, how long, and what is free instead. */
  before: Array(String),
  /** Whether Hewr knows this service. If not, the AI wrote the words, and nobody checked them. */
  known: Boolean,
  steps: Array(Struct({ text: String, link: optional(String) })),
  keys: Array(Struct({ name: String, label: String, help: String })),
  /** offline: the app itself isn't online. unknown: could not be checked. */
  online: Literals(["connected", "needed", "offline", "unknown"]),
  /** Whose account it is online, or what kind, as the service said when it was connected. Empty when that isn't known here. */
  whose: String,
  /** How often a day the app may send something with it, and how often it did. Null when that isn't kept for it. */
  limit: NullOr(Struct({ perDay: Finite, today: Finite })),
  /** Whether the preview has keys too, on this computer. */
  preview: Boolean,
});
export type Service = typeof Service.Type;
/** Something the app does by itself, without anyone opening it. */
export const Schedule = Struct({
  key: String,
  label: String,
  about: String,
  /** "09:15" or "hourly", in `zone`. On every day, or on the days of the week, or the day of the month, given here. */
  at: String,
  days: NullOr(Array(String)),
  date: NullOr(Finite),
  zone: String,
  /** offline: the app itself isn't online. waiting: the version online doesn't do this yet. unknown: could not be checked. */
  online: Literals(["on", "waiting", "offline", "unknown"]),
  /** The last time online. `said` is what the app noted about it, or the error. cut: it never finished. */
  last: NullOr(Struct({ at: Finite, state: Literals(["running", "done", "failed", "cut"]), said: String })),
});
export type Schedule = typeof Schedule.Type;
/** The app on the internet. `at` is when it was last put there. */
export const SiteView = Struct({
  url: NullOr(String),
  at: NullOr(Finite),
  /** behind: the app has changed since. missing: deleted outside Hewr. unknown: could not be checked. */
  state: Literals(["current", "behind", "missing", "unknown"]),
  /** Whether the link was seen working. A new one can take a few minutes. */
  steady: Boolean,
  /** The link to become its owner with, as long as it has none. */
  owner: NullOr(String),
});
export type SiteView = typeof SiteView.Type;
/** An address of the user's own for the app online. */
export const Address = Struct({
  name: String,
  /** The part of it that was bought. */
  domain: String,
  /**
   * waiting: for the user to change something where they bought it. finishing: Cloudflare is making it ready. resting: kept for when the
   * app is online again. lost: it was removed outside Hewr.
   */
  state: Literals(["waiting", "finishing", "online", "resting", "lost"]),
  /** What to enter where it was bought, when the whole domain moves. */
  servers: Array(String),
  /** Only a subdomain, with the domain staying where it is: the one line to add there. */
  line: optional(Struct({ name: String, target: String })),
  /** Where that is. The name is empty when it isn't a shop Hewr knows. */
  seller: NullOr(Struct({ name: String, steps: Array(String), link: optional(String) })),
  /** DNSSEC is on, and has to be turned off there first. */
  secured: Boolean,
  /** Who takes the domain's email, as far as Hewr could find. */
  email: NullOr(String),
  /** The settings that are in the user's account now, for someone technical. */
  copied: Array(String),
  /** Whether the change is seen, and it is only waiting for Cloudflare. */
  arrived: Boolean,
});
export type Address = typeof Address.Type;
export const PartsView = Struct({
  account: NullOr(String),
  /** Whether Hewr was allowed to look after domains there, and to make the piece that a subdomain leads to. */
  domains: Boolean,
  pages: Boolean,
  address: NullOr(Address),
  parts: Array(Part),
  services: Array(Service),
  schedules: Array(Schedule),
  /** What the app online can go back to, newest first. */
  moments: Array(Struct({ at: Finite, what: String })),
  /** Null when the app is not online. */
  site: NullOr(SiteView),
  /** Whether Hewr is changing something of this right now. */
  busy: Boolean,
  plan: NullOr(PartsPlan),
  problem: NullOr(PartsProblem),
});
export type PartsView = typeof PartsView.Type;
const Counted = Array(Struct({ name: String, n: Finite }));
/** How people use the app online, over the last 30 days. Counts only: nobody can be recognised in it. */
export const Used = Struct({
  /** Oldest first, today last. `people` counts someone once a day. */
  days: Array(Struct({ day: String, people: Finite, visits: Finite })),
  /** What they did, in the words of the app's own list. */
  did: Counted,
  from: Counted,
  on: Counted,
  /** Countries, by their two letters. */
  places: Counted,
  /** Newest first. */
  wrong: Array(Struct({ what: String, said: String, n: Finite, at: Finite })),
});
export type Used = typeof Used.Type;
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
const chat = { chat: uuid };
const service = { service: short(40), where: Literals(["online", "preview"]) };
const guidanceInput = { instructions: optional(Trim.check(isMaxLength(4_000))), model: optional(NullOr(Model)) };
const prompt = text(20_000);
/** Something the message refers to: a part of the preview, or an error from it. */
export const About = Struct({ label: short(120), context: short(5_000) });
export type About = typeof About.Type;
const version = { ...chat, sha: String.check(isPattern(/^[0-9a-f]{40}$/)) };

export class Api extends RpcGroup.make(
  /** Whether closing Hewr now would cut something short. */
  Rpc.make("busy", { success: Boolean, error: Refused }),

  Rpc.make("setup.status", { success: SetupStatus, error: Refused }),
  Rpc.make("setup.install", { payload: { provider: Provider }, success: SetupStatus, error: Refused }),
  /** Windows asks the user for permission. */
  Rpc.make("setup.guard", { payload: { provider: Provider }, success: SetupStatus, error: Refused }),
  Rpc.make("setup.login", { payload: { provider: Provider }, success: Struct({ url: NullOr(String) }), error: Refused }),
  Rpc.make("setup.setApiKey", { payload: { key: NullOr(text(300).check(isStartingWith("sk-ant-"))) }, success: SetupStatus, error: Refused }),
  /** Opens the system's own installer for git. */
  Rpc.make("setup.installGit", { error: Refused }),

  Rpc.make("settings.get", { success: Settings, error: Refused }),
  Rpc.make("settings.update", { payload: guidanceInput, success: Settings, error: Refused }),

  Rpc.make("projects.list", { success: Array(ListedProject), error: Refused }),
  Rpc.make("projects.create", { payload: { prompt }, success: Project, error: Refused }),
  /** Changes only what is given. */
  Rpc.make("projects.update", {
    payload: { ...project, name: optional(text(60)), ...guidanceInput, pinned: optional(Boolean), archived: optional(Boolean) },
    error: Refused,
  }),
  /** A separate app with the same files and versions, and nothing else in common. */
  Rpc.make("projects.copy", { payload: project, success: Project, error: Refused }),
  Rpc.make("projects.forget", { payload: project, error: Refused }),
  Rpc.make("projects.reveal", { payload: project, error: Refused }),
  /** Everything the builder shows for one chat, or the latest one: a bounded snapshot, then deltas. Opening it also starts the preview. */
  Rpc.make("projects.events", { payload: { ...project, chat: optional(uuid) }, success: ProjectEvent, error: Refused, stream: true }),

  /** A new chat, or the one that is still empty. Gives back its id. */
  Rpc.make("chat.create", { payload: project, success: String, error: Refused }),
  /** Changes only what is given. */
  Rpc.make("chat.update", {
    payload: { ...chat, title: optional(text(60)), model: optional(NullOr(Model)), pinned: optional(Boolean), archived: optional(Boolean) },
    error: Refused,
  }),
  Rpc.make("chat.send", { payload: { ...chat, text: prompt, about: optional(About) }, error: Refused }),
  Rpc.make("chat.stop", { payload: chat, error: Refused }),
  /** For work that was cut off: make it part of the app as it is, or throw it away. */
  Rpc.make("chat.join", { payload: chat, error: Refused }),
  Rpc.make("chat.discard", { payload: chat, error: Refused }),
  Rpc.make("chat.history", { payload: { ...chat, before: positive }, success: Struct({ items: Array(ChatItem), more: Boolean }), error: Refused }),
  /** Raw output is only sent when someone opens a step. */
  Rpc.make("chat.detail", { payload: { ...chat, itemId: positive }, success: NullOr(String), error: Refused }),

  Rpc.make("versions.list", { payload: project, success: Array(Version), error: Refused }),
  /** Make the whole app what it was then. `chat` is where that gets noted. */
  Rpc.make("versions.restore", { payload: version, error: Refused }),
  /** Take back one change and leave everything after it. Refused when later changes were built on it. */
  Rpc.make("versions.undo", { payload: version, error: Refused }),

  /** What the app uses in the user's own cloud account. Every answer is the whole picture, problems included. */
  Rpc.make("parts.status", { payload: project, success: PartsView, error: Refused }),
  /** Says what deleting these would do. */
  Rpc.make("parts.plan", { payload: { ...project, remove: Array(short(60)).check(isMaxLength(20)) }, success: PartsView, error: Refused }),
  /** Get the app ready to go online, or to be taken offline, and say what that means. Changes nothing yet. */
  Rpc.make("site.plan", { payload: { ...project, offline: Boolean }, success: PartsView, error: Refused }),
  Rpc.make("site.used", { payload: project, success: NullOr(Used), error: Refused }),
  /** Say what it means for the app online to go back to one of its moments. */
  Rpc.make("site.back", { payload: { ...project, at: Finite }, success: PartsView, error: Refused }),
  /** Say what giving the app a domain of the user's own means. `whole`: the domain moves to their Cloudflare account. If not, only a subdomain leads to the app. */
  Rpc.make("address.plan", { payload: { ...project, name: text(300), whole: Boolean }, success: PartsView, error: Refused }),
  /** See whether it has arrived, and finish when it has. */
  Rpc.make("address.check", { payload: project, success: PartsView, error: Refused }),
  Rpc.make("address.leave", { payload: project, success: PartsView, error: Refused }),
  /** Says yes to the plan on screen, whichever kind it is. */
  Rpc.make("parts.approve", { payload: { ...project, planId: uuid }, success: PartsView, error: Refused }),
  Rpc.make("parts.history", { payload: project, success: Array(PartsLogEntry), error: Refused }),
  Rpc.make("parts.connect", { payload: { ...project, token: Trim.check(isMaxLength(500)) }, success: PartsView, error: Refused }),
  /** Connect on Cloudflare's own page, which opens in the browser. Answers when that is done, or was stopped by `parts.disconnect`. */
  Rpc.make("parts.signIn", { payload: { ...project, also: optional(Literals(["domains", "pages"])) }, success: PartsView, error: Refused }),
  Rpc.make("parts.disconnect", { payload: project, success: PartsView, error: Refused }),

  Rpc.make("services.connect", { payload: { ...project, ...service, values: Record(short(60), short(5_000)) }, success: PartsView, error: Refused }),
  Rpc.make("services.disconnect", { payload: { ...project, ...service }, success: PartsView, error: Refused }),

  Rpc.make("services.limit", { payload: { ...project, service: short(40), perDay: Int.check(isBetween({ minimum: 1, maximum: 10_000 })) }, success: PartsView, error: Refused }),

  /** Do something the app does by itself right now, in the preview. */
  Rpc.make("schedules.try", { payload: { ...project, schedule: short(40) }, success: Struct({ worked: Boolean, said: String }), error: Refused }),

  Rpc.make("preview.restart", { payload: project, error: Refused }),
).middleware(Authorized) {}

/** Messages the preview iframe posts to the UI. The iframe runs the user's app, so this is untrusted. */
export const PreviewMessage = Union([
  Struct({ type: Literal("hewr:error"), message: short(4_000) }),
  Struct({ type: Literal("hewr:clear") }),
  Struct({ type: Literal("hewr:picked"), label: short(120), target: short(1_000) }),
  Struct({ type: Literal("hewr:cancel") }),
]);
