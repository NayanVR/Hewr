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
  return own;
}

export function around(app) {
  const server = {
    ...app,
    async fetch(request, env, ctx) {
      if (new URL(request.url).pathname !== "/api/_hewr") return app.fetch(request, envFor(env), ctx);
      // Hewr asks this after putting a version online: is it this one, and does it reach what it needs?
      await Promise.all(Object.values(HEWR.databases ?? {}).map((key) => database(key).prepare("SELECT 1").run()));
      return Response.json({ version: HEWR.version ?? null }, { headers: { "cache-control": "no-store" } });
    },
  };
  for (const name of ["queue", "scheduled"]) if (app[name]) server[name] = (event, env, ctx) => app[name](event, envFor(env), ctx);
  return server;
}
