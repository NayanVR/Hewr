# Hewr's architecture

Decided direction, 2026-12-30. The [README](../README.md) describes what is built today; this describes where it goes and why.
Where something is only an idea, or was only tried in a prototype, it says so.

## What it has to do

1. **It just works.** Nobody has to know what a database, a server or Cloudflare is.
2. **Free first.** If something can be had for free, Hewr uses the free way and says so. Nothing starts to cost by itself.
3. **Real data is never lost** by an update, a mistake of the AI, a move or a crash.
4. **Nobody is locked in**: not to Cloudflare, not to one AI, not to Hewr.
5. **Almost anything can be made**, on one fixed base that Hewr knows well enough to look after.

## The picture

```
 ON THE PERSON'S COMPUTER                          WHERE THE APP LIVES (a "home")
 ┌───────────────────────────────┐                 ┌───────────────────────────────────┐
 │ Window      only shows        │                 │  The app          written by AI   │
 │ Server      decides           │    publish      │  screens + server/index.ts        │
 │  ├ AI       Claude, Codex, …  │ ──────────────> │            │ asks                 │
 │  ├ App      a folder, git     │                 │            ▼                      │
 │  └ Preview  app + Keeper      │ <────────────── │  The Keeper       written by us   │
 └───────────────────────────────┘    copies       │  data · keys · limits · timers    │
                                                   └────────────┬──────────────────────┘
                                                                ▼
                                                   WhatsApp, Razorpay, email, …
```

The one big change is **the Keeper**: a small program of ours that stands between every app and everything that matters. The AI
writes the app. It never writes, changes or bypasses the Keeper.

## 1. The fixed base

Locked, the same for every app, so that every app can be checked, moved and repaired in the same way:

| Part | Choice | Why this one |
|---|---|---|
| Screens | React, TypeScript, Vite, Tailwind | What the AI writes best, and what is there today |
| Server | One `fetch(request, env)` in `server/index.ts` | The web's own standard: runs on Cloudflare, Node, Deno, Bun |
| Data | SQLite, changed by numbered steps | One file, no server to run, the same everywhere |
| What it needs | `hewr.json` | One list for cards, costs, approval, moving. The app never says *where* |

Open, on purpose: any look, any package from npm, any service on the internet, any structure of the code inside those folders.

**When the base is not enough**, there are ways out, in this order. Each is a new type in `hewr.json`, not a new framework:

| Wanted | Way | State |
|---|---|---|
| Live updates, chat, several people at once | The Keeper keeps the connection open | To build |
| Photos and files | `files`, as today. Cloudflare asks for a card first, so say so and offer small pictures in the database | Built |
| An app on the phone's home screen | An installable website, free | To build |
| An app in the App Store or Play Store | The same screens in a native shell. The stores charge the person | Later |
| Video, Python, a program that runs for minutes | `helper`: a container. On Cloudflare only on its paid plan; free on a computer of their own | Later |
| 3D games, training AI models, an operating system | Not with Hewr, and it says so at the first message | Never |

**The list has to be true.** Before a message is joined, Hewr compares the code with `hewr.json`. A key, database or company
that is used but not listed goes back to the AI. An older app built its own screen for WhatsApp keys, and no card ever showed.

## 2. The Keeper

One per app. The app sees the same `env` as today, but behind it is the Keeper:

| It holds | So that |
|---|---|
| **The data** | Nothing reaches it except through our checks |
| **The keys** | The app gets a stand-in (`hewr:WHATSAPP_TOKEN`). The Keeper puts the real one in, and only for that company's address |
| **The limits** | "At most 50 messages a day" holds even when the AI's code is wrong |
| **The timers** | No use of Cloudflare's five timers per free account |
| **The diary** | What was sent, changed and approved, for one page that explains everything |

In the preview the same Keeper runs in "show, don't send": a message appears on screen and no company is called.

**On Cloudflare it is a Durable Object with SQLite**, instead of D1. All apps in an account share one Keeper Worker, each with an object of its
own, because a free account has room for 100 Workers: two per app would halve that. So a new version of the Keeper reaches every app
at once, and has to pass the same rehearsal first:

| | D1, today | Durable Object |
|---|---|---|
| Databases on a free account | **10** | No limit on objects; 5 GB together |
| Going back in time | 7 days free, 30 paid | 30 days |
| A copy to rehearse on | Not possible; an export blocks the app | A second object beside it |
| Timers | 5 per free account | One alarm per object, which can run any number of schedules |
| Our code in front of the data | No | Yes |
| Extra storage on a paid plan | $0.75 per GB | $0.20 per GB |

What to watch: one object does one thing at a time (about 1,000 requests a second at most) and lives in one region. Enough for a
business; an app that outgrows it needs its data split. **Deleting the Keeper's Worker deletes the data of every app**, so taking an app offline touches only the
app's Worker, and nothing in Hewr may delete a Keeper except "Delete this data for good", by name.

## 3. An update can't lose data

```
build  →  list is true  →  rehearse on a copy  →  person reads it  →  note a restore point  →  change the data
      →  new version beside the old  →  try it  →  switch over  →  not well? the old one is back; the data is not touched
```

- **Updates only add.** Removing or renaming is split: this update stops using it, a later one, at least 30 days on, removes it, by name.
- **The rehearsal compares every value**, not just how many. Lost, changed or refused values stop the update; a change that is
  meant is shown with a number: "This changes 240 orders."
- **Because updates only add, the old version always still works.** Going back never needs the data to go back too.
- **Three nets**: Cloudflare's 30 days; a daily copy in a second object, made at home without this computer; and a copy on the person's
  own computer whenever Hewr is open. All free.
- **A bin**: what an app deletes or overwrites is kept for 30 days, so one mistake can be undone without undoing the day.

No design makes this zero risk. An app can still save something wrong; that is what the bin and the copies are for.

## 4. Homes, and moving between them

A home is any place that can do these nine things. One file per home, like `claude.ts` and `codex.ts` today:

`connect · status · put app · take offline · start Keeper · talk to Keeper · address · free room left · delete for good`

There is nothing in there about databases, queues or timers: the Keeper brings those along. That is what keeps a new home small.

| Order | Home | Cost to the person |
|---|---|---|
| 1 | Their Cloudflare | Free for most |
| 2 | **Any computer with Node** (a rented server, one at home) | Free to a few dollars |
| 3 | Hewr's hosting: the first home, in our account | Pro |
| 4 | Others, when people ask | Theirs |

The second is built early although few will use it. It is the proof that nobody is locked in, and a test that runs on every change keeps it true.

**On functions that remember nothing** (Vercel, Lambda) there are no Durable Objects, so the Keeper's work is split. Agreed 2026-12-30:

```
app ──────────────> hosted SQLite (libSQL)      data: one hop, as in any app
 └──> small Keeper ──> WhatsApp, …              only when a protected key is needed
```

The app is the same build everywhere. The Keeper there keeps its counts in a database only it can open, which checks and counts in one step, so the
limit holds however many copies run. What is lost: no code of ours stands in front of the data, so its safety rests on the rehearsal and the
database's own restore. On Cloudflare data and Keeper stay together. **Nothing may be added to `hewr.json` or `env` that only one home can do.**

**A move**: start the new Keeper → copy while the app stays open → pause saving → copy what changed → compare both → switch the address
→ keep the old one, closed, for 30 days. If the comparison fails, nothing has happened.

- **Keys** go from Keeper to Keeper, sealed for the new one. Nobody types them again, and neither Hewr's screens nor the AI see them.
- **The address is the real lock-in.** `….workers.dev` can't move. So offer their own domain early (about the price of a domain, nothing
  more). Without one, the old home stays on as a signpost to the new address, which costs nothing.
- **Leaving Hewr**: "Take everything with you" gives a folder with the code, the data as an SQLite file, their files, and the
  small program that runs it on any computer.

## 5. Free first

Hewr knows the free way for each need and proposes it before the paid one. The table lives in `GUIDES`:

| Need | Free way | Paid, only when wanted |
|---|---|---|
| Building | Codex with a free ChatGPT account, small tasks | A Claude or ChatGPT plan |
| Being online, saving data | Their own Cloudflare | Cloudflare's paid plan, from $5 |
| Address | `….workers.dev` | Their own domain |
| Payments in India | A UPI code or link; the owner ticks off who paid | Razorpay, which knows by itself who paid |
| Telling a customer | A button that opens WhatsApp with the text ready | WhatsApp that sends by itself |
| Telling the owner | A notification from the app; email to their own address | Text messages |
| Sign-in, search, charts, PDF, schedules | Built into the app | Never a service |

- **Nothing switches to paid by itself.** At 70% of a free limit Hewr says what will happen and what helps, first of all making the app lighter.
- **Free limits belong to the account, not the app.** One busy app can use up the room of all. So the page shows them for all apps together.
- UPI since 15 October 2026: always free for the customer. The seller pays nothing up to ₹2,000 a payment, nor at all as a small merchant
  taking up to ₹1 lakh a month by QR code; otherwise 0.4% ([Ministry of Finance](https://pib.gov.in/PressReleasePage.aspx?PRID=2310586)).
- Codex with a free account worked in our own test, but OpenAI describes it as for small tasks and still being rolled out. Never promise it.

## 6. The AI is replaceable

Already so: `providers.ts`, one file per tool, each run as the person installed it, signed in by themselves. Rules, `hewr.json` and
questions are plain files and text, so any tool can follow them. Next to add, in this order: a tool with a free or local model, then others people ask for.
Whatever checks matter run in Hewr or in the Keeper, never as an instruction to the AI alone.

## 7. The screens

The building part (chat beside the app) works and stays. What surrounds it was a draft: Online, Versions and Settings show how Hewr is organised, not
what a person wants to know. They become two places:

```
 MAKE                                             LIVE
 ┌────────────┬───────────────────┐               ┌────────────────────────────────────┐
 │ chat       │                   │               │ ● Working    asha-bakery.com       │
 │            │   the app         │               │ 42 visitors today · ₹0 this month  │
 │            │                   │               ├────────────────────────────────────┤
 │            │                   │               │ Needs you (1)                      │
 │ [ ask…   ] │                   │               │  Connect WhatsApp            [Do]  │
 └────────────┴───────────────────┘               ├────────────────────────────────────┤
            [ Update the app online ]             │ What it uses · What happened       │
                                                  │ Go back · Move · Take a copy       │
                                                  └────────────────────────────────────┘
```

- **Live answers four questions**, in this order: is it working, does it need me, what does it cost, what happened.
- **One button puts everything online**: it adds what is needed and publishes, after one approval. Today that is two.
- **Approval is asked for four things only**: it costs money, strangers can see it, customers get something, or saved data changes. The rest just happens and is in the diary.
- "Where it lives" is one line under Move, not a page.

Each new screen gets looked at in light, dark and at 860 px before it replaces an old one, as DESIGN.md says.

## 8. What changes from today

| Today | Becomes | Why |
|---|---|---|
| D1 | Done: the Keeper | Section 2 |
| OpenTofu | Gone since 2026-12-30 | It made three kinds of things that can be made with one request each. It cost a 73 MB download, 325 MB on disk and a second record to keep true, and it was where the first real user got stuck. With the Keeper there is almost nothing left for it. `checkPlan`'s rule stays: nothing is deleted unless named |
| Keys in the app's Worker | Done: keys in the Keeper, sealed with a secret of its Worker | Limits and safe preview |
| `isRisky`, a search for words | Done: the rehearsal, on the person's computer. A copy in the Keeper would use up the free 100,000 writes a day | It misses renaming |
| Data changed first, then the app sent | Done: files sent first, then the data, then the app | A failed upload left the old app on changed data |
| Apps online with D1 | No longer supported since 2026-12-30: nobody but the maker had one | |

## 9. Tried, and not yet

A prototype ran the real server code of a tiffin shop's app, unchanged, with 20,000 reviews (2026-12-30, on one Mac):

| Tried | Result |
|---|---|
| The app works through the Keeper on Cloudflare's own runtime | Yes |
| Limit of 3 messages, 5 unhappy customers | 3 sent |
| Sending a key to another website | Refused |
| Six harmful updates: dropped, renamed, forgotten rows, repeated values, emptied, overwritten | All stopped, real data untouched; about 0.75 s each. The first try missed the overwritten ones, which is why every value is compared |
| Two safe ones: a new column, a rebuilt table | Both allowed |
| Moved to plain Node | Same data, password and sign-in; 0.6 s |
| Something added there, moved back | Same data |

Then the Keeper alone on a real Cloudflare account, with 5,000 rows, asked from India and answered in Singapore (2026-12-30, one run):

| Tried | Result |
|---|---|
| One question to the data, from inside the app | 3 ms, D1 9 ms (slowest 5%: 6 and 13) |
| What a visitor waits, middle of 25 | 138 ms with the Keeper, with D1 and with neither: the distance decides. Slowest 5%: 260, 219 and 219 |
| 100 visitors at the same moment | All answered within 1 s |
| Rehearsal, copy and comparison included | 0.2 to 0.4 s; both harmful updates stopped |
| Everything deleted, then back in time | All 5,000 rows back in 1.2 s |
| App taken offline | Data still there |
| Timer | 1 ms late (Cloudflare's own timers were 17 s late in our earlier test) |
| New links | "Not found" now and then in the first half minute. Hewr has to wait until a link is steady before it says "online" |

Then one app on both kinds of home, on one computer, with a real libSQL server and three copies of each function (2026-12-30):

| Tried | Result |
|---|---|
| The same build, 20 visits: saving, errors, sign-in, all-or-nothing | Every answer the same |
| 40 orders at once, limit of 5 messages | 40 saved and 5 sent, on both |
| The key sent elsewhere; the app opening the Keeper's database | Both refused |
| 20,042 orders moved to Cloudflare's runtime and back | Every value the same |

Not tried: really on Vercel and Turso, so not the time it takes over a distance; and photos, queues, schedules, usage counts and going back in time
there. Vercel's free plan starts a timer [at most once a day](https://vercel.com/docs/cron-jobs/usage-and-pricing), and Turso's goes back
[one day](https://turso.tech/pricing), where Cloudflare gives 30.

**Not yet known**, in order of what could change the plan:

1. How far the free plan goes. It allows 100,000 requests to Keepers a day for all apps together, and every call on a Keeper counts as one. But
   calls on something the Keeper *hands back* belong to the same request ([prices](https://developers.cloudflare.com/durable-objects/platform/pricing/), note 1).
   So the app opens one session for each visit and asks everything through it. Built that way; how far it goes on a real account is still to be measured.
2. Copying while people keep saving: the prototype paused the whole copy.
3. Going back in time can't be tested on a computer, only at Cloudflare: the tests use a stand-in.
4. Services that sign what they send (webhooks) need the real key to check it: the Keeper has to do that check.
5. How the shared Keeper wakes an app at a set time: the app's own address with a secret, most likely.
6. Very large whole numbers and big files in a copy. The bin.

## 10. In what order

Each step is useful by itself, and is done when its test passes.

| | Step | Done when |
|---|---|---|
| 0 | Close today's gaps: refuse an update that removes or renames, until 3 exists | **Done 2026-12-30** |
| 1 | Keeper on a real account, with a throwaway app | **Passed 2026-12-30** for speed, safety, going back and timers. The free room is still to be measured |
| 2 | Keeper in the preview and online for new apps; OpenTofu out | **Done 2026-12-30**, against the stand-in. Still to do on a real account |
| 3 | The safe update: rehearsal, old version ready, copies | **Mostly done 2026-12-30**: rehearsal, going back in time, and the old version back by itself. Not yet: daily copies, the bin, trying the new version beside the old one |
| 4 | Node as a home, and "Take everything with you" | The move there and back runs in the tests |
| 5 | Make and Live | A person who has never seen Hewr puts an app online without help |
| 6 | Free room, bin, live updates, home-screen apps | |
| 7 | Hewr's hosting, teams | The business plan says when |

If the free room turns out too small, the way back is the Keeper as a Worker in front of D1. Then the limit of 10 databases and the export pause stay.

## Sources

Cloudflare, read 2026-12-30: [D1 limits](https://developers.cloudflare.com/d1/platform/limits/),
[Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/) and [prices](https://developers.cloudflare.com/durable-objects/platform/pricing/),
[going back in time](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/), [alarms](https://developers.cloudflare.com/durable-objects/api/alarms/),
[exports](https://developers.cloudflare.com/d1/best-practices/import-export-data/), [Workers limits](https://developers.cloudflare.com/workers/platform/limits/),
[containers](https://developers.cloudflare.com/containers/pricing/). OpenAI: [Codex plans](https://learn.chatgpt.com/docs/pricing).
