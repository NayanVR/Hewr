import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PartKind } from "@hewr/contracts";
import { Effect, Option, Schema } from "effect";
import { dataDir } from "./env.ts";
import { explain, Problem } from "./problem.ts";

/** The user's own Cloudflare account, one request at a time. What may be asked of it, and when, is decided in parts.ts and site.ts. */

const Connection = Schema.Struct({
  token: Schema.String,
  account: Schema.String,
  name: Schema.String,
  /** Only after signing in: what gets the next token, and when this one stops working. A key has neither. */
  refresh: Schema.optionalKey(Schema.String),
  expires: Schema.optionalKey(Schema.Number),
  /** Whether it was also allowed to look after domains. Only asked for when someone brings one. */
  domains: Schema.optionalKey(Schema.Boolean),
  /** The same for Pages, for someone who uses a subdomain. */
  pages: Schema.optionalKey(Schema.Boolean),
});
export type Connection = typeof Connection.Type;
/** Tests point this at a fake. */
export const apiUrl = process.env.HEWR_CLOUDFLARE_URL ?? "https://api.cloudflare.com/client/v4";
export const loginUrl = process.env.HEWR_CLOUDFLARE_URL ? `${process.env.HEWR_CLOUDFLARE_URL}/oauth2` : "https://dash.cloudflare.com/oauth2";
/** Says what the internet knows about a name, unlike a computer's own, which may remember yesterday. */
export const dnsUrl = process.env.HEWR_CLOUDFLARE_URL ? `${process.env.HEWR_CLOUDFLARE_URL}/dns-query` : "https://cloudflare-dns.com/dns-query";
/** The official list of who keeps the public register of each kind of domain. That register says who sold one. */
export const registersUrl = process.env.HEWR_CLOUDFLARE_URL ? `${process.env.HEWR_CLOUDFLARE_URL}/registers` : "https://data.iana.org/rdap/dns.json";
/** Where an app or the Keeper answers. Only tests have it somewhere else than its address says. */
export const reach = (url: string) => (process.env.HEWR_CLOUDFLARE_URL ? url.replace(/^https:\/\/([^/]+)/, (_, host: string) => `${apiUrl}/live/${host.replace(/\.[^.]+\.workers\.dev$/, "")}`) : url);
/** Between two tries at something that takes Cloudflare a moment. */
export const PACE = process.env.HEWR_CLOUDFLARE_URL ? 10 : 1_500;
/** Hewr as Cloudflare knows it. Not a secret: a desktop app can't keep one, so none was made. */
export const CLIENT = "66ef4fa9b6fbf3b467066bdc4e840517";

// ponytail: a file only this user can read, like the Anthropic key; move both to the OS keychain before a release.
const file = join(dataDir, "cloudflare.json");

export function connection(): Connection | null {
  try {
    return Option.getOrNull(Schema.decodeUnknownOption(Schema.fromJsonString(Connection))(readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}
const save = (next: Connection) => writeFileSync(file, JSON.stringify(next), { mode: 0o600 });

const send = (path: string, fields: Record<string, string>) =>
  fetch(loginUrl + path, { method: "POST", body: new URLSearchParams({ client_id: CLIENT, ...fields }), signal: AbortSignal.timeout(20_000) });

/** Also tells Cloudflare to forget a sign-in. Without internet that part is skipped; it can be done on their site too. */
export function disconnect() {
  const refresh = connection()?.refresh;
  rmSync(file, { force: true });
  if (refresh) send("/revoke", { token: refresh, token_type_hint: "refresh_token" }).catch(() => {});
}

type Renewal = { refresh?: string; expires?: number; domains?: boolean; pages?: boolean };
/** Trades a one-time code, or what is left of the last sign-in, for a token. */
export async function tokens(fields: Record<string, string>): Promise<Renewal & { token: string; /** What was allowed, when Cloudflare says so. */ scope?: string }> {
  const failed = "Cloudflare couldn’t connect Hewr.";
  let response: Response;
  let raw: string;
  try {
    response = await send("/token", fields);
    raw = await response.text();
  } catch (error) {
    throw explain(error instanceof Error && error.name === "TimeoutError" ? "Request timed out" : `fetch failed: ${error}`, failed);
  }
  if (!response.ok) throw explain(raw, failed);
  let sent: Record<string, unknown> = {};
  try {
    sent = JSON.parse(raw);
  } catch {
    // Handled below, without the answer itself: it may hold a token.
  }
  if (typeof sent.access_token !== "string") throw new Problem(ODD, "/oauth2/token: no token");
  return {
    token: sent.access_token,
    ...(typeof sent.scope === "string" ? { scope: sent.scope } : {}),
    ...(typeof sent.refresh_token === "string" ? { refresh: sent.refresh_token } : {}),
    expires: Date.now() + (Number(sent.expires_in) || 3600) * 1000,
  };
}

/** Long enough for a change that starts now to finish. */
const MARGIN = 10 * 60_000;
async function renew(old: Connection & { refresh: string }): Promise<Connection | null> {
  const same = () => connection()?.refresh === old.refresh;
  try {
    const { scope: _, ...renewed } = await tokens({ grant_type: "refresh_token", refresh_token: old.refresh });
    const next = { ...old, ...renewed };
    if (same()) save(next); // Not when the user disconnected meanwhile.
  } catch (error) {
    if (!(error instanceof Problem) || !/invalid_grant/.test(error.detail)) throw error;
    if (same()) rmSync(file, { force: true });
    throw new Problem("Cloudflare has ended Hewr’s sign-in. Connect again to carry on. Nothing in your account changed.", error.detail);
  }
  return connection();
}
let renewing: Promise<Connection | null> | null = null;
/** The connection, with a token that works. One renewal at a time, never cut short: each uses up the last one. */
export const current: Effect.Effect<Connection | null, Problem> = Effect.suspend(() => {
  const now = connection();
  if (!now?.refresh || (now.expires ?? 0) > Date.now() + MARGIN) return Effect.succeed(now);
  renewing ??= renew({ ...now, refresh: now.refresh }).finally(() => (renewing = null));
  const wait = renewing;
  return Effect.tryPromise({ try: () => wait, catch: (error) => (error instanceof Problem ? error : explain(String(error), ODD)) });
});

type Answer = { success?: boolean; result?: any; result_info?: { cursor?: string; total_count?: number } };

const ODD = "Cloudflare gave an answer Hewr didn’t understand.";

type Ask = { method?: string; body?: object | FormData; seconds?: number };
/** One request. `path` starts after the API's own address. Anything but a clear yes is a Problem with the raw answer in it. */
const ask = (token: string, path: string, { method = "GET", body, seconds = 15 }: Ask = {}): Effect.Effect<Answer, Problem> =>
  Effect.tryPromise({
    try: async (signal) => {
      const json = body && !(body instanceof FormData);
      const response = await fetch(apiUrl + path, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(json ? { "content-type": "application/json" } : {}) },
        ...(body ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {}),
        signal,
      });
      return { ok: response.ok, raw: await response.text() };
    },
    catch: (error) => explain(error instanceof Error && error.cause ? `${error}: ${error.cause}` : String(error), ODD),
  }).pipe(
    Effect.timeoutOrElse({ duration: `${seconds} seconds`, orElse: () => Effect.fail(explain("Request timed out", ODD)) }),
    Effect.flatMap(({ ok, raw }) => {
      try {
        const answer = JSON.parse(raw) as Answer;
        if (ok && answer.success) return Effect.succeed(answer);
      } catch {
        // Not JSON: explained from the raw text, like any other refusal.
      }
      return Effect.fail(explain(raw, ODD));
    }),
  );
const get = (token: string, path: string) => ask(token, path);

/** With a key, or with the token and renewal that signing in gave. */
export const connect = Effect.fnUntraced(function* (token: string, renewal: Renewal | null = null) {
  if (!renewal && !/^[\w-]{20,200}$/.test(token)) return yield* new Problem("That doesn’t look like a Cloudflare key. Copy the whole key and try again.");
  const accounts = (yield* get(token, "/accounts")).result as { id: string; name: string }[];
  if (accounts.length !== 1) {
    return yield* new Problem(
      accounts.length ? "That opens several Cloudflare accounts. Connect again and choose just one." : "That doesn’t open any Cloudflare account.",
    );
  }
  const [account] = accounts;
  const found: Connection = { token, account: account!.id, name: account!.name, ...renewal };
  yield* Effect.all([list(found, "hewr-"), scripts(found)], { concurrency: "unbounded" }); // Fails now, rather than mid-change, if a permission is missing.
  save(found);
});

const PER_PAGE = 500;
/** Every page. A short list would make existing things look deleted, so anything odd fails instead. */
const paged = Effect.fnUntraced(function* (token: string, path: string) {
  const all: any[] = [];
  for (let page = 1; ; page++) {
    const { result } = yield* get(token, `${path}?per_page=${PER_PAGE}&page=${page}`);
    if (!Array.isArray(result)) return yield* new Problem(ODD, `${path}: no list`);
    all.push(...result);
    if (result.length < PER_PAGE) return all;
  }
});

const buckets = Effect.fnUntraced(
  function* (token: string, path: string, prefix: string) {
    const all: any[] = [];
    let cursor = "";
    do {
      const query = new URLSearchParams({ per_page: "1000", name_contains: prefix, ...(cursor ? { cursor } : {}) });
      const answer: Answer = yield* get(token, `${path}?${query}`);
      if (!Array.isArray(answer.result?.buckets)) return yield* new Problem(ODD, `${path}: no list`);
      all.push(...answer.result.buckets);
      cursor = answer.result_info?.cursor ?? "";
    } while (cursor);
    return all;
  },
  // File storage was never switched on, so there is none.
  Effect.catch((problem) => (/\b10042\b/.test(problem.detail) ? Effect.succeed([]) : Effect.fail(problem))),
);

/** What Cloudflare keeps for an app by itself. Databases are in the Keeper. */
type Kind = Exclude<PartKind, "database">;
export type Found = { kind: Kind; name: string; cloudId: string };

/** What really exists, by name. */
export const list = Effect.fnUntraced(function* ({ token, account }: Connection, prefix: string) {
  const root = `/accounts/${account}`;
  const [queues, files] = yield* Effect.all(
    [paged(token, `${root}/queues`), buckets(token, `${root}/r2/buckets`, prefix)],
    { concurrency: "unbounded" },
  );
  const found: Found[] = [
    ...queues.map((q) => ({ kind: "queue" as const, name: q.queue_name, cloudId: q.queue_id })),
    ...files.map((b) => ({ kind: "files" as const, name: b.name, cloudId: b.name })),
  ];
  return found.filter((f) => typeof f.name === "string" && f.name.startsWith(prefix));
});

const PLACES: Record<Kind, string> = { queue: "/queues", files: "/r2/buckets" };
/** Makes a place for an app and gives back how Cloudflare calls it. */
export const make = Effect.fnUntraced(function* (to: Connection, kind: Kind, name: string) {
  const made = yield* inAccount(to, PLACES[kind], { method: "POST", body: kind === "queue" ? { queue_name: name } : { name }, seconds: 60 });
  return String(kind === "queue" ? made.queue_id : name);
});
/** Deletes it, with everything in it. */
export const unmake = (to: Connection, kind: Kind, id: string) => inAccount(to, `${PLACES[kind]}/${id}`, { method: "DELETE", seconds: 60 });

/* ---------- the app itself: a Worker, which is a website and perhaps a server ---------- */

const inAccount = ({ token, account }: Connection, path: string, how?: Ask) =>
  Effect.map(ask(token, `/accounts/${account}${path}`, how), ({ result }) => result);

export type Script = { id: string; tags: string[]; at: number };
export const scripts = Effect.fnUntraced(function* (to: Connection) {
  const all = yield* inAccount(to, "/workers/scripts");
  if (!Array.isArray(all)) return yield* new Problem(ODD, "/workers/scripts: no list");
  return all.map((s): Script => ({ id: String(s.id), tags: s.tags ?? [], at: Date.parse(s.modified_on) || 0 }));
});

/** Sends the files of a website that Cloudflare does not have yet. Gives back the pass that puts them in a Worker. */
export const sendFiles = Effect.fnUntraced(function* (to: Connection, script: string, files: { path: string; hash: string; size: number; type: string; read: () => Buffer }[]) {
  const manifest = Object.fromEntries(files.map(({ path, hash, size }) => [path, { hash, size }]));
  const session = yield* inAccount(to, `/workers/scripts/${script}/assets-upload-session`, { method: "POST", body: { manifest }, seconds: 60 });
  let pass: string = session.jwt;
  const byHash = new Map(files.map((file) => [file.hash, file]));
  for (const bucket of (session.buckets ?? []) as string[][]) {
    const form = new FormData();
    for (const hash of bucket) {
      const file = byHash.get(hash)!;
      form.append(hash, new File([file.read().toString("base64")], hash, { type: file.type }), hash);
    }
    // Uploading uses the session's own pass, not the key. The last answer has the one for the next step.
    const { result } = yield* ask(session.jwt, `/accounts/${to.account}/workers/assets/upload?base64=true`, { method: "POST", body: form, seconds: 600 });
    pass = result?.jwt ?? pass;
  }
  return pass;
});

/** Puts a new version of the Worker live, all at once. The first piece of code is the one that starts. Gives back what it can be called for: "fetch", "queue". */
export const putScript = Effect.fnUntraced(function* (to: Connection, script: string, metadata: object, code: (readonly [name: string, text: string])[]) {
  const form = new FormData();
  form.append("metadata", new Blob([JSON.stringify({ ...metadata, ...(code[0] ? { main_module: code[0][0] } : {}) })], { type: "application/json" }));
  for (const [name, text] of code) form.append(name, new File([text], name, { type: "application/javascript+module" }));
  const result = yield* inAccount(to, `/workers/scripts/${script}`, { method: "PUT", body: form, seconds: 120 });
  return (result?.handlers ?? []) as string[];
});
/** `force`: also when a subdomain still leads to it. */
export const deleteScript = (to: Connection, script: string) => inAccount(to, `/workers/scripts/${script}?force=true`, { method: "DELETE" });

/** Gives the Worker its public address. An account that never had one gets a name first; an existing name is never changed. */
export const makePublic = Effect.fnUntraced(function* (to: Connection, script: string) {
  const known = yield* inAccount(to, "/workers/subdomain").pipe(
    Effect.catch((problem) => (/\b(10007|10063)\b/.test(problem.detail) ? Effect.succeed(null) : Effect.fail(problem))),
  );
  const { subdomain } = known?.subdomain ? known : yield* inAccount(to, "/workers/subdomain", { method: "PUT", body: { subdomain: `hewr-${crypto.randomUUID().slice(0, 8)}` } });
  yield* inAccount(to, `/workers/scripts/${script}/subdomain`, { method: "POST", body: { enabled: true, previews_enabled: false } });
  return `https://${script}.${subdomain}.workers.dev`;
});

/** The names of the keys kept with an app. Cloudflare never gives back what is in them. */
export const secrets = (to: Connection, script: string) =>
  Effect.flatMap(inAccount(to, `/workers/scripts/${script}/secrets`), (all) =>
    Array.isArray(all) ? Effect.succeed(all.map(({ name }) => String(name))) : Effect.fail(new Problem(ODD, "/secrets: no list")),
  );
export const putSecret = (to: Connection, script: string, name: string, text: string) =>
  inAccount(to, `/workers/scripts/${script}/secrets`, { method: "PUT", body: { name, text, type: "secret_text" }, seconds: 30 });
export const deleteSecret = (to: Connection, script: string, name: string) => inAccount(to, `/workers/scripts/${script}/secrets/${name}`, { method: "DELETE" });

/** The moments at which Cloudflare wakes the app. */
export const setTimers = (to: Connection, script: string, timers: string[]) =>
  inAccount(to, `/workers/scripts/${script}/schedules`, { method: "PUT", body: timers.map((cron) => ({ cron })), seconds: 30 });

/** Makes a queue hand its messages to the Worker, or stop doing so. */
export const deliver = Effect.fnUntraced(function* (to: Connection, queue: string, script: string, wanted: boolean) {
  const path = `/queues/${queue}/consumers`;
  const all: any[] = (yield* inAccount(to, path)) ?? [];
  const ours = all.filter((c) => (c.script_name ?? c.script) === script);
  if (wanted && !ours.length) yield* inAccount(to, path, { method: "POST", body: { type: "worker", script_name: script } });
  if (!wanted) for (const { consumer_id } of ours) yield* inAccount(to, `${path}/${consumer_id}`, { method: "DELETE" });
});

/* ---------- domains of the user's own ---------- */

export type Zone = { id: string; name: string; status: string; servers: string[]; registrar: string | null };
const zoneOf = (z: any): Zone => ({ id: String(z.id), name: String(z.name), status: String(z.status), servers: z.name_servers ?? [], registrar: z.original_registrar ?? null });
const inZone = ({ token }: Connection, zone: string, path: string, how?: Ask) => Effect.map(ask(token, `/zones/${zone}/dns_records${path}`, how), ({ result }) => result);

/** The domains this account looks after. */
export const zones = Effect.fnUntraced(function* ({ token, account }: Connection) {
  const all: Zone[] = [];
  for (let page = 1; ; page++) {
    const { result } = yield* get(token, `/zones?account.id=${account}&per_page=50&page=${page}`);
    if (!Array.isArray(result)) return yield* new Problem(ODD, "/zones: no list");
    all.push(...result.map(zoneOf));
    if (result.length < 50) return all;
  }
});
export const addZone = ({ token, account }: Connection, name: string) =>
  Effect.map(ask(token, "/zones", { method: "POST", body: { name, account: { id: account }, type: "full" }, seconds: 60 }), ({ result }) => zoneOf(result));

/** One line of what a domain says about itself: where its website is, who takes its email. */
export type Setting = { id?: string; type: string; name: string; content: string; priority?: number; proxied?: boolean };
export const settings = Effect.fnUntraced(function* (to: Connection, zone: string) {
  const all: Setting[] = [];
  for (let page = 1; ; page++) {
    const some = yield* inZone(to, zone, `?per_page=100&page=${page}`);
    if (!Array.isArray(some)) return yield* new Problem(ODD, "/dns_records: no list");
    all.push(...some.map(({ id, type, name, content, priority, proxied }): Setting => ({ id, type, name, content, proxied: !!proxied, ...(typeof priority === "number" ? { priority } : {}) })));
    if (some.length < 100) return all;
  }
});
export const addSetting = (to: Connection, zone: string, { type, name, content, priority, proxied = false }: Setting) =>
  inZone(to, zone, "", { method: "POST", body: { type, name, content, ttl: 1, ...(priority === undefined ? {} : { priority }), ...(/^(A|AAAA|CNAME)$/.test(type) ? { proxied } : {}) } });
export const removeSetting = (to: Connection, zone: string, id: string) => inZone(to, zone, `/${id}`, { method: "DELETE" });
/** Straight to where it leads, not through Cloudflare. */
export const direct = (to: Connection, zone: string, id: string) => inZone(to, zone, `/${id}`, { method: "PATCH", body: { proxied: false } });
/** Lets Cloudflare look for what the domain has now, and add it. */
export const searchSettings = (to: Connection, zone: string) => inZone(to, zone, "/scan", { method: "POST", body: {}, seconds: 60 });

export type Attached = { id: string; hostname: string; service: string };
/** Which app answers at which address. */
export const attached = Effect.fnUntraced(function* (to: Connection) {
  const all = yield* inAccount(to, "/workers/domains");
  if (!Array.isArray(all)) return yield* new Problem(ODD, "/workers/domains: no list");
  return all.map((one): Attached => ({ id: String(one.id), hostname: String(one.hostname), service: String(one.service) }));
});
export const attach = (to: Connection, { hostname, service, zone, domain }: { hostname: string; service: string; zone: string; domain: string }) =>
  inAccount(to, "/workers/domains", { method: "PUT", body: { hostname, service, zone_id: zone, zone_name: domain, enabled: true, previews_enabled: false }, seconds: 60 });
export const detach = (to: Connection, id: string) => inAccount(to, `/workers/domains/${id}`, { method: "DELETE" });

/* ---------- a subdomain, while the domain stays where it is ---------- */

/**
 * Workers only answer at domains the account looks after, but Pages answers at a subdomain of any. So this passes every visit on to the
 * app, inside the account. ponytail: Cloudflare steers people from Pages to Workers; once Workers can do this, it can go.
 */
const FORWARD = `export default {
  async fetch(request, env) {
    try {
      return await env.APP.fetch(request);
    } catch {
      return new Response("This app can’t be reached right now. Please try again later.", { status: 503, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    }
  },
};`;
const PAGES = "/pages/projects";
export type Forward = { target: string; hosts: string[]; script: string };
/** Null when there is none. */
export const forward = (to: Connection, name: string) =>
  inAccount(to, `${PAGES}/${name}`).pipe(
    Effect.map((one): Forward | null => ({ target: String(one.subdomain), hosts: one.domains ?? [], script: String(one.deployment_configs?.production?.services?.APP?.service ?? "") })),
    Effect.catch((problem) => (/\b8000007\b|project not found/i.test(problem.detail) ? Effect.succeed(null) : Effect.fail(problem))),
  );
/** Makes it, or leads it to the app again. Gives back where the subdomain has to point. */
export const makeForward = Effect.fnUntraced(function* (to: Connection, name: string, script: string) {
  const date = "2026-12-01";
  const deployment_configs = { production: { compatibility_date: date, services: { APP: { service: script, environment: "production" } } } };
  const there = yield* forward(to, name);
  const made = yield* there
    ? inAccount(to, `${PAGES}/${name}`, { method: "PATCH", body: { deployment_configs }, seconds: 60 })
    : inAccount(to, PAGES, { method: "POST", body: { name, production_branch: "main", deployment_configs }, seconds: 60 });
  const code = new FormData();
  code.append("metadata", JSON.stringify({ main_module: "_worker.js", compatibility_date: date }));
  code.append("_worker.js", new File([FORWARD], "_worker.js", { type: "application/javascript+module" }));
  const bundle = yield* Effect.promise(() => new Response(code).blob()); // A form in a form: how Cloudflare's own tool sends it.
  const form = new FormData();
  form.append("manifest", "{}");
  form.append("branch", "main");
  form.append("_worker.bundle", new File([bundle], "_worker.bundle"));
  yield* inAccount(to, `${PAGES}/${name}/deployments`, { method: "POST", body: form, seconds: 120 });
  return String(made.subdomain);
});
export const addHost = (to: Connection, name: string, host: string) => inAccount(to, `${PAGES}/${name}/domains`, { method: "POST", body: { name: host }, seconds: 60 });
/** How far Cloudflare is with it: "active" when it works. Null when it isn't there any more. */
export const hostState = Effect.fnUntraced(function* (to: Connection, name: string, host: string) {
  if (!(yield* forward(to, name))?.hosts.includes(host)) return null;
  const one = yield* inAccount(to, `${PAGES}/${name}/domains/${host}`);
  return { status: String(one.status), said: [one.verification_data?.error_message, one.validation_data?.error_message].filter(Boolean).join(" ") };
});
/** Look again now, rather than when Cloudflare gets to it. */
export const hurryHost = (to: Connection, name: string, host: string) => inAccount(to, `${PAGES}/${name}/domains/${host}`, { method: "PATCH", body: {} });
/** Its addresses have to go first. */
export const removeForward = Effect.fnUntraced(function* (to: Connection, name: string) {
  const there = yield* forward(to, name);
  if (!there) return;
  for (const host of there.hosts) if (!host.endsWith(".pages.dev")) yield* inAccount(to, `${PAGES}/${name}/domains/${host}`, { method: "DELETE" });
  yield* inAccount(to, `${PAGES}/${name}`, { method: "DELETE", seconds: 60 });
});
