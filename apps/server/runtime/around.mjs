// Goes around the server of every app: gives it the `env` it was written for, with the Keeper behind it. Must be loaded before the
// app's own code, so that nothing in there gets hold of the plain `fetch`.
import { env as raw } from "cloudflare:workers";
import { isText, namesIn, unwrap } from "./standin.mjs";

const { KEEPER, HEWR = {} } = raw;
const holds = (text) => namesIn(text).length > 0;
const hasKeys = Object.values(raw).some((value) => typeof value === "string" && holds(value));
const direct = globalThis.fetch;
if (KEEPER && hasKeys) {
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const found =
      holds(request.url) ||
      [...request.headers.values()].some((value) => holds(unwrap(value) ?? value)) ||
      (request.body && isText(request.headers) && holds(await request.clone().text()));
    return found ? KEEPER.fetch(request) : direct(request);
  };
}

/* ---------- a database, with the same calls as Cloudflare's D1 ---------- */

const store = (value) => {
  if (value === null || typeof value === "string" || typeof value === "number") return value;
  if (typeof value === "boolean") return Number(value);
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
  if (Array.isArray(value)) return new Uint8Array(value).buffer;
  throw new Error(`D1_TYPE_ERROR: Type '${typeof value}' not supported for value '${value}'`);
};
const looks = ({ sql }) => /^\s*select\b/i.test(sql);

function database(key) {
  let session = null;
  const batch = async (list) => {
    const sent = list.map(({ sql, params }) => ({ sql, params: params.map(store) }));
    for (let again = false; ; again = true) {
      session ??= KEEPER.open(key);
      try {
        return await session.batch(sent);
      } catch (error) {
        session = null;
        // The Keeper was just replaced by a newer one. Looking twice does no harm; saving twice would.
        if (!again && error.retryable && sent.every(looks)) continue;
        throw new Error(`D1_ERROR: ${error.message}`);
      }
    }
  };
  const statement = (sql, params = []) => {
    const run = async () => (await batch([{ sql, params }]))[0];
    return {
      sql,
      params,
      bind: (...values) => statement(sql, values),
      run,
      all: run,
      async first(column) {
        const [row] = (await run()).results;
        if (!row) return null;
        if (column === undefined) return row;
        if (!(column in row)) throw new Error(`D1_COLUMN_NOTFOUND: ${column}`);
        return row[column];
      },
      async raw({ columnNames = false } = {}) {
        const { results } = await run();
        return [...(columnNames && results[0] ? [Object.keys(results[0])] : []), ...results.map((row) => Object.values(row))];
      },
    };
  };
  return { prepare: (sql) => statement(sql), batch, exec: async (sql) => ({ count: (await batch([{ sql, params: [] }])).length, duration: 0 }) };
}

/** One for each visit, because a session ends with it. */
function envFor(env) {
  const { KEEPER: _, HEWR: __, ...own } = env;
  for (const [name, key] of Object.entries(HEWR.databases ?? {})) own[name] = database(key);
  if (HEWR.owner !== undefined) own.HEWR_OWNER = HEWR.owner; // What it takes to become the owner; `sign-in.ts` asks for it.
  return own;
}

/* ---------- how it is used ---------- */

/** What people do in it, as the app's own list calls it: only what is named there is ever counted, so no address with someone's details is. */
const ACTIONS = Object.entries(HEWR.actions ?? {}).map(([asked, label]) => {
  const [method, path] = asked.split(" ");
  return { method, label, path: new RegExp(`^${path.replace(/[^\w/*-]/g, "").replaceAll("*", "[^/]+")}/?$`) };
});
const PAUSE = 2_000;
let batch = null;
/** Told to the Keeper together, a moment later, so that a busy app doesn't use up what an account may do in a day. Only online: the preview has no time zone. */
function note(ctx, { counts = [], person, wrong }) {
  if (!HEWR.zone || !counts.length) return;
  if (!batch) {
    const mine = (batch = { day: new Intl.DateTimeFormat("en-CA", { timeZone: HEWR.zone }).format(), counts: {}, people: [], wrong: [] });
    ctx.waitUntil(
      new Promise((resolve) => setTimeout(resolve, PAUSE))
        .then(() => ((batch = null), KEEPER.note(mine)))
        .catch(() => {}), // Counting never gets in the way of the app.
    );
  }
  for (const what of counts) batch.counts[what] = (batch.counts[what] ?? 0) + 1;
  if (person && batch.people.length < 500) batch.people.push(person);
  if (wrong && batch.wrong.length < 20) batch.wrong.push(wrong);
}
const failed = (what, error, env) => {
  let said = String(error?.message ?? error);
  for (const value of Object.values(env)) if (typeof value === "string" && value) said = said.replaceAll(value, "•••");
  return { what, said: said.slice(0, 300) };
};
/** The page was opened. It says so itself, once each time. */
async function opened(request, ctx) {
  const url = new URL(request.url);
  if (request.headers.get("origin") !== url.origin) return;
  const { from } = await request.json();
  const { host } = from ? new URL(from) : url;
  const agent = request.headers.get("user-agent") ?? "";
  note(ctx, {
    person: `${request.headers.get("cf-connecting-ip")} ${agent}`,
    counts: ["visits", `on:${/Mobi|Android/i.test(agent) ? "phone" : "computer"}`, ...(host && host !== url.host ? [`from:${host.replace(/^www\./, "").slice(0, 60)}`] : []), ...(request.cf?.country ? [`in:${request.cf.country}`] : [])],
  });
}

export function around(app) {
  // Hono would turn an error into a bare "500", and nobody would hear what went wrong. Its own refusals stay answers.
  app.onError?.((error) => {
    if (error.getResponse) return error.getResponse();
    throw error;
  });
  const server = {
    ...app,
    async fetch(request, env, ctx) {
      const { pathname } = new URL(request.url);
      if (pathname !== "/api/_hewr") {
        const what = `${request.method} ${/^\/api\/(?:open\/)?[^/]*/.exec(pathname)?.[0] ?? "/api/"}`;
        try {
          const answer = await app.fetch(request, envFor(env), ctx);
          if (answer.status >= 500) note(ctx, { counts: ["wrong"], wrong: { what, said: `Answered ${answer.status}` } });
          else if (answer.status < 400) note(ctx, { counts: ACTIONS.filter(({ method, path }) => method === request.method && path.test(pathname)).map(({ label }) => `did:${label}`) });
          return answer;
        } catch (error) {
          note(ctx, { counts: ["wrong"], wrong: failed(what, error, env) });
          throw error;
        }
      }
      if (request.method === "POST") {
        await opened(request, ctx).catch(() => {});
        return new Response(null, { status: 204 });
      }
      // Hewr asks this after putting a version online: is it this one, and does it reach what it needs?
      await Promise.all(Object.values(HEWR.databases ?? {}).map((key) => database(key).prepare("SELECT 1").run()));
      return Response.json({ version: HEWR.version ?? null }, { headers: { "cache-control": "no-store" } });
    },
  };
  if (app.scheduled) server.scheduled = (event, env, ctx) => app.scheduled(event, envFor(env), ctx); // Notes itself how it went.
  if (app.queue) {
    server.queue = async (event, env, ctx) => {
      try {
        return await app.queue(event, envFor(env), ctx);
      } catch (error) {
        note(ctx, { counts: ["wrong"], wrong: failed("queue", error, env) });
        throw error;
      }
    };
  }
  return server;
}
