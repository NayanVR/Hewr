// The Keeper: the only code that touches what an app has saved, its keys, and the companies it pays. It is ours, never the AI's.
// On Cloudflare it is one Worker for all apps in an account, with an object per database (`<app>.<key>`) and one per app for
// its keys (`<app>`). The preview runs the same file. Deleting that Worker would delete everything in it, so nothing here ever does.
import { DurableObject, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { fill, isText, KEEPER, namesIn, unwrap } from "./standin.mjs";

const DAY = 86_400_000;
const quote = (name) => `"${name.replaceAll('"', '""')}"`;
const base64 = (bytes) => {
  let text = "";
  for (const byte of new Uint8Array(bytes)) text += String.fromCharCode(byte);
  return btoa(text);
};
const bytes = (text) => Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0));
/** Not SQLite's, not Cloudflare's and not ours. */
const THEIRS = "name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name <> '_hewr_steps'";
const STEPS = "CREATE TABLE IF NOT EXISTS _hewr_steps (name TEXT PRIMARY KEY, hash TEXT NOT NULL, at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)";

/** All an app can do with a database. One of these serves a whole visit, which Cloudflare counts as one request. */
class Data extends RpcTarget {
  #run;
  constructor(run) {
    super();
    this.#run = run;
  }
  batch(list) {
    return this.#run(list);
  }
}

export class Keeper extends DurableObject {
  #exec = (sql, params = []) => this.ctx.storage.sql.exec(sql, ...params);
  #has = (table) => this.#exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", [table]).toArray().length > 0;

  /* ---------- a database: for the app ---------- */

  open() {
    return new Data((list) => this.#batch(list));
  }
  /** All of it happens, or none. */
  #batch(list) {
    return this.ctx.storage.transactionSync(() =>
      list.map(({ sql, params }) => {
        if (/_hewr_steps/i.test(sql)) throw new Error("not authorized: _hewr_steps");
        const cursor = this.#exec(sql, params);
        const results = cursor.toArray();
        for (const row of results) for (const name in row) if (row[name] instanceof ArrayBuffer) row[name] = [...new Uint8Array(row[name])]; // As D1 does.
        const { rowsRead, rowsWritten } = cursor;
        const [now] = rowsWritten ? this.#exec("SELECT changes() AS changes, last_insert_rowid() AS id").toArray() : [];
        return { success: true, results, meta: { changes: now?.changes ?? 0, last_row_id: now?.id ?? 0, rows_read: rowsRead, rows_written: rowsWritten, duration: 0 } };
      }),
    );
  }

  /* ---------- a database: for Hewr ---------- */

  /** The steps that were done, and how what the app does by itself went. */
  state() {
    return {
      steps: this.#has("_hewr_steps") ? this.#exec("SELECT name, hash FROM _hewr_steps").toArray() : [],
      runs: this.#has("_hewr_runs") ? this.#exec("SELECT name, at, state, said FROM _hewr_runs").toArray() : [],
    };
  }
  apply(steps) {
    this.#exec(STEPS);
    const done = new Set(this.state().steps.map(({ name }) => name)); // Asked again, because the answer got lost.
    for (const { name, sql, hash } of steps) {
      if (done.has(name)) continue;
      try {
        // One piece, because a step may end in a comment and SQLite wants something after that.
        this.ctx.storage.transactionSync(() => this.#exec(`${sql}\n;INSERT INTO _hewr_steps (name, hash) VALUES (?, ?)`, [name, hash]).toArray());
      } catch (error) {
        throw new Error(`${name}: ${error.message}`);
      }
    }
  }
  schema() {
    const all = this.#exec(`SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND ${THEIRS}`).toArray();
    return { tables: all.filter(({ type }) => type === "table"), rest: all.filter(({ type }) => type !== "table") };
  }
  /** The next rows of a table, from where the last page stopped. `next` is null at the end. */
  page(table, from = null) {
    const { sql } = this.schema().tables.find(({ name }) => name === table);
    // ponytail: a table without row numbers is counted through from the start each time. Fine until one gets very big.
    const counted = /without\s+rowid/i.test(sql);
    const cursor = counted
      ? this.#exec(`SELECT * FROM ${quote(table)} LIMIT -1 OFFSET ?`, [from ?? 0])
      : this.#exec(`SELECT rowid AS _hewr_row, * FROM ${quote(table)} ${from === null ? "" : "WHERE rowid > ?"} ORDER BY rowid`, from === null ? [] : [from]);
    const rows = [];
    let size = 0;
    let last = from ?? 0;
    for (const { _hewr_row, ...row } of cursor) {
      for (const name in row) if (row[name] instanceof ArrayBuffer) row[name] = { base64: base64(row[name]) };
      rows.push(row);
      last = counted ? last + 1 : _hewr_row;
      size += JSON.stringify(row).length;
      if (rows.length === 2_000 || size > 2_000_000) return { rows, next: last };
    }
    return { rows, next: null };
  }
  /** Fills an empty database with one from elsewhere, or leaves it empty. */
  load({ tables, rest, rows }) {
    this.ctx.storage.transactionSync(() => {
      this.#exec("PRAGMA defer_foreign_keys = ON");
      for (const { sql } of tables) this.#exec(sql);
      for (const [table, list] of Object.entries(rows)) {
        for (const row of list) {
          const names = Object.keys(row);
          this.#exec(`INSERT INTO ${quote(table)} (${names.map(quote)}) VALUES (${names.map(() => "?")})`, names.map((name) => (row[name]?.base64 === undefined ? row[name] : bytes(row[name].base64).buffer)));
        }
      }
      for (const { sql } of rest) this.#exec(sql);
    });
  }
  /** A moment to go back to. */
  mark() {
    return this.ctx.storage.getCurrentBookmark();
  }
  /** Everything as it was then. Gives back the moment before this, so that it can be undone. */
  async back(moment) {
    const undo = await this.ctx.storage.onNextSessionRestoreBookmark(moment);
    setTimeout(() => this.ctx.abort("Going back in time"), 50); // After the answer has been sent.
    return undo;
  }
  /** Everything in it is gone. Only ever for something the person chose by name. */
  erase() {
    return this.ctx.storage.deleteAll();
  }

  /* ---------- an app: its keys, its limits, what it has ---------- */

  #get = (name, otherwise) => this.ctx.storage.kv.get(name) ?? otherwise;
  #set = (name, value) => this.ctx.storage.kv.put(name, value);
  async #lock() {
    return crypto.subtle.importKey("raw", bytes(this.env.SEAL), "AES-GCM", false, ["encrypt", "decrypt"]);
  }

  /** What there is, without any key. */
  overview() {
    const since = Date.now() - DAY;
    const services = Object.entries(this.#get("services", {})).map(([key, { names, open, whose, perDay }]) => ({
      key,
      names,
      open,
      whose,
      perDay,
      today: this.#has("sent") ? this.#exec("SELECT count(*) AS n FROM sent WHERE service = ? AND at > ?", [key, since]).one().n : 0,
    }));
    return { databases: this.#get("databases", []), services, moments: this.#get("moments", []) };
  }
  /** Notes that a database belongs to this app, or no longer does. */
  has(key, there = true) {
    const others = this.#get("databases", []).filter((one) => one !== key);
    this.#set("databases", there ? [...others, key] : others);
    if (!there) this.#set("moments", this.#get("moments", []).filter((moment) => moment.key !== key));
  }
  /** Notes a moment to go back to, or a later one in its place. Cloudflare keeps them for 30 days. */
  remember(moment) {
    const others = this.#get("moments", []).filter(({ at, key }) => at > Date.now() - 30 * DAY && !(at === moment.at && key === moment.key));
    this.#set("moments", [...others, moment].slice(-40));
  }
  /**
   * `names`: what it may stand in for. `values` are the keys themselves; without them nothing is ever sent. `open` are the ones
   * the app gets as they are. Not called `connect`: Cloudflare has a method of its own by that name.
   */
  async give(service, { host, names, values = null, open = {}, whose = "", perDay }) {
    let keys = null;
    if (values) {
      const lock = await this.#lock();
      keys = {};
      for (const [name, value] of Object.entries(values)) {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        keys[name] = [base64(iv), base64(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, lock, new TextEncoder().encode(value)))];
      }
    }
    this.#set("services", { ...this.#get("services", {}), [service]: { host, names, keys, open, whose, perDay } });
  }
  take(service) {
    const { [service]: _, ...others } = this.#get("services", {});
    this.#set("services", others);
  }
  limit(service, perDay) {
    const services = this.#get("services", {});
    if (services[service]) this.#set("services", { ...services, [service]: { ...services[service], perDay } });
  }

  /**
   * How the app is used, counted for each day. Who someone is can't be found back: a person is a scrambled number, with a secret that is
   * new every day, only kept to not count them twice that day.
   */
  async note({ day, counts, people, wrong }) {
    this.#exec("CREATE TABLE IF NOT EXISTS used (day TEXT, what TEXT, n INTEGER NOT NULL, PRIMARY KEY (day, what)) WITHOUT ROWID");
    this.#exec("CREATE TABLE IF NOT EXISTS seen (who TEXT PRIMARY KEY) WITHOUT ROWID");
    this.#exec("CREATE TABLE IF NOT EXISTS wrong (what TEXT, said TEXT, n INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (what, said)) WITHOUT ROWID");
    let today = this.#get("today");
    if (!today || today.day < day) {
      today = { day, salt: base64(crypto.getRandomValues(new Uint8Array(16))) };
      this.#set("today", today);
      this.#exec("DELETE FROM seen");
      this.#exec("DELETE FROM used WHERE day < ?", [new Date(Date.now() - 400 * DAY).toISOString().slice(0, 10)]);
      this.#exec("DELETE FROM wrong WHERE at < ?", [Date.now() - 30 * DAY]);
    }
    const all = { ...counts };
    for (const person of new Set(people)) {
      const who = base64(await digest(`${today.salt} ${person}`)).slice(0, 16);
      if (this.#exec("INSERT INTO seen (who) VALUES (?) ON CONFLICT DO NOTHING RETURNING who", [who]).toArray().length) all.people = (all.people ?? 0) + 1;
    }
    // Anyone can call an app, so what they can make up may not fill it.
    const room = this.#exec("SELECT count(*) AS n FROM used WHERE day = ?", [day]).one().n < 300;
    for (const [what, n] of Object.entries(all)) {
      if (room) this.#exec("INSERT INTO used (day, what, n) VALUES (?, ?, ?) ON CONFLICT (day, what) DO UPDATE SET n = n + excluded.n", [day, what, n]);
      else this.#exec("UPDATE used SET n = n + ? WHERE day = ? AND what = ?", [n, day, what]);
    }
    for (const { what, said } of wrong) this.#exec("INSERT INTO wrong (what, said, n, at) VALUES (?, ?, 1, ?) ON CONFLICT (what, said) DO UPDATE SET n = n + 1, at = excluded.at", [what, said, Date.now()]);
    if (wrong.length) this.#exec("DELETE FROM wrong WHERE at < (SELECT at FROM wrong ORDER BY at DESC LIMIT 1 OFFSET 19)");
  }
  /** The counts since a day, and what went wrong lately. */
  used(since) {
    if (!this.#has("used")) return { counts: [], wrong: [] };
    return {
      counts: this.#exec("SELECT day, what, n FROM used WHERE day >= ?", [since]).toArray(),
      wrong: this.#exec("SELECT what, said, n, at FROM wrong ORDER BY at DESC LIMIT 5").toArray(),
    };
  }

  /** Whether this may be sent, and with which keys. Counted first: a crash in between can't make it send more than allowed. */
  async allow({ names, host, spends }) {
    const [service, found] = Object.entries(this.#get("services", {})).find(([, one]) => names.every((name) => one.names.includes(name))) ?? [];
    if (!found) return { status: 403, refused: "This key is not connected." };
    if (!found.keys) return { service, pretend: true }; // Only in the preview: online there is no stand-in without a key.
    if (found.host !== host) return { status: 403, refused: `This key only goes to ${found.host}, not to ${host}.` };
    if (spends) {
      this.#exec("CREATE TABLE IF NOT EXISTS sent (at INTEGER NOT NULL, service TEXT NOT NULL)");
      this.#exec("DELETE FROM sent WHERE at < ?", [Date.now() - DAY]);
      if (this.#exec("SELECT count(*) AS n FROM sent WHERE service = ?", [service]).one().n >= found.perDay) return { status: 429, refused: `The limit of ${found.perDay} a day for this service is reached.` };
      this.#exec("INSERT INTO sent (at, service) VALUES (?, ?)", [Date.now(), service]);
    }
    const lock = await this.#lock();
    const keys = {};
    for (const name of names) {
      const [iv, sealed] = found.keys[name];
      keys[name] = new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(iv) }, lock, bytes(sealed)));
    }
    return { service, keys };
  }
}

/** What an app is given. Which app it is comes from how it was put online, so it can't pretend to be another. */
export class App extends WorkerEntrypoint {
  #object(key) {
    const { app } = this.ctx.props;
    if (!app) throw new Error("No app");
    return this.env.KEEPER.getByName(key === undefined ? app : `${app}.${key}`);
  }
  /** A database, by its key. */
  open(key) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(key)) throw new Error("No such database");
    const data = this.#object(key).open(); // Not waited for: the first question travels along with it.
    return new Data((list) => data.batch(list));
  }
  note(batch) {
    return this.#object().note(batch);
  }
  /** A request to another company, with stand-ins where its keys go. */
  async fetch(request) {
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    const body = request.body && isText(headers) ? await request.text() : request.body;
    const said = [request.url, ...[...headers.values()].map((value) => unwrap(value) ?? value), typeof body === "string" ? body : ""];
    const names = [...new Set(said.flatMap(namesIn))];
    const refuse = (status, message) => Response.json({ error: { message } }, { status, headers: { "x-hewr": "refused" } });
    if (!names.length) return refuse(400, "No key in this request.");
    if (url.protocol !== "https:" && url.hostname !== "127.0.0.1") return refuse(403, "A key only travels over https.");
    const { status, refused, service, pretend, keys } = await this.#object().allow({ names, host: url.host, spends: !["GET", "HEAD"].includes(request.method) });
    if (refused) return refuse(status, refused);
    const how = { method: request.method, headers, body: body || undefined, redirect: "manual" }; // Followed, it could take the key elsewhere.
    if (pretend) {
      headers.set("x-hewr-service", service);
      return this.env.PRETEND.fetch(new Request(request.url, how));
    }
    for (const [name, value] of [...headers]) {
      const inside = unwrap(value);
      headers.set(name, inside === null ? fill(value, keys) : `Basic ${btoa(fill(inside, keys))}`);
    }
    if (typeof body === "string") {
      headers.delete("content-length"); // The real key has another length.
      how.body = fill(body, keys) || undefined;
    }
    return fetch(fill(request.url, keys), how);
  }
}

/** Hewr's own way in. Each computer has a key of its own, `DOOR_…`, that it can replace through the person's Cloudflare account. */
const DOOR = new Set(["state", "apply", "schema", "page", "load", "mark", "back", "erase", "overview", "has", "remember", "give", "take", "limit", "used"]);
const digest = async (text) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
async function isHewr(sent, env) {
  if (!sent) return false;
  const given = await digest(sent);
  let known = false;
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith("DOOR_") || typeof value !== "string") continue;
    const wanted = await digest(value);
    known = wanted.reduce((sum, byte, at) => sum | (byte ^ given[at]), 0) === 0 || known;
  }
  return known;
}
export default {
  async fetch(request, env) {
    if (request.method !== "POST" || !(await isHewr(request.headers.get("x-hewr"), env))) return new Response("Not for you.", { status: 403 });
    const { app, key, does, args = [] } = await request.json();
    if (does === "version") return Response.json({ ok: KEEPER });
    if (!DOOR.has(does)) return Response.json({ error: `Unknown: ${does}` });
    try {
      return Response.json({ ok: (await env.KEEPER.getByName(key ? `${app}.${key}` : app)[does](...args)) ?? null });
    } catch (error) {
      return Response.json({ error: error.message });
    }
  },
};
