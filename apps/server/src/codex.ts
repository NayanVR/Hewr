import { homedir } from "node:os";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { type ProviderStatus, Refused, type StepAction } from "@hewr/contracts";
import { Effect, Queue, Semaphore, Stream } from "effect";
import { childEnv, dataDir, findBin, findCommand, projectsDir, serverRoot } from "./env.ts";
import { exec, kill, start, stopped } from "./proc.ts";
import type { Run } from "./providers.ts";
import { type AgentEvent, describe, friendlyName } from "./translate.ts";
import { VOICE } from "./voice.ts";

/**
 * We only ever run the user's own installed `codex`. It signs itself in and keeps its own credentials. It is spoken to over
 * its app-server protocol, one JSON message per line; `codex app-server generate-ts` prints what the installed one knows.
 */

const win = process.platform === "win32";
// The second is for a Codex that npm installed, on Windows: it runs on our own runtime.
const env = () =>
  childEnv({
    ...(win ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
    // Adding a package happens outside the fence. It may only fetch, not run what the app or the package brings along.
    npm_config_ignore_scripts: "true",
    npm_config_ignore_pnpmfile: "true",
  });
/** Always the same fence on Windows, whatever the user chose for their terminal: the one `closeKeys` knows how to complete. */
const ALWAYS = win ? ["-c", "windows.sandbox=elevated", "-c", "windows.allow_mxc=false"] : [];

type Json = Record<string, any>;
type Listeners = {
  heard?: (method: string, params: Json) => void;
  /** Codex asks before it does anything outside its fence. No answer means no. */
  asked?: (method: string, params: Json) => Json | null;
  ended?: (problem: string) => void;
};

/** A Codex to talk to, for as long as the scope lasts. */
const connect = Effect.fnUntraced(function* ({ heard, asked, ended }: Listeners = {}) {
  const bin = findCommand("codex");
  if (!bin) return yield* Effect.fail("Codex is not installed.");
  const child = yield* Effect.acquireRelease(
    Effect.sync(() => start(bin[0], [...bin.slice(1), "app-server", ...ALWAYS], { env: env(), stdio: ["pipe", "pipe", "pipe"] })),
    (child) => stopped(child),
  );
  const waiting = new Map<number, { resolve: (result: Json) => void; reject: (error: string) => void }>();
  let stderr = "";
  let last = 0;
  const say = (message: Json) => child.stdin?.write(`${JSON.stringify(message)}\n`);
  child.stdin?.on("error", () => {});
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr = (stderr + chunk).slice(-2_000);
  });
  createInterface({ input: child.stdout! }).on("line", (line) => {
    let message: Json;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    const { id, method, params = {} } = message;
    if (method && id !== undefined) {
      const result = asked?.(method, params);
      say({ id, ...(result ? { result } : { error: { code: -32601, message: "Hewr does not allow this." } }) });
    } else if (method) heard?.(method, params);
    else {
      const caller = waiting.get(id);
      waiting.delete(id);
      if (message.error) caller?.reject(String(message.error.message ?? "Codex refused."));
      else caller?.resolve(message.result ?? {});
    }
  });
  const over = (why: string) => {
    for (const { reject } of waiting.values()) reject(why);
    waiting.clear();
    ended?.(why);
  };
  child.once("error", (error) => over(error.message));
  child.once("close", () => over(stderr.trim() || "Codex stopped."));

  const ask = (method: string, params: Json = {}) =>
    Effect.tryPromise({
      try: () =>
        new Promise<Json>((resolve, reject) => {
          if (child.exitCode !== null) return reject("Codex stopped.");
          waiting.set(++last, { resolve, reject });
          say({ id: last, method, params });
        }),
      catch: String,
    });
  yield* ask("initialize", {
    clientInfo: { name: "hewr", title: "Hewr", version: "0.0.1" },
    capabilities: { experimentalApi: true, requestAttestation: false },
  });
  say({ method: "initialized" });
  return ask;
});

/* ---------- getting it ready ---------- */

/** The models of this person's plan, and whether Windows still has to be asked to fence Codex in. Changes rarely. */
let details: { models: ProviderStatus["models"]; guarded: boolean } | null = null;
const readDetails = Effect.scoped(
  Effect.gen(function* () {
    const ask = yield* connect();
    const { data = [] } = yield* ask("model/list");
    const { status: fence } = win ? yield* ask("windowsSandbox/readiness") : { status: "ready" };
    details = {
      models: (data as Json[])
        .filter((model) => !model.hidden && /^[\w.-]{1,80}$/.test(model.id))
        .map((model) => ({ id: `codex:${model.id}`, label: String(model.displayName), about: String(model.description ?? "") })),
      guarded: fence === "ready",
    };
    return details;
  }),
).pipe(
  Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.fail("Codex took too long.") }),
  Effect.orElseSucceed(() => details ?? { models: [], guarded: !win }),
);

export const status = Effect.gen(function* () {
  const answer = (rest: Partial<ProviderStatus>): ProviderStatus => ({ id: "codex", state: "signed-out", via: null, plan: null, models: [], ...rest });
  const bin = findCommand("codex");
  if (!bin) return answer({ state: "missing" });
  const { code, out } = yield* exec(bin[0], [...bin.slice(1), "login", "status"], { env: env() });
  if (code !== 0) {
    details = null; // The next person to sign in may have another plan.
    return answer({});
  }
  const { models, guarded } = details ?? (yield* readDetails);
  return answer({ state: guarded ? "ready" : "unguarded", via: /api key/i.test(out) ? "api-key" : "subscription", models });
});

const oneInstall = Semaphore.makeUnsafe(1);
export const install = Effect.gen(function* () {
  if (findBin("codex")) return; // Someone else's install finished while this one waited.
  const settings = { env: childEnv({ CODEX_NON_INTERACTIVE: "1" }) };
  const { code } = win
    ? yield* exec("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", "irm https://chatgpt.com/codex/install.ps1 | iex"], settings)
    : yield* exec("bash", ["-c", "set -o pipefail; curl -fsSL https://chatgpt.com/codex/install.sh | sh"], settings);
  if (code !== 0 || !findBin("codex")) {
    return yield* new Refused({ message: "Codex couldn’t be installed. Check your internet connection and try again." });
  }
}).pipe(oneInstall.withPermit);

let signIn: ReturnType<typeof start> | null = null;
/** Starts Codex's own sign-in, which opens the browser. Returns its link in case the browser stays shut. */
export const login = Effect.suspend(() => {
  const bin = findCommand("codex");
  if (!bin) return Effect.fail(new Refused({ message: "Codex is not installed yet." }));
  if (signIn) kill(signIn);
  // Not tied to this request: it has to stay up until the user is done in the browser.
  const child = start(bin[0], [...bin.slice(1), "login"], { env: env(), stdio: ["ignore", "pipe", "pipe"] });
  signIn = child;
  child.once("close", () => {
    if (signIn === child) signIn = null;
  });
  return Effect.callback<{ url: string | null }>((resume) => {
    let out = "";
    const read = (chunk: Buffer) => {
      out += chunk;
      const url = /https:\/\/\S+(?=\s)/.exec(out)?.[0];
      if (url) resume(Effect.succeed({ url }));
    };
    child.stdout?.on("data", read);
    child.stderr?.on("data", read);
    child.once("error", () => resume(Effect.succeed({ url: null })));
  }).pipe(Effect.timeoutOrElse({ duration: "8 seconds", orElse: () => Effect.succeed({ url: null }) }));
});

/** Windows only: asks for the administrator's permission once, and then never again. */
export const guard = Effect.scoped(
  Effect.gen(function* () {
    const done = Promise.withResolvers<Json>();
    const ask = yield* connect({ heard: (method, params) => method === "windowsSandbox/setupCompleted" && done.resolve(params), ended: () => done.resolve({}) });
    yield* ask("windowsSandbox/setupStart", { mode: "elevated" });
    const { success } = yield* Effect.promise(() => done.promise);
    details = null;
    if (!success) return yield* Effect.fail("Not allowed");
  }),
).pipe(
  Effect.timeoutOrElse({ duration: "10 minutes", orElse: () => Effect.fail("Codex took too long.") }),
  Effect.mapError(() => new Refused({ message: "Windows wasn’t allowed to set up the safe area. Try again and choose Yes when it asks." })),
);

/* ---------- a message ---------- */

const HANDS = `Change files with the patch tool. The shell cannot reach the internet or anything outside the project.
Adding or removing a package has to leave that fence: run exactly \`pnpm add <names>\` or \`pnpm remove <names>\`, alone, never
chained or piped, and ask for escalated permissions for it. That is always granted. Nothing else is, so do not ask.
\`pnpm run check\` works without. Do not start servers, and do not use git: every message is saved as a version by itself.`;

const rule = (access: "deny" | "read", paths: string[]) => Object.fromEntries(paths.map((path) => [path, access]));
/**
 * On Windows Codex may read the disk, or it refuses to run, and it can't be told to stay out of a folder either: its commands
 * then start in C:\\ instead of the app. So Windows itself is told to keep Codex's accounts out of Hewr's own folder, except for
 * the programs in it. Files that are added later are closed too. The apps are opened here as well: Codex does that by itself, but
 * in the background, and its first commands would not wait for it.
 */
const ACCOUNTS = ["CodexSandboxOffline", "CodexSandboxOnline"];
const closeKeys = Effect.gen(function* () {
  if (!win) return;
  const icacls = (path: string, ...args: string[]) => exec("icacls", [path, ...args]);
  const { out } = yield* icacls(dataDir);
  if (ACCOUNTS.every((name) => new RegExp(`${name}:.*\\(DENY\\)`).test(out))) return;
  const each = (rights: string) => ACCOUNTS.map((name) => `${name}:(OI)(CI)${rights}`);
  for (const [path, ...args] of [
    [projectsDir, "/grant", ...each("(RX)")],
    [join(dataDir, "bin"), "/grant", ...each("(RX)")],
    [join(dataDir, "fallback-bin"), "/grant", ...each("(RX)")],
    [dataDir, "/deny", ...each("(R)")], // Last: when it is there, so are the others.
  ] as [string, ...string[]][]) {
    const { code, out } = yield* icacls(path, ...args);
    if (code !== 0) return yield* Effect.fail(`Hewr couldn’t keep Codex away from its keys, so nothing was started.\n${out.trim()}`);
  }
});
/** The fence. Codex enforces it with the computer's own means, also on whatever its commands start. */
const fence = () => ({
  extends: ":workspace",
  filesystem: win
    ? {} // See `closeKeys`.
    : {
        // Everything personal is closed, Hewr's own folder with the user's keys included. Then what an app needs is opened.
        ...rule("deny", [homedir(), dataDir]),
        ...rule("read", [projectsDir, join(dataDir, "bin"), join(dataDir, "fallback-bin"), serverRoot, process.execPath]),
      },
  network: { enabled: false },
});
/** The user's own hooks, plugins and helpers are for their terminal, not for this. */
const PLAIN = {
  "features.hooks": false,
  "features.plugins": false,
  "features.apps": false,
  "features.multi_agent": false,
  "features.memories": false,
  "features.browser_use": false,
  "features.computer_use": false,
  "features.image_generation": false,
  allow_login_shell: false,
  // Apps made before Codex could work on them only have this one.
  project_doc_fallback_filenames: ["CLAUDE.md"],
};

const NAME = String.raw`(?:-D|--save-dev|(?:@[\w.-]+\/)?[\w.-]+(?:@[\w.^~<>=*-]+)?)`;
const PACKAGES = new RegExp(String.raw`^pnpm (?:install|(?:add|remove)(?: ${NAME})+)$`);
/** Only adding and removing packages may leave the fence: exactly one command, with nothing around it but the shell it runs in. */
export function mayLeave(command: string): boolean {
  const inner = /^(?:"[^"]+"|[^\s"']+)(?: -\w+)+ (["']?)(.*)\1$/s.exec(command)?.[2] ?? command;
  return PACKAGES.test(inner.trim());
}

/** Turns what the app-server says into agent events. Pure, so it can be tested on recordings. */
export function createTranslator(cwd: string) {
  let resetsAt: number | undefined;
  let error: Json | null = null;
  const texts = new Set<string>();

  function stepOf(item: Json): { action: StepAction; label: string; detail: string | null } | null {
    switch (item.type) {
      case "commandExecution": {
        const [action] = item.commandActions?.length === 1 ? item.commandActions : [];
        if (action?.type === "read") return { action: "read", label: `Reading the ${friendlyName(action.path ?? action.name)}`, detail: item.command };
        if (action && action.type !== "unknown") return { action: "search", label: "Looking through your app", detail: item.command };
        return describe("Bash", { command: action?.command ?? item.command }, cwd);
      }
      case "fileChange": {
        const [change] = item.changes ?? [];
        const names = (item.changes as Json[]).map(({ path }) => relative(cwd, path).replaceAll("\\", "/")).join("\n");
        if (!change) return { action: "change", label: "Making a change", detail: null };
        const made = change.kind?.type === "add";
        return { action: made ? "create" : "change", label: `${made ? "Writing" : "Changing"} the ${friendlyName(change.path)}`, detail: names };
      }
      case "webSearch":
        return { action: "web", label: "Looking something up online", detail: item.query ?? null };
      case "mcpToolCall":
      case "dynamicToolCall":
        return { action: "run", label: "Working", detail: item.tool ?? null };
      default:
        return null; // Its own thinking and bookkeeping.
    }
  }

  return (method: string, params: Json): AgentEvent[] => {
    const { item } = params;
    switch (method) {
      case "item/started": {
        if (item.type === "agentMessage") {
          texts.add(item.id);
          return [{ t: "text-start", key: item.id }];
        }
        const step = stepOf(item);
        return step ? [{ t: "step", key: item.id, ...step }] : [];
      }
      case "item/agentMessage/delta":
        return [{ t: "text", key: params.itemId, delta: params.delta }];
      case "item/completed": {
        if (item.type === "agentMessage") return texts.delete(item.id) ? [{ t: "text-end", key: item.id }] : [];
        const step = stepOf(item);
        if (!step) return [];
        return [
          { t: "step", key: item.id, ...step }, // Some only say what they did once it is done.
          { t: "step-end", key: item.id, ok: !["failed", "declined"].includes(item.status) && !item.exitCode, output: String(item.aggregatedOutput ?? item.error?.message ?? "") },
        ];
      }
      case "account/rateLimits/updated": {
        const windows = [params.rateLimits?.primary, params.rateLimits?.secondary].filter((w) => w?.usedPercent >= 100 && w.resetsAt);
        if (windows.length) resetsAt = Math.max(...windows.map((w) => w.resetsAt)) * 1000;
        return [];
      }
      case "error":
        if (!params.willRetry) error = params.error;
        return [];
      case "turn/completed":
        return [{ t: "end", problem: params.turn.status === "completed" ? null : problemOf(params.turn.error ?? error, params.turn.status) }];
      default:
        return [];
    }
  };

  function problemOf(error: Json | null, status: string): Extract<AgentEvent, { t: "end" }>["problem"] {
    const text = [error?.message, error?.additionalDetails].filter(Boolean).join("\n");
    const kind = typeof error?.codexErrorInfo === "string" ? error.codexErrorInfo : "";
    if (kind === "unauthorized") return { code: "signed-out", text };
    if (/LimitExceeded$/.test(kind) && kind !== "rateLimitExceeded") return { code: "limit", text, resetsAt };
    return { code: status === "interrupted" ? "stopped" : "failed", text };
  }
}

// ponytail: one process per message, about half a second of start-up each; keep one open if that turns out to matter.
/** One message to Codex, as events that always finish with an `end`. Interrupting it stops Codex and everything Codex started. */
export const run = (options: Run): Stream.Stream<AgentEvent> =>
  Stream.callback<AgentEvent>(
    Effect.fnUntraced(function* (queue) {
      let over = false;
      const offer = (event: AgentEvent) => {
        if (over) return;
        Queue.offerUnsafe(queue, event);
        if (event.t !== "end") return;
        over = true;
        Queue.endUnsafe(queue);
      };
      const fail = (text: string) => offer({ t: "end", problem: { code: "failed", text } });
      if (!findCommand("codex")) return offer({ t: "end", problem: { code: "signed-out", text: "" } });

      const translate = createTranslator(options.cwd);
      let thread: string | null = null;
      yield* Effect.gen(function* () {
        yield* closeKeys;
        const ask = yield* connect({
          heard: (method, params) => {
            // Helpers Codex starts have conversations of their own; showing them would interleave two.
            if (params.threadId && params.threadId !== thread) return;
            for (const event of translate(method, params)) offer(event);
          },
          asked: (method, params) => {
            if (method === "item/commandExecution/requestApproval") return { decision: params.kind !== "stdin" && mayLeave(params.command ?? "") ? "accept" : "decline" };
            if (method === "item/fileChange/requestApproval") return { decision: "decline" };
            return null;
          },
          ended: fail,
        });
        const { config } = yield* ask("config/read", { cwd: options.cwd });
        const helpers = Object.keys(config?.mcp_servers ?? {}).map((name) => [name, { enabled: false }]);
        const settings = {
          cwd: options.cwd,
          model: options.model,
          approvalPolicy: "on-request",
          approvalsReviewer: "user",
          permissions: "hewr",
          config: { ...PLAIN, "permissions.hewr": fence(), ...(helpers.length ? { mcp_servers: Object.fromEntries(helpers) } : {}) },
        };
        const opened = yield* ask(options.session ? "thread/resume" : "thread/start", {
          ...settings,
          ...(options.session ? { threadId: options.session, excludeTurns: true } : {}),
        }).pipe(
          Effect.catch((error) => {
            if (!options.session || !/no rollout found|not found/i.test(error)) return Effect.fail(error);
            offer({ t: "end", problem: { code: "failed", text: error, lost: true } });
            return Effect.succeed(null);
          }),
        );
        if (!opened) return;
        // Not only asked for: an older Codex could ignore a fence it does not know, and then nothing may run.
        if (opened.activePermissionProfile?.id !== "hewr") return fail("This Codex is too old to be kept inside your app. Update it and try again.");
        thread = opened.thread.id as string;
        offer({ t: "session", id: thread });
        yield* ask("turn/start", {
          threadId: thread,
          input: [{ type: "text", text: options.prompt, text_elements: [] }, ...(options.pictures ?? []).map((file) => ({ type: "localImage", path: join(options.cwd, file) }))],
          // Given here and not when the chat is opened: Codex keeps what a chat began with, and an older one would never hear what
          // changed since. This way it compares, and is told again only when something did.
          additionalContext: { hewr: { kind: "application", value: [VOICE, HANDS, options.wishes].filter(Boolean).join("\n\n") } },
        });
      }).pipe(Effect.catch((error) => Effect.sync(() => fail(error))));
    }),
  );
