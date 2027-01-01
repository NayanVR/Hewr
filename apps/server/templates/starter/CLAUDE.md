# This app

Vite, React, TypeScript, Tailwind v4, with shadcn-style components in `src/components/ui`.

- `src/App.tsx` is the first screen. Put each screen or large part in its own file in `src/components`.
- `src/index.css` holds the colours and corner radius as variables. Pick a look that suits this app's subject there first,
  then use the names (`bg-primary`, `text-muted-foreground`), never raw colours in screens.
- `src/lib/store.ts` has `useSaved(key, initial)` for anything that should still be there after a refresh, on this device only.
- An app that shares information between people has a server in `server/index.ts`, which answers everything under `/api/`.
  `hewr.json` lists what it needs, and `server/migrations/<key>/` holds the steps that make its database. There is no
  `index.ts` until the app needs one; `server/sign-in.ts` is only there to be used by it.
- Set the page title in `index.html`.
- Add a package only when a few lines will not do: `pnpm add <name>`.
- `pnpm run check` type-checks and builds. It must pass before you finish.

## The server

Made with [Hono](https://hono.dev) 5. Whatever is under `/api/open/` is for anyone in the world. Everything else needs signing in, and Hewr calls
each address as a stranger to see that it refuses.

```ts
import type { D1Database } from "@cloudflare/workers-types";
import { Hono } from "hono";
import { type SignedIn, signIn } from "./sign-in";

type Env = { SHOP: D1Database };
const { routes, only } = signIn<Env>((env) => env.SHOP);

const open = new Hono<{ Bindings: Env }>()
  .route("/", routes) // GET and POST setup, POST sign-in, POST sign-out
  .get("/menu", async (c) => c.json((await c.env.SHOP.prepare("SELECT id, name, paise FROM products").all()).results));

const closed = new Hono<{ Bindings: Env } & SignedIn>()
  .use(only("owner")) // First. Then `c.get("person")` says who it is.
  .get("/orders", async (c) => c.json((await c.env.SHOP.prepare("SELECT id, customer FROM orders ORDER BY id LIMIT 50").all()).results));

export default new Hono<{ Bindings: Env }>().route("/api/open", open).route("/api", closed); // In this order.
```

- An app where nobody signs in only has the `open` part, without `routes`. For more roles, make a `closed` part for each, like `/api/staff`.
- Signing in needs these tables, in a step of the app's database:

```sql
CREATE TABLE people (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, password TEXT NOT NULL, role TEXT NOT NULL);
CREATE TABLE sessions (hash TEXT PRIMARY KEY, person TEXT NOT NULL REFERENCES people(id) ON DELETE CASCADE, until INTEGER NOT NULL);
CREATE INDEX sessions_person ON sessions (person, until);
CREATE TABLE tries (who TEXT PRIMARY KEY, n INTEGER NOT NULL, until INTEGER NOT NULL);
CREATE INDEX tries_until ON tries (until);
```

- `GET /api/open/setup` gives `{needed}`. While it is true, show a form for the owner's name and password in place of signing in, and send `{name, password, code}` to
  `POST /api/open/setup`, which works once. `code` is what comes after `#owner=` in the address, or `""`: online only the link in Hewr has it. Read it before
  anything else changes the address, and take it out of the address once it has worked.
- That and `sign-in` give `{token, person}`: keep the token in the browser and send it as `Authorization: Bearer <token>`. Every refusal has `{error}` to
  show as it is, also when a password was tried too often (429). To add someone else, save `await hashPassword(password)` from `sign-in.ts`.
- With set times or a queue: `export default Object.assign(app, { scheduled, queue })`.
- Let errors be thrown: Hewr notes them for the owner. No `onError`.

## What good looks like

- It works on a phone first, then on a computer.
- Every list has an empty state that says what to do. Every form says what is wrong next to the field.
- Real labels on fields, visible focus, readable contrast, buttons at least 40px tall.
- Example content fits the subject and is easy to replace. Never invent reviews, customers or statistics.
- If the person mentions rupees or India, use ₹ with Indian digit grouping (`en-IN`).
