# Hewr

Shape real apps. Keep every line.

A desktop app for people who don't code. They describe an app, Claude or Codex builds it on their own plan, and it takes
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

This is what is built. Where it goes next, and why: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

```
apps/desktop    Electron: a window, the server as a child process, and the camera (`camera.ts`) that shows the AI its work. Nothing else.
apps/web        React UI. Talks only to the server, so a browser or a phone can run it too.
apps/server     Node. Runs the AI tools, the previews, git and SQLite.
  runtime/      Runs inside the user's project: Vite plus the bridge to the preview.
  templates/    What every new app starts from.
apps/site       The public website: plain HTML and CSS, no build. On Vercel, set Root Directory to apps/site.
packages/contracts   Every type and schema that crosses the wire.
```

One message, start to finish: `chat.send` → `chats.send` → `copies.ready` brings the chat's own copy up to date →
`providers.choose` picks the AI tool → `claude.ts` or `codex.ts` runs it and turns its output into plain-language steps → `hub` streams them to the UI
→ `improve` checks the work and has the AI mend what is wrong → `chats.join` makes the result part of the app.

The server is written with [Effect](https://effect.website) 4, and both sides talk over Effect RPC, defined in
`packages/contracts`. In the UI only `wire.ts` knows about Effect; React calls `api("chat.send", …)` and gets a promise.
Effect's own guide for the installed version is `apps/server/node_modules/effect/AGENTS.md`; most examples online are for
version 3. Import from `effect/Schema` by name in contracts: destructuring `Schema` puts all of it in the UI's bundle.

## Rules that must hold

- **The subscription is the user's.** We run their installed `claude` or `codex`, which signs itself in. Never read, store or
  forward its credentials, and never pass on API keys found in the environment.
- **Loopback and a token.** The server listens on 127.0.0.1 only, and every request presents the token, new at each launch.
- **The AI stays inside the project.** Claude gets file tools plus a few pnpm commands, and may read pages on
  the internet, though not from this computer itself. Such a page could try to trick it into passing on the app's code or the chat;
  `VOICE` warns it, but nothing enforces that. Other devices on the network can't be closed off yet (`CLOSED` in `claude.ts`). Codex gets a shell in a fence the
  computer enforces (`fence` in `codex.ts`): this app only, no internet, no keys. On Windows it can still look at the user's
  other files, because Codex won't run there otherwise, but not change them. Only `mayLeave` lets a command out. If the
  fence isn't confirmed, nothing runs. The app itself is not fenced: the preview runs what was built, like any program.
- **A closed window cancels only questions.** Effect RPC interrupts a request when its client goes away. Whatever changes
  something goes through `finish` in `router.ts`, so a reload cannot cut an install or a cloud change in half.
- **Nothing is lost.** Going back adds a version on top. Putting an app away keeps everything; removing it from Hewr
  deletes the chats, keeps the folder, and is refused while the app may still have something online.
- **What belongs to the app, and what to the person.** `id`, `name`, `instructions` and `model` describe the app and are
  what a team will share. Folder, port, pinned and put away are one person's, on one computer.
  A chat and its AI sessions belong to whoever started it. Keep new
  fields on the right side of that line (`Project` in contracts).
- **Tables only move forward.** Add to `MIGRATIONS` in `db.ts`; never edit one that has shipped.
- **The AI asks, Hewr acts.** It can edit `hewr.json`, the list of what an app needs. Only `parts.ts` and `site.ts` turn
  that into changes, only after the user has read what they are and what they cost, and they apply exactly that plan.
- **Data is never deleted by omission.** A database that drops off the list is kept until the user deletes it by name.
  `parts.plan` is the only way to delete one, takes names, and leaves out whatever the app online uses. The Keeper's Worker holds
  the data of every app in the account: nothing in Hewr ever deletes it.
- **No jargon on screen.** If a label needs a programmer to understand it, `translate.ts` is where to fix it.
- **The renderer only displays.** Bounded pages of history, deltas batched every 40 ms, raw output only when opened.
- **An app keeps its port.** Browser storage belongs to an address; a new port would look like lost data.

## Claude, Codex, and the next one

`providers.ts` is all the rest of Hewr knows about AI tools: how each stands, how to install it and sign in, and `run`, which
gives the same events whichever tool it is. To add one: a file with those, a line in `ADAPTERS`, its name in contracts.

- **Models** come from the tool itself and are written `codex:<model>`. A chat's choice beats the app's, which beats the one
  for all apps. With none, whoever worked in the chat last carries on. A model no longer offered falls back to the default.
- **Each tool has its own memory of a chat** (`sessions` in `db.ts`). One that comes back is told what was said since; one that
  is new, or lost its memory, gets the whole chat in short (`recap` in `chats.ts`).
- **On Windows**, Codex's fence needs the administrator's yes, once (`guard`). Hewr's own folder is closed to Codex by Windows
  itself (`closeKeys`). If that fails, nothing runs.
- **OpenAI allows this for local apps**, but not for commercial or hosted ones. Before charging for Hewr, that has to change
  to their "Sign in with ChatGPT": https://learn.chatgpt.com/docs/app-server

## Many chats, one app

An app has any number of chats, and the AI can work in all of them at once. Each works in a private copy: a git worktree
in `~/Hewr/.chats/<chat>`, on no branch. The app itself is the folder in `~/Hewr/<app>`, and nobody edits that directly.

```
finished work  →  wait for a turn  →  put it on top of the app as it is now  →  if others changed it too: the AI
settles clashes, and the app's own check must pass  →  only then does the app move forward, by one version
```

- **The app only ever gets finished work.** Stopped, over the limit or impossible to combine: it stays in the chat's copy,
  the chat is marked `unjoined`, and the user carries on, adds it anyway or throws it away.
- **One message is one version, in a straight line.** So undoing a change (`git revert`) leaves later ones alone, and is
  refused when they were built on it. Going back in Versions is for the whole app.
- **Work being joined is kept under `refs/hewr/<chat>`** until it is in, so a crash or a failure cannot lose it.
- **An idle chat matches the app.** It is brought up to date when it is opened or used, and the AI is told what changed.
- **The preview shows the copy of the chat on screen**, always at the app's one port, so what was typed into the app is
  the same in every chat.
- The three most recent idle copies are kept; the rest are removed and come back in about a second.

## Finding your way around

The sidebar has one panel for home and one for each app; swiping sideways or the coloured tiles at the bottom switch
between them. A panel has the app's pages (Build, Online, Versions, Settings) and its chats. `swipe.ts`
reads the swipe: one flick turns one page, at once, and the trackpad's glide afterwards is ignored. The browser's own scroll
snapping did neither: it waited a second for the glide to end, and could be carried two pages on.
Below 1100 px the sidebar is a drawer. Build stays mounted behind the other pages, so the preview keeps its state.

## How it looks

shadcn/ui on Base UI, themed in one file, `apps/web/src/index.css`. [DESIGN.md](apps/web/DESIGN.md) says what the tokens
are for and which rules hold. Add a component with `pnpm dlx shadcn@latest add <name>` from `apps/web`.

## What the AI is told

`voice.ts` has the rules for every AI. Both Claude and Codex keep the instructions a chat began with, so each message brings the
rules of today: Claude with `--system-prompt-snapshot off`, Codex with `additionalContext`, which it compares and only sends on when
something changed. Without that, an older chat never hears about what Hewr learned since, or what the person changed in Settings.
A service that costs money is the person's decision: the card and the message both say what it costs, with an example, what it takes,
and what is free instead. The words for services Hewr knows come from `GUIDES` for both.

Taste ("How it looks") and keeping code small ("How it is written") are in there too, in every chat, instead of skills people would have to find and switch
on. They are our own short version of what the taste-skill and ponytail skills teach. Claude gets all of it in a file
(`--append-system-prompt-file`) that is gone after the message: Windows refuses a command over 32,767 characters.

## The Keeper

Between an app and everything that matters stands a small program of ours, `runtime/keeper.mjs`. The AI writes the app; it never
writes, changes or gets around the Keeper. Why it exists is in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

- **`around.mjs` is built into every app's server.** It gives the app an `env` with databases that work like Cloudflare's D1, which every AI knows how to use, and looks at what
  goes out through `fetch`. An app without a server of its own gets a tiny one, for counting its visits.
- **Keys are stand-ins.** The app has `hewr.WHATSAPP_TOKEN.key`. The Keeper puts the real one in, in the address, a header or the
  body, only for the host in `known.mjs` or under `site` in `hewr.json`, and up to a limit a day. A key marked `open` is given as it is.
- **The preview runs the same Keeper**, without keys. What the app wants to send is shown under the preview, and `pretend.mjs` answers
  in the company's place, with a payment page that takes no money. Checked on Cloudflare's own runtime by `site.test.ts`.
- **`env` in the code and `hewr.json` have to agree.** `checkList` refuses a server that uses something the list doesn't have.
- Raise `KEEPER` in `standin.mjs` with every change to it or to `keeper.mjs`.

## What an app uses online

```
hewr.json  →  parts.ts: compare with what exists  →  the user reads what is new and what it costs  →  added when the app goes online
```

`{ "needs": { "orders": { "type": "database", "label": "Orders" } } }`. Types are `database` (in the Keeper), `files` (R2) and
`queue` (Queues), all in the user's own Cloudflare account. Hewr keeps no record of its own: names are fixed per app, so what exists is
looked up each time, and after a crash nothing is made twice.

A part that the version online still uses is never removed: that version has to be replaced first.

### Services of other companies

WhatsApp, payments, email: `"services": { "whatsapp": { "for": "Tells customers when their repair is ready." } }`, beside
`needs`. Any service gets the same card on the Online page, so a new one needs no new screen (`services.ts`).

- **The key's name is shared, never its value.** `hewr.json` has the names, and goes along with the code. The value goes from
  the person to the Keeper, which locks it with a secret of its own Worker (`SEAL`) and never shows it. Hewr keeps no copy.
- **A limit a day for each service**, 100 unless the person changes it on the card. Counted before sending, so no mistake in an app gets past it.
- **The preview has keys of its own**, if the person wants: on this computer, in `~/.hewr/keys/<app>.json`. The Keeper then really sends,
  at most 20 a day. `local.mjs` takes them out of every error it reports, because those end up in the chat.
- **`GUIDES` holds the services Hewr knows**: the steps, the cost with an example, what to know before deciding, and a check with the service itself before anything is saved.
  For any other, the words come from the AI; the screen says so, and shows no links from it.
- **Razorpay uses payment links**, and the app asks Razorpay whether one was paid. No signatures, no messages from Razorpay to set up,
  nothing the browser could fake. Test keys are accepted online, and the card says that nobody really pays; real ones are
  refused in the preview.
- Taking an app offline removes its Worker. Its keys and its data stay in the Keeper for when it comes back.
- The app itself can't give a key away. One marked `open` it can; remember that when teams come.

### Doing things by itself

`"schedules": { "reminders": { "label": "Reminders", "at": "18:00", "zone": "Asia/Kolkata" } }` in `hewr.json`: every day, or with
`days` or `date`; `at` can also be "hourly". `schedulesOf` in `runtime/server.mjs` is the one check on it, for every place that reads it.

- **One Cloudflare timer per app**, every quarter of an hour. A free account has five for all apps together, and they only know UTC.
  `runtime/schedule.mjs` is built into the app's server and decides what is due in the person's own time zone. An app without
  schedules gets none of it.
- **How it went is in the app's own database**, in `_hewr_runs`: the last time of each, and the few words the app gave back. That is
  why a schedule needs a database. The same row makes sure that a moment Cloudflare delivers twice is done once.
- **Nothing starts by itself in the preview.** "Try it now" does one at once, with the preview's own information (`tryNow`).
- When the account has no timer left, the app does go online. The page says what is missing, and updating again finishes it.
- Free accounts allow 10 ms of computing and 50 calls to other companies each time, so the AI is told to do at most 40.
- A new timer can take 15 minutes to start. Limits checked 2026-12-29 on developers.cloudflare.com. Tried on a real account 2026-12-29: runs at 9:00, 9:15 and 9:30 each came 17 seconds late, one failing on purpose, and taking the app offline left nothing behind.

### How it is used

Every app online is counted, without the AI or the person doing anything (`around.mjs`, `note` and `used` in `keeper.mjs`, `Used.tsx`).

- **The page says when it was opened**, with a line that `build.mjs` adds to it. The server counts visits, people, phone or computer, country and the
  website whose link was used. Not the address of that page, only the site.
- **What people do is named in `hewr.json`**: `"actions": { "POST /api/orders": "Placed an order" }`. Only what is on that list is counted, so an address with
  someone's name or a secret in it is never kept. Requests that fail don't count.
- **Nobody can be recognised.** No cookies. A person is a scrambled number made with a secret that is new every day, and is forgotten the next day. That is also why
  people can be counted for each day, but not over a month.
- **What went wrong** is kept with the error, for the owner, with one button that hands it to the AI. At most 20 kinds, for 30 days.
- Told to the Keeper in one go, two seconds after the first, so a busy app hardly uses more of its free room. If that is full, counting stops and the app goes on.
- Anyone can call an app, so a visit can be made up. Good enough to see how things go, not to pay someone by.

### Cards in the chat

When a message is joined, `cards.ts` compares `hewr.json` and the database steps just before and just after, and posts what changed
in that chat: something new, something dropped, another time for something it does by itself, a database that grew, or one where saved things change. It is worked out from
the app, not from what the AI says. The chat item holds only what changed; `Needs.tsx` draws today's state from the same data and
the same pieces as the Online page, so doing it in one place shows in both. The AI never writes the screen itself.

### Questions and forms in the chat

For what only the person knows, the AI writes `hewr-ask.json` in the chat's copy: a title, steps and up to six questions. Any AI
tool can write a file, so this works the same for all of them. `asks.ts` takes the file away before the work is saved, keeps what
can be drawn, drops questions about passwords and keys, and posts it last in the chat. `Ask.tsx` draws it with Hewr's own fields.
The answers go back as an ordinary message, so they are also there when another AI tool takes over the chat.

A service that was connected or disconnected since a chat's last message is told to the AI with the next one, without the account.

### The Keeper online

`keeper.ts` puts one Worker, `hewr-keeper`, in the account, the first time an app needs it. It has a Durable Object for each database
(`<app>.<key>`) and one for each app (`<app>`: keys, limits, which databases there are). One for all apps, because a free account
has room for 100 Workers. An app reaches only its own objects: its name comes with the binding (`props`), not from its code.

- **Hewr gets in through a door**: the Worker's own address and a key in `~/.hewr/keeper.json`, a different one for each computer. When it is
  lost, Hewr puts a new one in through the Cloudflare account.
- Everything the Keeper can be asked may be asked twice, so an answer that got lost is simply asked for again.
- All that an app asks a database during one visit goes through one session, which Cloudflare counts as one request.
- In a new Cloudflare account the first address can take ten minutes to work. `ensure` waits for it.
- Tried on a real account 2026-12-30, all of it: online in 39 seconds, usage counts, a key the app never saw, a risky update, going back
  and forward, a version that doesn't start, one that would lose something, and a timer.

### Connecting Cloudflare

`signin.ts` opens Cloudflare's own page in the browser and waits on `localhost:8976` for the answer (authorization code with
PKCE, no secret). That address, the client ID and the permissions are registered at Cloudflare and must match to the letter.
Tokens run out, so everything takes its connection from `cloudflare.current`, which renews it. A key works as well.

### A domain of the user's own

`domain.ts`. The user chooses: only a subdomain (`app.yourshop.com`), or the whole domain.

**Only a subdomain.** The domain stays where it is, and the user adds one line (a CNAME) there. Workers can't answer at a domain the account doesn't look after,
but Pages can, at a subdomain. So Hewr makes one Pages project for the app, `hewr-<id>`, that passes every visit on to its Worker inside the account (`FORWARD` in `cloudflare.ts`).

```
subdomain  →  see what is there now  →  the user reads what changes  →  make the project, tell it the address
→  they add the line  →  Cloudflare sees that  →  the app answers there
```

- The steps go by the domain's nameservers, not by who sold it: that is where the line has to be. If the account looks after the domain already, and Hewr may, it needs no line.
- Pictures and other files opened there pass through the project, so they count towards the 100,000 requests a day of a free account. At `workers.dev` they don't.
- Offline, the project stays and says that the app can't be reached. "Stop using it" removes it, and tells the user to remove the line: one that leads nowhere could be taken by someone else.
- Its permission (`page.write`) is asked for only then, and has to be ticked for Hewr's sign-in at Cloudflare, as optional.
- Not tried on a real account yet: the upload, the forwarding of files and visitor counts, and the name of the permission.

**The whole domain.** Cloudflare only puts an app at a domain its account looks after, which on the free plan means that the domain's nameservers are Cloudflare's.
It can be bought anywhere; `SELLERS` has the steps for Hostinger and GoDaddy. Who sold it comes from the public register (RDAP; IANA's list says which one). Where that
doesn't say, as for .io, Cloudflare may know, and otherwise the nameservers are a guess.

```
name  →  read what the domain says now  →  the user reads what changes  →  add it to their account, copy its settings
→  they change the nameservers where they bought it  →  Cloudflare sees that  →  the app takes the address
```

- **Email must keep working.** A setting that can't be read stops everything before anything is made, and without the email settings copied
  the nameservers are never shown. Copies lead straight to where they did, not through Cloudflare. Unusual names can still be missed, so the page lists what was copied.
- **A domain is never removed from the account**: once it has moved, its email depends on being there. "Stop using it" puts back what was at the address.
- **The permission is asked for only when someone brings a domain** (`zone.read dns.write`), because it reaches every domain they have. Both have to be ticked
  for Hewr's sign-in at Cloudflare, as optional. A connection with a key signs in instead.
- The `workers.dev` link always keeps working. Offline, the address is kept in `domain.json` for when the app comes back.

## How an app goes online

```
site.plan  →  a clean copy of the app as it is now  →  check parts and databases  →  build  →  the user reads it
→  approve  →  add what is missing  →  files  →  note a moment to go back to  →  database steps  →  the server, live in one go
→  wait until the link is steady, or put the old version back (`site.ts`)
```

An app is one Cloudflare Worker with a `workers.dev` address: the built website, plus `server/index.ts` if there is one,
which answers `/api/*`. Exactly the build that was made for the plan goes online. The Worker's tags say which app it is,
which version it runs and which parts it uses, so Hewr finds it again without its own notes. Hewr talks to Cloudflare's
API directly. `/api/_hewr` is answered by `around.mjs` and says which version is running and whether it reaches its databases.

- **The preview runs the same server** on Cloudflare's own runtime (`runtime/local.mjs`), downloaded on first use to
  `~/.hewr/tools` (about 60 MB, 200 MB unpacked) and pinned by `runtime/miniflare/pnpm-lock.yaml`. It takes about 100 MB of
  memory, only for apps that have a server. Its data is in `~/.hewr/preview/<id>`, is for trying things out, and is emptied
  when it can't follow the app's steps.
- **Free Cloudflare accounts get 10 ms of computing per request.** Going over is allowed for a while, then cut off at exactly
  10 ms (error 1102). Checking a password takes about 23 ms there. Measured 2026-12-28: at 8 sign-ins a second it went well
  for 400, then about one in five failed. The preview doesn't enforce this. More than 100,000 PBKDF2 rounds is always refused.
- **Databases move by steps**, `server/migrations/<key>/0001_name.sql`. Each runs once, whole or not at all, noted in the
  database's own `_hewr_steps`. One that was rewritten after it ran stops publishing.
  Files are sent before a database is touched, so a bad connection never leaves the old app on changed tables.

### Hewr checks the work itself

Whichever AI did it, and before it joins the app (`improve` in `chats.ts`). A message that changed nothing isn't checked.

- **The app's own check has to pass**: types and build, about 4 seconds for a small app. If not, it goes back to the AI, twice at most. After that it stays out of the app, and
  the person writes on, adds it as it is or throws it away.
- **Nobody who isn't signed in gets past `/api/open/`** (`runtime/stranger.mjs`). Hono knows every address an app has. Hewr runs the server with an empty database and calls each
  address outside `/api/open/` twice: with nothing, and with a made-up sign-in. Anything but 401 or 403 goes back to the AI, and keeps the app's work out just like a failed check.
  It can't know what *ought* to be private: something put under `/api/open/` is taken to be meant for everyone. It is skipped for apps without Hono, and when the runtime
  can't be downloaded or doesn't answer within a minute.
- **Advice goes back once and keeps nothing out** (`advice.ts`), and only about what is new:
  - *The database* (`runtime/queries.mjs`): it reads the questions from the server's code and asks SQLite how it would answer them, in an empty database made with
    the app's own steps. It finds what can't work, or reads a whole table to find a few rows. A question put together from pieces isn't seen.
  - *The weight*: what a browser gets before the first screen, 120 kB at most.

- **The AI sees what it made** (`look.ts`, `tour.ts`, and `camera.ts` in the desktop app). When at least 25 lines of what people see are new, Hewr opens the app in a window nobody
  sees and gives the AI pictures of up to four screens, each on a phone and a computer, once per message. Lines in `src/index.css` count four times, because a few of them change every screen.
  Which screens is up to the AI: it leaves a `hewr-look.json` with the screens, what to press to get there, examples to send to the server and what the browser should
  have saved. Hewr takes that file away, as with questions, and without one shows the first screen. Never the person's preview or their data: the app runs once more with nothing
  saved and no keys, Hewr becomes its owner, sends the examples, and throws all of it away. Requests go only to `/api/` of that copy. What the server refuses and
  what breaks on a screen is told to the AI along with the pictures. Claude opens them with its Read tool, Codex gets them with the message.
  The AI is told to say only of these screens that it looked at them. If making it nicer fails, or the plan runs out halfway, the work goes back to how it was when
  nothing was wrong (`good`), and joins. The form for signing in is not seen, a long page only in part (`#id` in the address starts at that part), and without the desktop app there are no pictures.
  One screen takes about 1.6 s, four about 3 (2027-01-01); longer the first time, when Vite prepares the packages. Then the AI's own look, and what that uses of the plan.

Measured with 50,000 orders in the Keeper, on this computer (2026-12-31): one customer's 20 orders read 50,020 rows without an index and 21 with one; the latest
50 orders 100,000 and 50. A free account may read 5 million rows a day. Each index adds one written row to every order saved. A small shop's first visit, as on a phone with
slow 4G: 0.9 s with 72 kB, and 2.0 s with 166 kB when a chart comes along at once.

### The server of an app

New apps use Hono, and have one layout, described with an example in the starter's `CLAUDE.md`; a test runs that very example. `/api/open/` is for anyone and the rest needs signing in.
**Passwords and sessions are never written by the AI**: `server/sign-in.ts` comes with the starter. Apps from before this have no Hono and stay as they are.
- **Becoming the owner** takes a code that only the link on the Online page has (`ownerLink` in `site.ts`). It is made from the part of the app's id that never leaves this
  computer, and goes along as `HEWR.owner`. The preview asks for none. Put online without Hewr, nobody can become the owner until `HEWR_OWNER` is set.
- **Guessing passwords**: in a quarter of an hour 10 wrong ones from one place for one name, 50 from one place and 100 for one name. Someone with many
  places to call from can still keep a person from signing in for a while; who is signed in stays so.
`around.mjs` gets Hono's errors back out, because Hono would answer a bare 500 and nobody would hear why.

### Files that browsers keep

The build puts the files whose name changes with their content in `/_hewr/`, and browsers keep those for a year, so a next visit took 0.19 s and not 0.35.
**Cloudflare gives the main page for a file that is gone, and a browser would keep that too.** So files stay online for a month after they were replaced (`keepOld` in `site.ts`),
and a page that can't load one starts afresh (`again` in `build.mjs`). It only fetches again what the server really has. The setting, `_headers`, is what Cloudflare's own
tool sends (read in wrangler 4.177); not yet tried on a real account.

### An update can't lose data

- **Steps are tried on a copy first** (`rehearse.ts`), on this computer, so it costs nothing of what an account may do in a day. All that was
  saved is compared with what is there afterwards. A row, column or table that is gone stops the update, and so does a step that fails on what is saved. Values that
  change are counted, and the person has to agree. Steps that could change something are tried once more just before the real thing.
- **The steps are the AI's, so they run in a process of their own** (`runtime/rehearse.mjs`) that is stopped after two minutes and can't open
  another file: SQLite's own limit `attach = 0`. The copy is a file without a name and disappears with the process.
- **Every update of an app in the Keeper notes a moment first**: how everything saved was, and which version was online. Going back to it puts both
  back, after a yes, and notes a moment itself. Cloudflare keeps them for 30 days.
- **The build that is online is kept** in `~/.hewr/parts/<id>/live`. When the next one answers with nothing but errors for half a minute, this one goes back and what
  people saved stays: steps only add, so the old version can always work with it. No answer at all changes nothing: that may be the internet here.
  It sees a server that doesn't start or can't reach its data, not a mistake further inside.
- `isRisky` searches the words of a step. That is only for the card in the chat.

`server.test.ts` and `chats.test.ts` run whole sessions over RPC with the stand-in Claude, Codex and Vite from `fake.ts`. `codex.test.ts`
runs the real Codex, if there is one, against the pretend OpenAI in `codex.fake.ts`. `parts.test.ts`
is about what may be deleted and about the Keeper, and `site.test.ts` runs the real Vite and, for the preview, Cloudflare's real runtime. Both
go online to `cloudflare.fake.ts`, which runs the very code it is sent, the Keeper's too, in plain Node (`workers.fake.ts`). To try the
screen without an account:

```bash
node apps/server/src/cloudflare.fake.ts
HEWR_CLOUDFLARE_URL=http://127.0.0.1:4799 pnpm dev:web    # signing in, or any 20-letter key, works; an app answers at http://127.0.0.1:4799/live/<name>/
```

## Windows

`.github/workflows/windows.yml` runs the tests on Windows, builds the installer and installs it. The installer is kept with
each run, under `hewr-windows`. It isn't signed, so Windows warns first: More info, then Run anyway. Pushing a tag
like `v0.0.1` also puts it on the download page (Releases), if every test passed. The tag has to match the version in
`apps/desktop/package.json`.

### A newer Hewr

An installed Hewr on Windows looks at the latest release ten seconds after opening and every four hours (`keepUpdated` in the
desktop's `main.ts`), gets it in the background and shows "Restart to update" in the sidebar. The button waits while
anything is being built or changed (`busy`). Closing Hewr puts the update in too.

- **A tag reaches everyone who has Hewr.** Marking its release as a pre-release on GitHub stops that for those who don't have it yet.
  Nobody goes back to an older version: a mistake is mended by a newer one.
- The download is compared with the checksum in `latest.yml`, which comes from the same release. Until Hewr is signed, whoever can publish
  a release there can put a program on every user's computer.
- 0.0.1 and 0.0.2 don't look for updates, so whoever has those installs once more by hand.
- Not on the Mac: macOS only replaces an app that is signed.

`scripts/smoke.mjs` opens the finished app and builds something in it, with the real Codex and the pretend OpenAI. It is run
by hand, for example after `pnpm package`:

```bash
node scripts/smoke.mjs apps/desktop/release/mac-arm64/Hewr.app/Contents/MacOS/Hewr
```

## Performance, measured

Packaged app on an Apple silicon Mac, 2026-12-22. Memory is physical footprint; summed RSS counts shared pages twice.

| | Measured | Target |
|---|---|---|
| Launch to usable window | 0.5–0.7 s | 1 s |
| Idle memory, home screen | 132 MB | 150 MB |
| Memory with a project open | 334 MB, of which the user's own app is about 170 | none set |
| Compressed app | 84 MB | about 80 MB |
| First screen, gzipped (2026-12-23) | 163 kB, of which shadcn’s menus, tooltips and class merging are about 80 | 175 kB, enforced by `pnpm budget` |

A preview nobody is looking at stops after a minute, and at most two run at once.

## Not built yet

1. Connecting with a key instead of signing in, on a real Cloudflare account
2. A domain of the user's own (whole, and only a subdomain), WhatsApp and Razorpay with real accounts: so far only against stand-ins
3. Pasting pictures into the chat
4. Signing, notarising, updates on the Mac, an app icon
5. The phone companion
6. Teams: several people on one app. Needs accounts, a shared copy of the code and chats, an owner for each chat, and who
   changed what. Two people changing the app at once already works like two chats doing so
7. Opening an existing app folder in Hewr, including one that was removed

Deliberate shortcuts are marked `ponytail:` in the code, with what to do when they stop being enough.
