# Hewr's design system

**Hewr has no colour of its own; the apps do.** Everything Hewr draws is ink on neutral. Each app has a hue, and the window
takes it while that app is open: the frame, the tile, whatever is being worked on. Swiping to another app changes the
colour of the room. Home is neutral.

Built on [shadcn/ui](https://ui.shadcn.com) (style `base-nova`, on Base UI) and Tailwind 4. All values live in
`src/index.css`. Screens use token names only, never a raw colour.

## Colour

| Token | For |
|---|---|
| `sidebar`, `sidebar-accent`, `sidebar-hover`, `sidebar-muted` | The frame, the chosen row, a row under the pointer, quiet text on it |
| `background` | The sheets on the frame. Use the class `sheet` |
| `foreground`, `muted-foreground` | Text, and text that matters less. There is no third grey |
| `primary` | The one main action on a screen. Ink on light, white on dark |
| `secondary`, `muted`, `accent` | Quiet buttons and message bubbles, quiet areas, a menu row under the pointer |
| `card`, `popover` | What floats: the composer, menus, dialogs |
| `border`, `input`, `ring` | Edges, edges you can type in, focus |
| `destructive` | Deleting for good, and things that are broken. Nothing else is red |
| `app` | The open app's hue. Only for its work in progress, news and "now" |

- An app gets its hue from `hueOf(order)` in `store.ts`. `Sidebar.tsx` sets `--hue` and `--tint` for the window.
- No yellow, green or teal among the hues: as a window tint they turn muddy.
- Light and dark are one declaration, `light-dark(…)`, and follow the computer.
- Colour never carries meaning alone; there is always a word or a shape with it.

## Type

Mona Sans, one family. Indian scripts use the computer's own fonts.

| Size | For |
|---|---|
| 32 semibold, tight | The question on Home. Nowhere else |
| 24 semibold | Title of a page (`PageTitle`) |
| 20 semibold | Title of the setup window |
| 16 semibold | Section (`Section`), app name in the sidebar, what is typed on Home |
| 14 | Everything else. Medium for names and buttons |
| 12 | Times, states, "Chats" |

## Shape, depth, motion

- Corners: 10 px on controls and sheets, 14 on boxes, 16 on the composer. Round only for the composer's buttons and ideas.
- Spacing in steps of 4. The frame is 6 px on every side and between sheets, always equal.
  A sheet's corner is the window's 16 px less those 6, so the frame keeps its thickness around it.
- Sheets and boxes have an edge and no shadow. `shadow-float` is for what floats: the composer, dialogs, the drawer.
- Motion says where something came from and is over in 300 ms. `working` (light passing over words) is the only thing that
  repeats, and only while the AI works. Everything stops for people who ask for less motion.

## Building with it

- Use `components/ui` first. Ours, one level up: `IconButton` (always has a name and a tooltip), `AppTile`, `PageTitle`,
  `Section`; and `Bar`, the strip on top of every sheet, which also moves the window.
- `components/ui` is shadcn's code. Change looks through tokens or `className`. Exceptions so far: the shade behind dialogs is darker
  and not blurred, and `sonner` follows the computer's theme.
- One `default` button per screen. Everything beside it is `outline` or `ghost`.
- What cannot be undone asks first, in an `AlertDialog` that says what is lost and what is kept.
- Below 1100 px the sidebar is a drawer; check every screen at 860, the narrowest the window goes.

## One thing at a time

- A page shows one subject. When it has more, split it into tabs, as the Online page does: Overview, Visitors, Services,
  Automatic, Saved data. A tab is only there when there is something in it; a red dot says it needs you.
- The first tab answers "is it fine, and what must I do?" and links to the rest.
- A row in a list is a name, how it stands and at most one button. Everything else goes behind "More" (`details`).
- One line of explanation at most. If a screen needs a paragraph, it needs a better screen. Costs and what can be lost are
  never hidden at the moment someone approves them.

## Words

Say what happens, the way you would to a friend. Sentence case. No code words: "Online", not infrastructure;
"Versions", not commits. Name Claude or Codex only where it matters which one it is. Buttons say what they do. A problem says what is safe and what to do next.
