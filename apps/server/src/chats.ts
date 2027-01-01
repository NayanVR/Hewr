import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import { type About, type Ask, type Chat, type ChatItem, type Project, type Provider } from "@hewr/contracts";
import { Cause, Deferred, Effect, Semaphore, Stream } from "effect";
import { adviceOn, strangersIn } from "./advice.ts";
import { takeAsk } from "./asks.ts";
import { changesBetween, wantsOf } from "./cards.ts";
import * as copies from "./copies.ts";
import { chats, type ChatRow, items, type ProjectRow, projects, sessions, settings } from "./db.ts";
import * as git from "./git.ts";
import { emit, post, update } from "./hub.ts";
import { canLook, type Look, lookAt, NOTHING } from "./look.ts";
import { nameFrom } from "./name.ts";
import { connectionsSince } from "./parts.ts";
import { closePreview, openPreview, previewFailed, previewGone, previewInstalling, restartPreview, watched } from "./preview.ts";
import * as providers from "./providers.ts";
import { takeTour, type Tour, toTour } from "./tour.ts";
import type { AgentEvent } from "./translate.ts";

/** `stop`: the user asked to stop. `ended`: the chat is free again. `atWork`: its copy is the AI's now. `ask`: what the AI wants to know. `tour`: what it wants to see. */
type Work = { stop: Deferred.Deferred<void>; ended: Deferred.Deferred<void>; atWork: boolean; ask: Ask | null; tour: Tour | null };
/** Chats with work in progress. One message at a time in each; any number of chats at once. */
const busy = new Map<string, Work>();
export const isRunning = (chat: string) => busy.has(chat);
export const anyRunning = () => busy.size > 0;

export const toPublic = ({ port: _port, ...project }: ProjectRow): Project => project;
const toPublicChat = ({ project: _project, base: _base, ...chat }: ChatRow): Chat => ({ ...chat, running: isRunning(chat.id) });
export const chatsOf = (project: string) => chats.of(project).map(toPublicChat);

/** Every window that shows the app hears about it and its chats. */
export const announce = (id: string) => {
  const project = projects.get(id);
  if (!project) return;
  emit(id, { t: "project", project: toPublic(project) });
  emit(id, { t: "chats", chats: chatsOf(id) });
};

/** Hold a chat while `work` runs. Freed again however it ends. */
const holding = <A, E>(project: ProjectRow, chat: string, work: (held: Work) => Effect.Effect<A, E>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const held: Work = { stop: Deferred.makeUnsafe(), ended: Deferred.makeUnsafe(), atWork: false, ask: null, tour: null };
      busy.set(chat, held);
      announce(project.id);
      return held;
    }),
    work,
    ({ ended }) =>
      Effect.suspend(() => {
        busy.delete(chat);
        if (!isSeen(project.id, chat)) chats.update(chat, { unread: true });
        announce(project.id);
        return Deferred.succeed(ended, undefined);
      }),
  );

/* ---------- what is on screen ---------- */

/** The chat whose copy an app's preview shows. All chats share the app's one address, and with it what was typed into the app. */
// ponytail: so two windows on two chats of one app take the preview from each other. Fine while there is one window.
const showing = new Map<string, string>();
const isSeen = (project: string, chat: string) => showing.get(project) === chat && watched(project);
export const showingRuns = (project: string) => isRunning(showing.get(project) ?? "");

const copyFor = (project: ProjectRow, chat: string) =>
  copies.ready(project, chat, () => busy.get(chat)?.atWork ?? false, () => {
    if (showing.get(project.id) === chat) previewInstalling(project.id);
  });

/** Show a chat's copy in the preview, brought up to date first. Safe to call any time. */
export const show = (project: ProjectRow, chat: string, start = openPreview) =>
  Effect.gen(function* () {
    if (showing.get(project.id) !== chat) {
      showing.set(project.id, chat);
      closePreview(project.id);
    }
    const path = yield* copyFor(project, chat);
    // Someone may have moved on to another chat in the meantime.
    if (showing.get(project.id) === chat) yield* start({ id: project.id, port: project.port, path });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.sync(() => {
        if (showing.get(project.id) === chat) previewFailed(project.id, Cause.squash(cause));
      }),
    ),
  );
/** Nothing of this app is shown any more, not even what was still getting ready. Waits until its preview is gone. */
export const hide = (project: string) =>
  Effect.suspend(() => {
    showing.delete(project);
    closePreview(project);
    return previewGone(project);
  });
export const reshow = (project: ProjectRow) => {
  const chat = showing.get(project.id);
  return chat ? show(project, chat, restartPreview) : Effect.void;
};

/** The app changed: the chat on screen shows it at once, the others when they are next used. */
export const refresh = (project: ProjectRow) =>
  Effect.gen(function* () {
    const chat = showing.get(project.id);
    if (chat && watched(project.id) && !isRunning(chat)) yield* show(project, chat);
    yield* copies.prune(project, ({ id }) => isRunning(id) || showing.get(project.id) === id);
  }).pipe(Effect.ignoreCause, Effect.forkDetach);

/* ---------- a message ---------- */

/** What the person always wants the AI to know: for every app first, then for this one. */
const wishesFor = (project: ProjectRow) =>
  [
    ["What this person wants you to know in every app they make:", settings.get().instructions],
    ["What they want you to know about this app. Where the two disagree, this wins:", project.instructions],
  ]
    .flatMap(([intro, wish]) => (wish ? [`${intro}\n${wish}`] : []))
    .join("\n\n");

type AgentProblem = NonNullable<Extract<AgentEvent, { t: "end" }>["problem"]> & { provider?: Provider };
const STOPPED: AgentProblem = { code: "stopped", text: "" };

/** A new chat. One that nobody has written in yet is as good as new. */
export function create(project: ProjectRow): string {
  const empty = chats.of(project.id).find((chat) => !chat.title && !isRunning(chat.id));
  if (empty) return empty.id;
  const id = randomUUID();
  chats.add(id, project.id, "");
  announce(project.id);
  return id;
}

/** One message from the user, through to a change in the app. Never fails: problems are reported in the chat. */
export const send = (project: ProjectRow, chat: ChatRow, text: string, about?: About) =>
  working(project, chat, (held) =>
    Effect.gen(function* () {
      const { id } = chat;
      const { id: asked } = post(id, { kind: "user", text, ...(about ? { about: about.label } : {}) });
      // Working in a chat that was put away brings it back.
      chats.update(id, { title: chat.title || nameFrom(text), archived: false, updatedAt: Date.now() });
      projects.touch(project.id, text);
      announce(project.id);
      if (isSeen(project.id, id)) yield* Effect.forkDetach(show(project, id), { startImmediately: true });

      const cwd = yield* copyFor(project, id);
      held.atWork = true;
      if (Deferred.isDoneUnsafe(held.stop)) return STOPPED;
      const base = yield* git.head(project.path);
      const news = chat.unjoined ? null : yield* newsFor(chat, project.path, base);
      chats.update(id, { unjoined: true, ...(chat.unjoined ? {} : { base }) });
      const prompt = [news, connectionNews(project, chat), about?.context, text].filter(Boolean).join("\n\n");
      const problem = (yield* converse(project, chat, cwd, held, prompt, asked)) ?? (yield* improve(project, chat, cwd, held, base));
      if (!problem) return yield* join(project, chat, cwd, held, text);
      if (!(yield* git.hasWork(cwd, base))) chats.update(id, { unjoined: false });
      return problem;
    }),
  );

/** Make work that was cut off part of the app after all. */
export const joinAnyway = (project: ProjectRow, chat: ChatRow) =>
  working(project, chat, (held) =>
    Effect.gen(function* () {
      const cwd = yield* copyFor(project, chat.id);
      held.atWork = true;
      return yield* join(project, chat, cwd, held, chats.lastAsked(chat.id));
    }),
  );

const working = <E>(project: ProjectRow, chat: ChatRow, work: (held: Work) => Effect.Effect<AgentProblem | null, E>) =>
  holding(project, chat.id, (held) =>
    work(held).pipe(
      Effect.catchCause((cause) => {
        const error = Cause.squash(cause);
        return Effect.succeed<AgentProblem>({ code: "failed", text: error instanceof Error ? error.message : String(error) });
      }),
      Effect.map((problem) => {
        if (!problem) return;
        const { lost: _, ...shown } = problem;
        post(chat.id, { kind: "problem", ...shown });
      }),
    ),
  ).pipe(Effect.andThen(refresh(project)));

/** Throw away what a chat did that is not in the app. */
export const discard = (project: ProjectRow, chat: ChatRow) =>
  Effect.gen(function* () {
    yield* copyFor(project, chat.id); // First, or what was kept aside would come back later.
    chats.update(chat.id, { unjoined: false });
    yield* copyFor(project, chat.id); // Now it matches the app.
    announce(project.id);
    yield* refresh(project);
  });

/** What happened to the app since the AI last worked in this chat: other chats, going back, or the user's own edits. */
const newsFor = Effect.fnUntraced(function* (chat: ChatRow, path: string, now: string) {
  if (!sessions.of(chat.id).length || chat.base === now) return null;
  const changes = chat.base ? yield* git.labelsSince(path, chat.base).pipe(Effect.orElseSucceed(() => "")) : "";
  return `(The app has changed since your last message in this chat, outside of it. Files may differ from what you remember; read them again before editing.${changes && ` Newest first:\n${changes}`})`;
});

/** The person did this on a card or the Online page, so the AI would not know. Read from the last message on, so also what was done while it worked. */
function connectionNews(project: ProjectRow, chat: ChatRow) {
  const done = sessions.of(chat.id).length ? connectionsSince(project, chat.updatedAt) : [];
  return done.length ? `(From Hewr: since the last message here, the person did this. ${done.join(". ")}.)` : null;
}

/* ---------- joining: a chat's finished work becomes part of the app ---------- */

/** Work joins an app in turn, so each only has to fit with what is really there. */
const queues = new Map<string, Semaphore.Semaphore>();
const queueOf = (project: string) => {
  let queue = queues.get(project);
  if (!queue) queues.set(project, (queue = Semaphore.makeUnsafe(1)));
  return queue;
};

const MARKER = /^(<{7}|>{7}) /m;
const isMarked = (file: string) => existsSync(file) && MARKER.test(readFileSync(file, "utf8"));
const clash = (files: string[]) => `(This is from Hewr, not from the person.) Your work here is done, but meanwhile another chat changed the same parts of the app.
Both versions are now in these files, between git's conflict markers. First what is already in the app, then yours:
${files.map((file) => `- ${file}`).join("\n")}
First say in one short sentence that something else changed the same part and you are fitting the two together. Then combine
them so that both changes work, and leave no markers behind. If a file was deleted on one side, decide whether it is still needed.
Only if the two truly contradict each other and nothing said here settles it: keep what is already in the app, and end by asking
the person, in one plain question, which of the two they want.`;
const broken = (output: string) => `(This is from Hewr, not from the person.) Your work here is done, but the app has also changed meanwhile, and the two do not work together yet.
Fix it so that both do. This is what \`pnpm run check\` reports:\n${output}`;

const unready = (output: string | null, strangers: string[], advice: string[], look: Look) =>
  [
    "(This is from Hewr, not from the person.) Your work here is nearly done. Hewr looked at it before it becomes part of the app.",
    output !== null && `It does not pass its check. Mend that first. This is what \`pnpm run check\` reports:\n${output}`,
    strangers.length && `Hewr called the app's server as a stranger. Mend this before anything else:\n${strangers.map((one) => `- ${one}`).join("\n")}`,
    advice.length &&
      `This would not work, or get slow:\n${advice.map((one) => `- ${one}`).join("\n")}
Mend what can't work. For a question to the database that is slow, add an index in a new step in \`server/migrations\`; a step you made for this same message may be
changed instead. Leave it as it is when that table will always stay small.`,
    look.screens.length &&
      `With this come pictures of how it looks now, each screen on a phone and on a computer, in this order:
${look.screens.map(({ name, files }) => `- ${name}: ${files.join(", ")}`).join("\n")}
They are of a copy with nothing saved in it but your own examples, where Hewr signed in as the owner if that was asked for. A long screen is cut off at the bottom: that is no mistake.
Look as a strict designer who has to sign this off, with "How it looks" beside you. Mend what you see: things cut off, overlapping, out of line or hard to read, a screen that is
bare or crowded, a phone screen that is only a squeezed computer screen, and what makes it look like any other app. Look as the person who uses it too: does each screen open
on what they came for, or on an empty part while something waits for them in another? Keep to what this message was about. If it is good, leave it.`,
    look.problems.length &&
      `This went wrong while the pictures were taken. Mend it if it is the app's mistake; if only your example or your directions were wrong, leave it:\n${look.problems.map((one) => `- ${one}`).join("\n")}`,
    !output && !strangers.length && !advice.length && "If there is nothing to mend, change nothing, and only say so in one short sentence.",
    look.screens.length && "These pictures are all you have seen. So say only of these screens that you looked at them, by what the person would call them, and never that you looked at the whole app.",
    "Change nothing else, run `pnpm run check` again if you changed something, and say in at most one short sentence, without technical words, what you made better for them.",
  ]
    .filter(Boolean)
    .join("\n\n");

/** Something Hewr does itself, shown in the chat while it does. */
const asStep = <A, E>(chat: string, action: "run" | "read", label: string, work: Effect.Effect<A, E>, isGood: (result: A) => boolean) => {
  const step = { kind: "step", action, label } as const;
  return Effect.acquireUseRelease(
    Effect.sync(() => ({ item: post(chat, { ...step, state: "running" }), state: "stopped" as "stopped" | "done" | "failed" })),
    (shown) => work.pipe(Effect.tap((result) => Effect.sync(() => (shown.state = isGood(result) ? "done" : "failed")))),
    ({ item, state }) => Effect.sync(() => update(chat, { ...step, id: item.id, state })),
  );
};
/** Runs the app's own check. */
const checked = (chat: string, cwd: string) =>
  copies.hasCheck(cwd) ? asStep(chat, "run", "Checking that everything works", copies.check(cwd), (output) => output === null) : Effect.succeed(null);

/** Another look takes the AI half a minute or so and some of the person's plan, so a small change, like another word or colour, goes without. */
// ponytail: counts lines, which says little about how much is different on screen. Compare pictures from before and after if it looks too often or too rarely.
const WORTH_A_LOOK = 25;
const pictured = Effect.fnUntraced(function* (chat: string, cwd: string, base: string, tour: Tour | null) {
  if (!canLook() || (yield* git.newOnScreen(cwd, base)) < WORTH_A_LOOK) return NOTHING;
  return yield* asStep(chat, "read", "Looking at how it turned out", lookAt(cwd, tour ?? toTour(null)), () => true);
});

/**
 * Hewr looks at the work itself before it joins, whichever AI did it. An app that doesn't pass its check, or lets strangers in, goes back twice at most, and then stays out of
 * the app until the person decides. Advice and pictures are given once, and never keep anything out.
 */
const improve = (project: ProjectRow, chat: ChatRow, cwd: string, held: Work, base: string) =>
  Effect.gen(function* () {
    if (!(yield* git.hasWork(cwd, base))) return null; // Only a question was answered.
    let looked = false;
    /** The work as it was when nothing was wrong with it. Making it nicer may fail, but never costs the person what they had. */
    let good: string | null = null;
    for (let tries = 0; ; tries++) {
      yield* copies.install(cwd);
      const output = yield* checked(chat.id, cwd);
      const works = output === null;
      const nothing = Effect.succeed<string[]>([]);
      const [strangers, advice, look] = yield* Effect.all(
        [works ? strangersIn(cwd) : nothing, tries ? nothing : adviceOn(project, cwd), works && !looked ? pictured(chat.id, cwd, base, held.tour) : Effect.succeed(NOTHING)],
        { concurrency: 3 },
      );
      looked ||= works;
      const fine = works && !strangers.length && !advice.length;
      if (fine && !look.screens.length) return null;
      if (fine) good = yield* git.stateOf(cwd);
      const problem =
        !fine && tries === 2
          ? ({ code: "failed", text: "Hewr checked this, and something in it doesn’t work yet." } satisfies AgentProblem)
          : yield* converse(project, chats.get(chat.id) ?? chat, cwd, held, unready(output, strangers, advice, look), undefined, look.screens.flatMap(({ files }) => files));
      if (problem && good) yield* git.putBack(cwd, good);
      else if (problem) return problem;
      if (good && (yield* git.stateOf(cwd)) === good) return null;
    }
  }).pipe(Effect.raceFirst(Deferred.await(held.stop).pipe(Effect.as(STOPPED))));

/** Put a chat's work on top of the app as it is now, see that the result holds up, and only then change the app. */
const join = (project: ProjectRow, chat: ChatRow, cwd: string, held: Work, label: string) =>
  Effect.gen(function* () {
    const { id } = chat;
    held.ask ??= takeAsk(cwd); // Left behind when Hewr was closed halfway.
    takeTour(cwd);
    const app = copies.appLock(project.id);
    while (true) {
      if (Deferred.isDoneUnsafe(held.stop)) return STOPPED;
      const now = yield* app.withPermit(Effect.andThen(git.save(project.path, git.OUTSIDE), git.head(project.path)));
      const work = yield* git.onto(cwd, now, id, label);
      if (work?.moved) {
        const problem = yield* combine(project, chat, cwd, held, work.conflicts);
        if (problem) return problem;
      }
      const version = work?.moved ? yield* git.save(cwd, label) : work;
      const changes = yield* app.withPermit(
        Effect.gen(function* () {
          yield* git.save(project.path, git.OUTSIDE);
          if ((yield* git.head(project.path)) !== now) return null; // The app changed under us. Again, on top of that.
          const before = yield* wantsOf(project.path);
          if (version) yield* git.advance(project.path, version.sha);
          return changesBetween(project, before, yield* wantsOf(project.path));
        }),
      );
      if (!changes) continue;
      yield* git.letGo(cwd, id);
      chats.update(id, { unjoined: false, base: version?.sha ?? now });
      if (version) post(id, { kind: "version", sha: version.sha, files: version.files });
      if (changes.length) post(id, { kind: "needs", changes });
      if (held.ask) post(id, { kind: "ask", ...held.ask });
      return null;
    }
  }).pipe(
    // However it went wrong, the chat gets its own work back as it was. After a success there is nothing kept to get back.
    Effect.ensuring(Effect.ignoreCause(git.recover(cwd, chat.id))),
    queueOf(project.id).withPermit,
  );

/** Both the app and this chat changed. The AI settles what git could not, and what only shows up when they are together. */
const combine = Effect.fnUntraced(function* (project: ProjectRow, chat: ChatRow, cwd: string, held: Work, conflicts: string[]) {
  // Nobody can combine a lockfile by hand. The package manager writes a new one from package.json.
  if (conflicts.includes(git.LOCKFILE)) yield* git.takeApps(cwd, git.LOCKFILE);
  const files = conflicts.filter((file) => file !== git.LOCKFILE);
  let ask = files.length ? clash(files) : null;
  for (let tries = 0; ; tries++) {
    if (ask) {
      const problem = yield* converse(project, chats.get(chat.id) ?? chat, cwd, held, ask);
      if (problem) return problem;
    }
    const marked = files.filter((file) => isMarked(joinPath(cwd, file)));
    if (marked.length === 0) {
      yield* copies.install(cwd);
      const output = yield* copies.check(cwd);
      if (output === null) return null;
      ask = broken(output);
    } else ask = clash(marked);
    if (tries === 2) return { code: "failed", text: "This didn't fit with what another chat changed." } satisfies AgentProblem;
  }
});

/* ---------- the AI ---------- */

/** Talks to the AI until it is done or the user stops it. Gives back what went wrong, or null. `asked`: the message this answers. */
const converse = (project: ProjectRow, chat: ChatRow, cwd: string, held: Work, prompt: string, asked = Number.MAX_SAFE_INTEGER, pictures: string[] = []) =>
  Effect.gen(function* () {
    takeAsk(cwd); // An old question, from work that was cut off.
    takeTour(cwd);
    const known = sessions.of(chat.id);
    const choice = yield* providers.choose(chat.model ?? project.model ?? settings.get().model, known[0]?.provider);
    const speakWith = (session: string | null, seen: number) =>
      speak(project, chat, cwd, choice, session, [recap(chat.id, session, seen, asked), prompt].filter(Boolean).join("\n\n"), pictures);
    const mine = known.find(({ provider }) => provider === choice.provider);
    const problem = yield* speakWith(mine?.session ?? null, mine?.seen ?? 0);
    // They clear out old conversations. Then it starts again, from what was said.
    return problem?.lost ? yield* speakWith(null, 0) : problem;
  }).pipe(
    // Whichever is first ends the other, and only then does this go on: files are not saved while the AI still writes.
    Effect.raceFirst(Deferred.await(held.stop).pipe(Effect.as(STOPPED))),
    // Always taken away, so that it never becomes part of the app.
    Effect.ensuring(
      Effect.sync(() => {
        held.ask = takeAsk(cwd) ?? held.ask;
        held.tour = takeTour(cwd) ?? held.tour;
      }),
    ),
  );

/** About 6,000 tokens. The AI can read the app itself, so this only has to say what people wanted and what they were told. */
const RECAP = 24_000;
/** What an AI tool missed of a chat: all of it when it is new here, or what was said with another one since. */
function recap(chat: string, session: string | null, seen: number, asked: number) {
  const [first = "", ...rest] = items.said(chat, seen, asked).map(({ kind, text }) => `${kind === "user" ? "Them" : "You"}: ${text}`);
  if (!first) return null;
  const all = [first, ...rest].join("\n");
  // How it began says what the app is for; the end is what they are talking about now.
  const text = all.length <= RECAP ? all : `${first.slice(0, 4_000)}\n[…]\n${all.slice(4_000 - RECAP)}`;
  return session
    ? `(This chat went on without you. Files may differ from what you remember; read them again before editing. This is what was said meanwhile:\n${text})`
    : `(You have no memory of this chat. The app is as it was left. This is what was said, as if by you:\n${text})`;
}

/** Runs the agent and keeps the chat up to date. Gives back what went wrong, or null. */
const speak = Effect.fnUntraced(function* (project: ProjectRow, { id }: ChatRow, cwd: string, { provider, model }: providers.Choice, session: string | null, prompt: string, pictures: string[]) {
  type TextItem = Extract<ChatItem, { kind: "text" }>;
  type StepItem = Extract<ChatItem, { kind: "step" }>;
  const texts = new Map<string, TextItem>();
  const steps = new Map<string, { item: StepItem; detail: string }>();
  let problem = null as AgentProblem | null; // Set in a callback, which the types cannot see.
  let remembered = session;

  const handle = (event: AgentEvent, deltas: Map<number, string>) => {
    switch (event.t) {
      case "session":
        remembered = event.id;
        sessions.set(id, provider, event.id);
        break;
      case "text-start":
        texts.set(event.key, post(id, { kind: "text", text: "" }) as TextItem);
        break;
      case "text": {
        const item = texts.get(event.key);
        if (!item) break;
        texts.set(event.key, { ...item, text: item.text + event.delta });
        deltas.set(item.id, (deltas.get(item.id) ?? "") + event.delta);
        break;
      }
      case "text-end": {
        const item = texts.get(event.key);
        if (!item) break;
        texts.delete(event.key);
        deltas.delete(item.id); // The whole text goes out instead.
        update(id, item);
        break;
      }
      case "step": {
        const { key, action, label, detail } = event;
        const known = steps.get(key);
        const item = known
          ? { ...known.item, action, label }
          : (post(id, { kind: "step", action, label, state: "running" }, detail) as StepItem);
        steps.set(key, { item, detail: detail ?? "" });
        if (known) update(id, item, detail);
        break;
      }
      case "step-end": {
        const step = steps.get(event.key);
        if (!step) break;
        steps.delete(event.key);
        update(id, { ...step.item, state: event.ok ? "done" : "failed" }, `${step.detail}\n\n${event.output.slice(0, 20_000)}`.trim());
        break;
      }
      case "end":
        problem = event.problem;
    }
  };

  yield* providers.run(provider, { cwd, session, prompt, model, wishes: wishesFor(project), pictures }).pipe(
    // Tokens arrive far faster than anyone can see. One batch per tick keeps the socket and the UI quiet.
    Stream.groupedWithin(1_000, "40 millis"),
    Stream.runForEach((events) =>
      Effect.sync(() => {
        const deltas = new Map<number, string>();
        for (const event of events) handle(event, deltas);
        // Stored as it grows, so a window opened halfway through a sentence starts with all of it.
        for (const item of texts.values()) if (deltas.has(item.id)) items.set(item);
        for (const [item, delta] of deltas) emit(id, { t: "text", id: item, delta });
      }),
    ),
    Effect.ensuring(
      // Whatever was still open when the run ended is saved as it stands.
      Effect.sync(() => {
        const lost = problem?.lost;
        for (const item of texts.values()) update(id, item);
        for (const { item } of steps.values()) update(id, { ...item, state: "stopped" });
        if (remembered && !lost) sessions.set(id, provider, remembered);
      }),
    ),
  );
  return problem && { ...(problem as AgentProblem), provider };
});

export const stop = (chat: string) =>
  Effect.suspend(() => {
    const work = busy.get(chat);
    return work ? Effect.asVoid(Deferred.succeed(work.stop, undefined)) : Effect.void;
  });

/** Stop everything in an app, and wait until it has stopped. */
export const stopAll = (project: string) =>
  Effect.forEach(
    chats.of(project),
    ({ id }) => {
      const work = busy.get(id);
      return work ? Effect.andThen(stop(id), Deferred.await(work.ended)) : Effect.void;
    },
    { concurrency: "unbounded", discard: true },
  );
