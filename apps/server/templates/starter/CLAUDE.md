# This app

Vite, React, TypeScript, Tailwind v4, with shadcn-style components in `src/components/ui`.

- `src/App.tsx` is the first screen. Put each screen or large part in its own file in `src/components`.
- `src/index.css` holds the colours and corner radius as variables. Pick a look that suits this app's subject there first,
  then use the names (`bg-primary`, `text-muted-foreground`), never raw colours in screens.
- `src/lib/store.ts` has `useSaved(key, initial)` for anything that should still be there after a refresh, on this device only.
- An app that shares information between people has a server in `server/index.ts`, which answers everything under `/api/`.
  `hewr.json` lists what it needs, and `server/migrations/<key>/` holds the steps that make its database. There is none
  until the app needs one.
- Set the page title in `index.html`.
- Add a package only when a few lines will not do: `pnpm add <name>`.
- `pnpm run check` type-checks and builds. It must pass before you finish.

## What good looks like

- It works on a phone first, then on a computer.
- Every list has an empty state that says what to do. Every form says what is wrong next to the field.
- Real labels on fields, visible focus, readable contrast, buttons at least 40px tall.
- Example content fits the subject and is easy to replace. Never invent reviews, customers or statistics.
- If the person mentions rupees or India, use ₹ with Indian digit grouping (`en-IN`).
