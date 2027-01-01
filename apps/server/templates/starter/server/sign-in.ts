// Signing in, ready to use. Made and tested by Hewr: use it as it is, and don't write another. How: see CLAUDE.md.
import type { D1Database } from "@cloudflare/workers-types";
import { type Context, Hono } from "hono";
import { createMiddleware } from "hono/factory";

/** `role` is up to the app: "owner", "staff", "customer". */
export type Person = { id: string; name: string; role: string };
export type SignedIn = { Variables: { person: Person } };

const MONTH = 30 * 86_400_000;
const hex = (bytes: ArrayBuffer | Uint8Array<ArrayBuffer>) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
const digest = async (text: string) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));

async function scramble(password: string, salt: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(salt), iterations: 100_000 }, key, 256)); // More is refused online.
}
/** What to save in place of a password. */
export async function hashPassword(password: string) {
  const salt = random();
  return `${salt}.${await scramble(password, salt)}`;
}
async function isPassword(password: string, saved: string) {
  const [salt = "", wanted = ""] = saved.split(".");
  const given = await scramble(password, salt);
  let other = given.length ^ wanted.length;
  for (let at = 0; at < given.length; at++) other |= given.charCodeAt(at) ^ wanted.charCodeAt(at);
  return other === 0;
}

async function read(c: Context) {
  const { name, password } = await c.req.json<{ name?: unknown; password?: unknown }>().catch(() => ({ name: null, password: null }));
  const good = typeof name === "string" && name.trim() && name.length <= 100 && typeof password === "string" && password.length >= 8 && password.length <= 200;
  return good ? { name: name.trim(), password } : null;
}

/** Where someone comes from, as Cloudflare saw it. With the newer addresses one person has all that begin with the same four groups. */
function origin(c: Context) {
  const ip = c.req.header("cf-connecting-ip") ?? "";
  if (!ip.includes(":")) return ip;
  const [head = "", tail] = ip.split("::");
  const [first, last] = [head.split(":"), tail?.split(":") ?? []];
  return [...first, ...Array<string>(Math.max(0, 8 - first.length - last.length)).fill("0"), ...last].slice(0, 4).join(":");
}
const WRONG = "That name and password don’t go together.";
const QUARTER = 15 * 60_000;
/** How often a wrong password may be tried in a quarter of an hour. The last is high, so that a stranger can't easily keep someone from their own app. */
const LIMITS = (from: string, name: string) => [[`${from} ${name}`, 10], [`from ${from}`, 50], [`name ${name}`, 100]] as const;

const token = (c: Context) => /^Bearer (\w{64})$/.exec(c.req.header("authorization") ?? "")?.[1] ?? "";

/** `routes` is for anyone, and `only(…)` lets nobody by but who is signed in with one of these roles; with no role, anyone who is signed in. */
export function signIn<Env extends object>(database: (env: Env) => D1Database) {
  const db = (c: { env: unknown }) => database(c.env as Env);
  const start = async (c: Context, person: Person) => {
    const secret = random();
    await db(c).batch([
      db(c).prepare("DELETE FROM sessions WHERE person = ? AND until < ?").bind(person.id, Date.now()),
      db(c).prepare("INSERT INTO sessions (hash, person, until) VALUES (?, ?, ?)").bind(await digest(secret), person.id, Date.now() + MONTH),
    ]);
    return c.json({ token: secret, person });
  };

  /** Counted before the password is looked at, so that many tries at once don't slip by. Gives back what was counted, or null when it is too many. */
  const count = async (c: Context, name: string) => {
    const now = Date.now();
    await db(c).prepare("DELETE FROM tries WHERE until < ?").bind(now).run();
    const counted: string[] = [];
    for (const [what, most] of LIMITS(origin(c), name.toLowerCase())) {
      const who = await digest(what);
      const row = await db(c)
        .prepare("INSERT INTO tries (who, n, until) VALUES (?, 1, ?) ON CONFLICT (who) DO UPDATE SET n = n + 1 RETURNING n")
        .bind(who, now + QUARTER)
        .first<{ n: number }>();
      if (!row || row.n > most) return null; // The next ones aren't counted, or one place could use up what there is for a name.
      counted.push(who);
    }
    return counted;
  };

  const routes = new Hono<{ Bindings: Env }>()
    /** Whether the owner still has to choose a name and password. */
    .get("/setup", async (c) => c.json({ needed: !(await db(c).prepare("SELECT 1 FROM people LIMIT 1").first()) }))
    .post("/setup", async (c) => {
      // Online, only the link that Hewr gives the owner has the code. In the preview it is empty and nobody is asked for one. Without any nobody gets in.
      const wanted = (c.env as { HEWR_OWNER?: string }).HEWR_OWNER;
      const { code } = await c.req.json<{ code?: unknown }>().catch(() => ({ code: null }));
      if (wanted !== "" && (!wanted || typeof code !== "string" || (await digest(code)) !== (await digest(wanted)))) return c.json({ error: "Open this app from Hewr to choose the owner’s name and password." }, 403);
      const given = await read(c);
      if (!given) return c.json({ error: "Fill in a name, and a password of at least 8 letters or digits." }, 400);
      const person = { id: crypto.randomUUID(), name: given.name, role: "owner" };
      const { meta } = await db(c)
        .prepare("INSERT INTO people (id, name, password, role) SELECT ?, ?, ?, 'owner' WHERE NOT EXISTS (SELECT 1 FROM people)")
        .bind(person.id, person.name, await hashPassword(given.password))
        .run();
      return meta.changes ? start(c, person) : c.json({ error: "This app already has an owner. Sign in instead." }, 409);
    })
    .post("/sign-in", async (c) => {
      const given = await read(c);
      if (!given) return c.json({ error: WRONG }, 401);
      const counted = await count(c, given.name);
      if (!counted) return c.json({ error: "That was tried too often. Wait a quarter of an hour, then try again." }, 429);
      const found = await db(c).prepare("SELECT id, name, role, password FROM people WHERE name = ?").bind(given.name).first<Person & { password: string }>();
      // As much work when there is nobody by that name, so that the time it takes doesn't tell.
      const right = await isPassword(given.password, found?.password ?? `${"0".repeat(64)}.${"0".repeat(64)}`);
      if (!found || !right) return c.json({ error: WRONG }, 401);
      await db(c).batch(counted.map((who) => db(c).prepare("UPDATE tries SET n = n - 1 WHERE who = ?").bind(who)));
      return start(c, { id: found.id, name: found.name, role: found.role });
    })
    .post("/sign-out", async (c) => {
      await db(c).prepare("DELETE FROM sessions WHERE hash = ?").bind(await digest(token(c))).run();
      return c.json({ ok: true });
    });

  const only = (...roles: string[]) =>
    createMiddleware<{ Bindings: Env } & SignedIn>(async (c, next) => {
      const secret = token(c);
      const person =
        secret &&
        (await db(c)
          .prepare("SELECT p.id, p.name, p.role FROM sessions s JOIN people p ON p.id = s.person WHERE s.hash = ? AND s.until > ?")
          .bind(await digest(secret), Date.now())
          .first<Person>());
      if (!person) return c.json({ error: "Sign in first." }, 401);
      if (roles.length && !roles.includes(person.role)) return c.json({ error: "This isn’t open to you." }, 403);
      c.set("person", person);
      await next();
    });
  return { routes, only };
}
