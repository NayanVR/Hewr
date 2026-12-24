# Hewr

A desktop app where people who don't code describe an app, and Claude or Codex builds it on their own plan. They keep the
code, the data and the hosting.

## Top priority: user experience and performance

These two come before features, and before what is easier to build. When something else conflicts with them, they win; only
the safety rules in the README stand above them.

- **User experience.** The people using it are not programmers. Every screen says what is happening and what to do next, in
  plain words. Nothing they made is ever lost, and every problem comes with a way out.
- **Performance.** It opens in under a second and answers every click at once. Slow work shows progress and never blocks the
  window. The targets are in the README under "Performance, measured": measure before and after a change that could affect
  them, and don't raise a limit without telling the user what it costs and why.

## Read before changing something

- [README.md](README.md): how it fits together, and **"Rules that must hold"**. Those rules win over convenience.
- [apps/web/DESIGN.md](apps/web/DESIGN.md): colours, type, spacing, components and wording. Read it before any UI work.
- `apps/server/node_modules/effect/AGENTS.md`: Effect 4. Most examples online are for version 3 and won't work.

Keep these up to date in the same change that makes them wrong.

## Commands

```bash
pnpm dev                                        # desktop app, hot reload; main.ts needs a restart
pnpm typecheck
pnpm test                                       # about a minute
node --test apps/server/src/chats.test.ts       # one file
pnpm check                                      # types, tests, build, bundle budget: run before calling work done
```

## Where things go

- `packages/contracts`: every type that crosses the wire. Start here when adding a feature.
- `apps/server`: all the logic. New calls go in `router.ts`; anything that changes something goes through `finish`.
- `apps/web`: only displays. Plain React; `wire.ts` is the one file that knows about Effect.
- `apps/desktop`: the window and native things only.
- `apps/site`: the public website, plain HTML and CSS. Its privacy page describes what Hewr really does: change both together.
- `apps/server/templates/starter/CLAUDE.md` is **not about this repo**. It is given to Claude inside every app a user
  makes. Change it only to change how those apps are built.

## Never

- Read, store or forward Claude's or Codex's sign-in, or add a "Login with Claude" button. We only run the `claude` or `codex`
  the user installed.
- Test against `~/Hewr` or `~/.hewr`: those are real apps and chats. Set `HEWR_PROJECTS_DIR` and `HEWR_DATA_DIR` to a
  temporary folder, and use the stand-ins in `fake.ts` and `cloudflare.fake.ts`, which cost nothing.
- Go back to one chat, or one lock, per app. Chats work side by side and join the app by themselves.
- Put technical words on screen: "Online", not infrastructure; "Versions", not commits.

## UI

- Use shadcn from `components/ui` before writing a component. Token names only, no raw colours.
- Hewr is neutral; colour comes from the open app. No teal or green.
- The frame around the panels is the same width on every side.
- Look at the result in the real desktop window, light and dark, and at 860 px wide. For spacing, measure the pixels.
- The `@/` alias is set in both `apps/web/vite.config.ts` and `apps/desktop/electron.vite.config.ts`. Change both.

## Code

- The simplest thing that works. No new package for what a few lines can do; the bundle budget is enforced.
- A deliberate shortcut gets a `ponytail:` comment saying when it stops being enough.
- Logic that can break gets one test. Never edit a database migration that has shipped; add one.
