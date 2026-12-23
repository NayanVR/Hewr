import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Chat, ChatItem, Project, Provider, Settings } from "@hewr/contracts";
import { dataDir, prepareDirs } from "./env.ts";

prepareDirs();
const db = new DatabaseSync(join(dataDir, "hewr.db"));
db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");

/** How the tables came to be, oldest first. Never edit one that has shipped; add another. */
const MIGRATIONS = [
  // The first version did not count, so these may be there already.
  `CREATE TABLE IF NOT EXISTS projects (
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
   ALTER TABLE projects ADD COLUMN instructions TEXT NOT NULL DEFAULT '';
   ALTER TABLE projects ADD COLUMN model TEXT;
   ALTER TABLE projects ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE projects ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), instructions TEXT NOT NULL, model TEXT);
   INSERT INTO settings VALUES (1, '', NULL);`,
  // An app used to have one chat. That becomes the first of many.
  `CREATE TABLE chats (
     id TEXT PRIMARY KEY,
     project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
     title TEXT NOT NULL DEFAULT '',
     session TEXT,
     base TEXT,
     model TEXT,
     pinned INTEGER NOT NULL DEFAULT 0,
     archived INTEGER NOT NULL DEFAULT 0,
     unread INTEGER NOT NULL DEFAULT 0,
     unjoined INTEGER NOT NULL DEFAULT 0,
     updated_at INTEGER NOT NULL
   );
   CREATE INDEX chats_by_project ON chats(project);
   INSERT INTO chats (id, project, title, session, updated_at)
     SELECT lower(hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' || substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6))),
       id,
       coalesce((SELECT substr(json_extract(json, '$.text'), 1, 60) FROM items WHERE project = projects.id AND json_extract(json, '$.kind') = 'user' ORDER BY items.id LIMIT 1), 'First chat'),
       session, updated_at FROM projects;
   CREATE TABLE messages (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
     json TEXT NOT NULL,
     detail TEXT
   );
   INSERT INTO messages SELECT items.id, chats.id, json, detail FROM items JOIN chats ON chats.project = items.project;
   DROP TABLE items;
   ALTER TABLE messages RENAME TO items;
   CREATE INDEX items_by_chat ON items(chat, id);
   ALTER TABLE projects DROP COLUMN session;
   ALTER TABLE projects DROP COLUMN note;`,
  // There used to be only Claude. Every AI tool remembers a chat in its own way.
  `CREATE TABLE sessions (
     chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
     provider TEXT NOT NULL,
     session TEXT NOT NULL,
     seen INTEGER NOT NULL,
     PRIMARY KEY (chat, provider)
   ) WITHOUT ROWID;
   INSERT INTO sessions SELECT id, 'claude', session, coalesce((SELECT max(id) FROM items WHERE chat = chats.id), 0) FROM chats WHERE session IS NOT NULL;
   ALTER TABLE chats DROP COLUMN session;
   UPDATE chats SET model = 'claude:' || model;
   UPDATE projects SET model = 'claude:' || model;
   UPDATE settings SET model = 'claude:' || model;`,
];
const { user_version: applied } = db.prepare("PRAGMA user_version").get() as { user_version: number };
for (const [index, sql] of MIGRATIONS.entries()) {
  if (index >= applied) db.exec(`BEGIN; ${sql} PRAGMA user_version = ${index + 1}; COMMIT;`);
}

// Steps that were mid-flight when the app last closed did not finish.
db.exec("UPDATE items SET json = json_set(json, '$.state', 'stopped') WHERE json_extract(json, '$.state') = 'running'");

export type ProjectRow = Project & { port: number };
/** `base`: the version of the app this chat last saw. */
export type ChatRow = Omit<Chat, "running"> & { project: string; base: string | null };

const chatColumns = `id, project, title, base, model, pinned, archived, unread, unjoined, updated_at AS updatedAt`;
const columns = `id, name, path, port, last_request AS lastRequest, updated_at AS updatedAt, instructions, model, pinned, archived`;
const q = {
  list: db.prepare(`SELECT ${columns} FROM projects ORDER BY pinned DESC, updated_at DESC`),
  get: db.prepare(`SELECT ${columns} FROM projects WHERE id = ?`),
  insert: db.prepare(
    `INSERT INTO projects (id, name, path, port, last_request, updated_at, instructions, model) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ),
  // Working on an app that was put away brings it back.
  touch: db.prepare(`UPDATE projects SET last_request = ?, updated_at = ?, archived = 0 WHERE id = ?`),
  update: db.prepare(`UPDATE projects SET name = ?, instructions = ?, model = ?, pinned = ?, archived = ? WHERE id = ?`),
  remove: db.prepare(`DELETE FROM projects WHERE id = ?`),
  maxPort: db.prepare(`SELECT max(port) AS port FROM projects`),
  settings: db.prepare(`SELECT instructions, model FROM settings`),
  setSettings: db.prepare(`UPDATE settings SET instructions = ?, model = ?`),
  chats: db.prepare(`SELECT ${chatColumns} FROM chats WHERE project = ? ORDER BY pinned DESC, updated_at DESC`),
  chat: db.prepare(`SELECT ${chatColumns} FROM chats WHERE id = ?`),
  addChat: db.prepare(`INSERT INTO chats (id, project, title, updated_at) VALUES (?, ?, ?, ?)`),
  setChat: db.prepare(
    `UPDATE chats SET title = ?, base = ?, model = ?, pinned = ?, archived = ?, unread = ?, unjoined = ?, updated_at = ? WHERE id = ?`,
  ),
  sessions: db.prepare(`SELECT provider, session, seen FROM sessions WHERE chat = ? ORDER BY seen DESC`),
  setSession: db.prepare(`INSERT INTO sessions (chat, provider, session, seen) VALUES (?1, ?2, ?3, coalesce((SELECT max(id) FROM items WHERE chat = ?1), 0))
    ON CONFLICT DO UPDATE SET session = excluded.session, seen = excluded.seen`),
  said: db.prepare(
    `SELECT json_extract(json, '$.kind') AS kind, json_extract(json, '$.text') AS text FROM items
     WHERE chat = ? AND id > ? AND id < ? AND json_extract(json, '$.kind') IN ('user', 'text') AND json_extract(json, '$.text') <> '' ORDER BY id`,
  ),
  lastAsked: db.prepare(
    `SELECT json_extract(json, '$.text') AS text FROM items WHERE chat = ? AND json_extract(json, '$.kind') = 'user' ORDER BY id DESC LIMIT 1`,
  ),
  addItem: db.prepare(`INSERT INTO items (chat, json, detail) VALUES (?, ?, ?)`),
  setItem: db.prepare(`UPDATE items SET json = ?, detail = coalesce(?, detail) WHERE id = ?`),
  page: db.prepare(`SELECT id, json FROM items WHERE chat = ? AND id < ? ORDER BY id DESC LIMIT ?`),
  detail: db.prepare(`SELECT detail FROM items WHERE chat = ? AND id = ?`),
};

/** SQLite has no booleans. */
const toRow = (row: Record<string, unknown>) => ({ ...row, pinned: row.pinned === 1, archived: row.archived === 1 }) as ProjectRow;
export type ProjectPatch = { [K in "name" | "instructions" | "model" | "pinned" | "archived"]?: Project[K] | undefined };
/** Leaves out what was not given, so it cannot overwrite anything. */
const given = <T extends object>(patch: T) => Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));

export const projects = {
  list: () => q.list.all().map(toRow),
  get(id: string): ProjectRow | undefined {
    const row = q.get.get(id);
    return row && toRow(row);
  },
  insert: (p: ProjectRow) => q.insert.run(p.id, p.name, p.path, p.port, p.lastRequest, p.updatedAt, p.instructions, p.model),
  touch: (id: string, request: string) => q.touch.run(request.slice(0, 200), Date.now(), id),
  update(row: ProjectRow, patch: ProjectPatch) {
    const p: ProjectRow = { ...row, ...given(patch) };
    q.update.run(p.name, p.instructions, p.model, Number(p.pinned), Number(p.archived), p.id);
  },
  remove: (id: string) => q.remove.run(id),
  /** One fixed port per app: browser storage is keyed by origin, so a changing port would lose the app's data. */
  nextPort: () => Math.max(43_100, ((q.maxPort.get() as { port: number | null }).port ?? 0) + 1),
};

const toChat = (row: Record<string, unknown>) =>
  ({ ...row, pinned: row.pinned === 1, archived: row.archived === 1, unread: row.unread === 1, unjoined: row.unjoined === 1 }) as ChatRow;
export const chats = {
  /** Pinned first, then the latest. */
  of: (project: string) => q.chats.all(project).map(toChat),
  get(id: string): ChatRow | undefined {
    const row = q.chat.get(id);
    return row && toChat(row);
  },
  add: (id: string, project: string, title: string) => q.addChat.run(id, project, title, Date.now()),
  /** Changes only what is given. A chat that is gone by now is left alone. */
  update(id: string, patch: { [K in Exclude<keyof ChatRow, "id" | "project">]?: ChatRow[K] | undefined }) {
    const row = chats.get(id);
    if (!row) return;
    const c: ChatRow = { ...row, ...given(patch) };
    q.setChat.run(c.title, c.base, c.model, Number(c.pinned), Number(c.archived), Number(c.unread), Number(c.unjoined), c.updatedAt, id);
  },
  lastAsked: (id: string) => (q.lastAsked.get(id) as { text: string } | undefined)?.text ?? "Changes",
};

/** What an AI tool remembers of a chat: its own name for the conversation, and the last thing in the chat it knows of. */
export type Session = { provider: Provider; session: string; seen: number };
export const sessions = {
  /** The one that worked last comes first. */
  of: (chat: string) => q.sessions.all(chat) as Session[],
  /** It knows everything in the chat up to now. */
  set: (chat: string, provider: Provider, session: string) => q.setSession.run(chat, provider, session),
};

export const settings = {
  get: () => ({ ...q.settings.get() }) as Settings,
  update(patch: { [K in keyof Settings]?: Settings[K] | undefined }) {
    const next: Settings = { ...settings.get(), ...given(patch) };
    q.setSettings.run(next.instructions, next.model);
    return next;
  },
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type NewItem = DistributiveOmit<ChatItem, "id">;

const PAGE = 60;
export const items = {
  add(chat: string, item: NewItem, detail: string | null = null): ChatItem {
    const id = Number(q.addItem.run(chat, JSON.stringify(item), detail).lastInsertRowid);
    return { ...item, id } as ChatItem;
  },
  set({ id, ...item }: ChatItem, detail: string | null = null) {
    q.setItem.run(JSON.stringify(item), detail, id);
  },
  page(chat: string, before = Number.MAX_SAFE_INTEGER): { items: ChatItem[]; more: boolean } {
    const rows = q.page.all(chat, before, PAGE + 1) as { id: number; json: string }[];
    const page = rows.slice(0, PAGE).reverse();
    return { items: page.map((r) => ({ ...JSON.parse(r.json), id: r.id })), more: rows.length > PAGE };
  },
  /** What was said after one moment and before another. */
  said: (chat: string, after: number, before: number) => q.said.all(chat, after, before) as { kind: "user" | "text"; text: string }[],
  detail: (chat: string, id: number) =>
    (q.detail.get(chat, id) as { detail: string | null } | undefined)?.detail ?? null,
};
