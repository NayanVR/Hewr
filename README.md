# Hewr

Shape real apps. Keep every line.

A desktop app for people who don't code. They describe an app, Claude builds it on their own Claude plan, and it takes
shape in a live preview beside the chat. The code is a normal folder on their computer.

## Run it

Needs Node 22.18+, pnpm and git.

```bash
pnpm install
pnpm dev        # the desktop app, with hot reload
pnpm dev:web    # the same UI in a browser, against a real server
pnpm check      # types, tests, build, bundle budget
pnpm package    # apps/desktop/release (unsigned)
```

Apps are saved in `~/Hewr`, Hewr's own state in `~/.hewr`. Set `HEWR_PROJECTS_DIR` and `HEWR_DATA_DIR` to use others.

## How it fits together

```
apps/desktop    Electron: a window, and the server as a child process. Nothing else.
apps/web        React UI. Talks only to the server, so a browser or a phone can run it too.
apps/server     Node. Runs Claude, the previews, git and SQLite.
  runtime/      Runs inside the user's project: Vite plus the bridge to the preview.
  templates/    What every new app starts from.
packages/contracts   Every type and schema that crosses the wire.
```

One message, start to finish: `chat.send` → `projects.send` → `claude.runClaude` spawns the CLI → `translate` turns its
output into plain-language steps → `hub` streams them to the UI → `git.save` stores a version.

The server is written with [Effect](https://effect.website) 4, and both sides talk over Effect RPC, defined in
`packages/contracts`. In the UI only `wire.ts` knows about Effect; React calls `api("chat.send", …)` and gets a promise.
Effect's own guide for the installed version is `apps/server/node_modules/effect/AGENTS.md`; most examples online are for
version 3. Import from `effect/Schema` by name in contracts: destructuring `Schema` puts all of it in the UI's bundle.

## Rules that must hold

- **The subscription is the user's.** We run their installed `claude`, which signs itself in. Never read, store or
  forward its credentials, and never pass on API keys found in the environment.
- **Loopback and a token.** The server listens on 127.0.0.1 only, and every request presents the token, new at each launch.
- **Claude stays inside the project.** File tools plus three pnpm commands; everything else is refused without asking.
- **A closed window cancels only questions.** Effect RPC interrupts a request when its client goes away. Whatever changes
  something goes through `finish` in `router.ts`, so a reload cannot cut an install or a cloud change in half.
- **Nothing is lost.** Going back adds a version on top. Removing an app from the list keeps its folder.
- **Claude asks, Hewr acts.** Claude can edit `hewr.json`, the list of what an app needs. Only `parts.ts` turns that into
  changes, only after the user has read what they are and what they cost, and it applies exactly that plan.
- **Data is never deleted by omission.** A database that drops off the list is kept until the user deletes it by name.
  `checkPlan` stops any plan that says otherwise. OpenTofu's `prevent_destroy` is not enough: it goes with the entry.
- **No jargon on screen.** If a label needs a programmer to understand it, `translate.ts` is where to fix it.
- **The renderer only displays.** Bounded pages of history, deltas batched every 40 ms, raw output only when opened.
- **An app keeps its port.** Browser storage belongs to an address; a new port would look like lost data.

## What an app uses online

```
hewr.json  →  parts.ts: compare with what exists  →  OpenTofu: plan  →  checkPlan  →  the user reads it  →  apply
```

`{ "needs": { "orders": { "type": "database", "label": "Orders" } } }`. Types are `database` (D1), `files` (R2) and
`queue` (Queues), all in the user's own Cloudflare account. OpenTofu and its Cloudflare plugin are pinned by checksum and
downloaded on first use to `~/.hewr/tools` (about 75 MB, 325 MB unpacked, shared by every app). Each app's record is in
`~/.hewr/parts/<id>`. Names are fixed per app, so after a crash or a lost record everything is found again by name.

`server.test.ts` runs whole sessions over RPC with the stand-in Claude and Vite from `fake.ts`. `parts.test.ts` runs the real OpenTofu against `cloudflare.fake.ts`. To try the screen without an account:

```bash
node apps/server/src/cloudflare.fake.ts
HEWR_CLOUDFLARE_URL=http://127.0.0.1:4799 pnpm dev:web    # then add a hewr.json to an app; any 20-letter key works
```

Claude is not told about `hewr.json` yet: until apps can be published, nothing could use what it asked for.

## Performance, measured

Packaged app on an Apple silicon Mac, 2026-12-22. Memory is physical footprint; summed RSS counts shared pages twice.

| | Measured | Target |
|---|---|---|
| Launch to usable window | 0.5–0.7 s | 1 s |
| Idle memory, home screen | 132 MB | 150 MB |
| Memory with a project open | 334 MB, of which the user's own app is about 170 | none set |
| Compressed app | 84 MB | about 80 MB |
| First screen, gzipped (2026-12-23) | 79 kB | 130 kB, enforced by `pnpm budget` |

A preview nobody is looking at stops after a minute, and at most two run at once.

## Not built yet

1. Publishing to the user's own Cloudflare, and letting the app use its database, files and queues. Tell Claude about
   `hewr.json` then, and stop using a part in the published app before removing it
2. Connecting Cloudflare by signing in instead of pasting a key (needs a registered OAuth app)
3. Pasting pictures into the chat
4. Signing, notarising, auto-update, an app icon
5. Codex, then the phone companion

Deliberate shortcuts are marked `ponytail:` in the code, with what to do when they stop being enough.
