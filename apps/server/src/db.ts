import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ChatItem, Project } from "@hewr/contracts";
import { dataDir, prepareDirs } from "./env.ts";

prepareDirs();
const db = new DatabaseSync(join(dataDir, "hewr.db"));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    port INTEGER NOT NULL,
    session TEXT,
    note TEXT,
    last_request TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    json TEXT NOT NULL,
    detail TEXT
  );
  CREATE INDEX IF NOT EXISTS items_by_project ON items(project, id);
  -- Steps that were mid-flight when the app last closed did not finish.
  UPDATE items SET json = json_set(json, '$.state', 'stopped') WHERE json_extract(json, '$.state') = 'running';
`);

export type ProjectRow = Project & { port: number; session: string | null; note: string | null };

const columns = `id, name, path, port, session, note, last_request AS lastRequest, updated_at AS updatedAt`;
const q = {
  list: db.prepare(`SELECT ${columns} FROM projects ORDER BY updated_at DESC`),
  get: db.prepare(`SELECT ${columns} FROM projects WHERE id = ?`),
  insert: db.prepare(
    `INSERT INTO projects (id, name, path, port, last_request, updated_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ),
  touch: db.prepare(`UPDATE projects SET last_request = ?, updated_at = ? WHERE id = ?`),
  rename: db.prepare(`UPDATE projects SET name = ? WHERE id = ?`),
  session: db.prepare(`UPDATE projects SET session = ? WHERE id = ?`),
  note: db.prepare(`UPDATE projects SET note = ? WHERE id = ?`),
  remove: db.prepare(`DELETE FROM projects WHERE id = ?`),
  maxPort: db.prepare(`SELECT max(port) AS port FROM projects`),
  addItem: db.prepare(`INSERT INTO items (project, json, detail) VALUES (?, ?, ?)`),
  setItem: db.prepare(`UPDATE items SET json = ?, detail = coalesce(?, detail) WHERE id = ?`),
  page: db.prepare(`SELECT id, json FROM items WHERE project = ? AND id < ? ORDER BY id DESC LIMIT ?`),
  detail: db.prepare(`SELECT detail FROM items WHERE project = ? AND id = ?`),
};

export const projects = {
  list: () => q.list.all() as unknown as ProjectRow[],
  get: (id: string) => q.get.get(id) as unknown as ProjectRow | undefined,
  insert: (p: ProjectRow) => q.insert.run(p.id, p.name, p.path, p.port, p.lastRequest, p.updatedAt),
  touch: (id: string, request: string) => q.touch.run(request.slice(0, 200), Date.now(), id),
  rename: (id: string, name: string) => q.rename.run(name, id),
  setSession: (id: string, session: string | null) => q.session.run(session, id),
  setNote: (id: string, note: string | null) => q.note.run(note, id),
  remove: (id: string) => q.remove.run(id),
  /** One fixed port per app: browser storage is keyed by origin, so a changing port would lose the app's data. */
  nextPort: () => Math.max(43_100, ((q.maxPort.get() as { port: number | null }).port ?? 0) + 1),
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type NewItem = DistributiveOmit<ChatItem, "id">;

const PAGE = 60;
export const items = {
  add(project: string, item: NewItem, detail: string | null = null): ChatItem {
    const id = Number(q.addItem.run(project, JSON.stringify(item), detail).lastInsertRowid);
    return { ...item, id } as ChatItem;
  },
  set({ id, ...item }: ChatItem, detail: string | null = null) {
    q.setItem.run(JSON.stringify(item), detail, id);
  },
  page(project: string, before = Number.MAX_SAFE_INTEGER): { items: ChatItem[]; more: boolean } {
    const rows = q.page.all(project, before, PAGE + 1) as { id: number; json: string }[];
    const page = rows.slice(0, PAGE).reverse();
    return { items: page.map((r) => ({ ...JSON.parse(r.json), id: r.id })), more: rows.length > PAGE };
  },
  detail: (project: string, id: number) =>
    (q.detail.get(project, id) as { detail: string | null } | undefined)?.detail ?? null,
};
