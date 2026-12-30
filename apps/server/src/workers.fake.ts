import { mkdtempSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Runs the very code that goes online, in plain Node, for tests: as much of Cloudflare's runtime as the Keeper and what is around an
 * app need. The preview's tests run the same files on the real one.
 */

const worlds = ((globalThis as any).hewrWorlds ??= []) as object[];
const RUNTIME = (env: number) => `export const env = globalThis.hewrWorlds[${env}];
export class RpcTarget {}
export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }
export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`;
const asUrl = (code: string) => `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;

export async function loadWorker(modules: Record<string, string>, main: string, env: object): Promise<any> {
  const runtime = asUrl(RUNTIME(worlds.push(env) - 1));
  const link = (code: string): string =>
    code
      .replace(/(from\s*)"cloudflare:workers"/g, (_, from) => `${from}"${runtime}"`)
      .replace(/(from\s*)"\.\/([\w.-]+)"/g, (_, from, name) => `${from}"${asUrl(link(modules[name]!))}"`);
  const direct = globalThis.fetch;
  const module = await import(asUrl(link(modules[main]!)));
  const itsOwn = globalThis.fetch;
  globalThis.fetch = direct; // Each app wraps it for itself. Here they all share one.
  return Object.assign(Object.create(module), { itsOwn });
}

/** An object with a database of its own. */
function storage(folder: string) {
  let file = join(folder, "now.sqlite");
  let db = new DatabaseSync(file);
  const kv = new Map<string, unknown>();
  let next: string | null = null;
  let moments = 0;
  let deep = 0;
  const mark = () => {
    const name = `${++moments}`.padStart(4, "0");
    db.exec(`VACUUM INTO '${join(folder, `${name}.sqlite`)}'`);
    return name;
  };
  const exec = (sql: string, ...params: any[]) => {
    const total = () => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = total();
    const cut = sql.lastIndexOf("\n;"); // Several at once: only the last one takes values.
    if (cut > 0) db.exec(sql.slice(0, cut));
    const statement = db.prepare(cut > 0 ? sql.slice(cut + 2) : sql);
    const rows = statement.all(...params.map((value) => (value instanceof ArrayBuffer ? new Uint8Array(value) : value))).map((row) =>
      Object.fromEntries(Object.entries(row).map(([name, value]) => [name, value instanceof Uint8Array ? value.slice().buffer : value])),
    );
    return { toArray: () => rows, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator](), rowsRead: rows.length, rowsWritten: total() - before };
  };
  return {
    sql: { exec },
    kv: { get: (name: string) => structuredClone(kv.get(name)), put: (name: string, value: unknown) => void kv.set(name, structuredClone(value)) },
    transactionSync<A>(work: () => A): A {
      if (deep++) return work();
      db.exec("BEGIN");
      try {
        const done = work();
        db.exec("COMMIT");
        return done;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      } finally {
        deep = 0;
      }
    },
    getCurrentBookmark: async () => mark(),
    onNextSessionRestoreBookmark: async (moment: string) => {
      next = moment;
      return mark();
    },
    deleteAll: async () => {
      db.close();
      rmSync(file, { force: true });
      kv.clear();
      db = new DatabaseSync(file);
    },
    close: () => db.close(),
    restart() {
      if (!next) return;
      db.close();
      copyFileSync(join(folder, `${next}.sqlite`), file);
      db = new DatabaseSync(file);
      next = null;
    },
  };
}

/** All objects of one class, by name, each made when first asked for. What is in them outlives a new version of the class. */
export function objects() {
  const home = mkdtempSync(join(tmpdir(), "hewr-objects-"));
  const stores = new Map<string, ReturnType<typeof storage>>();
  const live = new Map<string, any>();
  const space = {
    of: null as (new (ctx: object, env: object) => any) | null,
    env: {} as object,
    names: () => [...stores.keys()],
    getByName(name: string) {
      if (!live.has(name)) {
        const store = stores.get(name) ?? storage(mkdtempSync(join(home, "o-")));
        stores.set(name, store);
        store.restart();
        live.set(name, new space.of!({ storage: store, abort: () => live.delete(name) }, space.env));
      }
      return live.get(name);
    },
    /** A new version of the code. */
    replace(of: new (ctx: object, env: object) => any, env: object) {
      Object.assign(space, { of, env });
      live.clear();
    },
    clean() {
      for (const store of stores.values()) store.close(); // Windows doesn't delete a file that is open.
      rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    },
  };
  return space;
}
